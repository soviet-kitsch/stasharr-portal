import { DiscoverResponseDto } from '../../discover/dto/discover-item.dto';

/**
 * Additive honesty flags for a performer detail-scene page. The legacy numeric
 * `total` is unchanged; when `totalKind` is absent an exact total is implied.
 */
export type FeedTotalKind = 'EXACT' | 'ESTIMATED' | 'UNKNOWN';

export interface PerformerScenesResponseDto extends DiscoverResponseDto {
  totalKind?: FeedTotalKind;
  /** True when a bounded or failed source slice means the page is partial. */
  limited?: boolean;
}
