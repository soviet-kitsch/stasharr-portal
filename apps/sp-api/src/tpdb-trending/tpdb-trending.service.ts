import { Injectable, Logger } from '@nestjs/common';
import { SyncJobStatus } from '@prisma/client';
import { SyncStateService } from '../indexing/sync-state.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  CatalogProviderService,
  type ConfiguredCatalogProvider,
} from '../providers/catalog/catalog-provider.service';
import type { StashdbScene } from '../providers/stashdb/stashdb.adapter';
import {
  TpdbAdapter,
  TpdbRateLimitError,
  type TpdbTrendingSceneCandidate,
} from '../providers/tpdb/tpdb.adapter';
import {
  TPDB_TRENDING_FAILURE_BACKOFF_MS,
  TPDB_TRENDING_JOB_NAME,
  TPDB_TRENDING_LEASE_MS,
  TPDB_TRENDING_POOL_LIMIT,
  TPDB_TRENDING_RELEASE_WINDOW_DAYS,
  TPDB_TRENDING_SNAPSHOT_RETENTION_DAYS,
  type TpdbTrendingFeedQuery,
  type TpdbTrendingFeedResult,
  type TpdbTrendingRefreshSummary,
  type TpdbTrendingSceneRecord,
  type TpdbTrendingState,
  type TpdbTrendingStatus,
} from './tpdb-trending.types';
import {
  compareTrendingScenes,
  computeSevenDayGrowth,
  formatUtcDate,
  isWithinReleaseWindow,
  matchesTrendingFilters,
  selectBoundedPool,
  subtractUtcDays,
  summarizeTrendingError,
} from './tpdb-trending.util';

const DISCOVERY_RECENTLY_UPDATED_PAGES = 8;
const DISCOVERY_DATE_OFFSETS_DAYS = [0, 1, 3, 7, 14, 21, 30, 60] as const;
const BASE_REQUEST_INTERVAL_MS = 1_100;
const MAX_REQUEST_INTERVAL_MS = 3_500;
const MAX_RATE_LIMIT_RETRIES = 4;
const RATE_LIMIT_BACKOFF_MS = [5_000, 15_000, 35_000, 65_000] as const;
const MAX_RETRY_WAIT_MS = 120_000;

interface PacedRunState {
  currentIntervalMs: number;
  lastRequestStartedAt: number;
}

