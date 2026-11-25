import { BadRequestException, NotFoundException } from '@nestjs/common';
import { TpdbAdapter } from './tpdb.adapter';

describe('TpdbAdapter', () => {
  let adapter: TpdbAdapter;
  const fetchMock = jest.fn<Promise<Response>, [RequestInfo | URL, RequestInit?]>();
  const originalFetch = global.fetch;

  beforeEach(() => {
    jest.clearAllMocks();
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
});
