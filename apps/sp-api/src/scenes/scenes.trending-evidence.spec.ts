import type { ConfiguredCatalogProvider } from '../providers/catalog/catalog-provider.service';
import type {
  SceneWithTrendingEvidence,
  TpdbTrendingEvidence,
  TpdbTrendingFeedResult,
} from '../tpdb-trending/tpdb-trending.types';
import { ScenesService } from './scenes.service';

const provider: ConfiguredCatalogProvider = {
  integrationType: 'TPDB',
  providerKey: 'TPDB',
  label: 'ThePornDB',
  baseUrl: 'https://tpdb.fixture',
  apiKey: 'synthetic',
};

const trendingEvidence: TpdbTrendingEvidence = {
  baselineDate: '2026-12-01',
  latestObservationDate: '2026-12-07',
  observedDays: 6,
  growth: 0,
  confidence: 'EARLY',
};

const scene: SceneWithTrendingEvidence = {
  id: 'ranked',
  title: 'Ranked scene',
  details: null,
  imageUrl: null,
  studioId: null,
  studioName: null,
  studioImageUrl: null,
  date: '2026-12-01',
  releaseDate: '2026-12-01',
  productionDate: null,
  duration: 900,
};

function makeService(feed: TpdbTrendingFeedResult) {
  type Args = ConstructorParameters<typeof ScenesService>;
  const triggerRefreshIfDue = jest.fn();
  const service = new ScenesService(
    {} as Args[0],
    {
      getConfiguredCatalogProvider: jest.fn().mockResolvedValue(provider),
      getConfiguredCatalogProviders: jest.fn().mockResolvedValue([provider]),
    } as unknown as Args[1],
    {} as Args[2],
    {} as Args[3],
    {} as Args[4],
    {} as Args[5],
    {} as Args[6],
    {
      getScenesBySort: jest
        .fn()
        .mockResolvedValue({ total: 1, scenes: [scene] }),
    } as unknown as Args[7],
    undefined,
    {
      getTrendingScenesFeed: jest.fn().mockResolvedValue(feed),
      triggerRefreshIfDue,
    } as unknown as Args[9],
  );
  return { service, triggerRefreshIfDue };
}

const ready: TpdbTrendingFeedResult = {
  total: 1,
  scenes: [{ ...scene, trendingEvidence }],
  trendingStatus: {
    provider: 'TPDB',
    state: 'READY',
    trackedCount: 1,
    rankedCount: 1,
    growthCount: 0,
    lastUpdatedAt: '2026-12-07T10:00:00.000Z',
    lastUpdatedAgeSeconds: 100,
    lastAttemptFailed: false,
    missedRun: false,
    lastError: null,
  },
};

describe('Scenes TPDB trending evidence', () => {
  it('maps public evidence on single-source and combined Trending rows only', async () => {
    const { service } = makeService(ready);
    const trending = await service.getScenesFeed(1, 24, 'TRENDING');
    expect(trending.items[0].trendingEvidence).toEqual(trendingEvidence);
    expect(trending.trendingStatus).toEqual(ready.trendingStatus);

    const combined = await service.getScenesFeed(
      1,
      24,
      'TRENDING',
      'DESC',
      [],
      'OR',
      undefined,
      [],
      [],
      'OR',
      'ALL',
    );
    expect(combined.items[0].trendingEvidence).toEqual(trendingEvidence);
    expect(combined.trendingStatus).toBeUndefined();

    const byDate = await service.getScenesFeed(1, 24, 'DATE');
    expect(byDate.items[0]).not.toHaveProperty('trendingEvidence');
    expect(byDate).not.toHaveProperty('trendingStatus');
  });

  it('surfaces a first failure and keeps the feed-triggered retry path', async () => {
    const status = {
      ...ready.trendingStatus,
      state: 'FAILED' as const,
      trackedCount: 0,
      rankedCount: 0,
      lastUpdatedAt: null,
      lastUpdatedAgeSeconds: null,
      lastAttemptFailed: true,
      lastError: 'ThePornDB observations could not be refreshed.',
    };
    const { service, triggerRefreshIfDue } = makeService({
      total: 0,
      scenes: [],
      trendingStatus: status,
    });
    const result = await service.getScenesFeed(1, 24, 'TRENDING');
    expect(result.items).toEqual([]);
    expect(result.trendingStatus).toEqual(status);
    expect(triggerRefreshIfDue).toHaveBeenCalledWith('feed-request');
  });
});
