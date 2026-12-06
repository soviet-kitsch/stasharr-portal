import { Module } from '@nestjs/common';
import { IndexingModule } from '../indexing/indexing.module';
import { IntegrationsModule } from '../integrations/integrations.module';
import { TpdbModule } from '../providers/tpdb/tpdb.module';
import { TpdbTrendingScheduler } from './tpdb-trending.scheduler';
import { TpdbTrendingService } from './tpdb-trending.service';

@Module({
  imports: [IntegrationsModule, IndexingModule, TpdbModule],
  providers: [TpdbTrendingService, TpdbTrendingScheduler],
  exports: [TpdbTrendingService],
})
export class TpdbTrendingModule {}
