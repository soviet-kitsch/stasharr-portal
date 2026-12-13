import { SyncJobStatus, type Prisma } from '@prisma/client';
import { SyncStateService } from '../indexing/sync-state.service';
import { PrismaService } from '../prisma/prisma.service';
import { CatalogProviderService } from '../providers/catalog/catalog-provider.service';
import {
  TpdbAdapter,
  TpdbRateLimitError,
  type TpdbTrendingSceneCandidate,
} from '../providers/tpdb/tpdb.adapter';
import { TpdbTrendingService } from './tpdb-trending.service';
import {
  TPDB_TRENDING_JOB_NAME,
  TPDB_TRENDING_LEASE_MS,
  type TpdbTrendingSceneRecord,
} from './tpdb-trending.types';

function makeCandidate(
  overrides: Partial<TpdbTrendingSceneCandidate> & { id: string },
): TpdbTrendingSceneCandidate {
  return {
    title: `Scene ${overrides.id}`,
    description: null,
    imageUrl: `https://cdn.tpdb.net/${overrides.id}.jpg`,
    studioId: '515',
    studioName: 'Example Studio',
    studioImageUrl: null,
    studioNetworkId: '42',
    releaseDate: '2026-12-01',
    duration: 1000,
    sourceUrls: [`https://studio.example/${overrides.id}`],
    performerIds: ['perf-1'],
    performerNames: ['Performer One'],
    tagIds: ['tag-1'],
    phashSubmissions: 0,
    ...overrides,
  };
}

type Snapshot = {
  id: string;
  tpdbSceneId: string;
  snapshotDate: string;
  phashSubmissions: number;
  sampledAt: Date;
};

type Job = {
  jobName: string;
  status: SyncJobStatus;
  cursor: string | null;
  finishedAt: Date | null;
  lastSuccessAt: Date | null;
  lastError: string | null;
  startedAt?: Date | null;
  leaseUntil?: Date | null;
};

const feedQuery = { page: 1, perPage: 24, direction: 'DESC' } as const;

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

