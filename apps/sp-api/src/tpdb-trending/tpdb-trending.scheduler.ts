import { Injectable, OnApplicationBootstrap } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { TpdbTrendingService } from './tpdb-trending.service';

@Injectable()
export class TpdbTrendingScheduler implements OnApplicationBootstrap {
  constructor(private readonly tpdbTrendingService: TpdbTrendingService) {}

  onApplicationBootstrap(): void {
    this.tpdbTrendingService.triggerRefreshIfDue('startup');
  }

  @Interval(15 * 60_000)
  handleTrendingRefresh(): void {
    this.tpdbTrendingService.triggerRefreshIfDue('interval');
  }
}
