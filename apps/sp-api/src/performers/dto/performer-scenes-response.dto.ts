import {
  DiscoverItemDto,
  DiscoverResponseDto,
} from '../../discover/dto/discover-item.dto';
import { type CatalogMatchReason } from '../../providers/catalog/catalog-dedup.util';

/**
 * Additive honesty flags for a performer detail-scene page. The legacy numeric
 * `total` is unchanged; when `totalKind` is absent an exact total is implied.
 */
export type FeedTotalKind = 'EXACT' | 'ESTIMATED' | 'UNKNOWN';

export interface PerformerSceneItemDto extends DiscoverItemDto {
  /** Evidence for a merged cross-source identity; absent on single-source rows. */
  matchReasons?: CatalogMatchReason[];
}

export interface PerformerScenesResponseDto extends Omit<
  DiscoverResponseDto,
  'items'
> {
  items: PerformerSceneItemDto[];
  totalKind?: FeedTotalKind;
  /** True when a bounded or failed source slice means the page is partial. */
  limited?: boolean;
}
