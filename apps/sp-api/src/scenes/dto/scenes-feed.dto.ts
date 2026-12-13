import { SceneStatusDto } from '../../scene-status/dto/scene-status.dto';
import { type DiscoverySource } from '../../providers/catalog/catalog-provider.util';
import { type CatalogMatchReason } from '../../providers/catalog/catalog-dedup.util';
import type {
  TpdbTrendingEvidence,
  TpdbTrendingState,
} from '../../tpdb-trending/tpdb-trending.types';

export class ScenesFeedTrendingStatusDto {
  provider!: 'TPDB';
  state!: TpdbTrendingState;
  trackedCount!: number;
  rankedCount!: number;
  growthCount!: number;
  lastUpdatedAt!: string | null;
  lastUpdatedAgeSeconds!: number | null;
  lastAttemptFailed!: boolean;
  missedRun!: boolean;
  lastError!: string | null;
}

export class ScenesFeedItemDto {
  id!: string;
  title!: string;
  description!: string | null;
  imageUrl!: string | null;
  cardImageUrl!: string | null;
  studioId!: string | null;
  studio!: string | null;
  studioImageUrl!: string | null;
  releaseDate!: string | null;
  duration!: number | null;
  type!: 'SCENE';
  source!: DiscoverySource;
  sources?: DiscoverySource[];
  viewUrl?: string;
  status!: SceneStatusDto;
  requestable!: boolean;
  trendingEvidence?: TpdbTrendingEvidence;
  /** Evidence for a merged cross-source identity; absent on single-source rows. */
  matchReasons?: CatalogMatchReason[];
}

export const SCENES_FEED_TOTAL_KINDS = [
  'EXACT',
  'ESTIMATED',
  'UNKNOWN',
] as const;
export type ScenesFeedTotalKind = (typeof SCENES_FEED_TOTAL_KINDS)[number];

export const SCENES_FEED_COVERAGE_STATES = [
  'OK',
  'FAILED',
  'DEGRADED',
  'EXCLUDED',
] as const;
export type ScenesFeedCoverageState =
  (typeof SCENES_FEED_COVERAGE_STATES)[number];

export const SCENES_FEED_COVERAGE_REASONS = [
  'RATE_LIMITED',
  'TIMEOUT',
  'UNAVAILABLE',
  'INCOMPLETE',
  'FILTER',
  'LIMIT',
  'BUILDING',
  'STALE',
  'UNSUPPORTED',
] as const;
export type ScenesFeedCoverageReason =
  (typeof SCENES_FEED_COVERAGE_REASONS)[number];

export class ScenesFeedCoverageDto {
  source!: DiscoverySource;
  state!: ScenesFeedCoverageState;
  reason?: ScenesFeedCoverageReason;
  retryAfterMs?: number;
}

export class ScenesFeedResponseDto {
  total!: number;
  page!: number;
  perPage!: number;
  hasMore!: boolean;
  items!: ScenesFeedItemDto[];
  trendingStatus?: ScenesFeedTrendingStatusDto;
  /** Present when the total is not exact (partial single-source page or combined feed). */
  totalKind?: ScenesFeedTotalKind;
  /** Opaque continuation token for the combined feed. */
  nextCursor?: string;
  /** True when a bounded scan stopped before a source was exhausted or a total could be proven. */
  limited?: boolean;
  coverage?: ScenesFeedCoverageDto[];
}
