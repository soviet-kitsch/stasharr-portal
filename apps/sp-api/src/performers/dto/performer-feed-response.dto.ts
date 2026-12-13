import { PerformerFeedItemDto } from './performer-feed-item.dto';

/**
 * Additive honesty flags. `total` remains the legacy number and a valid zero is
 * still `0`; when `totalKind` is absent an exact total is implied.
 */
export type PerformerFeedTotalKind = 'EXACT' | 'ESTIMATED' | 'UNKNOWN';

export interface PerformerFeedResponseDto {
  total: number;
  page: number;
  perPage: number;
  hasMore: boolean;
  items: PerformerFeedItemDto[];
  totalKind?: PerformerFeedTotalKind;
  /** True when a bounded local pool or window could not cover the slice. */
  limited?: boolean;
}