@Injectable()
export class TpdbTrendingService {
  private readonly logger = new Logger(TpdbTrendingService.name);
  private inFlightRefresh: Promise<TpdbTrendingRefreshSummary | null> | null =
    null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly catalogProviderService: CatalogProviderService,
    private readonly tpdbAdapter: TpdbAdapter,
    private readonly syncStateService: SyncStateService,
  ) {}

  triggerRefreshIfDue(reason: string): void {
    void this.refreshIfDue(reason).catch((error: unknown) => {
      this.logger.warn(
        `TPDB trending refresh failed (${reason}): ${
          error instanceof Error ? error.message : 'unknown error'
        }`,
      );
    });
  }

  async refreshIfDue(
    reason: string,
    now = new Date(),
  ): Promise<TpdbTrendingRefreshSummary | null> {
    if (this.inFlightRefresh) {
      return this.inFlightRefresh;
    }

    const provider =
      await this.catalogProviderService.getCatalogProviderByKeyOrNull('TPDB');
    if (!provider) {
      return null;
    }

    const syncState = await this.prisma.syncState?.findUnique?.({
      where: { jobName: TPDB_TRENDING_JOB_NAME },
    });
    const todayUtc = formatUtcDate(now);

    if (
      syncState?.status === SyncJobStatus.SUCCEEDED &&
      syncState.cursor === todayUtc
    ) {
      return null;
    }

    if (
      reason !== 'startup' &&
      syncState?.status === SyncJobStatus.FAILED &&
      syncState.finishedAt &&
      now.getTime() - syncState.finishedAt.getTime() <
        TPDB_TRENDING_FAILURE_BACKOFF_MS
    ) {
      return null;
    }

    return this.refresh(reason, now, provider);
  }

  async refresh(
    reason: string,
    now = new Date(),
    preloadedProvider?: ConfiguredCatalogProvider | null,
  ): Promise<TpdbTrendingRefreshSummary | null> {
    if (this.inFlightRefresh) {
      return this.inFlightRefresh;
    }

    const task = (async () => {
      const provider =
        preloadedProvider ??
        (await this.catalogProviderService.getCatalogProviderByKeyOrNull(
          'TPDB',
        ));
      if (!provider) {
        return null;
      }

      return this.syncStateService.runWithLease<TpdbTrendingRefreshSummary>(
        {
          jobName: TPDB_TRENDING_JOB_NAME,
          leaseMs: TPDB_TRENDING_LEASE_MS,
          onSuccess: (summary) => ({
            cursor: summary.snapshotDate,
            processedCount: summary.trackedCount,
            updatedCount: summary.snapshotsWritten,
            runReason: reason,
          }),
        },
        () => this.runRefresh(provider, now),
      );
    })();

    this.inFlightRefresh = task;
    try {
      return await task;
    } finally {
      if (this.inFlightRefresh === task) {
        this.inFlightRefresh = null;
      }
    }
  }

  async getTrendingScenesFeed(
    query: TpdbTrendingFeedQuery,
    now = new Date(),
  ): Promise<TpdbTrendingFeedResult> {
    const page = Math.max(1, Math.trunc(query.page || 1));
    const perPage = Math.max(1, Math.trunc(query.perPage || 24));
    const todayUtc = formatUtcDate(now);
    const cutoffDate = subtractUtcDays(
      todayUtc,
      TPDB_TRENDING_RELEASE_WINDOW_DAYS,
    );

    const [syncState, rows, favoriteRows] = await Promise.all([
      this.prisma.syncState?.findUnique?.({
        where: { jobName: TPDB_TRENDING_JOB_NAME },
      }) ?? Promise.resolve(null),
      this.prisma.tpdbTrendingScene.findMany(),
      query.favorites
        ? (this.prisma.catalogFavorite?.findMany?.({
            where: { provider: 'TPDB' },
            select: { entityType: true, entityId: true },
          }) ?? Promise.resolve([] as Array<{ entityType: string; entityId: string }>))
        : Promise.resolve([] as Array<{ entityType: string; entityId: string }>),
    ]);

    const activeRows = (rows as TpdbTrendingSceneRecord[]).filter((row) =>
      isWithinReleaseWindow(row.releaseDate, cutoffDate, todayUtc),
    );
    const rankedRows = activeRows.filter((row) => row.snapshotCount >= 2);
    const trendingStatus = this.buildTrendingStatus(
      activeRows,
      rankedRows.length,
      syncState,
    );

    if (rankedRows.length === 0) {
      return {
        total: 0,
        scenes: [],
        trendingStatus,
      };
    }

    const favPerformerIds = favoriteRows
      .filter((row) => row.entityType === 'PERFORMER')
      .map((row) => row.entityId);
    const favStudioIds = favoriteRows
      .filter((row) => row.entityType === 'STUDIO')
      .map((row) => row.entityId);

    const filtered = rankedRows.filter((row) =>
      matchesTrendingFilters(row, {
        studioIds: query.studioIds,
        performerIds: query.performerIds,
        performerMode: query.performerMode,
        tagFilter: query.tagFilter,
        favorites: query.favorites,
        favPerformerIds,
        favStudioIds,
      }),
    );

    const sorted = [...filtered].sort((a, b) =>
      compareTrendingScenes(a, b, query.direction),
    );
    const sliceStart = (page - 1) * perPage;
    const pageRows = sorted.slice(sliceStart, sliceStart + perPage);

    return {
      total: sorted.length,
      scenes: pageRows.map((row) => this.toStashdbScene(row)),
      trendingStatus,
    };
  }

  private async runRefresh(
    provider: ConfiguredCatalogProvider,
    now: Date,
  ): Promise<TpdbTrendingRefreshSummary> {
    const todayUtc = formatUtcDate(now);
    const cutoffDate = subtractUtcDays(
      todayUtc,
      TPDB_TRENDING_RELEASE_WINDOW_DAYS,
    );
    const retentionCutoff = subtractUtcDays(
      todayUtc,
      TPDB_TRENDING_SNAPSHOT_RETENTION_DAYS,
    );

    const existingRows =
      (await this.prisma.tpdbTrendingScene.findMany()) as TpdbTrendingSceneRecord[];
    const existingActive = existingRows.filter((row) =>
      isWithinReleaseWindow(row.releaseDate, cutoffDate, todayUtc),
    );
    const expiredCount = existingRows.length - existingActive.length;
    const previousActiveIds = new Set(
      existingActive.map((row) => row.tpdbSceneId),
    );
    const existingById = new Map(
      existingActive.map((row) => [row.tpdbSceneId, row]),
    );

    const discoveryTasks: Array<() => Promise<TpdbTrendingSceneCandidate[]>> =
      [];
    for (let page = 1; page <= DISCOVERY_RECENTLY_UPDATED_PAGES; page += 1) {
      discoveryTasks.push(() =>
        this.tpdbAdapter.fetchScenesForTrending(
          { baseUrl: provider.baseUrl, apiKey: provider.apiKey },
          {
            page,
            perPage: 25,
            orderBy: 'recently_updated',
            date: cutoffDate,
            dateOperation: '>=',
          },
        ),
      );
    }
    for (const offsetDays of DISCOVERY_DATE_OFFSETS_DAYS) {
      const targetDate = subtractUtcDays(todayUtc, offsetDays);
      discoveryTasks.push(() =>
        this.tpdbAdapter.fetchScenesForTrending(
          { baseUrl: provider.baseUrl, apiKey: provider.apiKey },
          {
            page: 1,
            perPage: 25,
            date: targetDate,
            dateOperation: '=',
          },
        ),
      );
    }

    const runState: PacedRunState = {
      currentIntervalMs: BASE_REQUEST_INTERVAL_MS,
      lastRequestStartedAt: 0,
    };

    const candidateMap = new Map<string, TpdbTrendingSceneCandidate>();
    let discoverySucceededPages = 0;
    let lastDiscoveryError: unknown = null;

    for (const task of discoveryTasks) {
      try {
        const candidates = await this.executePaced(runState, task);
        discoverySucceededPages += 1;
        for (const candidate of candidates) {
          if (
            isWithinReleaseWindow(candidate.releaseDate, cutoffDate, todayUtc)
          ) {
            this.mergeCandidate(candidateMap, candidate);
          }
        }
      } catch (error) {
        lastDiscoveryError = error;
      }
    }

    const missingActive = existingActive.filter(
      (row) => !candidateMap.has(row.tpdbSceneId),
    );
    const deletedIds = new Set<string>();
    const transientlyFailedIds = new Set<string>();
    let resampleFailures = 0;
    let lastResampleError: unknown = null;

    for (const row of missingActive) {
      try {
        const candidate = await this.executePaced(runState, () =>
          this.tpdbAdapter.getSceneForTrending(row.tpdbSceneId, {
            baseUrl: provider.baseUrl,
            apiKey: provider.apiKey,
          }),
        );
        if (!candidate) {
          deletedIds.add(row.tpdbSceneId);
        } else if (
          isWithinReleaseWindow(candidate.releaseDate, cutoffDate, todayUtc)
        ) {
          this.mergeCandidate(candidateMap, candidate);
        }
      } catch (error) {
        resampleFailures += 1;
        lastResampleError = error;
        transientlyFailedIds.add(row.tpdbSceneId);
        if (!candidateMap.has(row.tpdbSceneId)) {
          candidateMap.set(row.tpdbSceneId, this.toCarryForwardCandidate(row));
        }
      }
    }

    if (discoverySucceededPages === 0) {
      throw (
        lastDiscoveryError ??
        new Error('Failed to discover scenes from ThePornDB.')
      );
    }

    if (
      missingActive.length > 0 &&
      resampleFailures > 0 &&
      resampleFailures >= Math.ceil(missingActive.length * 0.5)
    ) {
      throw (
        lastResampleError ??
        new Error(
          `Majority of tracked ThePornDB scenes failed to refresh (${resampleFailures}/${missingActive.length}).`,
        )
      );
    }

    const selected = selectBoundedPool(
      [...candidateMap.values()],
      cutoffDate,
      todayUtc,
      TPDB_TRENDING_POOL_LIMIT,
      previousActiveIds,
    );
    const selectedIds = new Set(selected.map((candidate) => candidate.id));
    const toRemoveIds = existingRows
      .map((row) => row.tpdbSceneId)
      .filter((id) => !selectedIds.has(id));

    if (toRemoveIds.length > 0) {
      await this.prisma.tpdbTrendingScene.deleteMany({
        where: { tpdbSceneId: { in: toRemoveIds } },
      });
    }

    let snapshotsWritten = 0;
    for (const candidate of selected) {
      if (transientlyFailedIds.has(candidate.id)) {
        continue;
      }
      const existing = existingById.get(candidate.id);
      await this.prisma.tpdbTrendingScene.upsert({
        where: { tpdbSceneId: candidate.id },
        create: {
          tpdbSceneId: candidate.id,
          title: candidate.title,
          description: candidate.description,
          imageUrl: candidate.imageUrl,
          studioId: candidate.studioId,
          studioName: candidate.studioName,
          studioImageUrl: candidate.studioImageUrl,
          studioNetworkId: candidate.studioNetworkId,
          releaseDate: candidate.releaseDate,
          duration: candidate.duration,
          sourceUrls: candidate.sourceUrls,
          performerIds: candidate.performerIds,
          performerNames: candidate.performerNames,
          tagIds: candidate.tagIds,
          latestPhashCount: candidate.phashSubmissions,
          sevenDayGrowth: 0,
          snapshotCount: 1,
          firstSnapshotAt: existing?.firstSnapshotAt ?? now,
          lastSnapshotAt: now,
        },
        update: {
          title: candidate.title,
          description: candidate.description,
          imageUrl: candidate.imageUrl,
          studioId: candidate.studioId,
          studioName: candidate.studioName,
          studioImageUrl: candidate.studioImageUrl,
          studioNetworkId: candidate.studioNetworkId,
          releaseDate: candidate.releaseDate,
          duration: candidate.duration,
          sourceUrls: candidate.sourceUrls,
          performerIds: candidate.performerIds,
          performerNames: candidate.performerNames,
          tagIds: candidate.tagIds,
          latestPhashCount: candidate.phashSubmissions,
          lastSnapshotAt: now,
        },
      });

      await this.prisma.tpdbTrendingSnapshot.upsert({
        where: {
          tpdbSceneId_snapshotDate: {
            tpdbSceneId: candidate.id,
            snapshotDate: todayUtc,
          },
        },
        create: {
          tpdbSceneId: candidate.id,
          snapshotDate: todayUtc,
          phashSubmissions: candidate.phashSubmissions,
          sampledAt: now,
        },
        update: {
          phashSubmissions: candidate.phashSubmissions,
          sampledAt: now,
        },
      });
      snapshotsWritten += 1;
    }

    await this.prisma.tpdbTrendingSnapshot.deleteMany({
      where: { snapshotDate: { lt: retentionCutoff } },
    });

    const selectedIdList = [...selectedIds];
    const allSnapshots =
      selectedIdList.length > 0
        ? await this.prisma.tpdbTrendingSnapshot.findMany({
            where: { tpdbSceneId: { in: selectedIdList } },
            orderBy: [{ snapshotDate: 'asc' }],
          })
        : [];

    const snapshotsByScene = new Map<
      string,
      Array<{ snapshotDate: string; phashSubmissions: number; sampledAt: Date }>
    >();
    for (const snap of allSnapshots) {
      const list = snapshotsByScene.get(snap.tpdbSceneId) ?? [];
      list.push({
        snapshotDate: snap.snapshotDate,
        phashSubmissions: snap.phashSubmissions,
        sampledAt: snap.sampledAt,
      });
      snapshotsByScene.set(snap.tpdbSceneId, list);
    }

    let rankedCount = 0;
    for (const candidate of selected) {
      const snaps = snapshotsByScene.get(candidate.id) ?? [];
      const stats = computeSevenDayGrowth(snaps);
      if (stats.snapshotCount >= 2) {
        rankedCount += 1;
      }
      const existing = existingById.get(candidate.id);
      const firstSnapshotAt =
        existing?.firstSnapshotAt ?? snaps[0]?.sampledAt ?? now;
      const lastSnapshotAt =
        snaps.length > 0
          ? snaps[snaps.length - 1].sampledAt
          : (existing?.lastSnapshotAt ?? now);

      await this.prisma.tpdbTrendingScene.update({
        where: { tpdbSceneId: candidate.id },
        data: {
          latestPhashCount: stats.latestPhashCount,
          sevenDayGrowth: stats.sevenDayGrowth,
          snapshotCount: stats.snapshotCount,
          firstSnapshotAt,
          lastSnapshotAt,
        },
      });
    }

    return {
      trackedCount: selected.length,
      rankedCount,
      snapshotsWritten,
      prunedExpiredCount: expiredCount,
      purgedDeletedCount: deletedIds.size,
      snapshotDate: todayUtc,
    };
  }

  private toCarryForwardCandidate(
    row: TpdbTrendingSceneRecord,
  ): TpdbTrendingSceneCandidate {
    return {
      id: row.tpdbSceneId,
      title: row.title,
      description: row.description,
      imageUrl: row.imageUrl,
      studioId: row.studioId,
      studioName: row.studioName,
      studioImageUrl: row.studioImageUrl,
      studioNetworkId: row.studioNetworkId,
      releaseDate: row.releaseDate,
      duration: row.duration,
      sourceUrls: row.sourceUrls,
      performerIds: row.performerIds,
      performerNames: row.performerNames,
      tagIds: row.tagIds,
      phashSubmissions: row.latestPhashCount,
    };
  }

  private mergeCandidate(
    target: Map<string, TpdbTrendingSceneCandidate>,
    candidate: TpdbTrendingSceneCandidate,
  ): void {
    const existing = target.get(candidate.id);
    if (
      !existing ||
      candidate.phashSubmissions >= existing.phashSubmissions
    ) {
      target.set(candidate.id, candidate);
    }
  }

  private buildTrendingStatus(
    activeRows: readonly TpdbTrendingSceneRecord[],
    rankedCount: number,
    syncState: {
      status?: SyncJobStatus | null;
      lastSuccessAt?: Date | null;
      lastError?: string | null;
    } | null,
  ): TpdbTrendingStatus {
    let latestSample: Date | null = null;
    for (const row of activeRows) {
      if (
        row.lastSnapshotAt &&
        (!latestSample || row.lastSnapshotAt > latestSample)
      ) {
        latestSample = row.lastSnapshotAt;
      }
    }

    const lastUpdatedAt =
      syncState?.lastSuccessAt?.toISOString() ??
      latestSample?.toISOString() ??
      null;

    const isStale =
      rankedCount > 0 &&
      syncState?.status === SyncJobStatus.FAILED &&
      !!syncState.lastError;
    const state: TpdbTrendingState =
      rankedCount === 0 ? 'BUILDING' : isStale ? 'STALE' : 'READY';

    return {
      provider: 'TPDB',
      state,
      trackedCount: activeRows.length,
      rankedCount,
      lastUpdatedAt,
      lastError: isStale ? summarizeTrendingError(syncState?.lastError) : null,
    };
  }

  private toStashdbScene(row: TpdbTrendingSceneRecord): StashdbScene {
    return {
      id: row.tpdbSceneId,
      title: row.title,
      details: row.description,
      imageUrl: row.imageUrl,
      studioId: row.studioId,
      studioName: row.studioName,
      studioImageUrl: row.studioImageUrl,
      date: row.releaseDate,
      releaseDate: row.releaseDate,
      productionDate: null,
      duration: row.duration,
      ...(row.sourceUrls.length > 0 ? { sourceUrls: row.sourceUrls } : {}),
      ...(row.performerNames.length > 0
        ? { performerNames: row.performerNames }
        : {}),
    };
  }
  protected sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private async executePaced<T>(
    runState: PacedRunState,
    operation: () => Promise<T>,
  ): Promise<T> {
    for (let attempt = 0; attempt <= MAX_RATE_LIMIT_RETRIES; attempt += 1) {
      if (runState.lastRequestStartedAt > 0) {
        const elapsedMs = Date.now() - runState.lastRequestStartedAt;
        const waitMs = runState.currentIntervalMs - elapsedMs;
        if (waitMs > 0) {
          await this.sleep(waitMs);
        }
      }

      runState.lastRequestStartedAt = Date.now();
      try {
        return await operation();
      } catch (error) {
        if (
          error instanceof TpdbRateLimitError &&
          attempt < MAX_RATE_LIMIT_RETRIES
        ) {
          const backoffMs =
            error.retryAfterMs !== null
              ? Math.min(MAX_RETRY_WAIT_MS, Math.max(1_000, error.retryAfterMs + 500))
              : RATE_LIMIT_BACKOFF_MS[
                  Math.min(attempt, RATE_LIMIT_BACKOFF_MS.length - 1)
                ];
          runState.currentIntervalMs = Math.min(
            MAX_REQUEST_INTERVAL_MS,
            Math.max(runState.currentIntervalMs * 2, 2_200),
          );
          this.logger.warn(
            `ThePornDB rate limited trending refresh (attempt ${attempt + 1}/${MAX_RATE_LIMIT_RETRIES + 1}); waiting ${backoffMs}ms (interval ${runState.currentIntervalMs}ms).`,
          );
          await this.sleep(backoffMs);
          runState.lastRequestStartedAt = 0;
          continue;
        }
        throw error;
      }
    }

    throw new Error('TPDB rate-limit retry loop exhausted.');
  }
}