describe('TpdbTrendingService', () => {
  let sceneStore: Map<string, TpdbTrendingSceneRecord>;
  let snapshotStore: Snapshot[];
  let syncStateRow: Job | null;
  let catalogFavorites: Array<{ entityType: string; entityId: string }>;
  let service: TpdbTrendingService;
  let buildService: () => TpdbTrendingService;
  let sleepSpy: jest.SpiedFunction<(ms: number) => Promise<void>>;
  let providerMock: jest.Mock;
  let fetchMock: jest.Mock;
  let resampleMock: jest.Mock;
  let acquireLease: jest.Mock;
  let writeSuccess: jest.Mock;
  let snapshotUpsert: jest.Mock;
  let inPublication: boolean;
  let publicationAttempts: number;

  beforeEach(() => {
    sceneStore = new Map();
    snapshotStore = [];
    syncStateRow = null;
    catalogFavorites = [];
    inPublication = false;
    publicationAttempts = 0;

    snapshotUpsert = jest.fn(
      ({
        create,
        update,
      }: {
        create: Omit<Snapshot, 'id'>;
        update: Pick<Snapshot, 'phashSubmissions' | 'sampledAt'>;
      }) => {
        expect(inPublication).toBe(true);
        const idx = snapshotStore.findIndex(
          (s) =>
            s.tpdbSceneId === create.tpdbSceneId &&
            s.snapshotDate === create.snapshotDate,
        );
        if (idx >= 0) {
          snapshotStore[idx] = { ...snapshotStore[idx], ...update };
          return snapshotStore[idx];
        }
        const created = { id: `snap-${snapshotStore.length + 1}`, ...create };
        snapshotStore.push(created);
        return created;
      },
    );

    const tpdbTrendingScene = {
      findMany: jest.fn(
        (options?: {
          include: {
            snapshots: {
              where?: { sampledAt?: { lte: Date } };
            };
          };
        }) =>
          [...sceneStore.values()].map((scene) =>
            options
              ? {
                  ...scene,
                  snapshots: snapshotStore.filter((snapshot) => {
                    const latestAllowed =
                      options.include.snapshots.where?.sampledAt?.lte;
                    return (
                      snapshot.tpdbSceneId === scene.tpdbSceneId &&
                      (!latestAllowed || snapshot.sampledAt <= latestAllowed)
                    );
                  }),
                }
              : scene,
          ),
      ),
      deleteMany: jest.fn(
        ({ where }: { where: { tpdbSceneId: { in: string[] } } }) => {
          expect(inPublication).toBe(true);
          for (const id of where.tpdbSceneId.in) {
            sceneStore.delete(id);
            snapshotStore = snapshotStore.filter((s) => s.tpdbSceneId !== id);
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
          expect(inPublication).toBe(true);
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
          expect(inPublication).toBe(true);
          const existing = sceneStore.get(where.tpdbSceneId);
          if (!existing) {
            throw new Error(`Missing scene ${where.tpdbSceneId}`);
          }
          const next = { ...existing, ...data };
          sceneStore.set(where.tpdbSceneId, next);
          return next;
        },
      ),
    };

    const tpdbTrendingSnapshot = {
      upsert: snapshotUpsert,
      deleteMany: jest.fn(
        ({ where }: { where: Prisma.TpdbTrendingSnapshotWhereInput }) => {
          expect(inPublication).toBe(true);
          const before = snapshotStore.length;
          const conditions = Array.isArray(where.OR) ? where.OR : [where];
          snapshotStore = snapshotStore.filter(
            (snapshot) =>
              !conditions.some(({ snapshotDate, sampledAt }) => {
                const date =
                  typeof snapshotDate === 'object' ? snapshotDate : {};
                const time =
                  typeof sampledAt === 'object' && !(sampledAt instanceof Date)
                    ? sampledAt
                    : {};
                if (typeof time.gt === 'object' && !(time.gt instanceof Date)) {
                  throw new Error('Snapshot fixture requires a literal cutoff');
                }
                return (
                  (!date.lt || snapshot.snapshotDate < date.lt) &&
                  (!date.gt || snapshot.snapshotDate > date.gt) &&
                  (!time.gt || snapshot.sampledAt > new Date(time.gt))
                );
              }),
          );
          return { count: before - snapshotStore.length };
        },
      ),
      findMany: jest.fn(
        ({ where }: { where: { tpdbSceneId: { in: string[] } } }) => {
          const allowed = new Set(where.tpdbSceneId.in);
          return snapshotStore
            .filter((s) => allowed.has(s.tpdbSceneId))
            .sort((a, b) => a.snapshotDate.localeCompare(b.snapshotDate));
        },
      ),
    };

    writeSuccess = jest.fn(({ data }: { data: Partial<Job> }) => {
      expect(inPublication).toBe(true);
      expect(data.status).toBe(SyncJobStatus.SUCCEEDED);
      if (syncStateRow) syncStateRow = { ...syncStateRow, ...data };
      return syncStateRow;
    });

    const models = {
      syncState: {
        findUnique: jest.fn(() => syncStateRow),
        update: writeSuccess,
        updateMany: jest.fn(
          ({
            where,
            data,
          }: {
            where: {
              startedAt: Date;
              leaseUntil: Date | { equals: Date; gt: Date };
            };
            data: Partial<Job>;
          }) => {
            expect(inPublication).toBe(data.status !== SyncJobStatus.FAILED);
            const lease =
              where.leaseUntil instanceof Date
                ? where.leaseUntil
                : where.leaseUntil.equals;
            if (
              syncStateRow?.status !== SyncJobStatus.RUNNING ||
              syncStateRow.startedAt !== where.startedAt ||
              syncStateRow.leaseUntil !== lease ||
              (!(where.leaseUntil instanceof Date) &&
                lease <= where.leaseUntil.gt)
            ) {
              return { count: 0 };
            }
            syncStateRow = { ...syncStateRow, ...data };
            return { count: 1 };
          },
        ),
      },
      catalogFavorite: { findMany: jest.fn(() => catalogFavorites) },
      tpdbTrendingScene,
      tpdbTrendingSnapshot,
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
          const priorState = syncStateRow;
          inPublication = true;
          try {
            return await handler(models);
          } catch (error) {
            sceneStore = priorScenes;
            snapshotStore = priorSnapshots;
            syncStateRow = priorState;
            throw error;
          } finally {
            inPublication = false;
          }
        },
      ),
    } as unknown as PrismaService;

    providerMock = jest.fn().mockResolvedValue({
      integrationType: 'TPDB',
      providerKey: 'TPDB',
      label: 'ThePornDB',
      baseUrl: 'https://api.theporndb.net',
      apiKey: 'tpdb-key',
    });
    fetchMock = jest.fn().mockResolvedValue([]);
    resampleMock = jest.fn().mockResolvedValue(null);
    acquireLease = jest.fn((jobName: string, leaseMs: number) => {
      const now = new Date();
      syncStateRow = {
        jobName,
        status: SyncJobStatus.RUNNING,
        cursor: syncStateRow?.cursor ?? null,
        finishedAt: null,
        lastSuccessAt: syncStateRow?.lastSuccessAt ?? null,
        lastError: null,
        startedAt: now,
        leaseUntil: new Date(now.getTime() + leaseMs),
      };
      return syncStateRow;
    });
    buildService = () =>
      new TpdbTrendingService(
        prisma,
        {
          getCatalogProviderByKeyOrNull: providerMock,
        } as unknown as CatalogProviderService,
        {
          fetchScenesForTrending: fetchMock,
          getSceneForTrending: resampleMock,
        } as unknown as TpdbAdapter,
        { tryAcquireLease: acquireLease } as unknown as SyncStateService,
      );
    service = buildService();
    sleepSpy = jest
      .spyOn(
        service as unknown as { sleep: (ms: number) => Promise<void> },
        'sleep',
      )
      .mockResolvedValue(undefined);
  });

  it('skips refreshIfDue when TPDB is unavailable, already sampled today, or in failure backoff', async () => {
    providerMock.mockResolvedValueOnce(null);
    await expect(
      service.refreshIfDue('startup', new Date('2026-12-06T12:00:00Z')),
    ).resolves.toBeNull();

    syncStateRow = {
      jobName: TPDB_TRENDING_JOB_NAME,
      status: SyncJobStatus.SUCCEEDED,
      cursor: '2026-12-06',
      finishedAt: new Date('2026-12-06T02:00:00Z'),
      lastSuccessAt: new Date('2026-12-06T02:00:00Z'),
      lastError: null,
    };
    await expect(
      service.refreshIfDue('interval', new Date('2026-12-06T12:00:00Z')),
    ).resolves.toBeNull();
    expect(acquireLease).not.toHaveBeenCalled();

    syncStateRow = {
      jobName: TPDB_TRENDING_JOB_NAME,
      status: SyncJobStatus.FAILED,
      cursor: '2026-12-05',
      finishedAt: new Date('2026-12-06T11:30:00Z'),
      lastSuccessAt: new Date('2026-12-05T02:00:00Z'),
      lastError: 'Upstream 502',
    };
    await expect(
      service.refreshIfDue('interval', new Date('2026-12-06T12:00:00Z')),
    ).resolves.toBeNull();
    expect(acquireLease).not.toHaveBeenCalled();
  });

  it('collects Day 1 baseline (BUILDING), then computes Day 2+ growth (READY) and re-samples missing scenes', async () => {
    // Day 1 discovery: scene-a has 5, scene-b has 2, plus an out-of-window future scene.
    fetchMock.mockResolvedValueOnce([
      makeCandidate({
        id: 'scene-a',
        releaseDate: '2026-11-30',
        phashSubmissions: 5,
      }),
      makeCandidate({
        id: 'scene-b',
        releaseDate: '2026-12-01',
        phashSubmissions: 2,
      }),
      makeCandidate({
        id: 'future',
        releaseDate: '2029-01-01',
        phashSubmissions: 99,
      }),
    ]);

    const day1Summary = await service.refresh(
      'startup',
      new Date('2026-12-06T10:00:00Z'),
    );
    expect(day1Summary).toMatchObject({
      trackedCount: 2,
      rankedCount: 0,
      snapshotDate: '2026-12-06',
    });

    const buildingFeed = await service.getTrendingScenesFeed(
      { page: 1, perPage: 24, direction: 'DESC' },
      new Date('2026-12-06T10:05:00Z'),
    );
    expect(buildingFeed.trendingStatus).toMatchObject({
      provider: 'TPDB',
      state: 'BUILDING',
      trackedCount: 2,
      rankedCount: 0,
    });
    expect(buildingFeed.scenes).toEqual([]);

    // Day 2 discovery only returns scene-a (now 7); scene-b must be re-sampled via getSceneForTrending (now 12)!
    fetchMock.mockReset().mockResolvedValue([]);
    fetchMock.mockResolvedValueOnce([
      makeCandidate({
        id: 'scene-a',
        releaseDate: '2026-11-30',
        phashSubmissions: 7,
      }),
    ]);
    resampleMock.mockResolvedValueOnce(
      makeCandidate({
        id: 'scene-b',
        releaseDate: '2026-12-01',
        phashSubmissions: 12,
      }),
    );

    const day2Summary = await service.refresh(
      'interval',
      new Date('2026-12-07T10:00:00Z'),
    );
    expect(day2Summary).toMatchObject({
      trackedCount: 2,
      rankedCount: 2,
      snapshotDate: '2026-12-07',
    });
    expect(resampleMock).toHaveBeenCalledWith('scene-b', {
      baseUrl: 'https://api.theporndb.net',
      apiKey: 'tpdb-key',
    });

    const readyFeed = await service.getTrendingScenesFeed(
      { page: 1, perPage: 24, direction: 'DESC' },
      new Date('2026-12-07T10:05:00Z'),
    );
    expect(readyFeed.trendingStatus).toMatchObject({
      state: 'READY',
      trackedCount: 2,
      rankedCount: 2,
      lastError: null,
    });
    expect(readyFeed.scenes.map((scene) => scene.id)).toEqual([
      'scene-b', // +10 PHASH
      'scene-a', // +2 PHASH
    ]);
  });

  it('preserves existing ranked scenes and marks status STALE when a refresh fails', async () => {
    fetchMock.mockResolvedValueOnce([
      makeCandidate({
        id: 'scene-a',
        releaseDate: '2026-12-01',
        phashSubmissions: 3,
      }),
    ]);
    await service.refresh('day1', new Date('2026-12-06T10:00:00Z'));

    fetchMock.mockResolvedValueOnce([]);
    resampleMock.mockResolvedValueOnce(
      makeCandidate({
        id: 'scene-a',
        releaseDate: '2026-12-01',
        phashSubmissions: 9,
      }),
    );
    await service.refresh('day2', new Date('2026-12-07T10:00:00Z'));

    // Day 3: all discovery pages reject and resample fails.
    fetchMock.mockRejectedValue(new Error('TPDB HTTP 503 Bearer tok'));
    resampleMock.mockRejectedValue(new Error('TPDB HTTP 503'));

    await expect(
      service.refresh('day3', new Date('2026-12-08T10:00:00Z')),
    ).rejects.toThrow();

    const staleFeed = await service.getTrendingScenesFeed(
      { page: 1, perPage: 24, direction: 'DESC' },
      new Date('2026-12-08T10:05:00Z'),
    );
    expect(staleFeed.trendingStatus.state).toBe('STALE');
    expect(staleFeed.trendingStatus.lastError).toBe(
      'TPDB HTTP 503 Bearer [redacted]',
    );
    expect(staleFeed.trendingStatus.lastUpdatedAt).toBeTruthy();
    expect(staleFeed.scenes.map((scene) => scene.id)).toEqual(['scene-a']);
  });

  it('applies studio, performer, tag, and favorite filters before paginating ranked scenes', async () => {
    fetchMock.mockResolvedValueOnce([
      makeCandidate({
        id: 'match',
        releaseDate: '2026-12-01',
        studioId: '10',
        studioNetworkId: '100',
        performerIds: ['p1', 'p2'],
        tagIds: ['t1'],
        phashSubmissions: 2,
      }),
      makeCandidate({
        id: 'wrong-studio',
        releaseDate: '2026-12-02',
        studioId: '20',
        studioNetworkId: '200',
        performerIds: ['p1', 'p2'],
        tagIds: ['t1'],
        phashSubmissions: 2,
      }),
    ]);
    await service.refresh('day1', new Date('2026-12-06T10:00:00Z'));

    fetchMock.mockResolvedValueOnce([
      makeCandidate({
        id: 'match',
        releaseDate: '2026-12-01',
        studioId: '10',
        studioNetworkId: '100',
        performerIds: ['p1', 'p2'],
        tagIds: ['t1'],
        phashSubmissions: 8,
      }),
      makeCandidate({
        id: 'wrong-studio',
        releaseDate: '2026-12-02',
        studioId: '20',
        studioNetworkId: '200',
        performerIds: ['p1', 'p2'],
        tagIds: ['t1'],
        phashSubmissions: 15,
      }),
    ]);
    await service.refresh('day2', new Date('2026-12-07T10:00:00Z'));

    catalogFavorites = [{ entityType: 'STUDIO', entityId: '100' }];

    const filtered = await service.getTrendingScenesFeed(
      {
        page: 1,
        perPage: 24,
        direction: 'DESC',
        studioIds: ['100'],
        performerIds: ['p1', 'p2'],
        performerMode: 'AND',
        tagFilter: { tagIds: ['t1'], mode: 'AND' },
        favorites: 'STUDIO',
      },
      new Date('2026-12-07T11:00:00Z'),
    );

    expect(filtered.total).toBe(1);
    expect(filtered.scenes.map((scene) => scene.id)).toEqual(['match']);
  });

  it('prunes expired 90-day scenes, purges 404 scenes, and prunes snapshots older than 14 days', async () => {
    // Seed an expired scene (>90d) and a deleted scene (404 on resample)
    fetchMock.mockResolvedValueOnce([
      makeCandidate({
        id: 'soon-expired',
        releaseDate: '2026-09-07',
        phashSubmissions: 5,
      }),
      makeCandidate({
        id: 'to-delete',
        releaseDate: '2026-11-25',
        phashSubmissions: 4,
      }),
      makeCandidate({
        id: 'active',
        releaseDate: '2026-12-01',
        phashSubmissions: 2,
      }),
    ]);
    await service.refresh('day1', new Date('2026-12-06T10:00:00Z'));

    // Insert an old snapshot >14 days old
    snapshotStore.push({
      id: 'old-snap',
      tpdbSceneId: 'active',
      snapshotDate: '2026-11-20',
      phashSubmissions: 1,
      sampledAt: new Date('2026-11-20T10:00:00Z'),
    });

    // Day 2 is 2026-12-07 -> cutoff is 2026-09-08, so 'soon-expired' (2026-09-07) expires!
    fetchMock.mockReset().mockResolvedValue([]);
    fetchMock.mockResolvedValueOnce([
      makeCandidate({
        id: 'active',
        releaseDate: '2026-12-01',
        phashSubmissions: 8,
      }),
    ]);
    resampleMock.mockImplementation((id: string) =>
      id === 'to-delete'
        ? null
        : makeCandidate({ id, releaseDate: '2026-12-01', phashSubmissions: 1 }),
    );

    const summary = await service.refresh(
      'day2',
      new Date('2026-12-07T10:00:00Z'),
    );
    expect(summary).toMatchObject({
      trackedCount: 1,
      rankedCount: 1,
      prunedExpiredCount: 1,
      purgedDeletedCount: 1,
    });
    expect([...sceneStore.keys()]).toEqual(['active']);
    expect(snapshotStore.some((s) => s.snapshotDate === '2026-11-20')).toBe(
      false,
    );
  });

  it('preserves the entire prior publication on a transient minority resample failure', async () => {
    fetchMock.mockResolvedValueOnce([
      makeCandidate({
        id: 'scene-1',
        releaseDate: '2026-12-01',
        phashSubmissions: 3,
      }),
      makeCandidate({
        id: 'scene-2',
        releaseDate: '2026-12-01',
        phashSubmissions: 4,
      }),
      makeCandidate({
        id: 'scene-3',
        releaseDate: '2026-12-01',
        phashSubmissions: 5,
      }),
    ]);
    await service.refresh('day1', new Date('2026-12-06T10:00:00Z'));

    fetchMock.mockReset().mockResolvedValue([]);
    resampleMock.mockImplementation((id: string) => {
      if (id === 'scene-3') {
        throw new Error('TPDB HTTP 502');
      }
      return makeCandidate({
        id,
        releaseDate: '2026-12-01',
        phashSubmissions: id === 'scene-1' ? 8 : 9,
      });
    });

    const previousScenes = [...sceneStore];
    const previousSnapshots = [...snapshotStore];
    const previousSuccess = syncStateRow?.lastSuccessAt;
    await expect(
      service.refresh('day2', new Date('2026-12-07T10:00:00Z')),
    ).rejects.toThrow('TPDB HTTP 502');
    expect(publicationAttempts).toBe(1);
    expect([...sceneStore]).toEqual(previousScenes);
    expect(snapshotStore).toEqual(previousSnapshots);
    expect(syncStateRow).toMatchObject({
      status: SyncJobStatus.FAILED,
      cursor: '2026-12-06',
      lastSuccessAt: previousSuccess,
    });

    expect(sceneStore.has('scene-3')).toBe(true);
    expect(
      snapshotStore
        .filter((s) => s.tpdbSceneId === 'scene-3')
        .map((s) => s.snapshotDate),
    ).toEqual(['2026-12-06']);
  });

  it('bypasses recent failure backoff on startup while keeping backoff for interval triggers', async () => {
    syncStateRow = {
      jobName: TPDB_TRENDING_JOB_NAME,
      status: SyncJobStatus.FAILED,
      cursor: '2026-12-05',
      finishedAt: new Date('2026-12-06T11:30:00Z'),
      lastSuccessAt: new Date('2026-12-05T02:00:00Z'),
      lastError: 'Upstream 429',
    };

    const now = new Date('2026-12-06T12:00:00Z');
    await expect(service.refreshIfDue('interval', now)).resolves.toBeNull();
    expect(acquireLease).not.toHaveBeenCalled();

    const result = await service.refreshIfDue('startup', now);
    expect(acquireLease).toHaveBeenCalledTimes(1);
    expect(result?.snapshotDate).toBe('2026-12-06');
  });

  it('retries TpdbRateLimitError honoring retryAfterMs and slows pacing for subsequent requests', async () => {
    fetchMock.mockResolvedValueOnce([
      makeCandidate({
        id: 'scene-a',
        releaseDate: '2026-12-01',
        phashSubmissions: 10,
      }),
      makeCandidate({
        id: 'scene-b',
        releaseDate: '2026-12-01',
        phashSubmissions: 3,
      }),
    ]);
    await service.refresh('day1', new Date('2026-12-06T10:00:00Z'));

    sleepSpy.mockClear();
    fetchMock.mockReset().mockResolvedValue([]);

    let attemptsA = 0;
    resampleMock.mockImplementation((id: string) => {
      if (id === 'scene-a' && attemptsA === 0) {
        attemptsA += 1;
        throw new TpdbRateLimitError(8_000);
      }
      return makeCandidate({
        id,
        releaseDate: '2026-12-01',
        phashSubmissions: 9,
      });
    });

    const summary = await service.refresh(
      'startup',
      new Date('2026-12-07T10:00:00Z'),
    );
    expect(summary).toMatchObject({
      trackedCount: 2,
      rankedCount: 2,
      snapshotsWritten: 2,
      snapshotDate: '2026-12-07',
    });

    const sleepDurations = sleepSpy.mock.calls.map(([ms]) => ms);
    expect(sleepDurations).toContain(8_500);
    expect(sleepDurations.some((ms) => ms >= 2_000 && ms <= 2_200)).toBe(true);
  });

  it('uses exponential backoff when 429 has no Retry-After and fails after exhausting retries', async () => {
    fetchMock.mockResolvedValueOnce([
      makeCandidate({
        id: 'scene-a',
        releaseDate: '2026-12-01',
        phashSubmissions: 2,
      }),
    ]);
    await service.refresh('day1', new Date('2026-12-06T10:00:00Z'));
    const previousSuccess = syncStateRow?.lastSuccessAt;
    const previousScenes = [...sceneStore];
    const previousSnapshots = [...snapshotStore];

    sleepSpy.mockClear();
    fetchMock.mockReset().mockResolvedValue([]);
    resampleMock.mockRejectedValue(new TpdbRateLimitError(null));

    await expect(
      service.refresh('startup', new Date('2026-12-07T10:00:00Z')),
    ).rejects.toThrow(TpdbRateLimitError);

    expect(resampleMock).toHaveBeenCalledTimes(5);
    expect(publicationAttempts).toBe(1);
    expect([...sceneStore]).toEqual(previousScenes);
    expect(snapshotStore).toEqual(previousSnapshots);
    expect(syncStateRow).toMatchObject({
      status: SyncJobStatus.FAILED,
      lastSuccessAt: previousSuccess,
      cursor: '2026-12-06',
    });
    const sleepDurations = sleepSpy.mock.calls.map(([ms]) => ms);
    expect(sleepDurations).toEqual(
      expect.arrayContaining([5_000, 15_000, 35_000, 65_000]),
    );
  });

  it('reports the retained observation intervals and counts only positive growth', async () => {
    const sample = (id: string, count: number) =>
      makeCandidate({ id, phashSubmissions: count });
    fetchMock.mockResolvedValueOnce([sample('gap', 1), sample('exact', 1)]);
    await service.refresh('initial', new Date('2026-12-01T10:00:00Z'));
    fetchMock.mockResolvedValueOnce([sample('gap', 1), sample('exact', 3)]);
    await service.refresh('week start', new Date('2026-12-03T10:00:00Z'));
    fetchMock.mockResolvedValueOnce([
      sample('gap', 1),
      sample('exact', 4),
      sample('early', 10),
    ]);
    await service.refresh('next day', new Date('2026-12-04T10:00:00Z'));
    fetchMock.mockResolvedValueOnce([
      sample('gap', 5),
      sample('exact', 7),
      sample('early', 10),
      sample('new', 20),
    ]);
    // Leave only the older retained baseline on the scene that missed the week start.
    snapshotStore = snapshotStore.filter(
      (s) => s.tpdbSceneId !== 'gap' || s.snapshotDate === '2026-12-01',
    );
    const now = new Date('2026-12-10T10:00:00Z');
    await service.refresh('today', now);
    const feed = await service.getTrendingScenesFeed(feedQuery, now);

    expect(feed.trendingStatus).toMatchObject({
      state: 'READY',
      trackedCount: 4,
      rankedCount: 3,
      growthCount: 2,
    });
    expect(
      feed.scenes.map(({ id, trendingEvidence }) => ({
        id,
        ...trendingEvidence,
      })),
    ).toEqual([
      {
        id: 'exact',
        baselineDate: '2026-12-03',
        latestObservationDate: '2026-12-10',
        observedDays: 7,
        growth: 4,
        confidence: 'SEVEN_DAY',
      },
      {
        id: 'gap',
        baselineDate: '2026-12-01',
        latestObservationDate: '2026-12-10',
        observedDays: 9,
        growth: 4,
        confidence: 'GAP',
      },
      {
        id: 'early',
        baselineDate: '2026-12-04',
        latestObservationDate: '2026-12-10',
        observedDays: 6,
        growth: 0,
        confidence: 'EARLY',
      },
    ]);
  });

  it('rejects a partial first discovery and reports failure with no last-good age', async () => {
    fetchMock
      .mockResolvedValueOnce([
        makeCandidate({ id: 'partial', phashSubmissions: 8 }),
      ])
      .mockRejectedValueOnce(new Error('TPDB HTTP 503 Bearer tpdb-key'));
    const now = new Date('2026-12-06T10:00:00Z');
    await expect(service.refresh('first', now)).rejects.toThrow(
      'TPDB HTTP 503',
    );
    expect(publicationAttempts).toBe(0);
    expect([...sceneStore]).toEqual([]);
    expect(snapshotStore).toEqual([]);
    const feed = await service.getTrendingScenesFeed(feedQuery, now);
    expect(feed).toMatchObject({
      total: 0,
      scenes: [],
      trendingStatus: {
        state: 'FAILED',
        lastAttemptFailed: true,
        missedRun: false,
        lastUpdatedAt: null,
        lastUpdatedAgeSeconds: null,
        lastError: 'TPDB HTTP 503 Bearer [redacted]',
      },
    });
  });

  it('reports an abandoned first refresh after the lease expires', async () => {
    syncStateRow = {
      jobName: TPDB_TRENDING_JOB_NAME,
      status: SyncJobStatus.RUNNING,
      cursor: null,
      startedAt: new Date('2026-12-06T09:00:00Z'),
      leaseUntil: new Date('2026-12-06T09:30:00Z'),
      finishedAt: null,
      lastSuccessAt: null,
      lastError: null,
    };
    const live = await service.getTrendingScenesFeed(
      feedQuery,
      new Date('2026-12-06T09:15:00Z'),
    );
    expect(live.trendingStatus).toMatchObject({
      state: 'BUILDING',
      missedRun: false,
    });
    const missed = await service.getTrendingScenesFeed(
      feedQuery,
      new Date('2026-12-06T09:30:00Z'),
    );
    expect(missed.trendingStatus).toMatchObject({
      state: 'FAILED',
      missedRun: true,
      lastAttemptFailed: false,
      lastUpdatedAt: null,
      lastUpdatedAgeSeconds: null,
    });
  });

  it('fences out a former lease owner and leaves the successor state intact', async () => {
    const successor: Job = {
      jobName: TPDB_TRENDING_JOB_NAME,
      status: SyncJobStatus.RUNNING,
      cursor: null,
      startedAt: new Date(Date.now() + 1_000),
      leaseUntil: new Date(Date.now() + 1_801_000),
      finishedAt: null,
      lastSuccessAt: null,
      lastError: null,
    };
    fetchMock.mockImplementationOnce(() => {
      syncStateRow = successor;
      return [makeCandidate({ id: 'old-lease', phashSubmissions: 8 })];
    });

    await expect(
      service.refresh('old', new Date('2026-12-06T10:00:00Z')),
    ).rejects.toThrow('lost its lease');
    expect(syncStateRow).toBe(successor);
    expect(sceneStore.size).toBe(0);
    expect(snapshotUpsert).not.toHaveBeenCalled();
    expect(writeSuccess).not.toHaveBeenCalled();
  });

  it('lets only the successor publish when lease readback returns the replacement claim', async () => {
    jest.useFakeTimers();
    const oldReadEntered = gate();
    const resumeOldRead = gate();
    const successorDiscoveryEntered = gate();
    const resumeSuccessorDiscovery = gate();
    try {
      const observationDate = new Date('2026-12-06T23:45:00Z');
      jest.setSystemTime(observationDate);
      const claimLease = acquireLease.getMockImplementation()!;
      acquireLease.mockImplementationOnce(
        async (jobName: string, ms: number) => {
          claimLease(jobName, ms);
          oldReadEntered.open();
          await resumeOldRead.wait;
          return syncStateRow;
        },
      );
      const old = service.refresh('old', observationDate);
      await oldReadEntered.wait;

      jest.setSystemTime(Date.now() + TPDB_TRENDING_LEASE_MS + 60_000);
      const successor = buildService();
      jest
        .spyOn(
          successor as unknown as { sleep: (ms: number) => Promise<void> },
          'sleep',
        )
        .mockResolvedValue(undefined);
      fetchMock.mockImplementationOnce(async () => {
        successorDiscoveryEntered.open();
        await resumeSuccessorDiscovery.wait;
        return [];
      });
      const replacementOutcome = successor.refresh('successor').then(
        (summary) => ({ summary }),
        (error: unknown) => ({ error }),
      );
      await successorDiscoveryEntered.wait;
      const replacementLease = syncStateRow;
      resumeOldRead.open();
      const oldResult = await old;
      expect(syncStateRow).toBe(replacementLease);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(publicationAttempts).toBe(0);
      expect(oldResult).toBeNull();

      resumeSuccessorDiscovery.open();
      await expect(replacementOutcome).resolves.toMatchObject({
        summary: { snapshotDate: '2026-12-07' },
      });
      expect(writeSuccess).toHaveBeenCalledTimes(1);
      expect(syncStateRow).toMatchObject({
        status: SyncJobStatus.SUCCEEDED,
        cursor: '2026-12-07',
        leaseUntil: null,
        lastError: null,
      });
    } finally {
      resumeOldRead.open();
      resumeSuccessorDiscovery.open();
      jest.useRealTimers();
    }
  });

  it.each(['2026-12-05', null, '2026-12-32'])(
    'excludes a failed legacy observation from evidence and the next baseline (cursor %s)',
    async (cursor) => {
      jest.useFakeTimers();
      try {
        const scene = makeCandidate({ id: 'legacy', phashSubmissions: 9 });
        for (const date of ['2026-12-01', '2026-12-05']) {
          jest.setSystemTime(new Date(`${date}T08:00:00Z`));
          fetchMock.mockResolvedValueOnce([scene]);
          await service.refresh('published');
        }
        const failedAt = new Date('2026-12-06T08:00:00Z');
        // A valid observation cursor takes precedence even if success finished
        // across midnight.
        const lastSuccessAt = new Date(
          cursor === '2026-12-05'
            ? '2026-12-06T01:00:00Z'
            : '2026-12-05T08:00:00Z',
        );
        syncStateRow = {
          ...syncStateRow!,
          cursor,
          lastSuccessAt,
          status: SyncJobStatus.FAILED,
          finishedAt: failedAt,
        };
        sceneStore.get(scene.id)!.lastSnapshotAt = failedAt;
        snapshotStore.push({
          id: 'legacy-failed',
          tpdbSceneId: scene.id,
          snapshotDate: '2026-12-06',
          phashSubmissions: 12,
          sampledAt:
            cursor === '2026-12-05'
              ? new Date('2026-12-06T00:30:00Z')
              : failedAt,
        });

        const stale = await service.getTrendingScenesFeed(feedQuery, failedAt);
        expect(stale.trendingStatus).toMatchObject({
          state: 'STALE',
          rankedCount: 1,
          growthCount: 0,
        });
        expect(stale.scenes[0].trendingEvidence).toEqual({
          baselineDate: '2026-12-01',
          latestObservationDate: '2026-12-05',
          observedDays: 4,
          growth: 0,
          confidence: 'EARLY',
        });
        expect(snapshotStore.some(({ id }) => id === 'legacy-failed')).toBe(
          true,
        );

        // The older writer could also update the row's latest count before
        // writing aggregates. Preserve those aggregates and omit the evidence.
        sceneStore.get(scene.id)!.latestPhashCount = 12;
        const incompatible = await service.getTrendingScenesFeed(
          feedQuery,
          failedAt,
        );
        expect(incompatible.trendingStatus.growthCount).toBe(0);
        expect(incompatible.scenes[0].trendingEvidence).toBeUndefined();

        jest.setSystemTime(new Date('2026-12-13T08:00:00Z'));
        const pending = { ...scene, phashSubmissions: 15 };
        fetchMock.mockResolvedValueOnce([pending]);
        writeSuccess.mockImplementationOnce(() => {
          expect(snapshotStore.some(({ id }) => id === 'legacy-failed')).toBe(
            false,
          );
          throw new Error('injected recovery commit failure');
        });
        await expect(service.refresh('recovery fails')).rejects.toThrow(
          'injected recovery commit failure',
        );
        expect(snapshotStore.some(({ id }) => id === 'legacy-failed')).toBe(
          true,
        );

        fetchMock.mockResolvedValueOnce([pending]);
        await service.refresh('recovery');
        const recovered = await service.getTrendingScenesFeed(feedQuery);
        expect(recovered.trendingStatus).toMatchObject({
          state: 'READY',
          rankedCount: 1,
          growthCount: 1,
        });
        expect(recovered.scenes[0].trendingEvidence).toEqual({
          baselineDate: '2026-12-05',
          latestObservationDate: '2026-12-13',
          observedDays: 8,
          growth: 6,
          confidence: 'GAP',
        });
        expect(snapshotStore.map(({ snapshotDate }) => snapshotDate)).toEqual([
          '2026-12-01',
          '2026-12-05',
          '2026-12-13',
        ]);
      } finally {
        jest.useRealTimers();
      }
    },
  );

  it('withholds incompatible evidence and discards a same-date legacy overwrite on recovery', async () => {
    jest.useFakeTimers();
    try {
      const scene = makeCandidate({ id: 'overwritten', phashSubmissions: 5 });
      jest.setSystemTime(new Date('2026-12-04T08:00:00Z'));
      fetchMock.mockResolvedValueOnce([scene]);
      await service.refresh('first');
      jest.setSystemTime(new Date('2026-12-05T08:00:00Z'));
      fetchMock.mockResolvedValueOnce([{ ...scene, phashSubmissions: 8 }]);
      await service.refresh('second');

      // Even if all counts match, the overwritten observation is unverifiable.
      const failedAt = new Date('2026-12-05T09:00:00Z');
      snapshotStore[1].sampledAt = failedAt;
      sceneStore.get(scene.id)!.lastSnapshotAt = failedAt;
      syncStateRow = {
        ...syncStateRow!,
        status: SyncJobStatus.FAILED,
        finishedAt: failedAt,
      };
      const stale = await service.getTrendingScenesFeed(feedQuery, failedAt);
      expect(stale.trendingStatus).toMatchObject({
        state: 'STALE',
        rankedCount: 1,
        growthCount: 1,
      });
      expect(stale.scenes[0].trendingEvidence).toBeUndefined();

      jest.setSystemTime(new Date('2026-12-12T08:00:00Z'));
      fetchMock.mockResolvedValueOnce([{ ...scene, phashSubmissions: 12 }]);
      await service.refresh('recovery');
      const recovered = await service.getTrendingScenesFeed(feedQuery);
      expect(recovered.scenes[0].trendingEvidence).toMatchObject({
        baselineDate: '2026-12-04',
        latestObservationDate: '2026-12-12',
        growth: 7,
      });
      expect(snapshotStore.map(({ snapshotDate }) => snapshotDate)).toEqual([
        '2026-12-04',
        '2026-12-12',
      ]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('rolls back ranking, expiry, provider deletion and retention when the success write fails, then recovers', async () => {
    jest.useFakeTimers();
    try {
      const active = makeCandidate({ id: 'active', phashSubmissions: 2 });
      const expired = makeCandidate({
        id: 'expired',
        releaseDate: '2026-09-08',
        phashSubmissions: 1,
      });
      const deleted = makeCandidate({ id: 'deleted', phashSubmissions: 1 });
      jest.setSystemTime(new Date('2026-12-06T10:00:00Z'));
      fetchMock.mockResolvedValueOnce([active, expired, deleted]);
      await service.refresh('first');
      const lastSuccess = new Date('2026-12-07T10:00:00Z');
      jest.setSystemTime(lastSuccess);
      fetchMock.mockResolvedValueOnce([
        { ...active, phashSubmissions: 4 },
        expired,
        deleted,
      ]);
      await service.refresh('second');
      snapshotStore.push({
        id: 'old',
        tpdbSceneId: 'active',
        snapshotDate: '2026-11-23',
        phashSubmissions: 1,
        sampledAt: new Date('2026-11-23T12:00:00Z'),
      });
      const previousScenes = [...sceneStore];
      const previousSnapshots = [...snapshotStore];
      const now = new Date('2026-12-08T10:00:00Z');
      jest.setSystemTime(now);
      const beforeAttempt = await service.getTrendingScenesFeed(feedQuery, now);
      expect(beforeAttempt.trendingStatus).toMatchObject({
        state: 'STALE',
        missedRun: true,
        lastAttemptFailed: false,
        lastUpdatedAt: lastSuccess.toISOString(),
        lastUpdatedAgeSeconds: 86400,
      });

      const nextSample = { ...active, phashSubmissions: 9 };
      fetchMock.mockResolvedValueOnce([nextSample]);
      writeSuccess.mockImplementationOnce(() => {
        expect([...sceneStore.keys()]).toEqual(['active']);
        expect(snapshotStore.some((s) => s.id === 'old')).toBe(false);
        expect(snapshotStore.some((s) => s.snapshotDate === '2026-12-08')).toBe(
          true,
        );
        throw new Error('injected final database write failure');
      });
      await expect(service.refresh('write fails')).rejects.toThrow(
        'injected final database write failure',
      );
      expect([...sceneStore]).toEqual(previousScenes);
      expect(snapshotStore).toEqual(previousSnapshots);
      expect(syncStateRow).toMatchObject({
        status: SyncJobStatus.FAILED,
        cursor: '2026-12-07',
        lastSuccessAt: lastSuccess,
      });
      const failed = await service.getTrendingScenesFeed(feedQuery, now);
      expect(failed.scenes).toEqual(beforeAttempt.scenes);
      expect(failed.trendingStatus).toMatchObject({
        state: 'STALE',
        missedRun: true,
        lastAttemptFailed: true,
        lastUpdatedAt: lastSuccess.toISOString(),
        lastUpdatedAgeSeconds: 86400,
        lastError: 'ThePornDB ranking could not be published.',
      });

      fetchMock.mockResolvedValueOnce([nextSample]);
      await expect(service.refresh('retry')).resolves.toMatchObject({
        trackedCount: 1,
        rankedCount: 1,
        prunedExpiredCount: 1,
        purgedDeletedCount: 1,
        snapshotsWritten: 1,
      });
      const recovered = await service.getTrendingScenesFeed(feedQuery, now);
      expect(recovered.trendingStatus).toMatchObject({
        state: 'READY',
        growthCount: 1,
        missedRun: false,
        lastAttemptFailed: false,
        lastUpdatedAt: now.toISOString(),
        lastUpdatedAgeSeconds: 0,
        lastError: null,
      });
      expect(recovered.scenes.map((scene) => scene.id)).toEqual(['active']);
      expect(snapshotStore.map((s) => s.snapshotDate)).toEqual([
        '2026-12-06',
        '2026-12-07',
        '2026-12-08',
      ]);
    } finally {
      jest.useRealTimers();
    }
  });
});
