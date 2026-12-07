import { SyncJobStatus } from '@prisma/client';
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

describe('TpdbTrendingService', () => {
  let sceneStore: Map<string, TpdbTrendingSceneRecord>;
  let snapshotStore: Array<{
    id: string;
    tpdbSceneId: string;
    snapshotDate: string;
    phashSubmissions: number;
    sampledAt: Date;
  }>;
  let syncStateRow: {
    jobName: string;
    status: SyncJobStatus;
    cursor: string | null;
    finishedAt: Date | null;
    lastSuccessAt: Date | null;
    lastError: string | null;
  } | null;
  let catalogFavorites: Array<{ entityType: string; entityId: string }>;

  let prisma: PrismaService;
  let catalogProviderService: CatalogProviderService;
  let tpdbAdapter: TpdbAdapter;
  let syncStateService: SyncStateService;
  let service: TpdbTrendingService;
  let sleepSpy: jest.SpyInstance;

  beforeEach(() => {
    sceneStore = new Map();
    snapshotStore = [];
    syncStateRow = null;
    catalogFavorites = [];

    const tpdbTrendingScene = {
      findMany: jest.fn(async () => [...sceneStore.values()]),
      deleteMany: jest.fn(async ({ where }: { where: { tpdbSceneId: { in: string[] } } }) => {
        for (const id of where.tpdbSceneId.in) {
          sceneStore.delete(id);
          snapshotStore = snapshotStore.filter((s) => s.tpdbSceneId !== id);
        }
        return { count: where.tpdbSceneId.in.length };
      }),
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const existing = sceneStore.get(where.tpdbSceneId);
        const next: TpdbTrendingSceneRecord = existing
          ? { ...existing, ...update }
          : { ...create };
        sceneStore.set(where.tpdbSceneId, next);
        return next;
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const existing = sceneStore.get(where.tpdbSceneId);
        if (!existing) {
          throw new Error(`Missing scene ${where.tpdbSceneId}`);
        }
        const next = { ...existing, ...data };
        sceneStore.set(where.tpdbSceneId, next);
        return next;
      }),
    };

    const tpdbTrendingSnapshot = {
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const key = where.tpdbSceneId_snapshotDate;
        const idx = snapshotStore.findIndex(
          (s) =>
            s.tpdbSceneId === key.tpdbSceneId &&
            s.snapshotDate === key.snapshotDate,
        );
        if (idx >= 0) {
          snapshotStore[idx] = { ...snapshotStore[idx], ...update };
          return snapshotStore[idx];
        }
        const created = {
          id: `snap-${snapshotStore.length + 1}`,
          ...create,
        };
        snapshotStore.push(created);
        return created;
      }),
      deleteMany: jest.fn(async ({ where }: { where: { snapshotDate: { lt: string } } }) => {
        const before = snapshotStore.length;
        snapshotStore = snapshotStore.filter(
          (s) => s.snapshotDate >= where.snapshotDate.lt,
        );
        return { count: before - snapshotStore.length };
      }),
      findMany: jest.fn(async ({ where }: { where: { tpdbSceneId: { in: string[] } } }) => {
        const allowed = new Set(where.tpdbSceneId.in);
        return snapshotStore
          .filter((s) => allowed.has(s.tpdbSceneId))
          .sort((a, b) => a.snapshotDate.localeCompare(b.snapshotDate));
      }),
    };

    prisma = {
      syncState: {
        findUnique: jest.fn(async () => syncStateRow),
      },
      catalogFavorite: {
        findMany: jest.fn(async () => catalogFavorites),
      },
      tpdbTrendingScene,
      tpdbTrendingSnapshot,
    } as unknown as PrismaService;

    catalogProviderService = {
      getCatalogProviderByKeyOrNull: jest.fn(async (key: string) =>
        key === 'TPDB'
          ? {
              integrationType: 'TPDB',
              providerKey: 'TPDB',
              label: 'ThePornDB',
              baseUrl: 'https://api.theporndb.net',
              apiKey: 'tpdb-key',
            }
          : null,
      ),
    } as unknown as CatalogProviderService;

    tpdbAdapter = {
      fetchScenesForTrending: jest.fn().mockResolvedValue([]),
      getSceneForTrending: jest.fn().mockResolvedValue(null),
    } as unknown as TpdbAdapter;

    syncStateService = {
      runWithLease: jest.fn(async (config: any, handler: () => Promise<any>) => {
        try {
          const result = await handler();
          const successMeta = config.onSuccess?.(result, { durationMs: 10 });
          syncStateRow = {
            jobName: TPDB_TRENDING_JOB_NAME,
            status: SyncJobStatus.SUCCEEDED,
            cursor: successMeta?.cursor ?? null,
            finishedAt: new Date(),
            lastSuccessAt: new Date(),
            lastError: null,
          };
          return result;
        } catch (error) {
          syncStateRow = {
            jobName: TPDB_TRENDING_JOB_NAME,
            status: SyncJobStatus.FAILED,
            cursor: syncStateRow?.cursor ?? null,
            finishedAt: new Date(),
            lastSuccessAt: syncStateRow?.lastSuccessAt ?? null,
            lastError: error instanceof Error ? error.message : String(error),
          };
          throw error;
        }
      }),
    } as unknown as SyncStateService;

    service = new TpdbTrendingService(
      prisma,
      catalogProviderService,
      tpdbAdapter,
      syncStateService,
    );
    sleepSpy = jest
      .spyOn(
        service as unknown as { sleep: (ms: number) => Promise<void> },
        'sleep',
      )
      .mockResolvedValue(undefined);
  });

  it('skips refreshIfDue when TPDB is unavailable, already sampled today, or in failure backoff', async () => {
    (
      catalogProviderService.getCatalogProviderByKeyOrNull as jest.Mock
    ).mockResolvedValueOnce(null);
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
    expect(syncStateService.runWithLease).not.toHaveBeenCalled();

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
    expect(syncStateService.runWithLease).not.toHaveBeenCalled();
  });

  it('collects Day 1 baseline (BUILDING), then computes Day 2+ growth (READY) and re-samples missing scenes', async () => {
    const fetchMock = tpdbAdapter.fetchScenesForTrending as jest.Mock;
    const resampleMock = tpdbAdapter.getSceneForTrending as jest.Mock;

    // Day 1 discovery: scene-a has 5, scene-b has 2, plus an out-of-window future scene.
    fetchMock.mockResolvedValueOnce([
      makeCandidate({ id: 'scene-a', releaseDate: '2026-11-30', phashSubmissions: 5 }),
      makeCandidate({ id: 'scene-b', releaseDate: '2026-12-01', phashSubmissions: 2 }),
      makeCandidate({ id: 'future', releaseDate: '2029-01-01', phashSubmissions: 99 }),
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
      makeCandidate({ id: 'scene-a', releaseDate: '2026-11-30', phashSubmissions: 7 }),
    ]);
    resampleMock.mockResolvedValueOnce(
      makeCandidate({ id: 'scene-b', releaseDate: '2026-12-01', phashSubmissions: 12 }),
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
    const fetchMock = tpdbAdapter.fetchScenesForTrending as jest.Mock;
    const resampleMock = tpdbAdapter.getSceneForTrending as jest.Mock;

    fetchMock.mockResolvedValueOnce([
      makeCandidate({ id: 'scene-a', releaseDate: '2026-12-01', phashSubmissions: 3 }),
    ]);
    await service.refresh('day1', new Date('2026-12-06T10:00:00Z'));

    fetchMock.mockResolvedValueOnce([]);
    resampleMock.mockResolvedValueOnce(
      makeCandidate({ id: 'scene-a', releaseDate: '2026-12-01', phashSubmissions: 9 }),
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
    expect(staleFeed.trendingStatus.lastError).toBe('TPDB HTTP 503 Bearer [redacted]');
    expect(staleFeed.trendingStatus.lastUpdatedAt).toBeTruthy();
    expect(staleFeed.scenes.map((scene) => scene.id)).toEqual(['scene-a']);
  });

  it('applies studio, performer, tag, and favorite filters before paginating ranked scenes', async () => {
    const fetchMock = tpdbAdapter.fetchScenesForTrending as jest.Mock;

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
    const fetchMock = tpdbAdapter.fetchScenesForTrending as jest.Mock;
    const resampleMock = tpdbAdapter.getSceneForTrending as jest.Mock;

    // Seed an expired scene (>90d) and a deleted scene (404 on resample)
    fetchMock.mockResolvedValueOnce([
      makeCandidate({ id: 'soon-expired', releaseDate: '2026-09-07', phashSubmissions: 5 }),
      makeCandidate({ id: 'to-delete', releaseDate: '2026-11-25', phashSubmissions: 4 }),
      makeCandidate({ id: 'active', releaseDate: '2026-12-01', phashSubmissions: 2 }),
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
      makeCandidate({ id: 'active', releaseDate: '2026-12-01', phashSubmissions: 8 }),
    ]);
    resampleMock.mockImplementation(async (id: string) =>
      id === 'to-delete' ? null : makeCandidate({ id, releaseDate: '2026-12-01', phashSubmissions: 1 }),
    );

    const summary = await service.refresh('day2', new Date('2026-12-07T10:00:00Z'));
    expect(summary).toMatchObject({
      trackedCount: 1,
      rankedCount: 1,
      prunedExpiredCount: 1,
      purgedDeletedCount: 1,
    });
    expect([...sceneStore.keys()]).toEqual(['active']);
    expect(snapshotStore.some((s) => s.snapshotDate === '2026-11-20')).toBe(false);
  });

  it('preserves a tracked scene and its prior snapshots without fabricating a snapshot on transient minority resample failure', async () => {
    const fetchMock = tpdbAdapter.fetchScenesForTrending as jest.Mock;
    const resampleMock = tpdbAdapter.getSceneForTrending as jest.Mock;

    fetchMock.mockResolvedValueOnce([
      makeCandidate({ id: 'scene-1', releaseDate: '2026-12-01', phashSubmissions: 3 }),
      makeCandidate({ id: 'scene-2', releaseDate: '2026-12-01', phashSubmissions: 4 }),
      makeCandidate({ id: 'scene-3', releaseDate: '2026-12-01', phashSubmissions: 5 }),
    ]);
    await service.refresh('day1', new Date('2026-12-06T10:00:00Z'));

    fetchMock.mockReset().mockResolvedValue([]);
    resampleMock.mockImplementation(async (id: string) => {
      if (id === 'scene-3') {
        throw new Error('TPDB HTTP 502');
      }
      return makeCandidate({
        id,
        releaseDate: '2026-12-01',
        phashSubmissions: id === 'scene-1' ? 8 : 9,
      });
    });

    const summary = await service.refresh('day2', new Date('2026-12-07T10:00:00Z'));
    expect(summary).toMatchObject({
      trackedCount: 3,
      rankedCount: 2,
      snapshotsWritten: 2,
      purgedDeletedCount: 0,
      snapshotDate: '2026-12-07',
    });

    expect(sceneStore.has('scene-3')).toBe(true);
    expect(
      snapshotStore.filter((s) => s.tpdbSceneId === 'scene-3').map((s) => s.snapshotDate),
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
    expect(syncStateService.runWithLease).not.toHaveBeenCalled();

    const result = await service.refreshIfDue('startup', now);
    expect(syncStateService.runWithLease).toHaveBeenCalledTimes(1);
    expect(result?.snapshotDate).toBe('2026-12-06');
  });

  it('retries TpdbRateLimitError honoring retryAfterMs and slows pacing for subsequent requests', async () => {
    const fetchMock = tpdbAdapter.fetchScenesForTrending as jest.Mock;
    const resampleMock = tpdbAdapter.getSceneForTrending as jest.Mock;

    fetchMock.mockResolvedValueOnce([
      makeCandidate({ id: 'scene-a', releaseDate: '2026-12-01', phashSubmissions: 10 }),
      makeCandidate({ id: 'scene-b', releaseDate: '2026-12-01', phashSubmissions: 3 }),
    ]);
    await service.refresh('day1', new Date('2026-12-06T10:00:00Z'));

    sleepSpy.mockClear();
    fetchMock.mockReset().mockResolvedValue([]);

    let attemptsA = 0;
    resampleMock.mockImplementation(async (id: string) => {
      if (id === 'scene-a' && attemptsA === 0) {
        attemptsA += 1;
        throw new TpdbRateLimitError(8_000);
      }
      return makeCandidate({ id, releaseDate: '2026-12-01', phashSubmissions: 9 });
    });

    const summary = await service.refresh('startup', new Date('2026-12-07T10:00:00Z'));
    expect(summary).toMatchObject({
      trackedCount: 2,
      rankedCount: 2,
      snapshotsWritten: 2,
      snapshotDate: '2026-12-07',
    });

    const sleepDurations = sleepSpy.mock.calls.map(([ms]) => ms as number);
    expect(sleepDurations).toContain(8_500);
    expect(sleepDurations.some((ms) => ms >= 2_000 && ms <= 2_200)).toBe(true);
  });

  it('uses exponential backoff when 429 has no Retry-After and fails after exhausting retries', async () => {
    const fetchMock = tpdbAdapter.fetchScenesForTrending as jest.Mock;
    const resampleMock = tpdbAdapter.getSceneForTrending as jest.Mock;

    fetchMock.mockResolvedValueOnce([
      makeCandidate({ id: 'scene-a', releaseDate: '2026-12-01', phashSubmissions: 2 }),
    ]);
    await service.refresh('day1', new Date('2026-12-06T10:00:00Z'));

    sleepSpy.mockClear();
    fetchMock.mockReset().mockResolvedValue([]);
    resampleMock.mockRejectedValue(new TpdbRateLimitError(null));

    await expect(
      service.refresh('startup', new Date('2026-12-07T10:00:00Z')),
    ).rejects.toThrow(TpdbRateLimitError);

    expect(resampleMock).toHaveBeenCalledTimes(5);
    const sleepDurations = sleepSpy.mock.calls.map(([ms]) => ms as number);
    expect(sleepDurations).toEqual(
      expect.arrayContaining([5_000, 15_000, 35_000, 65_000]),
    );
  });
});
