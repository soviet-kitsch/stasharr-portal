import { BadGatewayException } from '@nestjs/common';
import { SyncJobStatus } from '@prisma/client';
import { SyncStateService } from '../../indexing/sync-state.service';
import { PrismaService } from '../../prisma/prisma.service';
import { TpdbTrendingService } from '../../tpdb-trending/tpdb-trending.service';
import { type TpdbTrendingSceneRecord } from '../../tpdb-trending/tpdb-trending.types';
import {
  createFakeTransport,
  jsonResponse,
  type FakeRequest,
  type FakeRoute,
  type FakeTransport,
} from '../../../test/evaluation/fake-transport';
import { CatalogProviderService } from '../catalog/catalog-provider.service';
import { TpdbAdapter, TpdbRateLimitError } from './tpdb.adapter';

const TPDB_ORIGIN = 'http://tpdb.fixture';
const CONFIG = { baseUrl: TPDB_ORIGIN, apiKey: 'tok' };

function sceneRecord(
  id: string,
  phashSubmissions: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    title: `Scene ${id}`,
    description: `Deterministic fixture ${id}`,
    date: '2026-12-01',
    duration: 900,
    url: `https://tpdb.fixture/scenes/${id}`,
    image: `https://tpdb.fixture/scenes/${id}.jpg`,
    site: {
      id: 515,
      name: 'Fixture Studio',
      logo: 'https://tpdb.fixture/studio.png',
      network: { id: 42, name: 'Fixture Network' },
    },
    performers: [{ id: 'perf-1', _id: 101, name: 'Fixture Performer' }],
    tags: [{ id: 88, uuid: 'tag-88', name: 'Fixture Tag' }],
    hashes: [{ type: 'PHASH', submissions: phashSubmissions }],
    ...overrides,
  };
}

function pageOf(count: number, prefix = 'scene'): Record<string, unknown>[] {
  return Array.from({ length: count }, (_, index) =>
    sceneRecord(`${prefix}-${index + 1}`, index + 1),
  );
}

