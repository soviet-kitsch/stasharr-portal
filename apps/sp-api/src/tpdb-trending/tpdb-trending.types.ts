import type { StashdbTrendingScenesResult } from '../providers/stashdb/stashdb.adapter';

export const TPDB_TRENDING_JOB_NAME = 'tpdb-trending-refresh';
export const TPDB_TRENDING_POOL_LIMIT = 300;
export const TPDB_TRENDING_RELEASE_WINDOW_DAYS = 90;
export const TPDB_TRENDING_GROWTH_WINDOW_DAYS = 7;
export const TPDB_TRENDING_SNAPSHOT_RETENTION_DAYS = 14;
export const TPDB_TRENDING_LEASE_MS = 15 * 60_000;
export const TPDB_TRENDING_FAILURE_BACKOFF_MS = 60 * 60_000;

export type TpdbTrendingState = 'BUILDING' | 'READY' | 'STALE';

export interface TpdbTrendingStatus {
  provider: 'TPDB';
  state: TpdbTrendingState;
  trackedCount: number;
  rankedCount: number;
  lastUpdatedAt: string | null;
  lastError: string | null;
}

export interface TpdbTrendingFeedQuery {
  page: number;
  perPage: number;
  direction: 'ASC' | 'DESC';
  studioIds?: string[];
  performerIds?: string[];
  performerMode?: 'OR' | 'AND';
  tagFilter?: {
    tagIds: string[];
    mode: 'OR' | 'AND';
  };
  favorites?: 'ALL' | 'PERFORMER' | 'STUDIO';
}

export interface TpdbTrendingFeedResult extends StashdbTrendingScenesResult {
  trendingStatus: TpdbTrendingStatus;
}

export interface TpdbTrendingRefreshSummary {
  trackedCount: number;
  rankedCount: number;
  snapshotsWritten: number;
  prunedExpiredCount: number;
  purgedDeletedCount: number;
  snapshotDate: string;
}

export interface TpdbTrendingSceneRecord {
  tpdbSceneId: string;
  title: string;
  description: string | null;
  imageUrl: string | null;
  studioId: string | null;
  studioName: string | null;
  studioImageUrl: string | null;
  studioNetworkId: string | null;
  releaseDate: string | null;
  duration: number | null;
  sourceUrls: string[];
  performerIds: string[];
  performerNames: string[];
  tagIds: string[];
  latestPhashCount: number;
  sevenDayGrowth: number;
  snapshotCount: number;
  firstSnapshotAt: Date | null;
  lastSnapshotAt: Date | null;
}
