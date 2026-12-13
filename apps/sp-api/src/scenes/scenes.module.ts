import { Module } from '@nestjs/common';
import { IntegrationsModule } from '../integrations/integrations.module';
import { LibraryModule } from '../library/library.module';
import { StashModule } from '../providers/stash/stash.module';
import { StashdbModule } from '../providers/stashdb/stashdb.module';
import { TpdbModule } from '../providers/tpdb/tpdb.module';
import { WhisparrModule } from '../providers/whisparr/whisparr.module';
import { SceneStatusModule } from '../scene-status/scene-status.module';
import { TpdbTrendingModule } from '../tpdb-trending/tpdb-trending.module';
import { DiscoveryCapabilitiesController } from '../discover/discovery-capabilities.controller';
import { ScenesController } from './scenes.controller';
import { ScenesService } from './scenes.service';

@Module({
  imports: [
    IntegrationsModule,
    LibraryModule,
    StashdbModule,
    TpdbModule,
    SceneStatusModule,
    StashModule,
    WhisparrModule,
    TpdbTrendingModule,
  ],
  controllers: [ScenesController, DiscoveryCapabilitiesController],
  providers: [ScenesService],
  exports: [ScenesService],
})
export class ScenesModule {}
