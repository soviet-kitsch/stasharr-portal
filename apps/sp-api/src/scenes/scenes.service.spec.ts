import { IntegrationStatus, IntegrationType } from '@prisma/client';
import { IntegrationsService } from '../integrations/integrations.service';
import { LibrarySceneQueryService } from '../library/library-scene-query.service';
import { CatalogProviderService } from '../providers/catalog/catalog-provider.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  StashAdapter,
  StashAvailabilityIncompleteException,
} from '../providers/stash/stash.adapter';
import {
  StashdbAdapter,
  StashdbSceneDetails,
} from '../providers/stashdb/stashdb.adapter';
import { WhisparrAdapter } from '../providers/whisparr/whisparr.adapter';
import { SceneStatusService } from '../scene-status/scene-status.service';
import type { TpdbTrendingService } from '../tpdb-trending/tpdb-trending.service';
import { ScenesService } from './scenes.service';

describe('ScenesService', () => {
  const integrationsService = {
    findOne: jest.fn(),
  } as unknown as IntegrationsService;
  const catalogProviderService = {
    getConfiguredCatalogProvider: jest.fn(),
    getConfiguredCatalogProviders: jest.fn(),
    getCatalogProviderByKey: jest.fn(),
  } as unknown as CatalogProviderService;
  const studioNetworkFavorite = { findMany: jest.fn(), findUnique: jest.fn() };
  const sceneIndex = { findUnique: jest.fn() };

  const stashdbAdapter = {
    getSceneById: jest.fn(),
    getScenesBySort: jest.fn(),
    searchTags: jest.fn(),
    favoriteStudio: jest.fn(),
  } as unknown as StashdbAdapter;

  const sceneStatusService = {
    resolveForScene: jest.fn(),
  } as unknown as SceneStatusService;

  const stashAdapter = {
    findScenesByStashId: jest.fn(),
  } as unknown as StashAdapter;

  const whisparrAdapter = {
    findMovieByStashId: jest.fn(),
    buildSceneViewUrl: jest.fn(),
  } as unknown as WhisparrAdapter;

  const stashdbIntegration = {
    enabled: true,
    status: IntegrationStatus.CONFIGURED,
    baseUrl: 'http://stashdb.local',
    apiKey: 'stashdb-key',
  };

  const stashIntegration = {
    enabled: true,
    status: IntegrationStatus.CONFIGURED,
    baseUrl: 'http://stash.local',
    apiKey: 'stash-key',
  };

  const whisparrIntegration = {
    enabled: true,
    status: IntegrationStatus.CONFIGURED,
    baseUrl: 'http://whisparr.local',
    apiKey: 'whisparr-key',
  };

  const sceneDetails: StashdbSceneDetails = {
    id: 'stashdb-scene-1',
    title: 'Scene',
    details: 'Description',
    imageUrl: 'http://cdn.local/image.jpg',
    images: [],
    studioId: 'studio-1',
    studioIsFavorite: false,
    studioCanFavoriteNetwork: false,
    studioName: 'Studio',
    studioImageUrl: 'http://studio-image',
    releaseDate: '2026-01-01',
    duration: 300,
    tags: [],
    performers: [],
    sourceUrls: [],
  };

  let service: ScenesService;

  beforeEach(() => {
    jest.clearAllMocks();
    studioNetworkFavorite.findMany.mockResolvedValue([]);
    studioNetworkFavorite.findUnique.mockResolvedValue(null);
    sceneIndex.findUnique.mockResolvedValue(null);
    service = new ScenesService(
      integrationsService,
      catalogProviderService,
      stashdbAdapter,
      sceneStatusService,
      stashAdapter,
      whisparrAdapter,
      { studioNetworkFavorite, sceneIndex } as unknown as PrismaService,
    );

    integrationsService.findOne = jest
      .fn()
      .mockImplementation((type: IntegrationType) => {
        if (type === IntegrationType.STASH) {
          return stashIntegration;
        }

        if (type === IntegrationType.WHISPARR) {
          return whisparrIntegration;
        }

        throw new Error('Unexpected integration type');
      });
    catalogProviderService.getConfiguredCatalogProvider = jest
      .fn()
      .mockResolvedValue({
        integrationType: 'STASHDB',
        providerKey: 'STASHDB',
        label: 'StashDB',
        baseUrl: stashdbIntegration.baseUrl,
        apiKey: stashdbIntegration.apiKey,
      });
    catalogProviderService.getConfiguredCatalogProviders = jest
      .fn()
      .mockResolvedValue([]);

    stashdbAdapter.getSceneById = jest.fn().mockResolvedValue(sceneDetails);
    stashdbAdapter.getScenesBySort = jest.fn().mockResolvedValue({
      total: 1,
      scenes: [
        {
          id: 'stashdb-scene-1',
          title: 'Scene',
          details: 'Description',
          imageUrl: 'http://cdn.local/image.jpg',
          studioId: 'studio-1',
          studioName: 'Studio',
          studioImageUrl: 'http://studio-image',
          date: '2026-01-01',
          releaseDate: '2026-01-02',
          productionDate: '2026-01-03',
          duration: 300,
        },
      ],
    });
    stashdbAdapter.searchTags = jest.fn().mockResolvedValue([]);
    stashdbAdapter.favoriteStudio = jest.fn().mockResolvedValue({
      favorited: true,
      alreadyFavorited: false,
    });
    sceneStatusService.resolveForScene = jest
      .fn()
      .mockResolvedValue({ state: 'AVAILABLE' });
    sceneStatusService.resolveForScenes = jest
      .fn()
      .mockResolvedValue(
        new Map([['stashdb-scene-1', { state: 'AVAILABLE' }]]),
      );
    stashAdapter.findScenesByStashId = jest.fn().mockResolvedValue([]);
    whisparrAdapter.findMovieByStashId = jest.fn().mockResolvedValue(null);
    whisparrAdapter.buildSceneViewUrl = jest
      .fn()
      .mockReturnValue('http://whisparr.local/movie/stashdb-scene-1');
  });

  it('enriches scene details with stash availability when stash copies exist', async () => {
    stashAdapter.findScenesByStashId = jest.fn().mockResolvedValue([
      {
        id: '3027',
        width: 3840,
        height: 2160,
        viewUrl: 'http://stash.local/scene/3027',
        label: '2160p',
      },
      {
        id: '3030',
        width: 1920,
        height: 1080,
        viewUrl: 'http://stash.local/scene/3030',
        label: '1080p',
      },
    ]);

    await expect(
      service.getSceneById('stashdb-scene-1'),
    ).resolves.toMatchObject({
      id: 'stashdb-scene-1',
      stash: {
        exists: true,
        hasMultipleCopies: true,
        copies: [
          { id: '3027', label: '2160p' },
          { id: '3030', label: '1080p' },
        ],
      },
      whisparr: null,
    });
    expect(stashAdapter.findScenesByStashId).toHaveBeenCalledWith(
      'stashdb-scene-1',
      {
        baseUrl: stashIntegration.baseUrl,
        apiKey: stashIntegration.apiKey,
      },
      {
        providerKey: 'STASHDB',
      },
    );
  });

  it('exposes only the public copy contract for a rich SOURCE_IDENTITY fallback match', async () => {
    const internalPath = '/srv/stash/media/internal/scene-3027.mp4';
    const richCopies = [
      {
        id: '3027',
        width: 3840,
        height: 2160,
        viewUrl: 'http://stash.local/scene/3027',
        label: '2160p',
        evidence: 'SOURCE_IDENTITY' as const,
        sourceIdentity: {
          url: 'https://stashdb.fixture/scenes/internal-1',
          studioId: 'internal-studio-1',
          duration: 3600,
          title: 'Internal title',
          catalogIds: ['internal-catalog-1'],
          files: [{ path: internalPath, size: 987654321 }],
        },
        futureInternalField: { owner: 'internal-only' },
      },
      {
        id: '3030',
        width: 1920,
        height: 1080,
        viewUrl: 'http://stash.local/scene/3030',
        label: '1080p',
        evidence: 'SOURCE_IDENTITY' as const,
        sourceIdentity: {
          url: 'https://stashdb.fixture/scenes/internal-2',
          studioId: 'internal-studio-1',
          duration: 3600,
          title: null,
          catalogIds: [],
          files: [{ path: '/srv/stash/media/internal/scene-3030.mp4', size: null }],
        },
      },
    ];
    stashAdapter.findScenesByStashId = jest
      .fn()
      .mockResolvedValue(richCopies);

    const details = await service.getSceneById('stashdb-scene-1');
    const serialized = JSON.parse(JSON.stringify(details)) as {
      stash: {
        exists: boolean;
        hasMultipleCopies: boolean;
        copies: Array<Record<string, unknown>>;
      };
      stashCheck: { state: string };
    };

    expect(serialized.stash).toEqual({
      exists: true,
      hasMultipleCopies: true,
      copies: [
        {
          id: '3027',
          viewUrl: 'http://stash.local/scene/3027',
          width: 3840,
          height: 2160,
          label: '2160p',
        },
        {
          id: '3030',
          viewUrl: 'http://stash.local/scene/3030',
          width: 1920,
          height: 1080,
          label: '1080p',
        },
      ],
    });
    for (const copy of serialized.stash.copies) {
      expect(Object.keys(copy).sort()).toEqual([
        'height',
        'id',
        'label',
        'viewUrl',
        'width',
      ]);
    }
    expect(serialized.stashCheck.state).toBe('AVAILABLE');
    expect(JSON.stringify(details)).not.toContain(internalPath);
    expect(JSON.stringify(details)).not.toContain('futureInternalField');
    expect(JSON.stringify(details)).not.toContain('sourceIdentity');
    // The adapter-owned match objects keep their internal evidence intact.
    expect(richCopies[0]).toMatchObject({
      evidence: 'SOURCE_IDENTITY',
      futureInternalField: { owner: 'internal-only' },
    });
    expect(richCopies[0].sourceIdentity.files[0].path).toBe(internalPath);
  });

  it('defaults to TRENDING sort for scenes feed and returns statuses', async () => {
    await expect(service.getScenesFeed()).resolves.toEqual({
      total: 1,
      page: 1,
      perPage: 24,
      hasMore: false,
      items: [
        {
          id: 'stashdb-scene-1',
          title: 'Scene',
          description: 'Description',
          imageUrl: 'http://cdn.local/image.jpg',
          cardImageUrl: 'http://cdn.local/image.jpg?size=600',
          studioId: 'studio-1',
          studio: 'Studio',
          studioImageUrl: 'http://studio-image',
          releaseDate: '2026-01-02',
          duration: 300,
          type: 'SCENE',
          source: 'STASHDB',
          sources: ['STASHDB'],
          status: { state: 'AVAILABLE' },
          requestable: false,
        },
      ],
    });

    expect(stashdbAdapter.getScenesBySort).toHaveBeenCalledWith({
      baseUrl: stashdbIntegration.baseUrl,
      apiKey: stashdbIntegration.apiKey,
      page: 1,
      perPage: 24,
      sort: 'TRENDING',
      direction: 'DESC',
      favorites: undefined,
      tagFilter: undefined,
      studioIds: [],
    });
    expect(stashAdapter.findScenesByStashId).not.toHaveBeenCalled();
  });

  it('uses the active FANSDB provider for discovery feed and scene detail source', async () => {
    catalogProviderService.getConfiguredCatalogProvider = jest
      .fn()
      .mockResolvedValue({
        integrationType: 'FANSDB',
        providerKey: 'FANSDB',
        label: 'FansDB',
        baseUrl: 'http://fansdb.local/graphql',
        apiKey: 'fansdb-key',
      });

    await expect(service.getScenesFeed()).resolves.toMatchObject({
      items: [expect.objectContaining({ source: 'FANSDB' })],
    });
    await expect(
      service.getSceneById('stashdb-scene-1'),
    ).resolves.toMatchObject({
      source: 'FANSDB',
    });

    expect(stashdbAdapter.getScenesBySort).toHaveBeenCalledWith(
      expect.objectContaining({
        baseUrl: 'http://fansdb.local/graphql',
        apiKey: 'fansdb-key',
      }),
    );
    expect(stashdbAdapter.getSceneById).toHaveBeenCalledWith(
      'stashdb-scene-1',
      {
        baseUrl: 'http://fansdb.local/graphql',
        apiKey: 'fansdb-key',
      },
    );
    expect(stashAdapter.findScenesByStashId).toHaveBeenCalledWith(
      'stashdb-scene-1',
      {
        baseUrl: stashIntegration.baseUrl,
        apiKey: stashIntegration.apiKey,
      },
      {
        providerKey: 'FANSDB',
      },
    );
  });

  it('forwards non-default sort to stashdb adapter', async () => {
    await service.getScenesFeed(2, 10, 'TITLE');

    expect(stashdbAdapter.getScenesBySort).toHaveBeenCalledWith({
      baseUrl: stashdbIntegration.baseUrl,
      apiKey: stashdbIntegration.apiKey,
      page: 2,
      perPage: 10,
      sort: 'TITLE',
      direction: 'DESC',
      favorites: undefined,
      tagFilter: undefined,
      studioIds: [],
    });
  });

  it.each(['STASHDB', 'FANSDB'] as const)(
    'keeps the native popularity order and pagination for %s',
    async (source) => {
      const baseUrl = `https://${source.toLowerCase()}.local/graphql`;
      catalogProviderService.getCatalogProviderByKey = jest
        .fn()
        .mockResolvedValue({ providerKey: source, baseUrl, apiKey: null });
      stashdbAdapter.getScenesBySort = jest.fn().mockResolvedValue({
        total: 50,
        scenes: [
          { id: 'older', releaseDate: '2021-01-01' },
          { id: 'newer', releaseDate: '2026-01-01' },
        ],
      });

      const feed = await service.getScenesFeed(
        2,
        2,
        'POPULARITY',
        'DESC',
        [],
        'OR',
        undefined,
        [],
        [],
        'OR',
        source,
      );

      expect(
        feed.items.map((scene) => [scene.source, scene.releaseDate]),
      ).toEqual([
        [source, '2021-01-01'],
        [source, '2026-01-01'],
      ]);
      expect(feed).toMatchObject({ page: 2, total: 50, hasMore: true });
      expect(stashdbAdapter.getScenesBySort).toHaveBeenCalledWith(
        expect.objectContaining({
          page: 2,
          perPage: 2,
          sort: 'POPULARITY',
          direction: 'DESC',
        }),
      );
      if (source === 'FANSDB') {
        expect(
          catalogProviderService.getCatalogProviderByKey,
        ).toHaveBeenCalledWith('FANSDB');
        expect(stashdbAdapter.getScenesBySort).toHaveBeenCalledWith(
          expect.objectContaining({ baseUrl }),
        );
      }
    },
  );

  it('rejects popularity for a combined feed or ThePornDB', async () => {
    const tpdb = { providerKey: 'TPDB' };
    catalogProviderService.getCatalogProviderByKey = jest
      .fn()
      .mockResolvedValue(tpdb);
    catalogProviderService.getConfiguredCatalogProviders = jest
      .fn()
      .mockResolvedValue([{ providerKey: 'STASHDB' }, tpdb]);

    await expect(service.getScenesFeed(1, 24, 'POPULARITY')).rejects.toThrow(
      'Select StashDB or FansDB',
    );
    await expect(
      service.getScenesFeed(
        1,
        24,
        'POPULARITY',
        'DESC',
        [],
        'OR',
        undefined,
        [],
        [],
        'OR',
        'TPDB',
      ),
    ).rejects.toThrow(
      'ThePornDB does not support sorting scenes by popularity',
    );
    expect(stashdbAdapter.getScenesBySort).not.toHaveBeenCalled();
  });

  it('forwards ALL favorites filter to stashdb adapter', async () => {
    await service.getScenesFeed(1, 25, 'DATE', undefined, [], 'OR', 'ALL');

    expect(stashdbAdapter.getScenesBySort).toHaveBeenCalledWith({
      baseUrl: stashdbIntegration.baseUrl,
      apiKey: stashdbIntegration.apiKey,
      page: 1,
      perPage: 25,
      sort: 'DATE',
      direction: 'DESC',
      favorites: 'ALL',
      tagFilter: undefined,
      studioIds: [],
    });
  });

  it('forwards PERFORMER favorites filter to stashdb adapter', async () => {
    await service.getScenesFeed(
      1,
      25,
      'DATE',
      undefined,
      [],
      'OR',
      'PERFORMER',
    );

    expect(stashdbAdapter.getScenesBySort).toHaveBeenCalledWith({
      baseUrl: stashdbIntegration.baseUrl,
      apiKey: stashdbIntegration.apiKey,
      page: 1,
      perPage: 25,
      sort: 'DATE',
      direction: 'DESC',
      favorites: 'PERFORMER',
      tagFilter: undefined,
      studioIds: [],
    });
  });

  it('marks NOT_REQUESTED discovery scenes as requestable from status resolution', async () => {
    sceneStatusService.resolveForScenes = jest
      .fn()
      .mockResolvedValue(
        new Map([['stashdb-scene-1', { state: 'NOT_REQUESTED' }]]),
      );

    await expect(service.getScenesFeed(1, 25, 'DATE')).resolves.toEqual({
      total: 1,
      page: 1,
      perPage: 25,
      hasMore: false,
      items: [
        expect.objectContaining({
          id: 'stashdb-scene-1',
          status: { state: 'NOT_REQUESTED' },
          requestable: true,
        }),
      ],
    });

    expect(stashAdapter.findScenesByStashId).not.toHaveBeenCalled();
  });

  it('forwards STUDIO favorites filter to stashdb adapter', async () => {
    await service.getScenesFeed(1, 25, 'DATE', undefined, [], 'OR', 'STUDIO');

    expect(stashdbAdapter.getScenesBySort).toHaveBeenCalledWith({
      baseUrl: stashdbIntegration.baseUrl,
      apiKey: stashdbIntegration.apiKey,
      page: 1,
      perPage: 25,
      sort: 'DATE',
      direction: 'DESC',
      favorites: 'STUDIO',
      tagFilter: undefined,
      studioIds: [],
    });
  });

  it('passes active-catalog network favorites into the same studio feed used by Home', async () => {
    studioNetworkFavorite.findMany.mockResolvedValue([{ studioId: 'network-1' }]);
    await service.getScenesFeed(1, 20, 'DATE', 'DESC', [], 'OR', 'STUDIO');
    expect(studioNetworkFavorite.findMany).toHaveBeenCalledWith({
      where: { provider: 'STASHDB' },
      select: { studioId: true },
    });
    expect(stashdbAdapter.getScenesBySort).toHaveBeenCalledWith(
      expect.objectContaining({ favorites: 'STUDIO', favoriteNetworkIds: ['network-1'] }),
    );
  });

  it('forwards selected tags and AND mode to stashdb adapter', async () => {
    await service.getScenesFeed(
      1,
      25,
      'DATE',
      undefined,
      ['t-1', 't-2', 't-1'],
      'AND',
      'PERFORMER',
    );

    expect(stashdbAdapter.getScenesBySort).toHaveBeenCalledWith({
      baseUrl: stashdbIntegration.baseUrl,
      apiKey: stashdbIntegration.apiKey,
      page: 1,
      perPage: 25,
      sort: 'DATE',
      direction: 'DESC',
      favorites: 'PERFORMER',
      tagFilter: {
        tagIds: ['t-1', 't-2'],
        mode: 'AND',
      },
      studioIds: [],
    });
  });

  it('forwards normalized studioIds to stashdb adapter', async () => {
    await service.getScenesFeed(1, 25, 'DATE', undefined, [], 'OR', undefined, [
      'studio-1',
      'studio-1',
      'studio-2',
    ]);

    expect(stashdbAdapter.getScenesBySort).toHaveBeenCalledWith({
      baseUrl: stashdbIntegration.baseUrl,
      apiKey: stashdbIntegration.apiKey,
      page: 1,
      perPage: 25,
      sort: 'DATE',
      direction: 'DESC',
      favorites: undefined,
      tagFilter: undefined,
      studioIds: ['studio-1', 'studio-2'],
    });
  });

  it('forwards explicit sort direction to stashdb adapter', async () => {
    await service.getScenesFeed(1, 25, 'DATE', 'ASC');

    expect(stashdbAdapter.getScenesBySort).toHaveBeenCalledWith({
      baseUrl: stashdbIntegration.baseUrl,
      apiKey: stashdbIntegration.apiKey,
      page: 1,
      perPage: 25,
      sort: 'DATE',
      direction: 'ASC',
      favorites: undefined,
      tagFilter: undefined,
      studioIds: [],
    });
  });

  it('returns scene tag options from stashdb', async () => {
    stashdbAdapter.searchTags = jest.fn().mockResolvedValue([
      {
        id: 'tag-1',
        name: 'Tag One',
        description: null,
        aliases: ['Alias 1'],
      },
    ]);

    await expect(service.searchSceneTags('tag')).resolves.toEqual([
      {
        id: 'tag-1',
        name: 'Tag One',
        description: null,
        aliases: ['Alias 1'],
      },
    ]);

    expect(stashdbAdapter.searchTags).toHaveBeenCalledWith({
      baseUrl: stashdbIntegration.baseUrl,
      apiKey: stashdbIntegration.apiKey,
      query: 'tag',
    });
  });

  it('returns stash null when stash integration is unavailable', async () => {
    integrationsService.findOne = jest
      .fn()
      .mockImplementation((type: IntegrationType) => {
        if (type === IntegrationType.WHISPARR) {
          return whisparrIntegration;
        }

        throw new Error('stash unavailable');
      });

    await expect(
      service.getSceneById('stashdb-scene-1'),
    ).resolves.toMatchObject({
      id: 'stashdb-scene-1',
      stash: null,
      whisparr: null,
    });
  });

  it('returns stash null when stash provider fails', async () => {
    stashAdapter.findScenesByStashId = jest
      .fn()
      .mockRejectedValue(new Error('provider failed'));

    await expect(
      service.getSceneById('stashdb-scene-1'),
    ).resolves.toMatchObject({
      id: 'stashdb-scene-1',
      stash: null,
      stashCheck: {
        state: 'UNAVAILABLE',
        lastVerifiedAt: null,
        lastVerifiedAvailable: null,
      },
      whisparr: null,
    });
  });

  it('labels malformed Stash data as INCOMPLETE and preserves the last verified match', async () => {
    const lastVerifiedAt = new Date('2026-12-12T10:00:00.000Z');
    sceneIndex.findUnique.mockResolvedValue({
      stashAvailable: true,
      stashLastSyncedAt: lastVerifiedAt,
    });
    stashAdapter.findScenesByStashId = jest
      .fn()
      .mockRejectedValue(new StashAvailabilityIncompleteException());

    await expect(
      service.getSceneById('stashdb-scene-1'),
    ).resolves.toMatchObject({
      id: 'stashdb-scene-1',
      stash: null,
      stashCheck: {
        state: 'INCOMPLETE',
        lastVerifiedAt: lastVerifiedAt.toISOString(),
        lastVerifiedAvailable: true,
      },
    });
  });

  it('lets a live Stash match win over a conflicting negative cache entry', async () => {
    sceneIndex.findUnique.mockResolvedValue({
      stashAvailable: false,
      stashLastSyncedAt: new Date('2026-12-12T10:00:00.000Z'),
    });
    stashAdapter.findScenesByStashId = jest.fn().mockResolvedValue([
      {
        id: '3027',
        width: 3840,
        height: 2160,
        viewUrl: 'http://stash.local/scene/3027',
        label: '2160p',
      },
    ]);

    await expect(
      service.getSceneById('stashdb-scene-1'),
    ).resolves.toMatchObject({
      stash: {
        exists: true,
        copies: [{ id: '3027' }],
      },
      stashCheck: {
        state: 'AVAILABLE',
        lastVerifiedAt: null,
        lastVerifiedAvailable: true,
      },
    });
  });

  it('keeps a complete zero as NOT_FOUND while exposing the last verified match', async () => {
    const lastVerifiedAt = new Date('2026-12-12T10:00:00.000Z');
    sceneIndex.findUnique.mockResolvedValue({
      stashAvailable: true,
      stashLastSyncedAt: lastVerifiedAt,
    });
    stashAdapter.findScenesByStashId = jest.fn().mockResolvedValue([]);

    await expect(
      service.getSceneById('stashdb-scene-1'),
    ).resolves.toMatchObject({
      stash: {
        exists: false,
        hasMultipleCopies: false,
        copies: [],
      },
      stashCheck: {
        state: 'NOT_FOUND',
        lastVerifiedAt: lastVerifiedAt.toISOString(),
        lastVerifiedAvailable: true,
      },
    });
  });

  it('does not use another provider scene-index row as detail evidence', async () => {
    catalogProviderService.getConfiguredCatalogProvider = jest
      .fn()
      .mockResolvedValue({
        integrationType: 'STASHDB',
        providerKey: 'STASHDB',
        label: 'StashDB',
        baseUrl: 'http://stashdb.local',
        apiKey: 'stashdb-key',
      });
    catalogProviderService.getCatalogProviderByKey = jest
      .fn()
      .mockResolvedValue({
        integrationType: 'FANSDB',
        providerKey: 'FANSDB',
        label: 'FansDB',
        baseUrl: 'http://fansdb.local/graphql',
        apiKey: 'fansdb-key',
      });
    sceneIndex.findUnique.mockResolvedValue({
      stashAvailable: true,
      stashLastSyncedAt: new Date('2026-12-12T10:00:00.000Z'),
    });
    stashAdapter.findScenesByStashId = jest
      .fn()
      .mockRejectedValue(new StashAvailabilityIncompleteException());

    await expect(
      service.getSceneById('fansdb:stashdb-scene-1'),
    ).resolves.toMatchObject({
      source: 'FANSDB',
      stash: null,
      stashCheck: {
        state: 'INCOMPLETE',
        lastVerifiedAt: null,
        lastVerifiedAvailable: null,
      },
    });
    expect(sceneIndex.findUnique).not.toHaveBeenCalled();
  });

  it('enriches scene details with whisparr view link when scene exists in whisparr', async () => {
    whisparrAdapter.findMovieByStashId = jest.fn().mockResolvedValue({
      movieId: 44,
      stashId: 'stashdb-scene-1',
      hasFile: false,
    });

    await expect(
      service.getSceneById('stashdb-scene-1'),
    ).resolves.toMatchObject({
      id: 'stashdb-scene-1',
      whisparr: {
        exists: true,
        viewUrl: 'http://whisparr.local/movie/stashdb-scene-1',
      },
    });
  });

  it('returns whisparr null when whisparr provider fails', async () => {
    whisparrAdapter.findMovieByStashId = jest
      .fn()
      .mockRejectedValue(new Error('provider failed'));

    await expect(
      service.getSceneById('stashdb-scene-1'),
    ).resolves.toMatchObject({
      id: 'stashdb-scene-1',
      whisparr: null,
    });
  });

  it('favorites studio by id', async () => {
    await expect(service.favoriteStudio('studio-1', true)).resolves.toEqual({
      favorited: true,
      alreadyFavorited: false,
    });

    expect(stashdbAdapter.favoriteStudio).toHaveBeenCalledWith(
      'studio-1',
      true,
      {
        baseUrl: stashdbIntegration.baseUrl,
        apiKey: stashdbIntegration.apiKey,
      },
    );
  });
  it.each(['AND', 'OR'] as const)(
    'passes performer mode %s alongside studio criteria',
    async (performerMode) => {
      await service.getScenesFeed(
        2,
        24,
        'DATE',
        'DESC',
        [],
        'OR',
        undefined,
        ['studio-1'],
        [' p-1 ', 'p-1', 'p-2'],
        performerMode,
      );
      expect(stashdbAdapter.getScenesBySort).toHaveBeenCalledWith(
        expect.objectContaining({
          page: 2,
          performerIds: ['p-1', 'p-2'],
          performerMode,
          studioIds: ['studio-1'],
        }),
      );
    },
  );

  it('merges and deduplicates multi-provider scenes with StashDB winning over FansDB and TPDB', async () => {
    const tpdbAdapter = {
      getScenesBySort: jest.fn().mockResolvedValue({
        total: 2,
        scenes: [
          {
            id: '9001',
            title: 'Shared Scene Title',
            details: 'TPDB details',
            imageUrl: 'http://tpdb/shared.jpg',
            studioId: '70',
            studioName: 'Shared Studio',
            studioImageUrl: null,
            date: '2026-02-10',
            releaseDate: '2026-02-10',
            productionDate: null,
            duration: 900,
            sourceUrls: [],
            performerNames: ['Jane Doe'],
          },
          {
            id: '9002',
            title: 'TPDB Exclusive Scene',
            details: 'Exclusive',
            imageUrl: 'http://tpdb/exclusive.jpg',
            studioId: '71',
            studioName: 'TPDB Studio',
            studioImageUrl: null,
            date: '2026-02-09',
            releaseDate: '2026-02-09',
            productionDate: null,
            duration: 800,
            sourceUrls: [],
            performerNames: ['Jane Doe'],
          },
        ],
      }),
      getSceneById: jest.fn(),
    };
    const librarySceneIndex = {
      findMany: jest.fn().mockResolvedValue([
        {
          stashSceneId: '711',
          linkedCatalogRefs: ['TPDB|9002'],
        },
      ]),
    };
    const catalogFavorite = {
      findUnique: jest.fn().mockResolvedValue(null),
      createMany: jest.fn(),
      deleteMany: jest.fn(),
    };
    const configuredProviders = [
      {
        integrationType: 'STASHDB',
        providerKey: 'STASHDB',
        label: 'StashDB',
        baseUrl: stashdbIntegration.baseUrl,
        apiKey: stashdbIntegration.apiKey,
      },
      {
        integrationType: 'FANSDB',
        providerKey: 'FANSDB',
        label: 'FansDB',
        baseUrl: 'http://fansdb.local/graphql',
        apiKey: 'fansdb-key',
      },
      {
        integrationType: 'TPDB',
        providerKey: 'TPDB',
        label: 'ThePornDB',
        baseUrl: 'https://api.theporndb.net',
        apiKey: 'tpdb-key',
      },
    ];
    const multiCatalogService = new ScenesService(
      integrationsService,
      {
        getConfiguredCatalogProvider: jest
          .fn()
          .mockResolvedValue(configuredProviders[0]),
        getConfiguredCatalogProviders: jest
          .fn()
          .mockResolvedValue(configuredProviders),
        getCatalogProviderByKey: jest.fn(async (key: string) =>
          configuredProviders.find((p) => p.providerKey === key),
        ),
      } as unknown as CatalogProviderService,
      stashdbAdapter,
      {
        resolveForScene: jest.fn().mockResolvedValue({ state: 'NOT_REQUESTED' }),
        resolveForScenes: jest
          .fn()
          .mockResolvedValue(
            new Map([['stashdb-shared-1', { state: 'NOT_REQUESTED' }]]),
          ),
      } as unknown as SceneStatusService,
      stashAdapter,
      whisparrAdapter,
      {
        studioNetworkFavorite,
        librarySceneIndex,
        catalogFavorite,
      } as unknown as PrismaService,
      tpdbAdapter as any,
      {
        getScenesFeed: jest.fn().mockResolvedValue({
          total: 1,
          hasMore: false,
          items: [
            {
              id: '711',
              title: 'Local title can differ',
              releaseDate: '2026-02-09',
              source: 'STASH',
              sources: ['STASH', 'TPDB'],
              viewUrl: 'http://stash.local/scenes/711',
            },
          ],
        }),
      } as unknown as LibrarySceneQueryService,
    );

    stashdbAdapter.getScenesBySort = jest
      .fn()
      .mockImplementation(async (config: { baseUrl: string }) => {
        if (config.baseUrl.includes('fansdb')) {
          return {
            total: 1,
            scenes: [
              {
                id: 'fansdb-shared-1',
                title: 'Shared Scene Title',
                details: 'FansDB copy',
                imageUrl: 'http://fansdb/shared.jpg',
                studioId: 'fansdb-studio-1',
                studioName: 'Shared Studio',
                studioImageUrl: null,
                date: '2026-02-10',
                releaseDate: '2026-02-10',
                productionDate: null,
                duration: 900,
                sourceUrls: [],
                performerNames: ['Jane Doe'],
              },
            ],
          };
        }
        return {
          total: 1,
          scenes: [
            {
              id: 'stashdb-shared-1',
              title: 'Shared Scene Title',
              details: 'StashDB copy',
              imageUrl: 'http://stashdb/shared.jpg',
              studioId: 'studio-1',
              studioName: 'Shared Studio',
              studioImageUrl: null,
              date: '2026-02-10',
              releaseDate: '2026-02-10',
              productionDate: null,
              duration: 900,
              sourceUrls: [],
              performerNames: ['Jane Doe'],
            },
          ],
        };
      });

    const feed = await multiCatalogService.getScenesFeed(1, 24, 'DATE', 'DESC');

    expect(feed.items).toHaveLength(2);
    expect(feed.items[0]).toMatchObject({
      id: 'stashdb-shared-1',
      source: 'STASHDB',
      sources: ['STASHDB', 'FANSDB', 'TPDB'],
      requestable: true,
    });
    expect(feed.items[1]).toMatchObject({
      id: 'tpdb:9002',
      source: 'TPDB',
      sources: ['TPDB', 'STASH'],
      status: { state: 'AVAILABLE' },
      requestable: false,
    });

    const filteredFeed = await multiCatalogService.getScenesFeed(
      1,
      24,
      'DATE',
      'DESC',
      [],
      'OR',
      undefined,
      [],
      [],
      'OR',
      'TPDB',
    );
    expect(filteredFeed.items.every((item) => item.source === 'TPDB')).toBe(
      true,
    );
    expect(filteredFeed.items[0].id).toBe('tpdb:9001');
    expect(filteredFeed.items[0].requestable).toBe(false);

    const browse = (source: 'ALL' | 'STASH' | 'TPDB') =>
      multiCatalogService.getScenesFeed(
        1,
        24,
        'DATE',
        'DESC',
        [],
        'OR',
        undefined,
        [],
        [],
        'OR',
        source,
      );
    const all = await browse('ALL');
    expect(all.items).toHaveLength(2);
    expect(all.items[1]).toMatchObject({
      id: 'tpdb:9002',
      sources: ['TPDB', 'STASH'],
    });
    const stash = await browse('STASH');
    expect(stash.items).toMatchObject([
      {
        id: 'stash:711',
        source: 'STASH',
        sources: ['STASH', 'TPDB'],
        viewUrl: 'http://stash.local/scenes/711',
        status: { state: 'AVAILABLE' },
      },
    ]);
    expect((await browse('TPDB')).items[1]).toMatchObject({
      id: 'tpdb:9002',
      source: 'TPDB',
      sources: ['TPDB', 'STASH'],
      status: { state: 'AVAILABLE' },
    });
  });

  it('loads fansdb and tpdb scene details without Whisparr lookup and stores tpdb studio favorites locally', async () => {
    const tpdbAdapter = {
      getSceneById: jest.fn().mockResolvedValue({
        id: '9002',
        title: 'TPDB Exclusive Scene',
        details: 'TPDB details',
        imageUrl: 'http://tpdb/exclusive.jpg',
        images: [],
        studioId: '71',
        studioIsFavorite: false,
        studioCanFavoriteNetwork: false,
        studioName: 'TPDB Studio',
        studioImageUrl: null,
        releaseDate: '2026-02-09',
        duration: 800,
        tags: [{ id: '5', name: 'Tag', description: null, aliases: [] }],
        performers: [{ id: '12', name: 'Jane Doe', imageUrl: null }],
        sourceUrls: [],
      }),
    };
    const catalogFavorite = {
      findUnique: jest.fn().mockResolvedValue(null),
      createMany: jest.fn().mockResolvedValue({ count: 1 }),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
    };
    const providers = [
      {
        integrationType: 'STASHDB',
        providerKey: 'STASHDB',
        label: 'StashDB',
        baseUrl: stashdbIntegration.baseUrl,
        apiKey: stashdbIntegration.apiKey,
      },
      {
        integrationType: 'FANSDB',
        providerKey: 'FANSDB',
        label: 'FansDB',
        baseUrl: 'http://fansdb.local/graphql',
        apiKey: 'fansdb-key',
      },
      {
        integrationType: 'TPDB',
        providerKey: 'TPDB',
        label: 'ThePornDB',
        baseUrl: 'https://api.theporndb.net',
        apiKey: 'tpdb-key',
      },
    ];
    const multiCatalogService = new ScenesService(
      integrationsService,
      {
        getConfiguredCatalogProvider: jest.fn().mockResolvedValue(providers[0]),
        getCatalogProviderByKey: jest.fn(async (key: string) =>
          providers.find((p) => p.providerKey === key),
        ),
      } as unknown as CatalogProviderService,
      stashdbAdapter,
      sceneStatusService,
      stashAdapter,
      whisparrAdapter,
      {
        studioNetworkFavorite,
        catalogFavorite,
      } as unknown as PrismaService,
      tpdbAdapter as any,
    );

    stashdbAdapter.getSceneById = jest.fn().mockResolvedValue({
      ...sceneDetails,
      id: 'fans-42',
      title: 'FansDB Scene',
    });
    stashAdapter.findScenesByStashId = jest.fn().mockResolvedValue([
      {
        id: '99',
        title: 'Local Stash Copy',
      },
    ]);

    const fansdbScene = await multiCatalogService.getSceneById('fansdb:fans-42');
    expect(fansdbScene).toMatchObject({
      id: 'fansdb:fans-42',
      source: 'FANSDB',
      whisparrRequestable: false,
      whisparr: null,
      status: { state: 'AVAILABLE' },
    });
    expect(fansdbScene.whisparrUnavailableReason).toContain('StashDB');
    expect(whisparrAdapter.findMovieByStashId).not.toHaveBeenCalled();

    const tpdbScene = await multiCatalogService.getSceneById('tpdb:9002');
    expect(tpdbScene).toMatchObject({
      id: 'tpdb:9002',
      studioId: 'tpdb:71',
      source: 'TPDB',
      whisparrRequestable: false,
      whisparr: null,
      status: { state: 'AVAILABLE' },
    });
    expect(tpdbScene.performers[0].id).toBe('tpdb:12');
    expect(whisparrAdapter.findMovieByStashId).not.toHaveBeenCalled();

    await expect(
      multiCatalogService.favoriteStudio('tpdb:71', true),
    ).resolves.toEqual({ favorited: true, alreadyFavorited: false });
    expect(catalogFavorite.createMany).toHaveBeenCalledWith({
      data: [{ provider: 'TPDB', entityType: 'STUDIO', entityId: '71' }],
      skipDuplicates: true,
    });
    expect(stashdbAdapter.favoriteStudio).not.toHaveBeenCalled();
  });

  it('routes TPDB TRENDING through TpdbTrendingService (BUILDING, READY, STALE), keeps DATE separate, and handles ALL sources', async () => {
    const tpdbAdapter = {
      getScenesBySort: jest.fn().mockResolvedValue({
        total: 1,
        scenes: [
          {
            id: 'tpdb-date-1',
            title: 'TPDB Release Date Scene',
            details: null,
            imageUrl: null,
            studioId: '71',
            studioName: 'TPDB Studio',
            studioImageUrl: null,
            date: '2026-12-06',
            releaseDate: '2026-12-06',
            productionDate: null,
            duration: 600,
            sourceUrls: [],
            performerNames: [],
          },
        ],
      }),
    };
    const tpdbTrendingService = {
      getTrendingScenesFeed: jest.fn(),
      triggerRefreshIfDue: jest.fn(),
    } as unknown as TpdbTrendingService;

    const providers = [
      {
        integrationType: 'STASHDB',
        providerKey: 'STASHDB',
        label: 'StashDB',
        baseUrl: stashdbIntegration.baseUrl,
        apiKey: stashdbIntegration.apiKey,
      },
      {
        integrationType: 'TPDB',
        providerKey: 'TPDB',
        label: 'ThePornDB',
        baseUrl: 'https://api.theporndb.net',
        apiKey: 'tpdb-key',
      },
    ];
    const svc = new ScenesService(
      integrationsService,
      {
        getConfiguredCatalogProvider: jest.fn().mockResolvedValue(providers[0]),
        getConfiguredCatalogProviders: jest.fn().mockResolvedValue(providers),
        getCatalogProviderByKey: jest.fn(async (key: string) =>
          providers.find((p) => p.providerKey === key),
        ),
      } as unknown as CatalogProviderService,
      stashdbAdapter,
      {
        resolveForScene: jest.fn().mockResolvedValue({ state: 'NOT_REQUESTED' }),
        resolveForScenes: jest.fn().mockResolvedValue(new Map()),
      } as unknown as SceneStatusService,
      stashAdapter,
      whisparrAdapter,
      {
        studioNetworkFavorite,
        librarySceneIndex: { findMany: jest.fn().mockResolvedValue([]) },
      } as unknown as PrismaService,
      tpdbAdapter as any,
      undefined,
      tpdbTrendingService,
    );

    // 1. BUILDING with zero tracked scenes triggers refresh and returns empty items + trendingStatus.
    (tpdbTrendingService.getTrendingScenesFeed as jest.Mock).mockResolvedValueOnce({
      total: 0,
      scenes: [],
      trendingStatus: {
        provider: 'TPDB',
        state: 'BUILDING',
        trackedCount: 0,
        rankedCount: 0,
        lastUpdatedAt: null,
        lastError: null,
      },
    });
    const building = await svc.getScenesFeed(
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
      'TPDB',
    );
    expect(building.items).toEqual([]);
    expect(building.trendingStatus).toMatchObject({
      provider: 'TPDB',
      state: 'BUILDING',
      trackedCount: 0,
      rankedCount: 0,
    });
    expect(tpdbTrendingService.triggerRefreshIfDue).toHaveBeenCalledWith('feed-request');
    expect(tpdbAdapter.getScenesBySort).not.toHaveBeenCalled();

    // 2. READY with filters forwarded and encoded TPDB IDs.
    (tpdbTrendingService.getTrendingScenesFeed as jest.Mock).mockResolvedValueOnce({
      total: 1,
      scenes: [
        {
          id: '9001',
          title: 'Ranked TPDB Scene',
          details: null,
          imageUrl: null,
          studioId: '71',
          studioName: 'TPDB Studio',
          studioImageUrl: null,
          date: '2026-12-01',
          releaseDate: '2026-12-01',
          productionDate: null,
          duration: 900,
          sourceUrls: [],
          performerNames: ['Jane'],
        },
      ],
      trendingStatus: {
        provider: 'TPDB',
        state: 'READY',
        trackedCount: 150,
        rankedCount: 40,
        lastUpdatedAt: '2026-12-06T03:00:00.000Z',
        lastError: null,
      },
    });
    const ready = await svc.getScenesFeed(
      1,
      24,
      'TRENDING',
      'DESC',
      ['tpdb:tag-1'],
      'AND',
      'STUDIO',
      ['tpdb:71'],
      ['tpdb:perf-1'],
      'AND',
      'TPDB',
    );
    expect(tpdbTrendingService.getTrendingScenesFeed).toHaveBeenLastCalledWith({
      page: 1,
      perPage: 24,
      direction: 'DESC',
      studioIds: ['71'],
      performerIds: ['perf-1'],
      performerMode: 'AND',
      tagFilter: { tagIds: ['tag-1'], mode: 'AND' },
      favorites: 'STUDIO',
    });
    expect(ready.items[0]).toMatchObject({ id: 'tpdb:9001', source: 'TPDB' });
    expect(ready.trendingStatus?.state).toBe('READY');

    // 3. STALE keeps last ranked scenes and error metadata.
    (tpdbTrendingService.getTrendingScenesFeed as jest.Mock).mockResolvedValueOnce({
      total: 1,
      scenes: [
        {
          id: '9001',
          title: 'Ranked TPDB Scene',
          details: null,
          imageUrl: null,
          studioId: '71',
          studioName: 'TPDB Studio',
          studioImageUrl: null,
          date: '2026-12-01',
          releaseDate: '2026-12-01',
          productionDate: null,
          duration: 900,
          sourceUrls: [],
          performerNames: ['Jane'],
        },
      ],
      trendingStatus: {
        provider: 'TPDB',
        state: 'STALE',
        trackedCount: 150,
        rankedCount: 40,
        lastUpdatedAt: '2026-12-05T03:00:00.000Z',
        lastError: 'Upstream 503',
      },
    });
    const stale = await svc.getScenesFeed(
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
      'TPDB',
    );
    expect(stale.items).toHaveLength(1);
    expect(stale.trendingStatus).toMatchObject({
      state: 'STALE',
      lastError: 'Upstream 503',
    });

    // 4. DATE sort stays on tpdbAdapter.getScenesBySort directly.
    const dateFeed = await svc.getScenesFeed(
      1,
      24,
      'DATE',
      'DESC',
      [],
      'OR',
      undefined,
      [],
      [],
      'OR',
      'TPDB',
    );
    expect(tpdbAdapter.getScenesBySort).toHaveBeenCalledTimes(1);
    expect(dateFeed.items[0].id).toBe('tpdb:tpdb-date-1');
    expect(dateFeed.trendingStatus).toBeUndefined();

    // 5. ALL sources with TRENDING omits unranked TPDB scenes while BUILDING and merges when READY.
    (stashdbAdapter.getScenesBySort as jest.Mock).mockResolvedValue({
      total: 1,
      scenes: [
        {
          id: 'stashdb-1',
          title: 'StashDB Trending',
          details: null,
          imageUrl: null,
          studioId: 's1',
          studioName: 'StashDB Studio',
          studioImageUrl: null,
          date: '2026-12-05',
          releaseDate: '2026-12-05',
          productionDate: null,
          duration: 900,
          sourceUrls: [],
          performerNames: [],
        },
      ],
    });
    (tpdbTrendingService.getTrendingScenesFeed as jest.Mock).mockResolvedValueOnce({
      total: 0,
      scenes: [],
      trendingStatus: {
        provider: 'TPDB',
        state: 'BUILDING',
        trackedCount: 10,
        rankedCount: 0,
        lastUpdatedAt: null,
        lastError: null,
      },
    });
    const allBuilding = await svc.getScenesFeed(1, 24, 'TRENDING', 'DESC');
    expect(allBuilding.items.map((item) => item.id)).toEqual(['stashdb-1']);
    expect(allBuilding.trendingStatus).toBeUndefined();

    (tpdbTrendingService.getTrendingScenesFeed as jest.Mock).mockResolvedValueOnce({
      total: 1,
      scenes: [
        {
          id: '9001',
          title: 'Ranked TPDB Scene',
          details: null,
          imageUrl: null,
          studioId: '71',
          studioName: 'TPDB Studio',
          studioImageUrl: null,
          date: '2026-12-01',
          releaseDate: '2026-12-01',
          productionDate: null,
          duration: 900,
          sourceUrls: [],
          performerNames: [],
        },
      ],
      trendingStatus: {
        provider: 'TPDB',
        state: 'READY',
        trackedCount: 150,
        rankedCount: 40,
        lastUpdatedAt: '2026-12-06T03:00:00.000Z',
        lastError: null,
      },
    });
    const allReady = await svc.getScenesFeed(1, 24, 'TRENDING', 'DESC');
    expect(allReady.items.map((item) => item.id)).toEqual([
      'stashdb-1',
      'tpdb:9001',
    ]);
  });
});
