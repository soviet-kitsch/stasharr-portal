import { ScenesController } from './scenes.controller';
import { ScenesService } from './scenes.service';

describe('ScenesController combined feed query', () => {
  const getScenesFeed = jest.fn();
  const controller = new ScenesController({
    getScenesFeed,
  } as unknown as ScenesService);

  beforeEach(() => {
    getScenesFeed.mockReset();
    getScenesFeed.mockResolvedValue({
      total: 0,
      page: 1,
      perPage: 24,
      hasMore: false,
      items: [],
      totalKind: 'EXACT',
      nextCursor: 'cursor-1',
      coverage: [],
    });
  });

  it('forwards validated cursor and retryFailed as the final options object', async () => {
    await controller.getScenesFeed({
      page: 2,
      perPage: 24,
      sort: 'DATE',
      direction: 'DESC',
      tagIds: [],
      tagMode: 'OR',
      studioIds: [],
      performerIds: [],
      performerMode: 'OR',
      source: 'ALL',
      studioName: 'Studio',
      studioParentName: 'Network',
      cursor: 'cursor-1',
      retryFailed: true,
    });

    expect(getScenesFeed).toHaveBeenCalledWith(
      2,
      24,
      'DATE',
      'DESC',
      [],
      'OR',
      undefined,
      [],
      [],
      'OR',
      'ALL',
      { name: 'Studio', parentName: 'Network' },
      { cursor: 'cursor-1', retryFailed: true },
    );
  });

  it('omits absent cursor options so single-provider behavior is unchanged', async () => {
    await controller.getScenesFeed({
      page: 1,
      perPage: 24,
      tagIds: [],
      studioIds: [],
      performerIds: [],
    });

    expect(getScenesFeed).toHaveBeenCalledWith(
      1,
      24,
      undefined,
      undefined,
      [],
      undefined,
      undefined,
      [],
      [],
      undefined,
      undefined,
      undefined,
      {},
    );
  });
});
