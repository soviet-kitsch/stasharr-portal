import { type DiscoverySource } from '../../providers/catalog/catalog-provider.util';
import { PerformerGender } from './performers-query.dto';

export interface PerformerFeedItemDto {
  id: string;
  name: string;
  gender: PerformerGender | null;
  sceneCount: number;
  /** Present only when the provider omitted the count; `sceneCount` is then 0. */
  sceneCountKnown?: false;
  isFavorite: boolean;
  imageUrl: string | null;
  cardImageUrl: string | null;
  source?: DiscoverySource;
  sources?: DiscoverySource[];
  viewUrl?: string;
}
