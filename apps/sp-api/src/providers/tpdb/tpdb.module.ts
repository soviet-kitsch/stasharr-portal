import { Module } from '@nestjs/common';
import { TpdbAdapter } from './tpdb.adapter';

@Module({
  providers: [TpdbAdapter],
  exports: [TpdbAdapter],
})
export class TpdbModule {}
