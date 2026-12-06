import { SceneStatusDto } from '../../scene-status/dto/scene-status.dto';
import { type DiscoverySource } from '../../providers/catalog/catalog-provider.util';
import type { TpdbTrendingState } from '../../tpdb-trending/tpdb-trending.types';

export class ScenesFeedTrendingStatusDto {
  provider!: 'TPDB';
  state!: TpdbTrendingState;
  trackedCount!: number;
  rankedCount!: number;
  lastUpdatedAt!: string | null;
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
}

export class ScenesFeedResponseDto {
  total!: number;
  page!: number;
  perPage!: number;
  hasMore!: boolean;
  items!: ScenesFeedItemDto[];
  trendingStatus?: ScenesFeedTrendingStatusDto;
}
