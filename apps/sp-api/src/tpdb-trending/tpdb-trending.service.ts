import { Injectable, Logger } from '@nestjs/common';
import { Prisma, SyncJobStatus, type SyncState } from '@prisma/client';
import { SyncStateService } from '../indexing/sync-state.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  CatalogProviderService,
  type ConfiguredCatalogProvider,
} from '../providers/catalog/catalog-provider.service';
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
  type SceneWithTrendingEvidence,
  type TpdbTrendingEvidence,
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
  isValidIsoDate,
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
const PUBLICATION_TIMEOUT_MS = 60_000;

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

      const claimStartedAt = Date.now();
      const lease = await this.syncStateService.tryAcquireLease(
        TPDB_TRENDING_JOB_NAME,
        TPDB_TRENDING_LEASE_MS,
      );
      const startedAt = Date.now();
      // The shared claim reads the row back by job name. After a full lease
      // interval that read may return a successor's token.
      if (
        lease?.status !== SyncJobStatus.RUNNING ||
        !lease.startedAt ||
        !lease.leaseUntil ||
        startedAt - claimStartedAt >= TPDB_TRENDING_LEASE_MS ||
        lease.startedAt.getTime() < claimStartedAt ||
        lease.startedAt.getTime() > startedAt ||
        lease.leaseUntil.getTime() <= startedAt
      ) {
        return null;
      }

      const owner = {
        jobName: TPDB_TRENDING_JOB_NAME,
        status: SyncJobStatus.RUNNING,
        startedAt: lease.startedAt,
        leaseUntil: lease.leaseUntil,
      };
      let publicError = 'ThePornDB ranking could not be published.';
      try {
        const existingRows = await this.prisma.tpdbTrendingScene.findMany();
        const staged = await this.stageRefresh(
          provider,
          existingRows,
          now,
        ).catch((error: unknown) => {
          const message = error instanceof Error ? error.message : null;
          publicError =
            summarizeTrendingError(
              message && provider.apiKey
                ? message.replaceAll(provider.apiKey, '[redacted]')
                : message,
            ) ?? 'ThePornDB observations could not be refreshed.';
          throw error;
        });

        return await this.prisma.$transaction(
          async (tx) => {
            // Lock the lease row and fence off workers whose lease already expired.
            const claim = await tx.syncState.updateMany({
              where: {
                ...owner,
                leaseUntil: { equals: owner.leaseUntil, gt: new Date() },
              },
              data: { leaseUntil: owner.leaseUntil },
            });
            if (claim.count !== 1) {
              throw new Error('ThePornDB trending refresh lost its lease.');
            }

            const summary = await this.publishRefresh(tx, staged, now, lease);
            const finishedAt = new Date();
            await tx.syncState.update({
              where: { jobName: owner.jobName },
              data: {
                status: SyncJobStatus.SUCCEEDED,
                cursor: summary.snapshotDate,
                finishedAt,
                lastSuccessAt: finishedAt,
                leaseUntil: null,
                lastError: null,
                lastProcessedCount: summary.trackedCount,
                lastUpdatedCount: summary.snapshotsWritten,
                lastDurationMs: Date.now() - startedAt,
                lastRunReason: reason,
              },
            });
            return summary;
          },
          { timeout: PUBLICATION_TIMEOUT_MS },
        );
      } catch (error) {
        await this.prisma.syncState.updateMany({
          where: owner,
          data: {
            status: SyncJobStatus.FAILED,
            finishedAt: new Date(),
            leaseUntil: null,
            lastError: publicError,
          },
        });
        throw error;
      }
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

    const [syncState, rows, favoriteRows] = await this.prisma.$transaction(
      async (tx) => {
        const syncState = await tx.syncState.findUnique({
          where: { jobName: TPDB_TRENDING_JOB_NAME },
        });
        const rows = await tx.tpdbTrendingScene.findMany({
          include: {
            snapshots: {
              select: { snapshotDate: true, phashSubmissions: true },
              ...(syncState?.lastSuccessAt
                ? { where: { sampledAt: { lte: syncState.lastSuccessAt } } }
                : {}),
            },
          },
        });
        const favoriteRows = query.favorites
          ? await tx.catalogFavorite.findMany({
              where: { provider: 'TPDB' },
              select: { entityType: true, entityId: true },
            })
          : [];
        return [syncState, rows, favoriteRows] as const;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );

    const activeRows = rows.filter((row) =>
      isWithinReleaseWindow(row.releaseDate, cutoffDate, todayUtc),
    );
    const rankedRows = activeRows.filter((row) => row.snapshotCount >= 2);
    const trendingStatus = this.buildTrendingStatus(
      activeRows,
      rankedRows,
      syncState,
      now,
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

    const publishedDate = this.publishedSnapshotDate(syncState);
    const explicitCursor = isValidIsoDate(syncState?.cursor);
    return {
      total: sorted.length,
      scenes: pageRows.map((row) => {
        const rowDate =
          publishedDate ??
          (!syncState && row.lastSnapshotAt
            ? formatUtcDate(row.lastSnapshotAt)
            : null);
        const stats = computeSevenDayGrowth(
          rowDate
            ? row.snapshots.filter(
                (snapshot) => snapshot.snapshotDate <= rowDate,
              )
            : [],
        );
        const matchesRank =
          stats.snapshotCount === row.snapshotCount &&
          stats.sevenDayGrowth === row.sevenDayGrowth &&
          stats.latestPhashCount === row.latestPhashCount &&
          (!explicitCursor ||
            stats.evidence?.latestObservationDate === publishedDate);
        return this.toStashdbScene(
          row,
          matchesRank ? stats.evidence : undefined,
        );
      }),
      trendingStatus,
    };
  }

  private async stageRefresh(
    provider: ConfiguredCatalogProvider,
    existingRows: TpdbTrendingSceneRecord[],
    now: Date,
  ) {
    const todayUtc = formatUtcDate(now);
    const cutoffDate = subtractUtcDays(
      todayUtc,
      TPDB_TRENDING_RELEASE_WINDOW_DAYS,
    );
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

    for (const task of discoveryTasks) {
      const candidates = await this.executePaced(runState, task);
      for (const candidate of candidates) {
        if (
          isWithinReleaseWindow(candidate.releaseDate, cutoffDate, todayUtc)
        ) {
          this.mergeCandidate(candidateMap, candidate);
        }
      }
    }

    let purgedDeletedCount = 0;
    for (const row of existingActive) {
      if (candidateMap.has(row.tpdbSceneId)) {
        continue;
      }
      const candidate = await this.executePaced(runState, () =>
        this.tpdbAdapter.getSceneForTrending(row.tpdbSceneId, {
          baseUrl: provider.baseUrl,
          apiKey: provider.apiKey,
        }),
      );
      if (!candidate) {
        purgedDeletedCount += 1;
      } else if (candidate.id !== row.tpdbSceneId) {
        throw new Error(
          'ThePornDB returned an unexpected scene ID during refresh.',
        );
      } else if (
        isWithinReleaseWindow(candidate.releaseDate, cutoffDate, todayUtc)
      ) {
        this.mergeCandidate(candidateMap, candidate);
      }
    }

    const selected = selectBoundedPool(
      [...candidateMap.values()],
      cutoffDate,
      todayUtc,
      TPDB_TRENDING_POOL_LIMIT,
      previousActiveIds,
    );
    return {
      selected,
      existingRows,
      existingById,
      expiredCount,
      purgedDeletedCount,
      todayUtc,
    };
  }

  private async publishRefresh(
    tx: Prisma.TransactionClient,
    staged: Awaited<ReturnType<TpdbTrendingService['stageRefresh']>>,
    now: Date,
    previousPublication: Pick<SyncState, 'cursor' | 'lastSuccessAt'>,
  ): Promise<TpdbTrendingRefreshSummary> {
    const {
      selected,
      existingRows,
      existingById,
      expiredCount,
      purgedDeletedCount,
      todayUtc,
    } = staged;
    const retentionCutoff = subtractUtcDays(
      todayUtc,
      TPDB_TRENDING_SNAPSHOT_RETENTION_DAYS,
    );
    const selectedIds = new Set(selected.map((candidate) => candidate.id));
    const toRemoveIds = existingRows
      .map((row) => row.tpdbSceneId)
      .filter((id) => !selectedIds.has(id));

    if (toRemoveIds.length > 0) {
      await tx.tpdbTrendingScene.deleteMany({
        where: { tpdbSceneId: { in: toRemoveIds } },
      });
    }

    // Drop observations left by an older partial refresh before adding today's
    // samples. The timestamp also catches writes over an already published date.
    const publishedDate = this.publishedSnapshotDate(previousPublication);
    const lastSuccess = previousPublication.lastSuccessAt;
    await tx.tpdbTrendingSnapshot.deleteMany({
      where: publishedDate
        ? {
            OR: [
              { snapshotDate: { lt: retentionCutoff } },
              { snapshotDate: { gt: publishedDate } },
              ...(lastSuccess ? [{ sampledAt: { gt: lastSuccess } }] : []),
            ],
          }
        : {},
    });

    let snapshotsWritten = 0;
    for (const candidate of selected) {
      const existing = existingById.get(candidate.id);
      await tx.tpdbTrendingScene.upsert({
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

      await tx.tpdbTrendingSnapshot.upsert({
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

    const selectedIdList = [...selectedIds];
    const allSnapshots =
      selectedIdList.length > 0
        ? await tx.tpdbTrendingSnapshot.findMany({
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

      await tx.tpdbTrendingScene.update({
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
      purgedDeletedCount,
      snapshotDate: todayUtc,
    };
  }

  private mergeCandidate(
    target: Map<string, TpdbTrendingSceneCandidate>,
    candidate: TpdbTrendingSceneCandidate,
  ): void {
    const existing = target.get(candidate.id);
    if (!existing || candidate.phashSubmissions >= existing.phashSubmissions) {
      target.set(candidate.id, candidate);
    }
  }

  private publishedSnapshotDate(
    syncState: Pick<SyncState, 'cursor' | 'lastSuccessAt'> | null,
  ): string | null {
    if (isValidIsoDate(syncState?.cursor)) {
      return syncState.cursor;
    }
    return syncState?.lastSuccessAt
      ? formatUtcDate(syncState.lastSuccessAt)
      : null;
  }

  private buildTrendingStatus(
    activeRows: readonly TpdbTrendingSceneRecord[],
    rankedRows: readonly TpdbTrendingSceneRecord[],
    syncState: Pick<
      SyncState,
      'status' | 'cursor' | 'leaseUntil' | 'lastSuccessAt' | 'lastError'
    > | null,
    now: Date,
  ): TpdbTrendingStatus {
    const latestSample = activeRows.reduce<Date | null>(
      (latest, row) =>
        row.lastSnapshotAt && (!latest || row.lastSnapshotAt > latest)
          ? row.lastSnapshotAt
          : latest,
      null,
    );
    const lastSuccess = syncState ? syncState.lastSuccessAt : latestSample;
    const lastGoodDate =
      this.publishedSnapshotDate(syncState) ??
      (lastSuccess ? formatUtcDate(lastSuccess) : null);
    const todayUtc = formatUtcDate(now);
    const running = syncState?.status === SyncJobStatus.RUNNING;
    const liveAttempt =
      running && !!syncState.leaseUntil && syncState.leaseUntil > now;
    const abandonedAttempt = running && !liveAttempt;
    const lastAttemptFailed = syncState?.status === SyncJobStatus.FAILED;
    const missedRun =
      abandonedAttempt ||
      (lastGoodDate !== null &&
        (lastGoodDate < subtractUtcDays(todayUtc, 1) ||
          (lastGoodDate < todayUtc && !liveAttempt)));
    let state: TpdbTrendingState = rankedRows.length > 0 ? 'READY' : 'BUILDING';
    if (lastAttemptFailed || abandonedAttempt) {
      state = lastSuccess ? 'STALE' : 'FAILED';
    } else if (missedRun) {
      state = 'STALE';
    }

    return {
      provider: 'TPDB',
      state,
      trackedCount: activeRows.length,
      rankedCount: rankedRows.length,
      growthCount: rankedRows.filter((row) => row.sevenDayGrowth > 0).length,
      lastUpdatedAt: lastSuccess?.toISOString() ?? null,
      lastUpdatedAgeSeconds: lastSuccess
        ? Math.max(
            0,
            Math.floor((now.getTime() - lastSuccess.getTime()) / 1000),
          )
        : null,
      lastAttemptFailed,
      missedRun,
      lastError: lastAttemptFailed
        ? summarizeTrendingError(syncState.lastError)
        : abandonedAttempt
          ? 'ThePornDB refresh lease expired before publication.'
          : null,
    };
  }

  private toStashdbScene(
    row: TpdbTrendingSceneRecord,
    trendingEvidence: TpdbTrendingEvidence | undefined,
  ): SceneWithTrendingEvidence {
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
      ...(trendingEvidence ? { trendingEvidence } : {}),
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
              ? Math.min(
                  MAX_RETRY_WAIT_MS,
                  Math.max(1_000, error.retryAfterMs + 500),
                )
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