describe('TpdbAdapter trending input validation', () => {
  const originalFetch = global.fetch;
  let adapter: TpdbAdapter;

  beforeEach(() => {
    adapter = new TpdbAdapter();
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  function serve(routes: FakeRoute[]): FakeTransport {
    const transport = createFakeTransport(routes, { origin: TPDB_ORIGIN });
    global.fetch = transport.fetch;
    return transport;
  }

  function servePage(body: unknown): FakeTransport {
    return serve([
      {
        method: 'GET',
        path: '/scenes',
        handler: () => jsonResponse(body),
      },
    ]);
  }

  function serveDetail(
    body: unknown,
    status = 200,
    headers: Record<string, string> = {},
  ): FakeTransport {
    return serve([
      {
        method: 'GET',
        path: '/scenes/scene-a',
        handler: () => jsonResponse(body, { status, headers }),
      },
    ]);
  }

  function fetchPage(page = 1, perPage = 25) {
    return adapter.fetchScenesForTrending(CONFIG, { page, perPage });
  }

  function fetchDetail(id = 'scene-a') {
    return adapter.getSceneForTrending(id, CONFIG);
  }

  it.each<[string, unknown]>([
    ['a null envelope', null],
    ['an array envelope', []],
    ['a scalar envelope', 'ok'],
    ['a numeric envelope', 42],
    ['a missing data field', {}],
    ['a null data field', { data: null }],
    ['a non-array data field', { data: {} }],
    ['a string data field', { data: 'rows' }],
    ['a non-object meta field', { data: [], meta: 'page-one' }],
  ])(
    'rejects %s instead of reading it as an empty trending page',
    async (_label, body) => {
      const transport = servePage(body);
      await expect(fetchPage()).rejects.toThrow(BadGatewayException);
      expect(transport.requests).toHaveLength(1);
    },
  );

  it.each<[string, Record<string, unknown>]>([
    ['a null row', null as unknown as Record<string, unknown>],
    ['a string row', 'row' as unknown as Record<string, unknown>],
    ['a row without an id', sceneRecord('', 1)],
    ['a row with a blank id', sceneRecord('   ', 1)],
    ['a row without a title', sceneRecord('scene-a', 1, { title: null })],
    ['a row with a blank title', sceneRecord('scene-a', 1, { title: '  ' })],
    ['a non-string title', sceneRecord('scene-a', 1, { title: 7 })],
    ['a missing date', sceneRecord('scene-a', 1, { date: undefined })],
    [
      'an impossible calendar date',
      sceneRecord('scene-a', 1, { date: '2026-02-30' }),
    ],
    ['an impossible month', sceneRecord('scene-a', 1, { date: '2026-13-01' })],
    ['a non-ISO date', sceneRecord('scene-a', 1, { date: '01/12/2026' })],
    ['a missing hash array', sceneRecord('scene-a', 1, { hashes: undefined })],
    ['a non-array hash field', sceneRecord('scene-a', 1, { hashes: 'phash' })],
    [
      'a non-object hash record',
      sceneRecord('scene-a', 1, { hashes: ['phash'] }),
    ],
    [
      'a hash record without a type',
      sceneRecord('scene-a', 1, { hashes: [{ submissions: 3 }] }),
    ],
    [
      'an unreadable PHASH submission count',
      sceneRecord('scene-a', 1, {
        hashes: [{ type: 'PHASH', submissions: 'many' }],
      }),
    ],
    [
      'a negative PHASH submission count',
      sceneRecord('scene-a', 1, {
        hashes: [{ type: 'PHASH', submissions: -1 }],
      }),
    ],
    ['a fractional PHASH count', sceneRecord('scene-a', 1.5)],
    [
      'a negative fraction that would truncate to zero',
      sceneRecord('scene-a', -0.5),
    ],
    [
      'a PHASH sum outside the snapshot integer range',
      sceneRecord('scene-a', 1, {
        hashes: [
          { type: 'PHASH', submissions: 2_147_483_647 },
          { type: 'PHASH', submissions: 1 },
        ],
      }),
    ],
    [
      'contradictory PHASH count evidence',
      sceneRecord('scene-a', 1, {
        hashes: [{ type: 'PHASH', submissions: 0, users: [1, 2] }],
      }),
    ],
    [
      'PHASH evidence without a count',
      sceneRecord('scene-a', 1, { hashes: [{ type: 'PHASH' }] }),
    ],
  ])('rejects %s instead of silently dropping it', async (_label, row) => {
    const transport = servePage({ data: [row] });
    await expect(fetchPage()).rejects.toThrow(BadGatewayException);
    expect(transport.requests).toHaveLength(1);
  });

  it('rejects a page that repeats a scene id', async () => {
    servePage({
      data: [sceneRecord('scene-a', 1), sceneRecord('scene-a', 2)],
    });
    await expect(fetchPage()).rejects.toThrow(/repeated a scene id/);
  });

  it.each<[string, number, number, unknown]>([
    [
      'a page number different from the request',
      2,
      25,
      { data: pageOf(25), meta: { total: 120, current_page: 1, per_page: 25 } },
    ],
    [
      'an unreadable page number',
      1,
      25,
      { data: pageOf(25), meta: { total: 120, current_page: 'two' } },
    ],
    [
      'a page size different from the request',
      1,
      25,
      { data: pageOf(24), meta: { total: 120, current_page: 1, per_page: 24 } },
    ],
    [
      'an unreadable total',
      1,
      25,
      { data: pageOf(1), meta: { total: 'many' } },
    ],
    ['a negative total', 1, 25, { data: [], meta: { total: -1 } }],
    ['a fractional total', 1, 25, { data: pageOf(1), meta: { total: 2.5 } }],
    ['a truncated page', 1, 25, { data: pageOf(10), meta: { total: 40 } }],
    [
      'an overlong page',
      1,
      25,
      { data: pageOf(26), meta: { total: 100, current_page: 1, per_page: 25 } },
    ],
    [
      'rows past the advertised total',
      2,
      25,
      { data: pageOf(1, 'late'), meta: { total: 10 } },
    ],
    [
      'a page that exceeds the advertised total',
      1,
      25,
      { data: pageOf(4), meta: { total: 3 } },
    ],
  ])(
    'rejects %s instead of trusting the metadata',
    async (_label, page, perPage, body) => {
      servePage(body);
      await expect(fetchPage(page, perPage)).rejects.toThrow(
        BadGatewayException,
      );
    },
  );

  it('keeps a valid full trending page with matching metadata in native order', async () => {
    const rows = pageOf(25, 'full');
    const transport = servePage({
      data: rows,
      meta: { total: 120, current_page: 2, per_page: 25 },
    });

    const candidates = await fetchPage(2, 25);

    expect(transport.requests).toHaveLength(1);
    expect(candidates.map((candidate) => candidate.id)).toEqual(
      rows.map((row) => row['id']),
    );
    expect(candidates[0]).toMatchObject({
      id: 'full-1',
      title: 'Scene full-1',
      description: 'Deterministic fixture full-1',
      imageUrl: 'https://tpdb.fixture/scenes/full-1.jpg',
      studioId: '515',
      studioName: 'Fixture Studio',
      studioNetworkId: '42',
      releaseDate: '2026-12-01',
      duration: 900,
      sourceUrls: ['https://tpdb.fixture/scenes/full-1'],
      performerIds: ['perf-1'],
      performerNames: ['Fixture Performer'],
      tagIds: ['88'],
      phashSubmissions: 1,
    });
  });

  it.each<[string, unknown, number, number]>([
    ['an empty page without metadata', { data: [] }, 1, 25],
    [
      'an empty page with a zero total',
      { data: [], meta: { total: 0 } },
      1,
      25,
    ],
    [
      'an empty page beyond the advertised total',
      { data: [], meta: { total: 50, current_page: 3, per_page: 25 } },
      3,
      25,
    ],
    [
      'an empty past-total page further out',
      { data: [], meta: { total: 50, current_page: 4, per_page: 25 } },
      4,
      25,
    ],
    [
      'a page without optional metadata',
      { data: [sceneRecord('a', 1)] },
      1,
      25,
    ],
    [
      'a page with only a page number',
      { data: [sceneRecord('a', 1)], meta: { current_page: 1 } },
      1,
      25,
    ],
    [
      'a page with only a page size',
      { data: [sceneRecord('a', 1)], meta: { per_page: 25 } },
      1,
      25,
    ],
    [
      'a terminal short page inside the advertised total',
      { data: pageOf(10), meta: { total: 10 } },
      1,
      25,
    ],
  ])('keeps %s compatible', async (_label, body, page, perPage) => {
    servePage(body);
    const candidates = await fetchPage(page, perPage);
    expect(Array.isArray(candidates)).toBe(true);
  });

  it.each<[string, unknown[], number]>([
    ['an empty hash array', [], 0],
    [
      'an explicit zero submission count',
      [{ type: 'PHASH', submissions: 0 }],
      0,
    ],
    ['an empty users fallback', [{ type: 'PHASH', users: [] }], 0],
    ['a lowercase users fallback', [{ type: 'phash', users: [1, 2, 3] }], 3],
    ['an OSHASH-only record', [{ type: 'OSHASH', submissions: 45 }], 0],
    [
      'a numeric-string submission count',
      [{ type: 'PHASH', submissions: '4' }],
      4,
    ],
  ])(
    'keeps %s as legitimate PHASH evidence',
    async (_label, hashes, expected) => {
      servePage({ data: [sceneRecord('scene-a', 0, { hashes })] });
      const [candidate] = await fetchPage();
      expect(candidate.phashSubmissions).toBe(expected);
    },
  );

  it('keeps a record with optional studio, performer and tag data', async () => {
    servePage({
      data: [
        sceneRecord('scene-a', 0, {
          site: null,
          performers: undefined,
          tags: undefined,
          date: '2026-12-02',
        }),
      ],
    });
    const [candidate] = await fetchPage();
    expect(candidate).toMatchObject({
      id: 'scene-a',
      studioId: null,
      studioName: null,
      studioNetworkId: null,
      releaseDate: '2026-12-02',
      performerIds: [],
      performerNames: [],
      tagIds: [],
      phashSubmissions: 0,
    });
  });

  it('returns a real detail record and only a 404 reads as deletion', async () => {
    serveDetail({ data: sceneRecord('scene-a', 6) });
    await expect(fetchDetail()).resolves.toMatchObject({
      id: 'scene-a',
      releaseDate: '2026-12-01',
      phashSubmissions: 6,
    });

    serveDetail({ error: 'missing' }, 404);
    await expect(fetchDetail()).resolves.toBeNull();
  });

  it('preserves rate-limit and server error handling on the detail route', async () => {
    serveDetail({}, 429, { 'Retry-After': '5' });
    const limited = await fetchDetail().catch((error: unknown) => error);
    expect(limited).toBeInstanceOf(TpdbRateLimitError);
    expect((limited as TpdbRateLimitError).retryAfterMs).toBe(5_000);

    serveDetail({}, 502);
    await expect(fetchDetail()).rejects.toThrow(BadGatewayException);
  });

  it.each<[string, unknown]>([
    ['a null detail envelope', null],
    ['a detail envelope without data', {}],
    ['a null detail data field', { data: null }],
    ['an array detail data field', { data: [] }],
  ])(
    'rejects %s instead of reporting a deleted scene',
    async (_label, body) => {
      serveDetail(body);
      await expect(fetchDetail()).rejects.toThrow(BadGatewayException);
    },
  );

  it('rejects a detail record without the trending fields it needs', async () => {
    serveDetail({ data: { id: 'scene-a', title: 'Scene A' } });
    await expect(fetchDetail()).rejects.toThrow(
      /no real release calendar date/,
    );
  });

  it('rejects a detail response for a different scene id', async () => {
    serveDetail({ data: sceneRecord('scene-b', 3) });
    await expect(fetchDetail()).rejects.toThrow(/different scene id/);
  });

  it('keeps a real zero PHASH count on a healthy detail record', async () => {
    serveDetail({ data: sceneRecord('scene-a', 0, { hashes: [] }) });
    await expect(fetchDetail()).resolves.toMatchObject({
      id: 'scene-a',
      phashSubmissions: 0,
    });
  });
});

type SnapshotRow = {
  id: string;
  tpdbSceneId: string;
  snapshotDate: string;
  phashSubmissions: number;
  sampledAt: Date;
};

type JobRow = {
  jobName: string;
  status: SyncJobStatus;
  cursor: string | null;
  finishedAt: Date | null;
  lastSuccessAt: Date | null;
  lastError: string | null;
  startedAt: Date | null;
  leaseUntil: Date | null;
};

type JobWhere = {
  jobName?: string;
  status?: SyncJobStatus;
  startedAt?: Date;
  leaseUntil?: Date | { equals: Date; gt: Date };
};

const FEED_QUERY = { page: 1, perPage: 24, direction: 'DESC' } as const;

function at(iso: string): Date {
  return new Date(iso);
}

describe('TpdbTrendingService with the real trending adapter', () => {
  const originalFetch = global.fetch;
  const providerConfig = {
    integrationType: 'TPDB',
    providerKey: 'TPDB',
    label: 'ThePornDB',
    baseUrl: TPDB_ORIGIN,
    apiKey: 'tpdb-secret-token',
  };

  let sceneStore: Map<string, TpdbTrendingSceneRecord>;
  let snapshotStore: SnapshotRow[];
  let job: JobRow | null;
  let inPublication: boolean;
  let publicationAttempts: number;
  let pageOneScenes: Record<string, unknown>[];
  let malformedPage: number | null;
  let detailMode: 'valid' | 'missing' | 'not-found' | 'mismatch';
  let detailPhash: number;
  let transport: FakeTransport;
  let service: TpdbTrendingService;

  beforeEach(() => {
    sceneStore = new Map();
    snapshotStore = [];
    job = null;
    inPublication = false;
    publicationAttempts = 0;
    pageOneScenes = [];
    malformedPage = null;
    detailMode = 'valid';
    detailPhash = 0;

    const writeWhenPublishing = () => {
      expect(inPublication).toBe(true);
    };

    const models = {
      syncState: {
        findUnique: jest.fn(() => job),
        update: jest.fn(
          ({ data }: { data: Partial<JobRow> }): JobRow | null => {
            writeWhenPublishing();
            job = { ...(job as JobRow), ...data };
            return job;
          },
        ),
        updateMany: jest.fn(
          ({
            where,
            data,
          }: {
            where: JobWhere;
            data: Partial<JobRow>;
          }): { count: number } => {
            if (!job) return { count: 0 };
            if (where.jobName !== undefined && job.jobName !== where.jobName) {
              return { count: 0 };
            }
            if (where.startedAt) {
              if (job.startedAt?.getTime() !== where.startedAt.getTime()) {
                return { count: 0 };
              }
            }
            if (data.status === undefined) {
              // Publication fence: the captured lease must still be current.
              if (job.status !== SyncJobStatus.RUNNING) return { count: 0 };
              const lease = where.leaseUntil;
              if (lease instanceof Date) {
                if (job.leaseUntil?.getTime() !== lease.getTime()) {
                  return { count: 0 };
                }
              } else if (lease) {
                if (job.leaseUntil?.getTime() !== lease.equals.getTime()) {
                  return { count: 0 };
                }
                if (!(lease.equals.getTime() > lease.gt.getTime())) {
                  return { count: 0 };
                }
              }
            } else if (
              where.status !== undefined &&
              job.status !== where.status
            ) {
              return { count: 0 };
            }
            job = { ...job, ...data };
            return { count: 1 };
          },
        ),
      },
      catalogFavorite: { findMany: jest.fn(() => []) },
      tpdbTrendingScene: {
        findMany: jest.fn(
          (options?: {
            include?: {
              snapshots?: { where?: { sampledAt?: { lte?: Date } } };
            };
          }) => {
            const scenes = [...sceneStore.values()];
            if (!options?.include) {
              return scenes;
            }
            const latestAllowed =
              options.include.snapshots?.where?.sampledAt?.lte;
            return scenes.map((scene) => ({
              ...scene,
              snapshots: snapshotStore.filter(
                (snapshot) =>
                  snapshot.tpdbSceneId === scene.tpdbSceneId &&
                  (!latestAllowed || snapshot.sampledAt <= latestAllowed),
              ),
            }));
          },
        ),
        deleteMany: jest.fn(
          ({ where }: { where: { tpdbSceneId: { in: string[] } } }) => {
            writeWhenPublishing();
            for (const id of where.tpdbSceneId.in) {
              sceneStore.delete(id);
              snapshotStore = snapshotStore.filter(
                (snapshot) => snapshot.tpdbSceneId !== id,
              );
            }
            return { count: where.tpdbSceneId.in.length };
          },
        ),
        upsert: jest.fn(
          ({
            where,
            create,
            update,
          }: {
            where: { tpdbSceneId: string };
            create: TpdbTrendingSceneRecord;
            update: Partial<TpdbTrendingSceneRecord>;
          }) => {
            writeWhenPublishing();
            const existing = sceneStore.get(where.tpdbSceneId);
            const next = existing ? { ...existing, ...update } : create;
            sceneStore.set(where.tpdbSceneId, next);
            return next;
          },
        ),
        update: jest.fn(
          ({
            where,
            data,
          }: {
            where: { tpdbSceneId: string };
            data: Partial<TpdbTrendingSceneRecord>;
          }) => {
            writeWhenPublishing();
            const existing = sceneStore.get(where.tpdbSceneId);
            if (!existing) {
              throw new Error(`Missing scene ${where.tpdbSceneId}`);
            }
            const next = { ...existing, ...data };
            sceneStore.set(where.tpdbSceneId, next);
            return next;
          },
        ),
      },
      tpdbTrendingSnapshot: {
        upsert: jest.fn(
          ({
            create,
            update,
          }: {
            create: Omit<SnapshotRow, 'id'>;
            update: Pick<SnapshotRow, 'phashSubmissions' | 'sampledAt'>;
          }) => {
            writeWhenPublishing();
            const index = snapshotStore.findIndex(
              (snapshot) =>
                snapshot.tpdbSceneId === create.tpdbSceneId &&
                snapshot.snapshotDate === create.snapshotDate,
            );
            if (index >= 0) {
              snapshotStore[index] = { ...snapshotStore[index], ...update };
              return snapshotStore[index];
            }
            const created = {
              id: `snap-${snapshotStore.length + 1}`,
              ...create,
            };
            snapshotStore.push(created);
            return created;
          },
        ),
        deleteMany: jest.fn(
          ({
            where,
          }: {
            where: {
              OR?: Array<{
                snapshotDate?: { lt?: string; gt?: string };
                sampledAt?: { gt?: Date };
              }>;
            };
          }) => {
            writeWhenPublishing();
            const before = snapshotStore.length;
            const conditions = where.OR ?? [];
            if (conditions.length === 0) {
              snapshotStore = [];
            } else {
              snapshotStore = snapshotStore.filter(
                (snapshot) =>
                  !conditions.some(({ snapshotDate, sampledAt }) => {
                    const date = snapshotDate ?? {};
                    const time = sampledAt ?? {};
                    return (
                      (!date.lt || snapshot.snapshotDate < date.lt) &&
                      (!date.gt || snapshot.snapshotDate > date.gt) &&
                      (!time.gt || snapshot.sampledAt > time.gt)
                    );
                  }),
              );
            }
            return { count: before - snapshotStore.length };
          },
        ),
        findMany: jest.fn(
          ({ where }: { where: { tpdbSceneId: { in: string[] } } }) => {
            const allowed = new Set(where.tpdbSceneId.in);
            return snapshotStore
              .filter((snapshot) => allowed.has(snapshot.tpdbSceneId))
              .sort((left, right) =>
                left.snapshotDate.localeCompare(right.snapshotDate),
              );
          },
        ),
      },
    };

    const prisma = {
      ...models,
      $transaction: jest.fn(
        async (
          handler: (tx: typeof models) => Promise<unknown>,
          options: { timeout?: number; isolationLevel?: string },
        ) => {
          if (options.isolationLevel === 'RepeatableRead') {
            return handler(models);
          }
          expect(options.timeout).toBe(60_000);
          publicationAttempts += 1;
          const priorScenes = new Map(sceneStore);
          const priorSnapshots = [...snapshotStore];
          const priorJob = job;
          inPublication = true;
          try {
            return await handler(models);
          } catch (error) {
            sceneStore = priorScenes;
            snapshotStore = priorSnapshots;
            job = priorJob;
            throw error;
          } finally {
            inPublication = false;
          }
        },
      ),
    } as unknown as PrismaService;

    const acquireLease = jest.fn((jobName: string, leaseMs: number) => {
      const now = new Date();
      job = {
        jobName,
        status: SyncJobStatus.RUNNING,
        cursor: job?.cursor ?? null,
        finishedAt: null,
        lastSuccessAt: job?.lastSuccessAt ?? null,
        lastError: null,
        startedAt: now,
        leaseUntil: new Date(now.getTime() + leaseMs),
      };
      return job;
    });

    const listHandler = (request: FakeRequest): Response => {
      const params = request.url.searchParams;
      const page = Number(params.get('page') ?? '1');
      if (params.get('orderBy') === 'recently_updated') {
        if (malformedPage !== null && page === malformedPage) {
          return jsonResponse({ data: null });
        }
        if (page === 1) {
          return jsonResponse({ data: pageOneScenes });
        }
      }
      return jsonResponse({ data: [] });
    };

    const detailHandler = (): Response => {
      if (detailMode === 'not-found') {
        return jsonResponse({ error: 'missing' }, { status: 404 });
      }
      if (detailMode === 'missing') {
        return jsonResponse({ data: null });
      }
      if (detailMode === 'mismatch') {
        return jsonResponse({ data: sceneRecord('scene-x', detailPhash) });
      }
      return jsonResponse({ data: sceneRecord('scene-b', detailPhash) });
    };

    transport = createFakeTransport(
      [
        { method: 'GET', path: '/scenes', handler: listHandler },
        { method: 'GET', path: '/scenes/scene-b', handler: detailHandler },
      ],
      { origin: TPDB_ORIGIN },
    );
    global.fetch = transport.fetch;

    service = new TpdbTrendingService(
      prisma,
      {
        getCatalogProviderByKeyOrNull: jest
          .fn()
          .mockResolvedValue(providerConfig),
      } as unknown as CatalogProviderService,
      new TpdbAdapter(),
      { tryAcquireLease: acquireLease } as unknown as SyncStateService,
    );
    jest
      .spyOn(
        service as unknown as { sleep: (ms: number) => Promise<void> },
        'sleep',
      )
      .mockResolvedValue(undefined);
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  function storedScenes(): TpdbTrendingSceneRecord[] {
    return [...sceneStore.values()].map((scene) => ({ ...scene }));
  }

  function storedSnapshots(): SnapshotRow[] {
    return snapshotStore.map((snapshot) => ({ ...snapshot }));
  }

  it('keeps the published pool when a discovery page is malformed, then republishes on the next healthy read', async () => {
    pageOneScenes = [sceneRecord('scene-a', 5), sceneRecord('scene-b', 2)];
    await expect(
      service.refresh('startup', at('2026-12-05T10:00:00Z')),
    ).resolves.toMatchObject({
      trackedCount: 2,
      rankedCount: 0,
      snapshotDate: '2026-12-05',
    });

    pageOneScenes = [sceneRecord('scene-a', 7)];
    detailPhash = 12;
    await expect(
      service.refresh('interval', at('2026-12-06T10:00:00Z')),
    ).resolves.toMatchObject({
      trackedCount: 2,
      rankedCount: 2,
      snapshotDate: '2026-12-06',
    });

    const feedNow = at('2026-12-06T11:00:00Z');
    const beforeFeed = await service.getTrendingScenesFeed(FEED_QUERY, feedNow);
    expect(beforeFeed.scenes.map((scene) => scene.id).sort()).toEqual([
      'scene-a',
      'scene-b',
    ]);
    const beforeScenes = storedScenes();
    const beforeSnapshots = storedSnapshots();
    const beforeCursor = job?.cursor;
    const beforeSuccess = job?.lastSuccessAt;
    const attemptsBefore = publicationAttempts;
    const requestsBefore = transport.requests.length;

    pageOneScenes = [sceneRecord('scene-a', 9)];
    malformedPage = 3;
    await expect(
      service.refresh('interval', at('2026-12-07T10:00:00Z')),
    ).rejects.toThrow(BadGatewayException);

    expect(publicationAttempts).toBe(attemptsBefore);
    // Pages 1, 2 and the broken page 3: no retry and no extra outbound read.
    expect(transport.requests.length - requestsBefore).toBe(3);
    expect(storedScenes()).toEqual(beforeScenes);
    expect(storedSnapshots()).toEqual(beforeSnapshots);
    expect(job?.cursor).toBe(beforeCursor);
    expect(job?.lastSuccessAt).toBe(beforeSuccess);
    expect(job?.status).toBe(SyncJobStatus.FAILED);
    expect(job?.leaseUntil).toBeNull();
    expect(job?.lastError).toContain('trending response failed validation');
    expect(job?.lastError).not.toContain(providerConfig.apiKey);

    const afterFeed = await service.getTrendingScenesFeed(FEED_QUERY, feedNow);
    expect(afterFeed.scenes).toEqual(beforeFeed.scenes);
    expect(afterFeed.trendingStatus).toMatchObject({
      state: 'STALE',
      trackedCount: 2,
      rankedCount: 2,
      lastAttemptFailed: true,
    });

    malformedPage = null;
    pageOneScenes = [sceneRecord('scene-a', 9)];
    detailPhash = 14;
    await expect(
      service.refresh('interval', at('2026-12-08T10:00:00Z')),
    ).resolves.toMatchObject({
      trackedCount: 2,
      snapshotDate: '2026-12-08',
    });
    expect(job?.status).toBe(SyncJobStatus.SUCCEEDED);
    expect(job?.cursor).toBe('2026-12-08');
    expect(job?.lastError).toBeNull();
    expect(sceneStore.get('scene-a')?.latestPhashCount).toBe(9);
    expect(sceneStore.get('scene-b')?.latestPhashCount).toBe(14);
  });

  it('treats a malformed detail record as a failure and only a real 404 as a deletion', async () => {
    pageOneScenes = [sceneRecord('scene-a', 5), sceneRecord('scene-b', 2)];
    await service.refresh('startup', at('2026-12-05T10:00:00Z'));
    const beforeScenes = storedScenes();
    const beforeSnapshots = storedSnapshots();
    const attemptsBefore = publicationAttempts;

    pageOneScenes = [sceneRecord('scene-a', 7)];
    detailMode = 'missing';
    await expect(
      service.refresh('interval', at('2026-12-06T10:00:00Z')),
    ).rejects.toThrow(/did not include a data record/);
    expect(publicationAttempts).toBe(attemptsBefore);
    expect(storedScenes()).toEqual(beforeScenes);
    expect(storedSnapshots()).toEqual(beforeSnapshots);
    expect(job?.cursor).toBe('2026-12-05');
    expect(job?.status).toBe(SyncJobStatus.FAILED);

    detailMode = 'mismatch';
    detailPhash = 12;
    await expect(
      service.refresh('interval', at('2026-12-06T10:05:00Z')),
    ).rejects.toThrow(/different scene id/);
    expect(publicationAttempts).toBe(attemptsBefore);
    expect(storedScenes()).toEqual(beforeScenes);
    expect(storedSnapshots()).toEqual(beforeSnapshots);
    expect(job?.cursor).toBe('2026-12-05');

    detailMode = 'not-found';
    await expect(
      service.refresh('interval', at('2026-12-06T10:10:00Z')),
    ).resolves.toMatchObject({
      trackedCount: 1,
      purgedDeletedCount: 1,
      snapshotDate: '2026-12-06',
    });
    expect(sceneStore.has('scene-b')).toBe(false);
    expect(sceneStore.has('scene-a')).toBe(true);
    expect(job?.status).toBe(SyncJobStatus.SUCCEEDED);
    expect(job?.cursor).toBe('2026-12-06');
  });
});
