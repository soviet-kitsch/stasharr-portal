import { type DiscoverySource } from '../../providers/catalog/catalog-provider.util';

export interface StudioFeedChildDto {
  id: string;
  name: string;
}

export interface StudioFeedItemDto {
  id: string;
  name: string;
  isFavorite: boolean;
  isNetworkFavorite: boolean;
  canFavoriteNetwork: boolean;
  imageUrl: string | null;
  parentStudio: StudioFeedChildDto | null;
  childStudios: StudioFeedChildDto[];
  source?: DiscoverySource;
  sources?: DiscoverySource[];
  viewUrl?: string;
}
