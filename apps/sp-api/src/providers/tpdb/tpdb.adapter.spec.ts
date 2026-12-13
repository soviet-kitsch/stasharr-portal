import {
  BadGatewayException,
  BadRequestException,
  NotFoundException,
} from '@nestjs/common';
import { TpdbAdapter, TpdbRateLimitError } from './tpdb.adapter';
import { getTpdbFilteredScenes } from '../../discover/tpdb-filtered-scenes';
import {
  createFakeTransport,
  jsonResponse,
} from '../../../test/evaluation/fake-transport';

describe('TpdbAdapter', () => {
  let adapter: TpdbAdapter;
  const fetchMock = jest.fn<Promise<Response>, [RequestInfo | URL, RequestInit?]>();
  const originalFetch = global.fetch;

  beforeEach(() => {
    jest.clearAllMocks();
    fetchMock.mockReset();
    global.fetch = fetchMock as unknown as typeof fetch;
    adapter = new TpdbAdapter();
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  it('normalizes theporndb.net web or graphql URLs to api.theporndb.net and preserves custom hosts', () => {
    expect(adapter.resolveApiBaseUrl('https://theporndb.net/')).toBe(
      'https://api.theporndb.net',
    );
    expect(adapter.resolveApiBaseUrl('https://www.theporndb.net/graphql')).toBe(
      'https://api.theporndb.net',
    );
    expect(adapter.resolveApiBaseUrl('http://tpdb.local/graphql')).toBe(
      'http://tpdb.local',
    );
  });

  it('sends Bearer authorization header on connection test and queries scenes', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ data: [{ id: 'scene-uuid', title: 'Test' }] }),
    } as Response);

    await adapter.testConnection({
      baseUrl: 'https://theporndb.net/graphql',
      apiKey: 'tpdb-token',
    });

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe('https://api.theporndb.net/scenes?per_page=1&page=1');
    expect((init?.headers as Record<string, string>).Authorization).toBe(
      'Bearer tpdb-token',
    );
  });

  it('rejects unauthorized Bearer tokens cleanly', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 401,
      json: () => Promise.resolve({}),
    } as Response);

    await expect(
      adapter.testConnection({
        baseUrl: 'https://api.theporndb.net',
        apiKey: 'bad',
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('maps scene sort fields cleanly and uses numeric site.id instead of uuid', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({
          meta: { total: 42 },
          data: [
            {
              id: 'tpdb-scene-uuid',
              title: 'TPDB Scene',
              description: 'Desc',
              date: '2026-04-01',
              duration: 900,
              url: 'https://studio.example/scene/1',
              background: { large: 'https://cdn.tpdb.net/bg.jpg' },
              site: {
                id: 515,
                uuid: 'site-uuid-515',
                name: 'Example Studio',
                logo: 'https://cdn.tpdb.net/logo.png',
              },
              performers: [
                {
                  id: 'alias-uuid',
                  name: 'Alias Name',
                  parent: {
                    id: 'canonical-uuid',
                    _id: 9001,
                    name: 'Canonical Performer',
                  },
                },
              ],
            },
          ],
        }),
    } as Response);

    const result = await adapter.getScenesBySort({
      baseUrl: 'http://tpdb.local',
      apiKey: 'tok',
      page: 1,
      perPage: 24,
      sort: 'DATE',
      direction: 'DESC',
    });

    expect(String(fetchMock.mock.calls[0]![0])).toBe(
      'http://tpdb.local/scenes?page=1&per_page=24&sort=-date',
    );
    expect(result).toEqual({
      total: 42,
      scenes: [
        {
          id: 'tpdb-scene-uuid',
          title: 'TPDB Scene',
          details: 'Desc',
          imageUrl: 'https://cdn.tpdb.net/bg.jpg',
          studioId: '515',
          studioName: 'Example Studio',
          studioImageUrl: 'https://cdn.tpdb.net/logo.png',
          date: '2026-04-01',
          releaseDate: '2026-04-01',
          productionDate: null,
          duration: 900,
          sourceUrls: ['https://studio.example/scene/1'],
          performerNames: ['Canonical Performer'],
        },
      ],
    });
  });

  it('caches performer numeric _id from performers feed and uses performer_id for getScenesForPerformer', async () => {
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            meta: { total: 1 },
            data: [
              {
                id: 'perf-uuid-1',
                _id: 777,
                name: 'Performer A',
                aliases: ['Perf A'],
                extras: { gender: 'Female', birthday: '1992-05-06' },
                face: 'https://cdn.tpdb.net/face.jpg',
              },
            ],
          }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ meta: { total: 0 }, data: [] }),
      } as Response);

    const feed = await adapter.getPerformersFeed({
      baseUrl: 'http://tpdb.local',
      apiKey: 'tok',
      page: 1,
      perPage: 24,
      name: 'Performer',
      gender: 'FEMALE',
      sort: 'NAME',
      direction: 'ASC',
    });

    expect(String(fetchMock.mock.calls[0]![0])).toBe(
      'http://tpdb.local/performers?page=1&per_page=24&q=Performer&gender=Female&sort=name',
    );
    expect(feed.performers[0]).toMatchObject({
      id: 'perf-uuid-1',
      name: 'Performer A',
      gender: 'FEMALE',
      aliases: ['Perf A'],
      birthDate: '1992-05-06',
    });

    await adapter.getScenesForPerformer({
      baseUrl: 'http://tpdb.local',
      apiKey: 'tok',
      performerId: 'perf-uuid-1',
      page: 1,
      perPage: 24,
      sort: 'DATE',
      direction: 'DESC',
    });

    expect(String(fetchMock.mock.calls[1]![0])).toBe(
      'http://tpdb.local/scenes?performer_id=777&page=1&per_page=24&sort=-date',
    );
  });

  it('throws NotFoundException on 404 scene detail responses', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 404,
      json: () => Promise.resolve({}),
    } as Response);

    await expect(
      adapter.getSceneById('missing-id', {
        baseUrl: 'http://tpdb.local',
        apiKey: 'tok',
      }),
    ).rejects.toThrow(NotFoundException);
  });

  it('maps getStudioById and searchStudios using numeric site id', async () => {
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            data: [{ id: 88, uuid: 'site-u-88', name: 'Site 88' }],
          }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            data: {
              id: 88,
              name: 'Site 88',
              logo: 'https://cdn.tpdb.net/site.png',
              url: 'https://site88.example',
              network: { id: 9, name: 'Network 9' },
            },
          }),
      } as Response);

    const options = await adapter.searchStudios('Site', {
      baseUrl: 'http://tpdb.local',
      apiKey: 'tok',
    });
    expect(options).toEqual([{ id: '88', name: 'Site 88', childStudios: [] }]);

    const details = await adapter.getStudioById('88', {
      baseUrl: 'http://tpdb.local',
      apiKey: 'tok',
    });
    expect(details).toMatchObject({
      id: '88',
      name: 'Site 88',
      imageUrl: 'https://cdn.tpdb.net/site.png',
      parentStudio: { id: '9', name: 'Network 9' },
      childStudios: [],
    });
  });

  it('counts only PHASH submissions (with users fallback) and ignores OSHASH', () => {
    expect(
      adapter.countPhashSubmissions([
        { type: 'PHASH', submissions: 7, users: [1, 2] },
        { type: 'OSHASH', submissions: 45, users: [1, 2, 3] },
        { type: 'phash', users: [10, 11, 12] },
        { type: 'PHASH', submissions: -2, users: [99] },
      ]),
    ).toBe(10);
    expect(adapter.countPhashSubmissions(undefined)).toBe(0);
  });

  it('clamps fetchScenesForTrending per_page to 25 and extracts filter metadata', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({
          data: [
            {
              id: 'scene-trend-1',
              title: 'Trending Candidate',
              description: 'Desc',
              date: '2026-12-01',
              duration: 1200,
              url: 'https://studio.example/t1',
              image: 'https://cdn.tpdb.net/thumb.jpg',
              site: {
                id: 515,
                name: 'Example Studio',
                logo: 'https://cdn.tpdb.net/logo.png',
                network: { id: 42, name: 'Parent Net' },
              },
              performers: [
                {
                  id: 'alias-1',
                  name: 'Alias',
                  parent: { id: 'canon-1', _id: 101, name: 'Canon Performer' },
                },
              ],
              tags: [{ id: 88, uuid: 'tag-uuid-88', name: 'Tag' }],
              hashes: [
                { type: 'PHASH', submissions: 11 },
                { type: 'OSHASH', submissions: 30 },
              ],
            },
          ],
        }),
    } as Response);

    const candidates = await adapter.fetchScenesForTrending(
      { baseUrl: 'http://tpdb.local', apiKey: 'tok' },
      {
        page: 2,
        perPage: 100,
        orderBy: 'recently_updated',
        date: '2026-09-07',
        dateOperation: '>=',
      },
    );

    expect(String(fetchMock.mock.calls[0]![0])).toBe(
      'http://tpdb.local/scenes?page=2&per_page=25&orderBy=recently_updated&date=2026-09-07&date_operation=%3E%3D',
    );
    expect(candidates).toEqual([
      {
        id: 'scene-trend-1',
        title: 'Trending Candidate',
        description: 'Desc',
        imageUrl: 'https://cdn.tpdb.net/thumb.jpg',
        studioId: '515',
        studioName: 'Example Studio',
        studioImageUrl: 'https://cdn.tpdb.net/logo.png',
        studioNetworkId: '42',
        releaseDate: '2026-12-01',
        duration: 1200,
        sourceUrls: ['https://studio.example/t1'],
        performerIds: ['canon-1'],
        performerNames: ['Canon Performer'],
        tagIds: ['88'],
        phashSubmissions: 11,
      },
    ]);
  });

  it('returns null from getSceneForTrending on 404 and rethrows server errors', async () => {
    fetchMock
      .mockResolvedValueOnce({
        ok: false,
        status: 404,
        json: () => Promise.resolve({}),
      } as Response)
      .mockResolvedValueOnce({
        ok: false,
        status: 502,
        json: () => Promise.resolve({}),
      } as Response);

    await expect(
      adapter.getSceneForTrending('missing-scene', {
        baseUrl: 'http://tpdb.local',
        apiKey: 'tok',
      }),
    ).resolves.toBeNull();

    await expect(
      adapter.getSceneForTrending('broken-scene', {
        baseUrl: 'http://tpdb.local',
        apiKey: 'tok',
      }),
    ).rejects.toThrow();
  });

  it('clamps per_page to 25 on scenes endpoints while leaving performers and sites unclamped', async () => {
    fetchMock.mockImplementation(async () => ({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ meta: { total: 0 }, data: [] }),
    }) as Response);

    await adapter.getScenesBySort({
      baseUrl: 'http://tpdb.local',
      apiKey: 'tok',
      page: 1,
      perPage: 48,
      sort: 'DATE',
      direction: 'DESC',
    });
    expect(String(fetchMock.mock.calls[0]![0])).toBe(
      'http://tpdb.local/scenes?page=1&per_page=25&sort=-date',
    );

    await adapter.getScenesBySort({
      baseUrl: 'http://tpdb.local',
      apiKey: 'tok',
      page: 1,
      perPage: 48,
      sort: 'DATE',
      direction: 'DESC',
      performerIds: ['101', '102'],
      performerMode: 'AND',
    });
    expect(String(fetchMock.mock.calls[1]![0])).toBe(
      'http://tpdb.local/scenes?page=1&per_page=25&sort=-date&performer_id=101',
    );
    expect(String(fetchMock.mock.calls[2]![0])).toBe(
      'http://tpdb.local/scenes?page=1&per_page=25&sort=-date&performer_id=102',
    );

    await adapter.getScenesForPerformer({
      baseUrl: 'http://tpdb.local',
      apiKey: 'tok',
      performerId: '101',
      page: 1,
      perPage: 48,
      sort: 'DATE',
      direction: 'DESC',
    });
    expect(String(fetchMock.mock.calls[3]![0])).toBe(
      'http://tpdb.local/scenes?performer_id=101&page=1&per_page=25&sort=-date',
    );

    await adapter.getPerformersFeed({
      baseUrl: 'http://tpdb.local',
      apiKey: 'tok',
      page: 1,
      perPage: 48,
    });
    expect(String(fetchMock.mock.calls[4]![0])).toBe(
      'http://tpdb.local/performers?page=1&per_page=48',
    );

    await adapter.getStudiosFeed({
      baseUrl: 'http://tpdb.local',
      apiKey: 'tok',
      page: 1,
      perPage: 48,
    });
    expect(String(fetchMock.mock.calls[5]![0])).toBe(
      'http://tpdb.local/sites?page=1&per_page=48',
    );
  });

  it('throws TpdbRateLimitError on 429 and parses Retry-After, HTTP-date, X-RateLimit-Reset, or null', async () => {
    const httpDate = new Date(Date.now() + 9_000).toUTCString();
    const epochReset = String(Math.floor(Date.now() / 1000) + 12);

    fetchMock
      .mockResolvedValueOnce({
        ok: false,
        status: 429,
        headers: new Headers({ 'Retry-After': '17' }),
        json: () => Promise.resolve({}),
      } as Response)
      .mockResolvedValueOnce({
        ok: false,
        status: 429,
        headers: new Headers({ 'Retry-After': httpDate }),
        json: () => Promise.resolve({}),
      } as Response)
      .mockResolvedValueOnce({
        ok: false,
        status: 429,
        headers: new Headers({ 'X-RateLimit-Reset': epochReset }),
        json: () => Promise.resolve({}),
      } as Response)
      .mockResolvedValueOnce({
        ok: false,
        status: 429,
        json: () => Promise.resolve({}),
      } as Response);

    const call = () =>
      adapter.getSceneForTrending('scene-1', {
        baseUrl: 'http://tpdb.local',
        apiKey: 'tok',
      });

    const err1 = await call().catch((e: unknown) => e);
    expect(err1).toBeInstanceOf(TpdbRateLimitError);
    expect(err1).toBeInstanceOf(BadGatewayException);
    expect((err1 as TpdbRateLimitError).retryAfterMs).toBe(17_000);

    const err2 = await call().catch((e: unknown) => e);
    expect(err2).toBeInstanceOf(TpdbRateLimitError);
    expect((err2 as TpdbRateLimitError).retryAfterMs).toBeGreaterThanOrEqual(
      6_000,
    );
    expect((err2 as TpdbRateLimitError).retryAfterMs).toBeLessThanOrEqual(
      11_000,
    );

    const err3 = await call().catch((e: unknown) => e);
    expect(err3).toBeInstanceOf(TpdbRateLimitError);
    expect((err3 as TpdbRateLimitError).retryAfterMs).toBeGreaterThanOrEqual(
      9_000,
    );
    expect((err3 as TpdbRateLimitError).retryAfterMs).toBeLessThanOrEqual(
      14_000,
    );

    const err4 = await call().catch((e: unknown) => e);
    expect(err4).toBeInstanceOf(TpdbRateLimitError);
    expect((err4 as TpdbRateLimitError).retryAfterMs).toBeNull();
  });

  it('keeps a valid exact 25-row TPDB page in native order', async () => {
    const rows = Array.from({ length: 25 }, (_, index) => ({
      id: `tpdb-${index + 1}`,
      title: `TPDB Scene ${index + 1}`,
    }));
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ meta: { total: 120 }, data: rows }),
    } as Response);

    const result = await adapter.getScenesBySort({
      baseUrl: 'http://tpdb.local',
      apiKey: 'tok',
      page: 1,
      perPage: 25,
      sort: 'DATE',
      direction: 'DESC',
    });

    expect(fetchMock.mock.calls[0][0]).toBe(
      'http://tpdb.local/scenes?page=1&per_page=25&sort=-date',
    );
    expect(result.total).toBe(120);
    expect(result.scenes.map((scene) => scene.id)).toEqual(
      rows.map((row) => row.id),
    );
    expect(result).not.toHaveProperty('totalKnown');
    expect(result).not.toHaveProperty('incomplete');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps the established shape for a valid empty TPDB page', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ meta: { total: 0 }, data: [] }),
    } as Response);

    const result = await adapter.getScenesBySort({
      baseUrl: 'http://tpdb.local',
      apiKey: 'tok',
      page: 1,
      perPage: 25,
      sort: 'DATE',
      direction: 'DESC',
    });

    expect(result).toEqual({ total: 0, scenes: [] });
    expect(result).not.toHaveProperty('totalKnown');
    expect(result).not.toHaveProperty('incomplete');
  });

  it('marks totalKnown false when TPDB meta.total is absent or invalid', async () => {
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ data: [{ id: 'tpdb-1', title: 'One' }] }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            meta: { total: '9' },
            data: [{ id: 'tpdb-2', title: 'Two' }],
          }),
      } as Response);

    const result = await adapter.getScenesBySort({
      baseUrl: 'http://tpdb.local',
      apiKey: 'tok',
      page: 1,
      perPage: 25,
      sort: 'DATE',
      direction: 'DESC',
    });
    expect(result).toEqual({
      total: 1,
      scenes: [expect.objectContaining({ id: 'tpdb-1' })],
      totalKnown: false,
    });
    expect(result).not.toHaveProperty('incomplete');

    const invalid = await adapter.getScenesBySort({
      baseUrl: 'http://tpdb.local',
      apiKey: 'tok',
      page: 1,
      perPage: 25,
      sort: 'DATE',
      direction: 'DESC',
    });
    expect(invalid.total).toBe(1);
    expect(invalid).toHaveProperty('totalKnown', false);
    expect(invalid.scenes.map((scene) => scene.id)).toEqual(['tpdb-2']);
  });

  it('flags missing or malformed TPDB scene collections instead of a successful empty feed', async () => {
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ meta: { total: 7 } }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ meta: { total: 7 }, data: null }),
      } as Response);

    const config = {
      baseUrl: 'http://tpdb.local',
      apiKey: 'tok',
      page: 1,
      perPage: 25,
      sort: 'DATE' as const,
      direction: 'DESC' as const,
    };

    const missing = await adapter.getScenesBySort(config);
    expect(missing).toEqual({ total: 7, scenes: [], incomplete: true });
    expect(missing).not.toHaveProperty('totalKnown');

    const nullData = await adapter.getScenesBySort(config);
    expect(nullData).toEqual({
      total: 7,
      scenes: [],
      incomplete: true,
    });
  });

  it('flags TPDB rows lost to invalid normalization and count contradictions', async () => {
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            meta: { total: 3 },
            data: [
              { id: 'tpdb-1', title: 'One' },
              { id: 'tpdb-2' },
              { title: 'Three' },
            ],
          }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            meta: { total: 1 },
            data: [
              { id: 'tpdb-4', title: 'Four' },
              { id: 'tpdb-5', title: 'Five' },
            ],
          }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ meta: { total: 5 }, data: [] }),
      } as Response);

    const config = {
      baseUrl: 'http://tpdb.local',
      apiKey: 'tok',
      page: 1,
      perPage: 25,
      sort: 'DATE' as const,
      direction: 'DESC' as const,
    };

    const partial = await adapter.getScenesBySort(config);
    expect(partial.total).toBe(3);
    expect(partial.scenes.map((scene) => scene.id)).toEqual(['tpdb-1']);
    expect(partial).toHaveProperty('incomplete', true);

    const contradicting = await adapter.getScenesBySort(config);
    expect(contradicting.total).toBe(1);
    expect(contradicting.scenes.map((scene) => scene.id)).toEqual([
      'tpdb-4',
      'tpdb-5',
    ]);
    expect(contradicting).toHaveProperty('incomplete', true);

    const emptyAgainstCount = await adapter.getScenesBySort(config);
    expect(emptyAgainstCount.total).toBe(5);
    expect(emptyAgainstCount).toHaveProperty('incomplete', true);
  });

  it('marks the thrown TPDB error timedOut when the request aborts on timeout', async () => {
    fetchMock.mockRejectedValueOnce(
      Object.assign(new Error('The operation was aborted'), {
        name: 'AbortError',
      }),
    );

    const error = await adapter
      .getScenesBySort({
        baseUrl: 'http://tpdb.local',
        apiKey: 'tok',
        page: 1,
        perPage: 25,
        sort: 'DATE',
        direction: 'DESC',
      })
      .catch((failure: unknown) => failure);

    expect(error).toBeInstanceOf(BadGatewayException);
    expect((error as { timedOut?: boolean }).timedOut).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('recovers from a TPDB 429 without extra requests', async () => {
    fetchMock
      .mockResolvedValueOnce({
        ok: false,
        status: 429,
        headers: new Headers({ 'Retry-After': '5' }),
        json: () => Promise.resolve({}),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            meta: { total: 1 },
            data: [{ id: 'tpdb-recovered', title: 'Recovered' }],
          }),
      } as Response);

    const config = {
      baseUrl: 'http://tpdb.local',
      apiKey: 'tok',
      page: 1,
      perPage: 25,
      sort: 'DATE' as const,
      direction: 'DESC' as const,
    };

    const limited = await adapter
      .getScenesBySort(config)
      .catch((error: unknown) => error);
    expect(limited).toBeInstanceOf(TpdbRateLimitError);
    expect((limited as TpdbRateLimitError).retryAfterMs).toBe(5_000);

    const recovered = await adapter.getScenesBySort(config);
    expect(recovered.total).toBe(1);
    expect(recovered.scenes.map((scene) => scene.id)).toEqual([
      'tpdb-recovered',
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('rejects TPDB rows whose pagination metadata contradicts the request', async () => {
    const rows = Array.from({ length: 24 }, (_, index) => ({
      id: `tpdb-page-${index + 1}`,
      title: `TPDB Page Scene ${index + 1}`,
    }));
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            meta: { total: 120, current_page: 3, per_page: 24 },
            data: rows,
          }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            meta: { total: 120, current_page: '2', per_page: 25 },
            data: rows,
          }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            meta: { total: 120, current_page: '2', per_page: '24' },
            data: rows,
          }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            meta: { total: 48, current_page: '1', per_page: '25' },
            data: rows,
          }),
      } as Response);

    const config = {
      baseUrl: 'http://tpdb.local',
      apiKey: 'tok',
      page: 2,
      perPage: 24,
      sort: 'DATE' as const,
      direction: 'DESC' as const,
    };

    const wrongPage = await adapter.getScenesBySort(config);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'http://tpdb.local/scenes?page=2&per_page=24&sort=-date',
    );
    expect(wrongPage.total).toBe(120);
    expect(wrongPage.scenes).toEqual([]);
    expect(wrongPage).toHaveProperty('incomplete', true);

    const wrongPerPage = await adapter.getScenesBySort(config);
    expect(wrongPerPage.scenes).toEqual([]);
    expect(wrongPerPage).toHaveProperty('incomplete', true);

    const matchingStrings = await adapter.getScenesBySort(config);
    expect(matchingStrings.scenes.map((scene) => scene.id)).toEqual(
      rows.map((row) => row.id),
    );
    expect(matchingStrings).not.toHaveProperty('incomplete');

    const clamped = await adapter.getScenesBySort({
      ...config,
      page: 1,
      perPage: 48,
    });
    expect(fetchMock.mock.calls[3]?.[0]).toBe(
      'http://tpdb.local/scenes?page=1&per_page=25&sort=-date',
    );
    expect(clamped.scenes).toHaveLength(24);
    expect(clamped).not.toHaveProperty('incomplete');
  });

  it('flags impossible TPDB offsets, terminal overlap and empty mid-pages', async () => {
    const makeRows = (rowCount: number) =>
      Array.from({ length: rowCount }, (_, index) => ({
        id: `tpdb-offset-${index + 1}`,
        title: `Offset Scene ${index + 1}`,
      }));
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({ meta: { total: 25 }, data: makeRows(10) }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ meta: { total: 30 }, data: makeRows(2) }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ meta: { total: 72 }, data: [] }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ meta: { total: 72 }, data: [] }),
      } as Response);

    const baseConfig = {
      baseUrl: 'http://tpdb.local',
      apiKey: 'tok',
      page: 2,
      perPage: 24,
      sort: 'DATE' as const,
      direction: 'DESC' as const,
    };

    const overlap = await adapter.getScenesBySort(baseConfig);
    expect(overlap.scenes).toHaveLength(10);
    expect(overlap).toHaveProperty('incomplete', true);

    const impossible = await adapter.getScenesBySort({
      ...baseConfig,
      page: 3,
    });
    expect(impossible.scenes).toHaveLength(2);
    expect(impossible).toHaveProperty('incomplete', true);

    const emptyMidPage = await adapter.getScenesBySort(baseConfig);
    expect(emptyMidPage.total).toBe(72);
    expect(emptyMidPage).toHaveProperty('incomplete', true);

    const genuineTerminal = await adapter.getScenesBySort({
      ...baseConfig,
      page: 4,
    });
    expect(genuineTerminal).toEqual({ total: 72, scenes: [] });
  });

  it('carries incomplete and unknown totals through TPDB multi-performer merges', async () => {
    const firstList = Array.from({ length: 25 }, (_, index) => ({
      id: `tpdb-multi-${index + 1}`,
      title: `Multi Scene ${index + 1}`,
    }));
    const secondList = Array.from({ length: 25 }, (_, index) => ({
      id: `tpdb-multi-${index + 16}`,
      title: `Multi Scene ${index + 16}`,
    }));
    const pagePayload = (data: Array<{ id: string; title: string }>) => ({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({
          meta: { total: 100, current_page: 1, per_page: 25 },
          data,
        }),
    });
    fetchMock
      .mockResolvedValueOnce(pagePayload(firstList) as Response)
      .mockResolvedValueOnce(pagePayload(secondList) as Response)
      .mockResolvedValueOnce(pagePayload(firstList) as Response)
      .mockResolvedValueOnce(pagePayload(secondList) as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            meta: { current_page: 1, per_page: 25 },
            data: [{ id: 'tpdb-unknown-1', title: 'Unknown 1' }],
          }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            meta: { current_page: 1, per_page: 25 },
            data: [{ id: 'tpdb-unknown-2', title: 'Unknown 2' }],
          }),
      } as Response);

    const config = {
      baseUrl: 'http://tpdb.local',
      apiKey: 'tok',
      page: 1,
      perPage: 25,
      sort: 'DATE' as const,
      direction: 'DESC' as const,
      performerIds: ['101', '102'],
    };

    const merged = await adapter.getScenesBySort(config);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'http://tpdb.local/scenes?page=1&per_page=25&sort=-date&performer_id=101',
    );
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      'http://tpdb.local/scenes?page=1&per_page=25&sort=-date&performer_id=102',
    );
    expect(merged.total).toBe(40);
    expect(merged.scenes).toHaveLength(25);
    expect(merged).toHaveProperty('incomplete', true);
    expect(merged).toHaveProperty('totalKnown', false);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const intersected = await adapter.getScenesBySort({
      ...config,
      performerMode: 'AND' as const,
    });
    expect(intersected.total).toBe(10);
    expect(intersected.scenes).toHaveLength(10);
    expect(intersected).toHaveProperty('incomplete', true);
    expect(intersected).toHaveProperty('totalKnown', false);
    expect(fetchMock).toHaveBeenCalledTimes(4);

    const unknownTotal = await adapter.getScenesBySort(config);
    expect(unknownTotal.total).toBe(2);
    expect(unknownTotal).toHaveProperty('totalKnown', false);
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });

  it('preserves a TPDB Retry-After beyond two minutes and recovers', async () => {
    const httpDate = new Date(Date.now() + 300_000).toUTCString();
    fetchMock
      .mockResolvedValueOnce({
        ok: false,
        status: 429,
        headers: new Headers({ 'Retry-After': '300' }),
        json: () => Promise.resolve({}),
      } as Response)
      .mockResolvedValueOnce({
        ok: false,
        status: 429,
        headers: new Headers({ 'Retry-After': httpDate }),
        json: () => Promise.resolve({}),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            meta: { total: 1 },
            data: [{ id: 'tpdb-long-wait', title: 'Long Wait' }],
          }),
      } as Response);

    const config = {
      baseUrl: 'http://tpdb.local',
      apiKey: 'tok',
      page: 1,
      perPage: 25,
      sort: 'DATE' as const,
      direction: 'DESC' as const,
    };

    const seconds = await adapter
      .getScenesBySort(config)
      .catch((error: unknown) => error);
    expect(seconds).toBeInstanceOf(TpdbRateLimitError);
    expect((seconds as TpdbRateLimitError).retryAfterMs).toBe(300_000);

    const dated = await adapter
      .getScenesBySort(config)
      .catch((error: unknown) => error);
    expect(dated).toBeInstanceOf(TpdbRateLimitError);
    const dateDelay = (dated as TpdbRateLimitError).retryAfterMs;
    expect(dateDelay).toBeGreaterThanOrEqual(295_000);
    expect(dateDelay).toBeLessThanOrEqual(305_000);

    const recovered = await adapter.getScenesBySort(config);
    expect(recovered.scenes.map((scene) => scene.id)).toEqual([
      'tpdb-long-wait',
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('treats an unsafe TPDB total as unknown', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({
          meta: { total: 9_007_199_254_740_992 },
          data: [{ id: 'tpdb-unsafe', title: 'Unsafe Total' }],
        }),
    } as Response);

    const result = await adapter.getScenesBySort({
      baseUrl: 'http://tpdb.local',
      apiKey: 'tok',
      page: 1,
      perPage: 25,
      sort: 'DATE',
      direction: 'DESC',
    });

    expect(result.total).toBe(1);
    expect(result).toHaveProperty('totalKnown', false);
    expect(result.scenes.map((scene) => scene.id)).toEqual(['tpdb-unsafe']);
  });

  it('flags an absent TPDB performer count and scene count honestly', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({
          data: [{ id: 'perf-1', name: 'Unknown Count' }],
        }),
    } as Response);

    const result = await adapter.getPerformersFeed({
      baseUrl: 'http://tpdb.local',
      apiKey: 'tok',
      page: 1,
      perPage: 24,
    });

    expect(result.total).toBe(1);
    expect(result).toHaveProperty('totalKind', 'UNKNOWN');
    expect(result.performers[0]).toMatchObject({
      id: 'perf-1',
      sceneCount: 0,
      sceneCountKnown: false,
    });
  });

  it('orders TPDB /sites by advertised NAME on a bounded pool before slicing', async () => {
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            data: [
              { id: 2, name: 'Zulu Site' },
              { id: 1, name: 'Alpha Site' },
            ],
            meta: { total: 2, current_page: 1, per_page: 25 },
          }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            data: [
              { id: 2, name: 'Zulu Site' },
              { id: 1, name: 'Alpha Site' },
            ],
            meta: { total: 2, current_page: 1, per_page: 25 },
          }),
      } as Response);

    const ascending = await adapter.getStudiosFeed({
      baseUrl: 'http://tpdb.local',
      apiKey: 'tok',
      page: 1,
      perPage: 2,
      sort: 'NAME',
      direction: 'ASC',
    });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'http://tpdb.local/sites?page=1&per_page=25',
    );
    expect(ascending.studios.map((studio) => studio.id)).toEqual(['1', '2']);
    expect(ascending.total).toBe(2);
    expect(ascending).not.toHaveProperty('limited');

    const descending = await adapter.getStudiosFeed({
      baseUrl: 'http://tpdb.local',
      apiKey: 'tok',
      page: 1,
      perPage: 2,
      sort: 'NAME',
      direction: 'DESC',
    });
    expect(descending.studios.map((studio) => studio.id)).toEqual(['2', '1']);
  });

  it('returns honest partial flags when the TPDB /sites NAME pool is capped', async () => {
    const sites = Array.from({ length: 100 }, (_, index) => ({
      id: index + 1,
      name: `Site ${String(index + 1).padStart(3, '0')}`,
    }));
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            data: sites,
            meta: { total: 250, current_page: 1, per_page: 100 },
          }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            data: sites.map((site) => ({
              ...site,
              id: site.id + 100,
              name: site.name.replace('Site', 'Later'),
            })),
            meta: { total: 250, current_page: 2, per_page: 100 },
          }),
      } as Response);

    const result = await adapter.getStudiosFeed({
      baseUrl: 'http://tpdb.local',
      apiKey: 'tok',
      page: 1,
      perPage: 24,
      sort: 'NAME',
      direction: 'ASC',
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.total).toBe(250);
    expect(result.limited).toBe(true);
    expect(result.totalKind).toBe('ESTIMATED');
    expect(result.studios).toHaveLength(24);
    expect(result.studios[0].name).toBe('Later 001');
  });

  it('stops sorted TPDB /sites paging when a page repeats known ids', async () => {
    const sites = Array.from({ length: 25 }, (_, index) => ({
      id: index + 1,
      name: `Site ${String(index + 1).padStart(2, '0')}`,
    }));
    const transport = createFakeTransport(
      [
        {
          method: 'GET',
          path: '/sites',
          handler: (request) => {
            const page = Number(request.url.searchParams.get('page'));
            return jsonResponse({
              data: sites,
              meta: { total: 300, current_page: page, per_page: 25 },
            });
          },
        },
      ],
      { origin: 'http://tpdb.fixture' },
    );
    const originalFetch = global.fetch;
    global.fetch = transport.fetch;
    try {
      const result = await adapter.getStudiosFeed({
        baseUrl: 'http://tpdb.fixture',
        apiKey: 'tok',
        page: 1,
        perPage: 24,
        sort: 'NAME',
        direction: 'ASC',
      });

      expect(transport.requests).toHaveLength(2);
      expect(result.total).toBe(300);
      expect(result.totalKind).toBe('ESTIMATED');
      expect(result.limited).toBe(true);
      expect(result.studios).toHaveLength(24);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('rejects rows from an unrequested TPDB /sites page', async () => {
    const sites = Array.from({ length: 25 }, (_, index) => ({
      id: index + 1,
      name: `Site ${String(index + 1).padStart(2, '0')}`,
    }));
    const transport = createFakeTransport(
      [
        {
          method: 'GET',
          path: '/sites',
          handler: () =>
            jsonResponse({
              data: sites,
              meta: { total: 300, current_page: 1, per_page: 25 },
            }),
        },
      ],
      { origin: 'http://tpdb.fixture' },
    );
    const originalFetch = global.fetch;
    global.fetch = transport.fetch;
    try {
      const result = await adapter.getStudiosFeed({
        baseUrl: 'http://tpdb.fixture',
        apiKey: 'tok',
        page: 1,
        perPage: 24,
        sort: 'NAME',
        direction: 'ASC',
      });

      expect(transport.requests).toHaveLength(2);
      expect(result.total).toBe(300);
      expect(result.totalKind).toBe('ESTIMATED');
      expect(result.limited).toBe(true);
      expect(result.studios).toHaveLength(24);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('marks a missing TPDB /sites total as unknown instead of exact zero', async () => {
    const sites = Array.from({ length: 25 }, (_, index) => ({
      id: index + 1,
      name: `Site ${String(index + 1).padStart(2, '0')}`,
    }));
    const transport = createFakeTransport(
      [
        {
          method: 'GET',
          path: '/sites',
          handler: (request) => {
            const page = Number(request.url.searchParams.get('page'));
            return jsonResponse({
              data: page === 1 ? sites : [],
              meta: { current_page: page, per_page: 25 },
            });
          },
        },
      ],
      { origin: 'http://tpdb.fixture' },
    );
    const originalFetch = global.fetch;
    global.fetch = transport.fetch;
    try {
      const result = await adapter.getStudiosFeed({
        baseUrl: 'http://tpdb.fixture',
        apiKey: 'tok',
        page: 1,
        perPage: 24,
        sort: 'NAME',
        direction: 'ASC',
      });

      expect(transport.requests).toHaveLength(2);
      expect(result.total).toBe(25);
      expect(result.totalKind).toBe('UNKNOWN');
      expect(result).not.toHaveProperty('limited');
      expect(result.studios).toHaveLength(24);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('treats a short TPDB /sites page with a larger total as limited', async () => {
    const sites = Array.from({ length: 10 }, (_, index) => ({
      id: index + 1,
      name: `Site ${String(index + 1).padStart(2, '0')}`,
    }));
    const transport = createFakeTransport(
      [
        {
          method: 'GET',
          path: '/sites',
          handler: () =>
            jsonResponse({
              data: sites,
              meta: { total: 300, current_page: 1, per_page: 25 },
            }),
        },
      ],
      { origin: 'http://tpdb.fixture' },
    );
    const originalFetch = global.fetch;
    global.fetch = transport.fetch;
    try {
      const result = await adapter.getStudiosFeed({
        baseUrl: 'http://tpdb.fixture',
        apiKey: 'tok',
        page: 1,
        perPage: 24,
        sort: 'NAME',
        direction: 'ASC',
      });

      expect(transport.requests).toHaveLength(1);
      expect(result.total).toBe(300);
      expect(result.totalKind).toBe('ESTIMATED');
      expect(result.limited).toBe(true);
      expect(result.studios).toHaveLength(10);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('flags contradictory TPDB /sites totals instead of trusting either', async () => {
    const firstPage = Array.from({ length: 25 }, (_, index) => ({
      id: index + 1,
      name: `Site ${String(index + 1).padStart(2, '0')}`,
    }));
    const secondPage = Array.from({ length: 10 }, (_, index) => ({
      id: index + 101,
      name: `Later ${String(index + 1).padStart(2, '0')}`,
    }));
    const transport = createFakeTransport(
      [
        {
          method: 'GET',
          path: '/sites',
          handler: (request) => {
            const page = Number(request.url.searchParams.get('page'));
            return jsonResponse({
              data: page === 1 ? firstPage : secondPage,
              meta: {
                total: page === 1 ? 300 : 250,
                current_page: page,
                per_page: 25,
              },
            });
          },
        },
      ],
      { origin: 'http://tpdb.fixture' },
    );
    const originalFetch = global.fetch;
    global.fetch = transport.fetch;
    try {
      const result = await adapter.getStudiosFeed({
        baseUrl: 'http://tpdb.fixture',
        apiKey: 'tok',
        page: 1,
        perPage: 24,
        sort: 'NAME',
        direction: 'ASC',
      });

      expect(transport.requests).toHaveLength(2);
      expect(result.total).toBe(35);
      expect(result.totalKind).toBe('UNKNOWN');
      expect(result.limited).toBe(true);
      expect(result.studios).toHaveLength(24);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('keeps a genuine zero TPDB /sites total exact', async () => {
    const transport = createFakeTransport(
      [
        {
          method: 'GET',
          path: '/sites',
          handler: () =>
            jsonResponse({
              data: [],
              meta: { total: 0, current_page: 1, per_page: 25 },
            }),
        },
      ],
      { origin: 'http://tpdb.fixture' },
    );
    const originalFetch = global.fetch;
    global.fetch = transport.fetch;
    try {
      const result = await adapter.getStudiosFeed({
        baseUrl: 'http://tpdb.fixture',
        apiKey: 'tok',
        page: 1,
        perPage: 24,
        sort: 'NAME',
        direction: 'ASC',
      });

      expect(transport.requests).toHaveLength(1);
      expect(result.total).toBe(0);
      expect(result).not.toHaveProperty('totalKind');
      expect(result).not.toHaveProperty('limited');
      expect(result.studios).toEqual([]);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('preserves TPDB created_at and updated_at so merged helper sorts use real timestamps', async () => {
    const byPerformer: Record<string, unknown[]> = {
      '101': [
        {
          id: 'scene-101-a',
          title: 'Created First',
          created_at: '2026-01-01T00:00:00.000Z',
          updated_at: '2026-02-04T00:00:00.000Z',
        },
        {
          id: 'scene-101-b',
          title: 'Created Last',
          created_at: '2026-01-05T00:00:00.000Z',
          updated_at: '2026-02-01T00:00:00.000Z',
        },
      ],
      '102': [
        {
          id: 'scene-102-a',
          title: 'Created Second',
          created_at: '2026-01-02T00:00:00.000Z',
          updated_at: '2026-02-03T00:00:00.000Z',
        },
        {
          id: 'scene-102-b',
          title: 'Created Third',
          created_at: '2026-01-04T00:00:00.000Z',
          updated_at: '2026-02-02T00:00:00.000Z',
        },
      ],
    };
    const transport = createFakeTransport(
      [
        {
          method: 'GET',
          path: '/scenes',
          handler: (request) => {
            const performerId = request.url.searchParams.get('performer_id');
            const data = byPerformer[performerId ?? ''] ?? [];
            return jsonResponse({
              data,
              meta: { total: data.length, current_page: 1, per_page: 25 },
            });
          },
        },
      ],
      { origin: 'http://tpdb.fixture' },
    );
    const originalFetch = global.fetch;
    global.fetch = transport.fetch;
    try {
      const realAdapter = new TpdbAdapter();
      const config = {
        baseUrl: 'http://tpdb.fixture',
        page: 1,
        perPage: 10,
        performerIds: ['101', '102'],
      };

      const createdAsc = await getTpdbFilteredScenes(realAdapter, {
        ...config,
        sort: 'CREATED_AT',
        direction: 'ASC',
      });
      expect(createdAsc.scenes.map((scene) => scene.id)).toEqual([
        'scene-101-a',
        'scene-102-a',
        'scene-102-b',
        'scene-101-b',
      ]);
      expect(createdAsc).not.toHaveProperty('incomplete');

      const updatedDesc = await getTpdbFilteredScenes(realAdapter, {
        ...config,
        sort: 'UPDATED_AT',
        direction: 'DESC',
      });
      expect(updatedDesc.scenes.map((scene) => scene.id)).toEqual([
        'scene-101-a',
        'scene-102-a',
        'scene-102-b',
        'scene-101-b',
      ]);
      expect(updatedDesc.total).toBe(4);
      expect(transport.requests).toHaveLength(4);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('rejects a merged CREATED_AT/UPDATED_AT sort honestly when timestamps are absent', async () => {
    const transport = createFakeTransport(
      [
        {
          method: 'GET',
          path: '/scenes',
          handler: (request) => {
            const performerId = request.url.searchParams.get('performer_id');
            return jsonResponse({
              data: [
                {
                  id: `scene-${performerId}`,
                  title: `Scene ${performerId}`,
                  // Deliberately no created_at/updated_at.
                },
              ],
              meta: { total: 1, current_page: 1, per_page: 25 },
            });
          },
        },
      ],
      { origin: 'http://tpdb.fixture' },
    );
    const originalFetch = global.fetch;
    global.fetch = transport.fetch;
    try {
      const realAdapter = new TpdbAdapter();
      const config = {
        baseUrl: 'http://tpdb.fixture',
        page: 1,
        perPage: 10,
        performerIds: ['101', '102'],
        direction: 'ASC' as const,
      };
      await expect(
        getTpdbFilteredScenes(realAdapter, {
          ...config,
          sort: 'CREATED_AT',
        }),
      ).rejects.toThrow(/createdAt/);
      await expect(
        getTpdbFilteredScenes(realAdapter, {
          ...config,
          sort: 'UPDATED_AT',
        }),
      ).rejects.toThrow(/updatedAt/);
      // No fallback order and no partial page are returned on failure.
      expect(transport.requests).toHaveLength(4);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('rejects more than four unique performers before any TPDB request', async () => {
    await expect(
      adapter.getScenesBySort({
        baseUrl: 'http://tpdb.local',
        page: 1,
        perPage: 25,
        sort: 'DATE',
        direction: 'DESC',
        // Repeats normalize away first: five unique IDs still exceed the cap.
        performerIds: ['1', '1', '2', '2', '3', '3', '4', '4', '5'],
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('deduplicates repeated performer filters without reordering', async () => {
    const transport = createFakeTransport(
      [
        {
          method: 'GET',
          path: '/scenes',
          handler: (request) => {
            const performerId = request.url.searchParams.get('performer_id');
            return jsonResponse({
              data: [{ id: `scene-${performerId}`, title: performerId }],
              meta: { total: 1, current_page: 1, per_page: 25 },
            });
          },
        },
      ],
      { origin: 'http://tpdb.fixture' },
    );
    const originalFetch = global.fetch;
    global.fetch = transport.fetch;
    try {
      const result = await new TpdbAdapter().getScenesBySort({
        baseUrl: 'http://tpdb.fixture',
        page: 1,
        perPage: 25,
        sort: 'DATE',
        direction: 'DESC',
        performerIds: [' 102 ', '101', '102', '  ', '101'],
      });

      // Two unique numeric identities need no lookup and one page each.
      expect(transport.requests).toHaveLength(2);
      expect(
        transport.requests.map((request) =>
          request.url.searchParams.get('performer_id'),
        ),
      ).toEqual(['102', '101']);
      expect(result.scenes.map((scene) => scene.id)).toEqual([
        'scene-102',
        'scene-101',
      ]);
      expect(result.total).toBe(2);
      expect(result).not.toHaveProperty('incomplete');
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('bounds cold UUID fan-out to three calls and keeps the numeric order', async () => {
    const performers: Array<[string, number]> = [
      ['performer-1', 901],
      ['performer-2', 902],
      ['performer-3', 903],
      ['performer-4', 904],
    ];
    let active = 0;
    let maxActive = 0;
    const observe = async (): Promise<void> => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await Promise.resolve();
      active -= 1;
    };
    const transport = createFakeTransport(
      [
        ...performers.map(([uuid, numeric]) => ({
          method: 'GET',
          path: `/performers/${uuid}`,
          handler: async () => {
            await observe();
            return jsonResponse({
              data: { id: uuid, _id: numeric, name: `Performer ${numeric}` },
            });
          },
        })),
        {
          method: 'GET',
          path: '/scenes',
          handler: async (request) => {
            await observe();
            const performerId = request.url.searchParams.get('performer_id');
            return jsonResponse({
              data: [
                {
                  id: `scene-${performerId}`,
                  title: `Scene ${performerId}`,
                },
              ],
              meta: { total: 1, current_page: 1, per_page: 25 },
            });
          },
        },
      ],
      { origin: 'http://tpdb.fixture' },
    );
    const originalFetch = global.fetch;
    global.fetch = transport.fetch;
    try {
      const result = await new TpdbAdapter().getScenesBySort({
        baseUrl: 'http://tpdb.fixture',
        page: 1,
        perPage: 25,
        sort: 'DATE',
        direction: 'DESC',
        performerIds: performers.map(([uuid]) => uuid),
      });

      expect(maxActive).toBeLessThanOrEqual(3);
      expect(maxActive).toBe(3);
      expect(
        transport.requests
          .filter((request) => request.url.pathname.startsWith('/performers/'))
          .map((request) => request.url.pathname),
      ).toEqual(performers.map(([uuid]) => `/performers/${uuid}`));
      expect(
        transport.requests
          .filter((request) => request.url.pathname === '/scenes')
          .map((request) => request.url.searchParams.get('performer_id')),
      ).toEqual(['901', '902', '903', '904']);
      // Four resolutions plus four pages: the exact cold-UUID HTTP bound.
      expect(transport.requests).toHaveLength(8);
      expect(result.scenes.map((scene) => scene.id)).toEqual([
        'scene-901',
        'scene-902',
        'scene-903',
        'scene-904',
      ]);
      expect(result).not.toHaveProperty('incomplete');
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('resolves a cold UUID once, then reuses the cache and sends numeric ids directly', async () => {
    const transport = createFakeTransport(
      [
        {
          method: 'GET',
          path: '/performers/performer-7',
          handler: () =>
            jsonResponse({
              data: { id: 'performer-7', _id: 907, name: 'Performer 907' },
            }),
        },
        {
          method: 'GET',
          path: '/scenes',
          handler: (request) => {
            const performerId = request.url.searchParams.get('performer_id');
            return jsonResponse({
              data: [{ id: `scene-${performerId}`, title: performerId }],
              meta: { total: 1, current_page: 1, per_page: 25 },
            });
          },
        },
      ],
      { origin: 'http://tpdb.fixture' },
    );
    const originalFetch = global.fetch;
    global.fetch = transport.fetch;
    try {
      const realAdapter = new TpdbAdapter();
      const config = {
        baseUrl: 'http://tpdb.fixture',
        page: 1,
        perPage: 25,
        sort: 'DATE' as const,
        direction: 'DESC' as const,
        performerIds: ['101', 'performer-7'],
      };

      const first = await realAdapter.getScenesBySort(config);
      // Numeric 101 is sent directly; the cold UUID needs one lookup.
      expect(transport.requests).toHaveLength(3);
      expect(
        transport.requests.filter((request) =>
          request.url.pathname.startsWith('/performers/'),
        ),
      ).toHaveLength(1);
      expect(first.scenes.map((scene) => scene.id)).toEqual([
        'scene-101',
        'scene-907',
      ]);

      await realAdapter.getScenesBySort(config);
      // The cached numeric id removes the lookup: two pages only.
      expect(transport.requests).toHaveLength(5);
      expect(
        transport.requests.filter((request) =>
          request.url.pathname.startsWith('/performers/'),
        ),
      ).toHaveLength(1);
      expect(
        transport.requests
          .slice(3)
          .map((request) => request.url.searchParams.get('performer_id')),
      ).toEqual(['101', '907']);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('keeps an AND intersection after deduplicating repeated performers', async () => {
    const transport = createFakeTransport(
      [
        {
          method: 'GET',
          path: '/scenes',
          handler: (request) => {
            const performerId = request.url.searchParams.get('performer_id');
            const data =
              performerId === '101'
                ? [
                    { id: 'scene-a', title: 'A' },
                    { id: 'scene-b', title: 'B' },
                  ]
                : [{ id: 'scene-b', title: 'B' }];
            return jsonResponse({
              data,
              meta: { total: data.length, current_page: 1, per_page: 25 },
            });
          },
        },
      ],
      { origin: 'http://tpdb.fixture' },
    );
    const originalFetch = global.fetch;
    global.fetch = transport.fetch;
    try {
      const result = await new TpdbAdapter().getScenesBySort({
        baseUrl: 'http://tpdb.fixture',
        page: 1,
        perPage: 25,
        sort: 'DATE',
        direction: 'DESC',
        performerIds: ['101', '101', '102'],
        performerMode: 'AND',
      });

      expect(transport.requests).toHaveLength(2);
      expect(result.total).toBe(1);
      expect(result.scenes.map((scene) => scene.id)).toEqual(['scene-b']);
      expect(result).not.toHaveProperty('incomplete');
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('stops resolution fan-out after the first failure and leaves no late request', async () => {
    const requested: string[] = [];
    let active = 0;
    let maxActive = 0;
    const observe = async (): Promise<void> => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await Promise.resolve();
      active -= 1;
    };
    const transport = createFakeTransport(
      ['performer-1', 'performer-2', 'performer-3', 'performer-4'].map(
        (uuid) => ({
          method: 'GET',
          path: `/performers/${uuid}`,
          handler: async () => {
            requested.push(uuid);
            await observe();
            if (uuid === 'performer-2') {
              return jsonResponse({}, { status: 404 });
            }
            return jsonResponse({
              data: {
                id: uuid,
                _id: Number(uuid.slice('performer-'.length)) + 900,
                name: uuid,
              },
            });
          },
        }),
      ),
      { origin: 'http://tpdb.fixture' },
    );
    const originalFetch = global.fetch;
    global.fetch = transport.fetch;
    try {
      await expect(
        new TpdbAdapter().getScenesBySort({
          baseUrl: 'http://tpdb.fixture',
          page: 1,
          perPage: 25,
          sort: 'DATE',
          direction: 'DESC',
          performerIds: [
            'performer-1',
            'performer-2',
            'performer-3',
            'performer-4',
          ],
        }),
      ).rejects.toBeInstanceOf(NotFoundException);

      // The fourth lookup never starts and no page is fetched.
      expect(requested).toEqual(['performer-1', 'performer-2', 'performer-3']);
      expect(maxActive).toBe(3);
      expect(transport.requests).toHaveLength(3);
      await new Promise((resolve) => setImmediate(resolve));
      expect(transport.requests).toHaveLength(3);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('propagates a fan-out rate limit without partial results and recovers on retry', async () => {
    let rateLimited = true;
    const sceneRequests: string[] = [];
    const transport = createFakeTransport(
      [
        {
          method: 'GET',
          path: '/scenes',
          handler: (request) => {
            const performerId =
              request.url.searchParams.get('performer_id') ?? '';
            sceneRequests.push(performerId);
            if (rateLimited && performerId === '102') {
              return jsonResponse(
                {},
                { status: 429, headers: { 'Retry-After': '7' } },
              );
            }
            return jsonResponse({
              data: [{ id: `scene-${performerId}`, title: performerId }],
              meta: { total: 1, current_page: 1, per_page: 25 },
            });
          },
        },
      ],
      { origin: 'http://tpdb.fixture' },
    );
    const originalFetch = global.fetch;
    global.fetch = transport.fetch;
    try {
      const realAdapter = new TpdbAdapter();
      const config = {
        baseUrl: 'http://tpdb.fixture',
        page: 1,
        perPage: 25,
        sort: 'DATE' as const,
        direction: 'DESC' as const,
        performerIds: ['101', '102', '103', '104'],
      };

      await expect(realAdapter.getScenesBySort(config)).rejects.toMatchObject({
        name: 'TpdbRateLimitError',
        retryAfterMs: 7000,
      });
      // The failing batch settles; the fourth performer is never requested.
      expect(sceneRequests).toEqual(['101', '102', '103']);
      await new Promise((resolve) => setImmediate(resolve));
      expect(sceneRequests).toHaveLength(3);

      rateLimited = false;
      const retried = await realAdapter.getScenesBySort(config);
      expect(sceneRequests).toHaveLength(7);
      expect(retried.total).toBe(4);
      expect(retried).not.toHaveProperty('incomplete');
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('caps a large favorite performer list at the shared budget and counts real HTTP calls', async () => {
    const favorites = Array.from(
      { length: 30 },
      (_, index) => `fav-${index + 1}`,
    );
    const numericByFavorite = new Map(
      favorites.map((uuid, index) => [uuid, 1001 + index]),
    );
    let active = 0;
    let maxActive = 0;
    const observe = async (): Promise<void> => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await Promise.resolve();
      active -= 1;
    };
    const transport = createFakeTransport(
      [
        ...favorites.map((uuid) => ({
          method: 'GET',
          path: `/performers/${uuid}`,
          handler: async () => {
            await observe();
            return jsonResponse({
              data: {
                id: uuid,
                _id: numericByFavorite.get(uuid),
                name: uuid,
              },
            });
          },
        })),
        {
          method: 'GET',
          path: '/scenes',
          handler: async (request) => {
            await observe();
            const performerId = request.url.searchParams.get('performer_id');
            return jsonResponse({
              data: [
                {
                  id: `scene-${performerId}`,
                  title: `Scene ${performerId}`,
                },
              ],
              meta: { total: 1, current_page: 1, per_page: 25 },
            });
          },
        },
      ],
      { origin: 'http://tpdb.fixture' },
    );
    const originalFetch = global.fetch;
    global.fetch = transport.fetch;
    try {
      const realAdapter = new TpdbAdapter();
      const config = {
        baseUrl: 'http://tpdb.fixture',
        page: 1,
        perPage: 24,
        sort: 'DATE' as const,
        direction: 'DESC' as const,
        favorites: 'PERFORMER' as const,
      };

      const result = await getTpdbFilteredScenes(
        realAdapter,
        config,
        { performerIds: favorites, studioIds: [] },
        { maxFetches: 16 },
      );

      const performerRequests = transport.requests.filter((request) =>
        request.url.pathname.startsWith('/performers/'),
      );
      const sceneRequests = transport.requests.filter(
        (request) => request.url.pathname === '/scenes',
      );
      // 16 logical page fetches; every started stream is cold, so each adds
      // exactly one numeric-id lookup: 32 HTTP requests and never more.
      expect(sceneRequests).toHaveLength(16);
      expect(performerRequests).toHaveLength(16);
      expect(transport.requests).toHaveLength(32);
      expect(maxActive).toBeLessThanOrEqual(3);
      expect(result.total).toBe(16);
      expect(result.incomplete).toBe(true);
      expect(result.totalKnown).toBe(false);

      await getTpdbFilteredScenes(
        realAdapter,
        config,
        { performerIds: favorites, studioIds: [] },
        { maxFetches: 16 },
      );
      // Resolutions are cached: the retry costs one page request per fetch.
      expect(transport.requests).toHaveLength(48);
      expect(
        transport.requests.filter((request) =>
          request.url.pathname.startsWith('/performers/'),
        ),
      ).toHaveLength(16);
      expect(
        transport.requests.filter(
          (request) => request.url.pathname === '/scenes',
        ),
      ).toHaveLength(32);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('sends numeric favorite performers straight to the page endpoint', async () => {
    const favorites = Array.from({ length: 30 }, (_, index) =>
      String(2001 + index),
    );
    const transport = createFakeTransport(
      [
        {
          method: 'GET',
          path: '/scenes',
          handler: (request) => {
            const performerId = request.url.searchParams.get('performer_id');
            return jsonResponse({
              data: [{ id: `scene-${performerId}`, title: performerId }],
              meta: { total: 1, current_page: 1, per_page: 25 },
            });
          },
        },
      ],
      { origin: 'http://tpdb.fixture' },
    );
    const originalFetch = global.fetch;
    global.fetch = transport.fetch;
    try {
      const result = await getTpdbFilteredScenes(
        new TpdbAdapter(),
        {
          baseUrl: 'http://tpdb.fixture',
          page: 1,
          perPage: 24,
          sort: 'DATE',
          direction: 'DESC',
          favorites: 'PERFORMER',
        },
        { performerIds: favorites, studioIds: [] },
        { maxFetches: 16 },
      );

      // Numeric identities never resolve: 16 fetches are exactly 16 HTTP calls.
      expect(transport.requests).toHaveLength(16);
      expect(
        transport.requests.every(
          (request) => request.url.pathname === '/scenes',
        ),
      ).toBe(true);
      expect(result.total).toBe(16);
      expect(result.incomplete).toBe(true);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('deduplicates favorite identities before any provider traffic', async () => {
    const transport = createFakeTransport(
      [
        {
          method: 'GET',
          path: '/performers/fav-a',
          handler: () =>
            jsonResponse({ data: { id: 'fav-a', _id: 3001, name: 'Fav A' } }),
        },
        {
          method: 'GET',
          path: '/performers/fav-b',
          handler: () =>
            jsonResponse({ data: { id: 'fav-b', _id: 3002, name: 'Fav B' } }),
        },
        {
          method: 'GET',
          path: '/scenes',
          handler: (request) => {
            const performerId = request.url.searchParams.get('performer_id');
            return jsonResponse({
              data: [{ id: `scene-${performerId}`, title: performerId }],
              meta: { total: 1, current_page: 1, per_page: 25 },
            });
          },
        },
      ],
      { origin: 'http://tpdb.fixture' },
    );
    const originalFetch = global.fetch;
    global.fetch = transport.fetch;
    try {
      const result = await getTpdbFilteredScenes(
        new TpdbAdapter(),
        {
          baseUrl: 'http://tpdb.fixture',
          page: 1,
          perPage: 24,
          sort: 'DATE',
          direction: 'DESC',
          favorites: 'PERFORMER',
        },
        { performerIds: ['fav-a', ' fav-a ', 'fav-b'], studioIds: [] },
      );

      expect(transport.requests).toHaveLength(4);
      expect(result.total).toBe(2);
      expect(result.incomplete).toBeUndefined();
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('propagates a favorite fan-out failure with no late request and recovers', async () => {
    const favorites = ['fav-1', 'fav-2', 'fav-3'];
    let rateLimited = true;
    const transport = createFakeTransport(
      [
        ...favorites.map((uuid) => ({
          method: 'GET',
          path: `/performers/${uuid}`,
          handler: () =>
            jsonResponse({
              data: {
                id: uuid,
                _id: Number(uuid.slice('fav-'.length)) + 4000,
                name: uuid,
              },
            }),
        })),
        {
          method: 'GET',
          path: '/scenes',
          handler: (request) => {
            const performerId = request.url.searchParams.get('performer_id');
            if (rateLimited && performerId === '4002') {
              return jsonResponse(
                {},
                { status: 429, headers: { 'Retry-After': '5' } },
              );
            }
            return jsonResponse({
              data: [{ id: `scene-${performerId}`, title: performerId }],
              meta: { total: 1, current_page: 1, per_page: 25 },
            });
          },
        },
      ],
      { origin: 'http://tpdb.fixture' },
    );
    const originalFetch = global.fetch;
    global.fetch = transport.fetch;
    try {
      const realAdapter = new TpdbAdapter();
      const config = {
        baseUrl: 'http://tpdb.fixture',
        page: 1,
        perPage: 24,
        sort: 'DATE' as const,
        direction: 'DESC' as const,
        favorites: 'PERFORMER' as const,
      };
      const favoritesInput = { performerIds: favorites, studioIds: [] };

      await expect(
        getTpdbFilteredScenes(realAdapter, config, favoritesInput),
      ).rejects.toMatchObject({
        name: 'TpdbRateLimitError',
        retryAfterMs: 5000,
      });
      // Three lookups plus three page attempts, all settled before rejection.
      expect(transport.requests).toHaveLength(6);
      await new Promise((resolve) => setImmediate(resolve));
      expect(transport.requests).toHaveLength(6);

      rateLimited = false;
      const retried = await getTpdbFilteredScenes(
        realAdapter,
        config,
        favoritesInput,
      );
      // Cached numeric ids mean only the three pages are fetched again.
      expect(transport.requests).toHaveLength(9);
      expect(retried.total).toBe(3);
      expect(retried).not.toHaveProperty('incomplete');
    } finally {
      global.fetch = originalFetch;
    }
  });
});
