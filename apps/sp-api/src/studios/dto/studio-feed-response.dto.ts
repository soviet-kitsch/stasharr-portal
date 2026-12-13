import { StudioFeedItemDto } from './studio-feed-item.dto';

/**
 * Additive honesty flags. `total` remains the legacy number and a valid zero is
 * still `0`; when `totalKind` is absent an exact total is implied.
 */
export type StudioFeedTotalKind = 'EXACT' | 'ESTIMATED' | 'UNKNOWN';

export interface StudioFeedResponseDto {
  total: number;
  page: number;
  perPage: number;
  hasMore: boolean;
  items: StudioFeedItemDto[];
  totalKind?: StudioFeedTotalKind;
  /** True when a bounded local pool could not cover the advertised order. */
  limited?: boolean;
}
