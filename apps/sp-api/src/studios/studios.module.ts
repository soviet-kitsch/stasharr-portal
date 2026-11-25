import { Module } from '@nestjs/common';
import { IntegrationsModule } from '../integrations/integrations.module';
import { StashdbModule } from '../providers/stashdb/stashdb.module';
import { TpdbModule } from '../providers/tpdb/tpdb.module';
import { StudiosController } from './studios.controller';
import { StudiosService } from './studios.service';

@Module({
  imports: [IntegrationsModule, StashdbModule, TpdbModule],
  controllers: [StudiosController],
  providers: [StudiosService],
})
export class StudiosModule {}
