import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import {
  DISCOVERY_SOURCE_FILTERS,
  type DiscoverySourceFilter,
} from '../../providers/catalog/catalog-provider.util';

export class PerformerStudiosQueryDto {
  @IsOptional()
  @IsIn(DISCOVERY_SOURCE_FILTERS)
  source?: DiscoverySourceFilter;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  query?: string;
}
