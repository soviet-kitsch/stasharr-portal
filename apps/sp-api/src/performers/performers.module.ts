import { Module } from '@nestjs/common';
import { IntegrationsModule } from '../integrations/integrations.module';
import { StashdbModule } from '../providers/stashdb/stashdb.module';
import { StashModule } from '../providers/stash/stash.module';
import { ScenesModule } from '../scenes/scenes.module';
import { TpdbModule } from '../providers/tpdb/tpdb.module';
import { SceneStatusModule } from '../scene-status/scene-status.module';
import { PerformersController } from './performers.controller';
import { PerformersService } from './performers.service';

@Module({
  imports: [
    IntegrationsModule,
    StashdbModule,
    TpdbModule,
    SceneStatusModule,
    StashModule,
    ScenesModule,
  ],
  controllers: [PerformersController],
  providers: [PerformersService],
})
export class PerformersModule {}
