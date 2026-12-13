import { CatalogProviderService } from '../providers/catalog/catalog-provider.service';
import { StashdbAdapter } from '../providers/stashdb/stashdb.adapter';
import { SceneStatusService } from '../scene-status/scene-status.service';
import { PerformersService } from './performers.service';

describe('PerformersService', () => {
  const catalogProviderService = {
    getConfiguredCatalogProvider: jest.fn(),
  } as unknown as CatalogProviderService;

  const stashdbAdapter = {
    getPerformersFeed: jest.fn(),
    getPerformerById: jest.fn(),
    getScenesForPerformer: jest.fn(),
    searchStudios: jest.fn(),
    favoritePerformer: jest.fn(),
  } as unknown as StashdbAdapter;

  const sceneStatusService = {
    resolveForScenes: jest.fn(),
  } as unknown as SceneStatusService;

  const stashdbIntegration = {
    integrationType: 'STASHDB',
    providerKey: 'STASHDB',
    label: 'StashDB',
    baseUrl: 'http://stashdb.local/graphql',
    apiKey: 'stashdb-key',
  };

  let service: PerformersService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new PerformersService(
      catalogProviderService,
      stashdbAdapter,
      sceneStatusService,
    );

    catalogProviderService.getConfiguredCatalogProvider = jest
      .fn()
      .mockResolvedValue(stashdbIntegration);

    stashdbAdapter.getPerformersFeed = jest.fn().mockResolvedValue({
      total: 1,
      performers: [
        {
          id: 'p-1',
          name: 'Performer One',
          gender: 'FEMALE',
          sceneCount: 12,
          isFavorite: true,
          imageUrl: 'http://cdn.local/performer.jpg',
        },
      ],
    });
    stashdbAdapter.getPerformerById = jest.fn().mockResolvedValue({
      id: 'p-1',
      name: 'Performer One',
      disambiguation: null,
      aliases: ['Alias'],
      gender: 'FEMALE',
      birthDate: '1990-01-01',
      deathDate: null,
      age: 35,
      ethnicity: 'Ethnicity',
      country: 'US',
      eyeColor: 'Brown',
      hairColor: 'Black',
      height: '170cm',
      cupSize: null,
      bandSize: null,
      waistSize: null,
      hipSize: null,
      breastType: null,
      careerStartYear: 2010,
      careerEndYear: null,
      deleted: false,
      mergedIds: [],
      mergedIntoId: null,
      isFavorite: true,
      createdAt: '2024-01-01',
      updatedAt: '2025-01-01',
      imageUrl: null,
      images: [],
    });
    stashdbAdapter.getScenesForPerformer = jest.fn().mockResolvedValue({
      total: 1,
      scenes: [
        {
          id: 'scene-1',
          title: 'Scene One',
          details: 'Details',
          imageUrl: 'http://cdn.local/scene.jpg',
          studioId: 'studio-1',
          studioName: 'Studio',
          studioImageUrl: 'http://studio-image',
          date: '2026-03-01',
          releaseDate: '2026-03-02',
          productionDate: null,
          duration: 420,
        },
      ],
    });
    stashdbAdapter.searchStudios = jest.fn().mockResolvedValue([
      {
        id: 'studio-1',
        name: 'Studio',
        childStudios: [{ id: 'studio-1a', name: 'Studio Child' }],
      },
    ]);
    stashdbAdapter.favoritePerformer = jest.fn().mockResolvedValue({
      favorited: true,
      alreadyFavorited: false,
    });
    sceneStatusService.resolveForScenes = jest
      .fn()
      .mockResolvedValue(new Map([['scene-1', { state: 'AVAILABLE' }]]));
  });

  it('uses default query behavior for performers feed', async () => {
    await expect(service.getPerformersFeed()).resolves.toEqual({
      total: 1,
      page: 1,
      perPage: 24,
      hasMore: false,
      items: [
        {
          id: 'p-1',
          name: 'Performer One',
          gender: 'FEMALE',
          sceneCount: 12,
          isFavorite: true,
          imageUrl: 'http://cdn.local/performer.jpg',
          cardImageUrl: 'http://cdn.local/performer.jpg?size=300',
          source: 'STASHDB',
          sources: ['STASHDB'],
        },
      ],
    });

    expect(stashdbAdapter.getPerformersFeed).toHaveBeenCalledWith({
      baseUrl: stashdbIntegration.baseUrl,
      apiKey: stashdbIntegration.apiKey,
      page: 1,
      perPage: 24,
      name: undefined,
      gender: undefined,
      sort: 'NAME',
      direction: 'ASC',
      favoritesOnly: false,
    });
  });

  it('forwards all filters to stashdb adapter', async () => {
    await service.getPerformersFeed(2, 25, {
      name: 'aj',
      gender: 'FEMALE',
      sort: 'SCENE_COUNT',
      favoritesOnly: true,
    });

    expect(stashdbAdapter.getPerformersFeed).toHaveBeenCalledWith({
      baseUrl: stashdbIntegration.baseUrl,
      apiKey: stashdbIntegration.apiKey,
      page: 2,
      perPage: 25,
      name: 'aj',
      gender: 'FEMALE',
      sort: 'SCENE_COUNT',
      direction: 'ASC',
      favoritesOnly: true,
    });
  });

  it('forwards explicit performer feed sort direction', async () => {
    await service.getPerformersFeed(1, 50, {
      sort: 'NAME',
      direction: 'DESC',
    });

    expect(stashdbAdapter.getPerformersFeed).toHaveBeenCalledWith({
      baseUrl: stashdbIntegration.baseUrl,
      apiKey: stashdbIntegration.apiKey,
      page: 1,
      perPage: 50,
      name: undefined,
      gender: undefined,
      sort: 'NAME',
      direction: 'DESC',
      favoritesOnly: false,
    });
  });

  it('returns normalized performer details', async () => {
    await expect(service.getPerformerById('p-1')).resolves.toMatchObject({
      id: 'p-1',
      name: 'Performer One',
      gender: 'FEMALE',
      isFavorite: true,
    });
  });

  it('returns performer-scoped scenes with DATE default sort', async () => {
    await expect(service.getPerformerScenes('p-1')).resolves.toEqual({
      total: 1,
      page: 1,
      perPage: 24,
      hasMore: false,
      items: [
        {
          id: 'scene-1',
          title: 'Scene One',
          description: 'Details',
          imageUrl: 'http://cdn.local/scene.jpg',
          cardImageUrl: 'http://cdn.local/scene.jpg?size=600',
          studioId: 'studio-1',
          studio: 'Studio',
          studioImageUrl: 'http://studio-image',
          releaseDate: '2026-03-02',
          duration: 420,
          type: 'SCENE',
          source: 'STASHDB',
          sources: ['STASHDB'],
          status: { state: 'AVAILABLE' },
        },
      ],
    });

    expect(stashdbAdapter.getScenesForPerformer).toHaveBeenCalledWith({
      baseUrl: stashdbIntegration.baseUrl,
      apiKey: stashdbIntegration.apiKey,
      performerId: 'p-1',
      page: 1,
      perPage: 24,
      sort: 'DATE',
      direction: 'DESC',
      studioIds: [],
      tagIds: [],
      onlyFavoriteStudios: false,
    });
  });

  it('forwards performer-scoped scene filters', async () => {
    await service.getPerformerScenes('p-1', 2, 20, {
      sort: 'UPDATED_AT',
      studioIds: ['studio-1', 'studio-1'],
      tagIds: ['tag-1'],
      onlyFavoriteStudios: true,
    });

    expect(stashdbAdapter.getScenesForPerformer).toHaveBeenCalledWith({
      baseUrl: stashdbIntegration.baseUrl,
      apiKey: stashdbIntegration.apiKey,
      performerId: 'p-1',
      page: 2,
      perPage: 20,
      sort: 'UPDATED_AT',
      direction: 'DESC',
      studioIds: ['studio-1'],
      tagIds: ['tag-1'],
      onlyFavoriteStudios: true,
    });
  });

  it('forwards explicit performer-scenes sort direction', async () => {
    await service.getPerformerScenes('p-1', 1, 25, {
      sort: 'DATE',
      direction: 'ASC',
    });

    expect(stashdbAdapter.getScenesForPerformer).toHaveBeenCalledWith({
      baseUrl: stashdbIntegration.baseUrl,
      apiKey: stashdbIntegration.apiKey,
      performerId: 'p-1',
      page: 1,
      perPage: 25,
      sort: 'DATE',
      direction: 'ASC',
      studioIds: [],
      tagIds: [],
      onlyFavoriteStudios: false,
    });
  });

  it('uses the active FANSDB provider for performer scenes', async () => {
    catalogProviderService.getConfiguredCatalogProvider = jest
      .fn()
      .mockResolvedValue({
        integrationType: 'FANSDB',
        providerKey: 'FANSDB',
        label: 'FansDB',
        baseUrl: 'http://fansdb.local/graphql',
        apiKey: 'fansdb-key',
      });

    await expect(service.getPerformerScenes('p-1')).resolves.toMatchObject({
      items: [expect.objectContaining({ source: 'FANSDB' })],
    });

    expect(stashdbAdapter.getScenesForPerformer).toHaveBeenCalledWith(
      expect.objectContaining({
        baseUrl: 'http://fansdb.local/graphql',
        apiKey: 'fansdb-key',
      }),
    );
  });

  it('searches studios from stashdb', async () => {
    await expect(service.searchStudios('team')).resolves.toEqual([
      {
        id: 'studio-1',
        name: 'Studio',
        childStudios: [{ id: 'studio-1a', name: 'Studio Child' }],
      },
    ]);
  });

  it('favorites performer by id', async () => {
    await expect(service.favoritePerformer('p-1', true)).resolves.toEqual({
      favorited: true,
      alreadyFavorited: false,
    });

    expect(stashdbAdapter.favoritePerformer).toHaveBeenCalledWith('p-1', true, {
      baseUrl: stashdbIntegration.baseUrl,
      apiKey: stashdbIntegration.apiKey,
    });
  });
  it('forwards exact studio membership and native popularity without page-local filtering', async () => {
    await service.getPerformersFeed(2, 24, {
      studioId: ' studio-1 ',
      sort: 'POPULARITY',
      direction: 'DESC',
    });
    expect(stashdbAdapter.getPerformersFeed).toHaveBeenCalledWith(
      expect.objectContaining({
        studioId: 'studio-1',
        sort: 'POPULARITY',
        direction: 'DESC',
        page: 2,
        perPage: 24,
      }),
    );
  });

  it('merges and deduplicates performers across StashDB and TPDB, supports source filtering, local TPDB favorites, and TPDB performer scenes', async () => {
    const tpdbAdapter = {
      getPerformersFeed: jest.fn().mockResolvedValue({
        total: 2,
        performers: [
          {
            id: 'tpdb-1',
            name: 'Performer One',
            aliases: [],
            gender: 'FEMALE',
            birthDate: '1990-01-01',
            sceneCount: 8,
            isFavorite: false,
            imageUrl: 'http://tpdb/p1.jpg',
          },
          {
            id: 'tpdb-2',
            name: 'TPDB Only Performer',
            aliases: [],
            gender: 'FEMALE',
            birthDate: '1994-05-05',
            sceneCount: 5,
            isFavorite: false,
            imageUrl: 'http://tpdb/p2.jpg',
          },
        ],
      }),
      getPerformerById: jest.fn().mockResolvedValue({
        id: 'tpdb-2',
        name: 'TPDB Only Performer',
        disambiguation: null,
        aliases: [],
        gender: 'FEMALE',
        birthDate: '1994-05-05',
        deathDate: null,
        age: null,
        ethnicity: null,
        country: null,
        eyeColor: null,
        hairColor: null,
        height: null,
        cupSize: null,
        bandSize: null,
        waistSize: null,
        hipSize: null,
        breastType: null,
        careerStartYear: null,
        careerEndYear: null,
        deleted: false,
        mergedIds: [],
        mergedIntoId: null,
        isFavorite: false,
        createdAt: null,
        updatedAt: null,
        imageUrl: 'http://tpdb/p2.jpg',
        images: [],
      }),
      getScenesForPerformer: jest.fn().mockResolvedValue({
        total: 1,
        scenes: [
          {
            id: 'scene-901',
            title: 'TPDB Performer Scene',
            details: null,
            imageUrl: 'http://tpdb/s901.jpg',
            studioId: '77',
            studioName: 'TPDB Studio',
            studioImageUrl: null,
            date: '2026-02-01',
            releaseDate: '2026-02-01',
            productionDate: null,
            duration: 600,
          },
        ],
      }),
    };
    const catalogFavorite = {
      findMany: jest.fn().mockResolvedValue([{ entityId: 'tpdb-2' }]),
      findUnique: jest.fn().mockResolvedValue(null),
      createMany: jest.fn().mockResolvedValue({ count: 1 }),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
    };
    const tpdbIntegration = {
      integrationType: 'TPDB',
      providerKey: 'TPDB',
      label: 'ThePornDB',
      baseUrl: 'https://api.theporndb.net',
      apiKey: 'tpdb-key',
    };
    const multiCatalogService = new PerformersService(
      {
        getConfiguredCatalogProvider: jest
          .fn()
          .mockResolvedValue(stashdbIntegration),
        getConfiguredCatalogProviders: jest
          .fn()
          .mockResolvedValue([stashdbIntegration, tpdbIntegration]),
        getCatalogProviderByKey: jest.fn(async (key: string) =>
          key === 'TPDB' ? tpdbIntegration : stashdbIntegration,
        ),
      } as unknown as CatalogProviderService,
      stashdbAdapter,
      {
        resolveForScenes: jest.fn().mockResolvedValue(new Map()),
      } as unknown as SceneStatusService,
      tpdbAdapter as any,
      { catalogFavorite } as any,
    );

    const feedResult = await multiCatalogService.getPerformersFeed(1, 24);
    expect(feedResult.items).toHaveLength(2);
    expect(feedResult.items[0]).toMatchObject({
      id: 'p-1',
      source: 'STASHDB',
      sources: ['STASHDB', 'TPDB'],
      matchReasons: ['PERFORMER_METADATA'],
    });
    expect(feedResult.items[1]).toMatchObject({
      id: 'tpdb:tpdb-2',
      isFavorite: true,
      source: 'TPDB',
      sources: ['TPDB'],
    });
    expect(feedResult.items[1].matchReasons).toBeUndefined();

    const filteredFeed = await multiCatalogService.getPerformersFeed(1, 24, {
      source: 'TPDB',
    });
    expect(filteredFeed.items.every((item) => item.source === 'TPDB')).toBe(true);
    expect(filteredFeed.items[0].id).toBe('tpdb:tpdb-1');

    await expect(
      multiCatalogService.favoritePerformer('tpdb:tpdb-2', true),
    ).resolves.toEqual({ favorited: true, alreadyFavorited: false });
    expect(catalogFavorite.createMany).toHaveBeenCalledWith({
      data: [{ provider: 'TPDB', entityType: 'PERFORMER', entityId: 'tpdb-2' }],
      skipDuplicates: true,
    });
    expect(stashdbAdapter.favoritePerformer).not.toHaveBeenCalled();

    stashdbAdapter.getPerformersFeed = jest
      .fn()
      .mockResolvedValue({ total: 0, performers: [] });
    const performerScenes = await multiCatalogService.getPerformerScenes(
      'tpdb:tpdb-2',
    );
    expect(performerScenes.items).toEqual([
      expect.objectContaining({
        id: 'tpdb:scene-901',
        source: 'TPDB',
        sources: ['TPDB'],
        status: { state: 'NOT_REQUESTED' },
      }),
    ]);
  });

  it('keeps same-name performers distinct when no demographic field corroborates them', async () => {
    (stashdbAdapter.getPerformersFeed as jest.Mock).mockResolvedValue({
      total: 1,
      performers: [
        {
          id: 'p-name-only',
          name: 'Performer One',
          gender: null,
          sceneCount: 12,
          isFavorite: false,
          imageUrl: null,
        },
      ],
    });
    const tpdbAdapter = {
      getPerformersFeed: jest.fn().mockResolvedValue({
        total: 1,
        performers: [
          {
            id: 'tpdb-name-only',
            name: 'Performer One',
            aliases: [],
            gender: null,
            birthDate: null,
            sceneCount: 3,
            isFavorite: false,
            imageUrl: null,
          },
        ],
      }),
    };
    const tpdbIntegration = {
      integrationType: 'TPDB',
      providerKey: 'TPDB',
      label: 'ThePornDB',
      baseUrl: 'https://api.theporndb.net',
      apiKey: 'tpdb-key',
    };
    const nameOnlyService = new PerformersService(
      {
        getConfiguredCatalogProvider: jest
          .fn()
          .mockResolvedValue(stashdbIntegration),
        getConfiguredCatalogProviders: jest
          .fn()
          .mockResolvedValue([stashdbIntegration, tpdbIntegration]),
        getCatalogProviderByKey: jest.fn((key: string) =>
          key === 'TPDB' ? tpdbIntegration : stashdbIntegration,
        ),
      } as unknown as CatalogProviderService,
      stashdbAdapter,
      sceneStatusService,
      tpdbAdapter as never,
    );

    const result = await nameOnlyService.getPerformersFeed(1, 24);

    expect(result.items.map((item) => item.id)).toEqual([
      'p-name-only',
      'tpdb:tpdb-name-only',
    ]);
    expect(result.items.map((item) => item.sources)).toEqual([
      ['STASHDB'],
      ['TPDB'],
    ]);
    expect(result.items.every((item) => item.matchReasons === undefined)).toBe(
      true,
    );
  });

  it('reports metadata provenance for a merged cross-provider performer scene page', async () => {
    const tpdbAdapter = {
      getPerformersFeed: jest.fn().mockResolvedValue({
        total: 1,
        performers: [
          {
            id: 'tpdb-shared-performer',
            name: 'Performer One',
            aliases: [],
            gender: 'FEMALE',
            birthDate: '1990-01-01',
            sceneCount: 4,
            isFavorite: false,
            imageUrl: null,
          },
        ],
      }),
      getPerformerById: jest.fn().mockResolvedValue({
        id: 'tpdb-shared-performer',
        name: 'Performer One',
        disambiguation: null,
        aliases: [],
        gender: 'FEMALE',
        birthDate: '1990-01-01',
        deathDate: null,
        age: null,
        ethnicity: null,
        country: null,
        eyeColor: null,
        hairColor: null,
        height: null,
        cupSize: null,
        bandSize: null,
        waistSize: null,
        hipSize: null,
        breastType: null,
        careerStartYear: null,
        careerEndYear: null,
        deleted: false,
        mergedIds: [],
        mergedIntoId: null,
        isFavorite: false,
        createdAt: null,
        updatedAt: null,
        imageUrl: null,
        images: [],
      }),
      getScenesForPerformer: jest.fn().mockResolvedValue({
        total: 1,
        scenes: [
          {
            id: 'tpdb-shared-scene',
            title: 'Shared Performer Scene',
            details: null,
            imageUrl: 'http://tpdb/shared.jpg',
            studioId: '77',
            studioName: 'Shared Studio',
            studioImageUrl: null,
            date: '2026-02-01',
            releaseDate: '2026-02-01',
            productionDate: null,
            duration: 600,
          },
        ],
      }),
    };
    const tpdbIntegration = {
      integrationType: 'TPDB',
      providerKey: 'TPDB',
      label: 'ThePornDB',
      baseUrl: 'https://api.theporndb.net',
      apiKey: 'tpdb-key',
    };
    (stashdbAdapter.getPerformersFeed as jest.Mock).mockResolvedValue({
      total: 1,
      performers: [
        {
          id: 'stash-shared-performer',
          name: 'Performer One',
          gender: 'FEMALE',
          birthDate: '1990-01-01',
          sceneCount: 9,
          isFavorite: false,
          imageUrl: null,
        },
      ],
    });
    stashdbAdapter.getScenesForPerformer = jest.fn().mockResolvedValue({
      total: 1,
      scenes: [
        {
          id: 'stash-shared-scene',
          title: 'Shared Performer Scene',
          details: null,
          imageUrl: 'http://stashdb/shared.jpg',
          studioId: 'stash-studio',
          studioName: 'Shared Studio',
          studioImageUrl: null,
          date: '2026-02-01',
          releaseDate: '2026-02-01',
          productionDate: null,
          duration: 600,
          sourceUrls: [],
        },
      ],
    });
    const sharedScenesService = new PerformersService(
      {
        getConfiguredCatalogProvider: jest
          .fn()
          .mockResolvedValue(stashdbIntegration),
        getConfiguredCatalogProviders: jest
          .fn()
          .mockResolvedValue([stashdbIntegration, tpdbIntegration]),
        getCatalogProviderByKey: jest.fn((key: string) =>
          key === 'TPDB' ? tpdbIntegration : stashdbIntegration,
        ),
      } as unknown as CatalogProviderService,
      stashdbAdapter,
      {
        resolveForScenes: jest.fn().mockResolvedValue(new Map()),
      } as unknown as SceneStatusService,
      tpdbAdapter as never,
      {
        librarySceneIndex: { findMany: jest.fn().mockResolvedValue([]) },
      } as never,
    );

    const result = await sharedScenesService.getPerformerScenes(
      'tpdb:tpdb-shared-performer',
    );

    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      id: 'stash-shared-scene',
      source: 'STASHDB',
      sources: ['STASHDB', 'TPDB'],
      matchReasons: ['SCENE_METADATA'],
    });
    expect(result.totalKind).toBe('ESTIMATED');
  });

  it('keeps every distinct same-provider performer id when a third-source anchor corroborates', async () => {
    const tpdbIntegration = {
      integrationType: 'TPDB',
      providerKey: 'TPDB',
      label: 'ThePornDB',
      baseUrl: 'https://api.theporndb.net',
      apiKey: 'tpdb-key',
    };
    (stashdbAdapter.getPerformersFeed as jest.Mock).mockResolvedValue({
      total: 1,
      performers: [
        {
          id: 'stash-swallow-a',
          name: 'Performer One',
          gender: 'FEMALE',
          sceneCount: 9,
          isFavorite: false,
          imageUrl: null,
        },
      ],
    });
    const tpdbPerformer = (id: string) => ({
      id,
      name: 'Performer One',
      aliases: [],
      gender: 'FEMALE',
      birthDate: null,
      sceneCount: 3,
      isFavorite: false,
      imageUrl: null,
    });
    const buildSwallowService = (siblings: string[]) =>
      new PerformersService(
        {
          getConfiguredCatalogProvider: jest
            .fn()
            .mockResolvedValue(stashdbIntegration),
          getConfiguredCatalogProviders: jest
            .fn()
            .mockResolvedValue([stashdbIntegration, tpdbIntegration]),
          getCatalogProviderByKey: jest.fn((key: string) =>
            key === 'TPDB' ? tpdbIntegration : stashdbIntegration,
          ),
        } as unknown as CatalogProviderService,
        stashdbAdapter,
        sceneStatusService,
        {
          getPerformersFeed: jest.fn().mockResolvedValue({
            total: siblings.length,
            performers: siblings.map(tpdbPerformer),
          }),
        } as never,
      );

    for (const siblings of [
      ['tpdb-swallow-b1', 'tpdb-swallow-b2'],
      ['tpdb-swallow-b2', 'tpdb-swallow-b1'],
    ]) {
      const result = await buildSwallowService(siblings).getPerformersFeed(
        1,
        24,
      );
      expect(result.items.map((item) => item.id).sort()).toEqual([
        'stash-swallow-a',
        'tpdb:tpdb-swallow-b1',
        'tpdb:tpdb-swallow-b2',
      ]);
      expect(
        result.items.every((item) => (item.sources ?? []).length === 1),
      ).toBe(true);
      expect(
        result.items.every((item) => item.matchReasons === undefined),
      ).toBe(true);
    }
  });

  it('keeps every distinct same-provider performer-scene id when a third-source anchor corroborates', async () => {
    const tpdbIntegration = {
      integrationType: 'TPDB',
      providerKey: 'TPDB',
      label: 'ThePornDB',
      baseUrl: 'https://api.theporndb.net',
      apiKey: 'tpdb-key',
    };
    const sharedScene = (id: string) => ({
      id,
      title: 'Performer Swallow Scene',
      details: null,
      imageUrl: null,
      studioId: 'shared-studio',
      studioName: 'Shared Studio',
      studioImageUrl: null,
      date: '2026-02-01',
      releaseDate: '2026-02-01',
      productionDate: null,
      duration: 600,
      sourceUrls: [],
      performerNames: ['Performer One'],
    });
    const performerDetail = {
      id: 'tpdb-swallow-performer',
      name: 'Performer One',
      disambiguation: null,
      aliases: [],
      gender: 'FEMALE',
      birthDate: '1990-01-01',
      deathDate: null,
      age: null,
      ethnicity: null,
      country: null,
      eyeColor: null,
      hairColor: null,
      height: null,
      cupSize: null,
      bandSize: null,
      waistSize: null,
      hipSize: null,
      breastType: null,
      careerStartYear: null,
      careerEndYear: null,
      deleted: false,
      mergedIds: [],
      mergedIntoId: null,
      isFavorite: false,
      createdAt: null,
      updatedAt: null,
      imageUrl: null,
      images: [],
    };
    (stashdbAdapter.getPerformersFeed as jest.Mock).mockResolvedValue({
      total: 1,
      performers: [
        {
          id: 'stash-swallow-performer',
          name: 'Performer One',
          gender: 'FEMALE',
          birthDate: '1990-01-01',
          sceneCount: 9,
          isFavorite: false,
          imageUrl: null,
        },
      ],
    });
    stashdbAdapter.getScenesForPerformer = jest.fn().mockResolvedValue({
      total: 1,
      scenes: [sharedScene('shallow-scenes-a')],
    });
    const swallowScenesService = new PerformersService(
      {
        getConfiguredCatalogProvider: jest
          .fn()
          .mockResolvedValue(stashdbIntegration),
        getConfiguredCatalogProviders: jest
          .fn()
          .mockResolvedValue([stashdbIntegration, tpdbIntegration]),
        getCatalogProviderByKey: jest.fn((key: string) =>
          key === 'TPDB' ? tpdbIntegration : stashdbIntegration,
        ),
      } as unknown as CatalogProviderService,
      stashdbAdapter,
      {
        resolveForScenes: jest.fn().mockResolvedValue(new Map()),
      } as unknown as SceneStatusService,
      {
        getPerformersFeed: jest.fn().mockResolvedValue({
          total: 1,
          performers: [
            {
              id: 'tpdb-swallow-performer',
              name: 'Performer One',
              aliases: [],
              gender: 'FEMALE',
              birthDate: '1990-01-01',
              sceneCount: 4,
              isFavorite: false,
              imageUrl: null,
            },
          ],
        }),
        getPerformerById: jest.fn().mockResolvedValue(performerDetail),
        getScenesForPerformer: jest.fn().mockResolvedValue({
          total: 2,
          scenes: [
            sharedScene('shallow-scenes-b1'),
            sharedScene('shallow-scenes-b2'),
          ],
        }),
      } as never,
      {
        librarySceneIndex: { findMany: jest.fn().mockResolvedValue([]) },
      } as never,
    );

    const result = await swallowScenesService.getPerformerScenes(
      'tpdb:tpdb-swallow-performer',
    );

    expect(result.items.map((item) => item.id).sort()).toEqual([
      'shallow-scenes-a',
      'tpdb:shallow-scenes-b1',
      'tpdb:shallow-scenes-b2',
    ]);
    expect(
      result.items.every((item) => (item.sources ?? []).length === 1),
    ).toBe(true);
    expect(result.items.every((item) => item.matchReasons === undefined)).toBe(
      true,
    );
  });

  it('rejects unsupported explicit performer source/sort combinations before provider traffic', async () => {
    const tpdbIntegration = {
      integrationType: 'TPDB',
      providerKey: 'TPDB',
      label: 'ThePornDB',
      baseUrl: 'https://api.theporndb.net',
      apiKey: 'tpdb-key',
    };
    const tpdbAdapter = {
      getPerformersFeed: jest.fn(),
      getPerformerById: jest.fn(),
    };
    const capabilityService = new PerformersService(
      {
        getConfiguredCatalogProvider: jest
          .fn()
          .mockResolvedValue(stashdbIntegration),
        getConfiguredCatalogProviders: jest
          .fn()
          .mockResolvedValue([stashdbIntegration, tpdbIntegration]),
        getCatalogProviderByKey: jest.fn().mockResolvedValue(tpdbIntegration),
      } as unknown as CatalogProviderService,
      stashdbAdapter,
      sceneStatusService,
      tpdbAdapter as any,
    );

    await expect(
      capabilityService.getPerformersFeed(1, 24, {
        source: 'TPDB',
        sort: 'SCENE_COUNT',
      }),
    ).rejects.toThrow(/Created or Updated only/);
    await expect(
      capabilityService.getPerformersFeed(1, 24, {
        source: 'ALL',
        sort: 'SCENE_COUNT',
      }),
    ).rejects.toThrow(/cannot order scene counts/);
    expect(tpdbAdapter.getPerformersFeed).not.toHaveBeenCalled();
    expect(
      (stashdbAdapter.getPerformersFeed as unknown as jest.Mock).mock.calls,
    ).toHaveLength(0);
  });

  it('rejects a TPDB studio filter instead of silently returning no performers', async () => {
    const tpdbIntegration = {
      integrationType: 'TPDB',
      providerKey: 'TPDB',
      label: 'ThePornDB',
      baseUrl: 'https://api.theporndb.net',
      apiKey: 'tpdb-key',
    };
    const tpdbAdapter = { getPerformersFeed: jest.fn() };
    const capabilityService = new PerformersService(
      {
        getConfiguredCatalogProvider: jest
          .fn()
          .mockResolvedValue(stashdbIntegration),
        getConfiguredCatalogProviders: jest
          .fn()
          .mockResolvedValue([stashdbIntegration, tpdbIntegration]),
        getCatalogProviderByKey: jest.fn().mockResolvedValue(tpdbIntegration),
      } as unknown as CatalogProviderService,
      stashdbAdapter,
      sceneStatusService,
      tpdbAdapter as any,
    );

    await expect(
      capabilityService.getPerformersFeed(1, 24, {
        source: 'TPDB',
        studioId: 'tpdb:515',
      }),
    ).rejects.toThrow(/no studio filter/);
    expect(tpdbAdapter.getPerformersFeed).not.toHaveBeenCalled();
  });

  it('validates explicit Stash performer sources before the local browse short-circuit', async () => {
    const stashConfig = {
      providerKey: 'STASH' as const,
      baseUrl: 'http://stash.local/graphql',
      apiKey: 'stash-key',
      browserBase: null,
    };
    const browsePerformers = jest.fn().mockResolvedValue({
      total: 1,
      performers: [
        {
          id: '9',
          name: 'Local Performer',
          gender: 'FEMALE',
          sceneCount: 2,
          isFavorite: false,
          imageUrl: null,
        },
      ],
    });
    const getConfiguredCatalogProviders = jest
      .fn()
      .mockResolvedValue([stashdbIntegration]);
    const getStashSource = jest.fn().mockResolvedValue(stashConfig);
    const scopedService = new PerformersService(
      {
        getConfiguredCatalogProvider: jest.fn(),
        getConfiguredCatalogProviders,
        getStashSource,
      } as unknown as CatalogProviderService,
      stashdbAdapter,
      sceneStatusService,
      undefined,
      undefined,
      { browsePerformers } as any,
    );

    await expect(
      scopedService.getPerformersFeed(1, 24, {
        source: 'STASH',
        sort: 'POPULARITY',
      }),
    ).rejects.toThrow(/Stash does not track scene popularity/);
    expect(browsePerformers).not.toHaveBeenCalled();

    getStashSource.mockResolvedValue(null);
    await expect(
      scopedService.getPerformersFeed(1, 24, { source: 'STASH' }),
    ).rejects.toThrow(/Stash is not configured/);
    expect(browsePerformers).not.toHaveBeenCalled();

    getStashSource.mockResolvedValue(stashConfig);
    getConfiguredCatalogProviders.mockResolvedValue([]);
    const localOnly = await scopedService.getPerformersFeed(1, 24, {
      source: 'STASH',
    });
    expect(localOnly).toMatchObject({
      total: 1,
      items: [{ id: 'stash:9', source: 'STASH', sources: ['STASH'] }],
    });
    expect(browsePerformers).toHaveBeenCalledTimes(1);

    getConfiguredCatalogProviders.mockResolvedValue([stashdbIntegration]);
    await expect(
      scopedService.getPerformersFeed(1, 24, {
        source: 'ALL',
        studioId: 'stash:615',
        sort: 'POPULARITY',
      }),
    ).rejects.toThrow(/Most popular is not comparable/);
    expect(browsePerformers).toHaveBeenCalledTimes(1);

    const allScoped = await scopedService.getPerformersFeed(1, 24, {
      source: 'ALL',
      studioId: 'stash:615',
    });
    expect(allScoped.total).toBe(1);
    expect(browsePerformers).toHaveBeenCalledTimes(2);
    expect(browsePerformers).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ studioId: '615' }),
    );
  });

  it('rejects studio filters that conflict with an explicit performer source before provider traffic', async () => {
    const tpdbIntegration = {
      integrationType: 'TPDB',
      providerKey: 'TPDB',
      label: 'ThePornDB',
      baseUrl: 'https://api.theporndb.net',
      apiKey: 'tpdb-key',
    };
    const tpdbAdapter = { getPerformersFeed: jest.fn() };
    const browsePerformers = jest.fn();
    const scopedService = new PerformersService(
      {
        getConfiguredCatalogProvider: jest
          .fn()
          .mockResolvedValue(stashdbIntegration),
        getConfiguredCatalogProviders: jest
          .fn()
          .mockResolvedValue([stashdbIntegration, tpdbIntegration]),
        getCatalogProviderByKey: jest.fn().mockResolvedValue(tpdbIntegration),
        getStashSource: jest.fn().mockResolvedValue({
          providerKey: 'STASH' as const,
          baseUrl: 'http://stash.local/graphql',
          apiKey: 'stash-key',
          browserBase: null,
        }),
      } as unknown as CatalogProviderService,
      stashdbAdapter,
      sceneStatusService,
      tpdbAdapter as any,
      undefined,
      { browsePerformers } as any,
    );
    (stashdbAdapter.getPerformersFeed as unknown as jest.Mock).mockClear();

    await expect(
      scopedService.getPerformersFeed(1, 24, {
        source: 'TPDB',
        studioId: 'stash:615',
      }),
    ).rejects.toThrow(/Stash studio filter/);
    await expect(
      scopedService.getPerformersFeed(1, 24, {
        source: 'STASH',
        studioId: 'tpdb:5',
      }),
    ).rejects.toThrow(/TPDB studio filter/);
    await expect(
      scopedService.getPerformersFeed(1, 24, {
        source: 'STASHDB',
        studioId: 'tpdb:5',
      }),
    ).rejects.toThrow(/TPDB studio filter/);
    await expect(
      scopedService.getPerformersFeed(1, 24, {
        source: 'ALL',
        studioId: 'tpdb:5',
      }),
    ).rejects.toThrow(/no studio filter/);

    expect(tpdbAdapter.getPerformersFeed).not.toHaveBeenCalled();
    expect(stashdbAdapter.getPerformersFeed).not.toHaveBeenCalled();
    expect(browsePerformers).not.toHaveBeenCalled();

    const recovered = await scopedService.getPerformersFeed(1, 24, {
      source: 'STASHDB',
      studioId: 'stashdb:5',
    });
    expect(recovered.items).toHaveLength(1);
    expect(stashdbAdapter.getPerformersFeed).toHaveBeenCalledWith(
      expect.objectContaining({ studioId: '5' }),
    );
  });

  it('rejects cross-source performer-scene filters before details and provider traffic', async () => {
    const tpdbIntegration = {
      integrationType: 'TPDB',
      providerKey: 'TPDB',
      label: 'ThePornDB',
      baseUrl: 'https://api.theporndb.net',
      apiKey: 'tpdb-key',
    };
    const tpdbAdapter = {
      getPerformerById: jest.fn().mockResolvedValue({
        id: 'tpdb-2',
        name: 'TPDB Only Performer',
        disambiguation: null,
        aliases: [],
        gender: 'FEMALE',
        birthDate: '1994-05-05',
        deathDate: null,
        age: null,
        ethnicity: null,
        country: null,
        eyeColor: null,
        hairColor: null,
        height: null,
        cupSize: null,
        bandSize: null,
        waistSize: null,
        hipSize: null,
        breastType: null,
        careerStartYear: null,
        careerEndYear: null,
        deleted: false,
        mergedIds: [],
        mergedIntoId: null,
        isFavorite: false,
        createdAt: null,
        updatedAt: null,
        imageUrl: null,
        images: [],
      }),
      getScenesForPerformer: jest.fn().mockResolvedValue({
        total: 1,
        scenes: [
          {
            id: 'scene-1',
            title: 'Scene',
            details: null,
            imageUrl: null,
            studioId: '5',
            studioName: 'Studio',
            studioImageUrl: null,
            date: '2026-01-01',
            releaseDate: null,
            productionDate: null,
            duration: null,
          },
        ],
      }),
    };
    const sceneFilterService = new PerformersService(
      {
        getConfiguredCatalogProvider: jest
          .fn()
          .mockResolvedValue(stashdbIntegration),
        getConfiguredCatalogProviders: jest
          .fn()
          .mockResolvedValue([stashdbIntegration, tpdbIntegration]),
        getCatalogProviderByKey: jest.fn().mockResolvedValue(tpdbIntegration),
        getStashSource: jest.fn().mockResolvedValue({
          providerKey: 'STASH' as const,
          baseUrl: 'http://stash.local/graphql',
          apiKey: 'stash-key',
          browserBase: null,
        }),
      } as unknown as CatalogProviderService,
      stashdbAdapter,
      sceneStatusService,
      tpdbAdapter as any,
    );

    await expect(
      sceneFilterService.getPerformerScenes('tpdb:tpdb-2', 1, 24, {
        source: 'TPDB',
        studioIds: ['stash:615'],
      }),
    ).rejects.toThrow(/Stash studio filter/);
    await expect(
      sceneFilterService.getPerformerScenes('p-1', 1, 24, {
        source: 'STASH',
        tagIds: ['tpdb:9'],
      }),
    ).rejects.toThrow(/TPDB tag filter/);
    await expect(
      sceneFilterService.getPerformerScenes('p-1', 1, 24, {
        source: 'STASHDB',
        studioIds: ['tpdb:5'],
      }),
    ).rejects.toThrow(/TPDB studio filter/);

    expect(tpdbAdapter.getPerformerById).not.toHaveBeenCalled();
    expect(stashdbAdapter.getPerformerById).not.toHaveBeenCalled();
    expect(tpdbAdapter.getScenesForPerformer).not.toHaveBeenCalled();
    expect(stashdbAdapter.getScenesForPerformer).not.toHaveBeenCalled();

    const recovered = await sceneFilterService.getPerformerScenes(
      'tpdb:tpdb-2',
      1,
      24,
      { source: 'TPDB', studioIds: ['tpdb:5'], tagIds: ['tpdb:7'] },
    );
    expect(recovered.total).toBe(1);
    expect(tpdbAdapter.getScenesForPerformer).toHaveBeenCalledWith(
      expect.objectContaining({ studioIds: ['5'], tagIds: ['7'] }),
    );
  });

  it('filters TPDB favorite performers by search before paging, dedupes and sorts them', async () => {
    const tpdbIntegration = {
      integrationType: 'TPDB',
      providerKey: 'TPDB',
      label: 'ThePornDB',
      baseUrl: 'https://api.theporndb.net',
      apiKey: 'tpdb-key',
    };
    const detail = (id: string, name: string) => ({
      id,
      name,
      disambiguation: null,
      aliases: [],
      gender: 'FEMALE',
      birthDate: null,
      deathDate: null,
      age: null,
      ethnicity: null,
      country: null,
      eyeColor: null,
      hairColor: null,
      height: null,
      cupSize: null,
      bandSize: null,
      waistSize: null,
      hipSize: null,
      breastType: null,
      careerStartYear: null,
      careerEndYear: null,
      deleted: false,
      mergedIds: [],
      mergedIntoId: null,
      isFavorite: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
      imageUrl: null,
      images: [],
    });
    const details: Record<string, ReturnType<typeof detail>> = {
      z: detail('z', 'Zeta Favorite'),
      'ann-z': detail('ann-z', 'Ann Zeta'),
      b: detail('b', 'Bob Favorite'),
      'ann-a': detail('ann-a', 'Ann Alpha'),
    };
    details.z.createdAt = '2026-01-04T00:00:00.000Z';
    details['ann-z'].createdAt = '2026-01-02T00:00:00.000Z';
    details.b.createdAt = '2026-01-03T00:00:00.000Z';
    details['ann-a'].createdAt = '2026-01-01T00:00:00.000Z';
    const getPerformerById = jest.fn((id: string) =>
      Promise.resolve(details[id]),
    );
    const tpdbAdapter = {
      getPerformersFeed: jest.fn(),
      getPerformerById,
    };
    const catalogFavorite = {
      findMany: jest
        .fn()
        .mockResolvedValue([
          { entityId: 'z' },
          { entityId: 'ann-z' },
          { entityId: 'b' },
          { entityId: 'ann-a' },
          { entityId: 'ann-a' },
        ]),
    };
    const capabilityService = new PerformersService(
      {
        getConfiguredCatalogProvider: jest
          .fn()
          .mockResolvedValue(stashdbIntegration),
        getConfiguredCatalogProviders: jest
          .fn()
          .mockResolvedValue([stashdbIntegration, tpdbIntegration]),
        getCatalogProviderByKey: jest.fn().mockResolvedValue(tpdbIntegration),
      } as unknown as CatalogProviderService,
      stashdbAdapter,
      sceneStatusService,
      tpdbAdapter as any,
      { catalogFavorite } as any,
    );

    const secondPage = await capabilityService.getPerformersFeed(2, 1, {
      source: 'TPDB',
      sort: 'NAME',
      direction: 'ASC',
      favoritesOnly: true,
      name: 'ann',
    });

    expect(getPerformerById).toHaveBeenCalledTimes(4);
    expect(tpdbAdapter.getPerformersFeed).not.toHaveBeenCalled();
    expect(secondPage.items).toEqual([
      expect.objectContaining({
        id: 'tpdb:ann-z',
        name: 'Ann Zeta',
        sceneCount: 0,
        sceneCountKnown: false,
      }),
    ]);
    expect(secondPage.total).toBe(2);
    expect(secondPage.hasMore).toBe(false);
    expect(secondPage).not.toHaveProperty('totalKind');
    expect(secondPage).not.toHaveProperty('limited');

    const byCreatedAt = await capabilityService.getPerformersFeed(1, 4, {
      source: 'TPDB',
      sort: 'CREATED_AT',
      direction: 'DESC',
      favoritesOnly: true,
    });
    expect(byCreatedAt.items.map((item) => item.id)).toEqual([
      'tpdb:z',
      'tpdb:b',
      'tpdb:ann-z',
      'tpdb:ann-a',
    ]);
    expect(getPerformerById).toHaveBeenCalledTimes(8);
  });

  it('does not report an exact zero when TPDB favorite details fail', async () => {
    const tpdbIntegration = {
      integrationType: 'TPDB',
      providerKey: 'TPDB',
      label: 'ThePornDB',
      baseUrl: 'https://api.theporndb.net',
      apiKey: 'tpdb-key',
    };
    const tpdbAdapter = {
      getPerformerById: jest.fn().mockRejectedValue(new Error('upstream down')),
      getPerformersFeed: jest.fn(),
    };
    const capabilityService = new PerformersService(
      {
        getConfiguredCatalogProvider: jest
          .fn()
          .mockResolvedValue(stashdbIntegration),
        getConfiguredCatalogProviders: jest
          .fn()
          .mockResolvedValue([stashdbIntegration, tpdbIntegration]),
        getCatalogProviderByKey: jest.fn().mockResolvedValue(tpdbIntegration),
      } as unknown as CatalogProviderService,
      stashdbAdapter,
      sceneStatusService,
      tpdbAdapter as any,
      {
        catalogFavorite: {
          findMany: jest.fn().mockResolvedValue([{ entityId: 'gone' }]),
        },
      } as any,
    );

    const result = await capabilityService.getPerformersFeed(1, 24, {
      source: 'TPDB',
      favoritesOnly: true,
    });
    expect(result.total).toBe(0);
    expect(result.items).toEqual([]);
    expect(result.totalKind).toBe('UNKNOWN');
    expect(result).not.toHaveProperty('limited');
  });

  it('caps TPDB favorite fan-out and concurrency with honest partial flags', async () => {
    const tpdbIntegration = {
      integrationType: 'TPDB',
      providerKey: 'TPDB',
      label: 'ThePornDB',
      baseUrl: 'https://api.theporndb.net',
      apiKey: 'tpdb-key',
    };
    let active = 0;
    let maxActive = 0;
    const getPerformerById = jest.fn(async (id: string) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 0));
      active -= 1;
      return {
        id,
        name: `Performer ${id}`,
        disambiguation: null,
        aliases: [],
        gender: 'FEMALE',
        birthDate: null,
        deathDate: null,
        age: null,
        ethnicity: null,
        country: null,
        eyeColor: null,
        hairColor: null,
        height: null,
        cupSize: null,
        bandSize: null,
        waistSize: null,
        hipSize: null,
        breastType: null,
        careerStartYear: null,
        careerEndYear: null,
        deleted: false,
        mergedIds: [],
        mergedIntoId: null,
        isFavorite: true,
        createdAt: null,
        updatedAt: null,
        imageUrl: null,
        images: [],
      };
    });
    const tpdbAdapter = { getPerformerById, getPerformersFeed: jest.fn() };
    const favoriteRows = Array.from({ length: 120 }, (_, index) => ({
      entityId: String(index),
    }));
    const capabilityService = new PerformersService(
      {
        getConfiguredCatalogProvider: jest
          .fn()
          .mockResolvedValue(stashdbIntegration),
        getConfiguredCatalogProviders: jest
          .fn()
          .mockResolvedValue([stashdbIntegration, tpdbIntegration]),
        getCatalogProviderByKey: jest.fn().mockResolvedValue(tpdbIntegration),
      } as unknown as CatalogProviderService,
      stashdbAdapter,
      sceneStatusService,
      tpdbAdapter as any,
      {
        catalogFavorite: {
          findMany: jest.fn().mockResolvedValue(favoriteRows),
        },
      } as any,
    );

    const result = await capabilityService.getPerformersFeed(1, 24, {
      source: 'TPDB',
      favoritesOnly: true,
    });

    expect(getPerformerById).toHaveBeenCalledTimes(100);
    expect(maxActive).toBeLessThanOrEqual(5);
    expect(result.total).toBe(100);
    expect(result.totalKind).toBe('UNKNOWN');
    expect(result.limited).toBe(true);
  });

  it('rejects unsupported TPDB performer-scene sorts and filters before provider traffic', async () => {
    const tpdbIntegration = {
      integrationType: 'TPDB',
      providerKey: 'TPDB',
      label: 'ThePornDB',
      baseUrl: 'https://api.theporndb.net',
      apiKey: 'tpdb-key',
    };
    const tpdbAdapter = {
      getPerformerById: jest.fn(),
      getScenesForPerformer: jest.fn(),
    };
    const capabilityService = new PerformersService(
      {
        getConfiguredCatalogProvider: jest
          .fn()
          .mockResolvedValue(stashdbIntegration),
        getConfiguredCatalogProviders: jest
          .fn()
          .mockResolvedValue([stashdbIntegration, tpdbIntegration]),
        getCatalogProviderByKey: jest.fn().mockResolvedValue(tpdbIntegration),
      } as unknown as CatalogProviderService,
      stashdbAdapter,
      sceneStatusService,
      tpdbAdapter as any,
    );

    await expect(
      capabilityService.getPerformerScenes('tpdb:p-1', 1, 24, {
        source: 'TPDB',
        sort: 'TRENDING',
      }),
    ).rejects.toThrow(/fall back to release date/);
    await expect(
      capabilityService.getPerformerScenes('tpdb:p-1', 1, 24, {
        source: 'TPDB',
        studioIds: ['tpdb:1', 'tpdb:2'],
      }),
    ).rejects.toThrow(/at most 1 studio/);
    await expect(
      capabilityService.getPerformerScenes('tpdb:p-1', 1, 24, {
        source: 'TPDB',
        onlyFavoriteStudios: true,
      }),
    ).rejects.toThrow(/favorite-studio filter/);
    expect(tpdbAdapter.getScenesForPerformer).not.toHaveBeenCalled();
    expect(tpdbAdapter.getPerformerById).not.toHaveBeenCalled();
  });
});
