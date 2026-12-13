import { BadRequestException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CatalogProviderService } from '../providers/catalog/catalog-provider.service';
import { StashdbAdapter } from '../providers/stashdb/stashdb.adapter';
import { TpdbAdapter } from '../providers/tpdb/tpdb.adapter';
import {
  createFakeTransport,
  jsonResponse,
} from '../../test/evaluation/fake-transport';
import { StudiosService } from './studios.service';

describe('StudiosService', () => {
  const catalogProviderService = {
    getConfiguredCatalogProvider: jest.fn(),
  } as unknown as CatalogProviderService;

  const stashdbAdapter = {
    getStudiosFeed: jest.fn(),
    getStudioById: jest.fn(),
  } as unknown as StashdbAdapter;
  const studioNetworkFavorite = {
    findUnique: jest.fn(),
    findMany: jest.fn(),
    createMany: jest.fn(),
    deleteMany: jest.fn(),
  };

  const stashdbIntegration = {
    integrationType: 'STASHDB',
    providerKey: 'STASHDB',
    label: 'StashDB',
    baseUrl: 'http://stashdb.local/graphql',
    apiKey: 'stashdb-key',
  };

  let service: StudiosService;

  beforeEach(() => {
    jest.clearAllMocks();
    studioNetworkFavorite.findUnique.mockResolvedValue(null);
    studioNetworkFavorite.findMany.mockResolvedValue([]);
    service = new StudiosService(
      catalogProviderService,
      stashdbAdapter,
      { studioNetworkFavorite } as unknown as PrismaService,
    );

    catalogProviderService.getConfiguredCatalogProvider = jest
      .fn()
      .mockResolvedValue(stashdbIntegration);

    stashdbAdapter.getStudiosFeed = jest.fn().mockResolvedValue({
      total: 1,
      studios: [
        {
          id: 'studio-1',
          name: 'Studio One',
          isFavorite: true,
          canFavoriteNetwork: true,
          imageUrl: 'http://studio-image',
          parentStudio: null,
          childStudios: [{ id: 'child-1', name: 'Studio Child' }],
        },
      ],
    });
    stashdbAdapter.getStudioById = jest.fn().mockResolvedValue({
      id: 'studio-1',
      name: 'Studio One',
      aliases: ['Alias One'],
      deleted: false,
      isFavorite: true,
      createdAt: '2024-01-01',
      updatedAt: '2024-02-01',
      imageUrl: 'http://studio-image',
      images: [
        {
          id: 'img-1',
          url: 'http://studio-image',
          width: 400,
          height: 220,
        },
      ],
      urls: [
        {
          url: 'https://stashdb.org/studios/studio-1',
          type: 'DETAILS',
          siteName: 'StashDB',
          siteUrl: 'https://stashdb.org',
          siteIcon: null,
        },
      ],
      parentStudio: {
        id: 'parent-1',
        name: 'Parent Studio',
        aliases: ['Parent Alias'],
        isFavorite: false,
        urls: [],
      },
      childStudios: [
        {
          id: 'child-1',
          name: 'Child Studio',
          aliases: [],
          deleted: false,
          isFavorite: false,
          createdAt: null,
          updatedAt: null,
          imageUrl: null,
        },
      ],
    });
  });

  it('keeps a merged studio selectable in each catalog', async () => {
    const fansdb = {
      ...stashdbIntegration,
      providerKey: 'FANSDB',
      baseUrl: 'http://fansdb.local',
    };
    catalogProviderService.getConfiguredCatalogProviders = jest
      .fn()
      .mockResolvedValue([stashdbIntegration, fansdb]);
    catalogProviderService.getCatalogProviderByKey = jest
      .fn()
      .mockResolvedValue(fansdb);
    const primaryStudio = (
      await stashdbAdapter.getStudiosFeed({
        baseUrl: stashdbIntegration.baseUrl,
        page: 1,
        perPage: 24,
      })
    ).studios[0];
    jest
      .mocked(stashdbAdapter.getStudiosFeed)
      .mockImplementation(async ({ baseUrl }) => ({
        total: 1,
        studios: [
          {
            ...primaryStudio,
            id: baseUrl === fansdb.baseUrl ? 'fans-studio' : 'studio-1',
          },
        ],
      }));

    const all = await service.getStudiosFeed(1, 24, { source: 'ALL' });
    expect(all.items).toMatchObject([
      { id: 'studio-1', sources: ['STASHDB', 'FANSDB'] },
    ]);
    const fans = await service.getStudiosFeed(1, 24, { source: 'FANSDB' });
    expect(fans.items).toMatchObject([
      {
        id: 'fansdb:fans-studio',
        childStudios: [{ id: 'fansdb:child-1' }],
        source: 'FANSDB',
      },
    ]);
  });

  it('only offers a deep ALL page when a source can still serve it', async () => {
    const other = {
      ...stashdbIntegration,
      providerKey: 'FANSDB',
      baseUrl: 'http://fansdb.local',
    };
    catalogProviderService.getConfiguredCatalogProviders = jest
      .fn()
      .mockResolvedValue([stashdbIntegration, other]);
    jest
      .mocked(stashdbAdapter)
      .getStudiosFeed.mockImplementation(({ baseUrl, page, perPage }) => {
        const capped = baseUrl === other.baseUrl;
        const limit = capped ? 200 : 100;
        const start = (page - 1) * perPage;
        const length = Math.max(0, Math.min(perPage, limit - start));
        return Promise.resolve({
          total: capped ? 300 : limit,
          ...(capped ? { reachableTotal: limit, limited: true } : {}),
          studios: Array.from({ length }, (_, i) => ({
            id: String(start + i),
            name: `${capped ? 'B' : 'A'}${start + i}`,
            isFavorite: false,
            canFavoriteNetwork: false,
            imageUrl: null,
            parentStudio: null,
            childStudios: [],
          })),
        });
      });

    const read = (page: number) =>
      service.getStudiosFeed(page, 24, { source: 'ALL' });
    expect((await read(8)).hasMore).toBe(true);
    const last = await read(9);
    expect(last.items).toHaveLength(8);
    expect(last).toMatchObject({
      hasMore: false,
      limited: true,
      totalKind: 'ESTIMATED',
    });
    expect(await read(10)).toMatchObject({ items: [], hasMore: false });
  });

  it('uses default query behavior for studios feed', async () => {
    studioNetworkFavorite.findMany.mockResolvedValue([{ studioId: 'studio-1' }]);
    await expect(service.getStudiosFeed()).resolves.toEqual({
      total: 1,
      page: 1,
      perPage: 24,
      hasMore: false,
      items: [
        {
          id: 'studio-1',
          name: 'Studio One',
          isFavorite: true,
          isNetworkFavorite: true,
          canFavoriteNetwork: true,
          imageUrl: 'http://studio-image',
          parentStudio: null,
          childStudios: [{ id: 'child-1', name: 'Studio Child' }],
        },
      ],
    });
    expect(studioNetworkFavorite.findMany).toHaveBeenCalledWith({
      where: { provider: 'STASHDB', studioId: { in: ['studio-1'] } },
      select: { studioId: true },
    });

    expect(stashdbAdapter.getStudiosFeed).toHaveBeenCalledWith({
      baseUrl: stashdbIntegration.baseUrl,
      apiKey: stashdbIntegration.apiKey,
      page: 1,
      perPage: 24,
      name: undefined,
      sort: 'NAME',
      direction: 'ASC',
      favoritesOnly: false,
    });
  });

  it('forwards selected studios filters to stashdb adapter', async () => {
    await service.getStudiosFeed(2, 25, {
      name: 'brazz',
      sort: 'UPDATED_AT',
      favoritesOnly: true,
    });

    expect(stashdbAdapter.getStudiosFeed).toHaveBeenCalledWith({
      baseUrl: stashdbIntegration.baseUrl,
      apiKey: stashdbIntegration.apiKey,
      page: 2,
      perPage: 25,
      name: 'brazz',
      sort: 'UPDATED_AT',
      direction: 'ASC',
      favoritesOnly: true,
    });
  });

  it('forwards explicit studios feed direction', async () => {
    await service.getStudiosFeed(1, 50, {
      sort: 'NAME',
      direction: 'DESC',
    });

    expect(stashdbAdapter.getStudiosFeed).toHaveBeenCalledWith({
      baseUrl: stashdbIntegration.baseUrl,
      apiKey: stashdbIntegration.apiKey,
      page: 1,
      perPage: 50,
      name: undefined,
      sort: 'NAME',
      direction: 'DESC',
      favoritesOnly: false,
    });
  });

  it('uses the active FANSDB provider for studio discovery', async () => {
    catalogProviderService.getConfiguredCatalogProvider = jest
      .fn()
      .mockResolvedValue({
        integrationType: 'FANSDB',
        providerKey: 'FANSDB',
        label: 'FansDB',
        baseUrl: 'http://fansdb.local/graphql',
        apiKey: 'fansdb-key',
      });

    await service.getStudiosFeed();

    expect(stashdbAdapter.getStudiosFeed).toHaveBeenCalledWith(
      expect.objectContaining({
        baseUrl: 'http://fansdb.local/graphql',
        apiKey: 'fansdb-key',
      }),
    );
  });

  it('returns normalized studio details by id', async () => {
    await expect(service.getStudioById('studio-1')).resolves.toEqual({
      id: 'studio-1',
      name: 'Studio One',
      aliases: ['Alias One'],
      deleted: false,
      isFavorite: true,
      isNetworkFavorite: false,
      createdAt: '2024-01-01',
      updatedAt: '2024-02-01',
      imageUrl: 'http://studio-image',
      images: [
        {
          id: 'img-1',
          url: 'http://studio-image',
          width: 400,
          height: 220,
        },
      ],
      urls: [
        {
          url: 'https://stashdb.org/studios/studio-1',
          type: 'DETAILS',
          siteName: 'StashDB',
          siteUrl: 'https://stashdb.org',
          siteIcon: null,
        },
      ],
      parentStudio: {
        id: 'parent-1',
        name: 'Parent Studio',
        aliases: ['Parent Alias'],
        isFavorite: false,
        urls: [],
      },
      childStudios: [
        {
          id: 'child-1',
          name: 'Child Studio',
          aliases: [],
          deleted: false,
          isFavorite: false,
          createdAt: null,
          updatedAt: null,
          imageUrl: null,
        },
      ],
    });

    expect(stashdbAdapter.getStudioById).toHaveBeenCalledWith('studio-1', {
      baseUrl: stashdbIntegration.baseUrl,
      apiKey: stashdbIntegration.apiKey,
    });
  });

  it('stores a network favorite independently of the provider studio favorite', async () => {
    const key = { provider: 'STASHDB', studioId: 'studio-1' };
    await expect(service.setNetworkFavorite('studio-1', true)).resolves.toEqual({
      favorited: true,
    });
    expect(studioNetworkFavorite.createMany).toHaveBeenCalledWith({
      data: [key],
      skipDuplicates: true,
    });
    studioNetworkFavorite.findUnique.mockResolvedValue(key);
    await expect(service.getStudioById('studio-1')).resolves.toMatchObject({
      isFavorite: true,
      isNetworkFavorite: true,
    });
    expect(studioNetworkFavorite.findUnique).toHaveBeenCalledWith({
      where: { provider_studioId: key },
    });
    await expect(service.setNetworkFavorite('studio-1', false)).resolves.toEqual({
      favorited: false,
    });
    expect(studioNetworkFavorite.deleteMany).toHaveBeenCalledWith({ where: key });
    expect(stashdbAdapter.getStudioById).toHaveBeenCalledTimes(2);
  });

  it('rejects a new network favorite for a studio without children', async () => {
    jest.mocked(stashdbAdapter.getStudioById).mockResolvedValueOnce({
      ...(await stashdbAdapter.getStudioById('studio-1', stashdbIntegration)),
      childStudios: [],
    });
    await expect(service.setNetworkFavorite('studio-1', true)).rejects.toThrow(BadRequestException);
    expect(studioNetworkFavorite.createMany).not.toHaveBeenCalled();
  });

  it('rejects studio details fetch when id is empty', async () => {
    await expect(service.getStudioById('   ')).rejects.toThrow(
      'Studio id is required.',
    );
  });

  it('propagates not-found when studio details are missing', async () => {
    stashdbAdapter.getStudioById = jest
      .fn()
      .mockRejectedValue(new NotFoundException('missing'));

    await expect(service.getStudioById('studio-404')).rejects.toThrow(
      NotFoundException,
    );
  });

  it('routes qualified tpdb studio details to tpdbAdapter and rejects tpdb network favorites', async () => {
    const tpdbAdapter = {
      getStudioById: jest.fn().mockResolvedValue({
        id: '99',
        name: 'TPDB Studio',
        aliases: [],
        deleted: false,
        isFavorite: false,
        createdAt: null,
        updatedAt: null,
        imageUrl: 'http://tpdb/studio.jpg',
        images: [],
        urls: [],
        parentStudio: { id: '12', name: 'TPDB Network' },
        childStudios: [{ id: '100', name: 'TPDB Child', aliases: [], deleted: false, isFavorite: false, createdAt: null, updatedAt: null, imageUrl: null }],
      }),
    };
    const catalogFavorite = {
      findUnique: jest.fn().mockResolvedValue({
        provider: 'TPDB',
        entityType: 'STUDIO',
        entityId: '99',
      }),
    };
    const multiCatalogService = new StudiosService(
      {
        ...catalogProviderService,
        getCatalogProviderByKey: jest.fn().mockResolvedValue({
          integrationType: 'TPDB',
          providerKey: 'TPDB',
          label: 'ThePornDB',
          baseUrl: 'https://api.theporndb.net',
          apiKey: 'tpdb-key',
        }),
      } as unknown as CatalogProviderService,
      stashdbAdapter,
      { studioNetworkFavorite, catalogFavorite } as unknown as PrismaService,
      tpdbAdapter as any,
    );

    await expect(multiCatalogService.getStudioById('tpdb:99')).resolves.toMatchObject({
      id: 'tpdb:99',
      name: 'TPDB Studio',
      isFavorite: true,
      isNetworkFavorite: false,
      parentStudio: { id: 'tpdb:12', name: 'TPDB Network' },
      childStudios: [expect.objectContaining({ id: 'tpdb:100', name: 'TPDB Child' })],
    });
    expect(tpdbAdapter.getStudioById).toHaveBeenCalledWith('99', {
      baseUrl: 'https://api.theporndb.net',
      apiKey: 'tpdb-key',
    });

    await expect(
      multiCatalogService.setNetworkFavorite('tpdb:99', true),
    ).rejects.toThrow(BadRequestException);
    expect(studioNetworkFavorite.createMany).not.toHaveBeenCalled();
  });

  it('rejects unsupported explicit TPDB studio sorts before provider traffic', async () => {
    const tpdbIntegration = {
      integrationType: 'TPDB',
      providerKey: 'TPDB',
      label: 'ThePornDB',
      baseUrl: 'https://api.theporndb.net',
      apiKey: 'tpdb-key',
    };
    const tpdbAdapter = { getStudiosFeed: jest.fn() };
    const serviceWithTpdb = new StudiosService(
      {
        getConfiguredCatalogProvider: jest
          .fn()
          .mockResolvedValue(tpdbIntegration),
        getConfiguredCatalogProviders: jest
          .fn()
          .mockResolvedValue([tpdbIntegration]),
      } as unknown as CatalogProviderService,
      stashdbAdapter,
      { studioNetworkFavorite } as unknown as PrismaService,
      tpdbAdapter as any,
    );

    await expect(
      serviceWithTpdb.getStudiosFeed(1, 24, {
        source: 'TPDB',
        sort: 'UPDATED_AT',
      }),
    ).rejects.toThrow(/cannot sort by Updated At/);
    expect(tpdbAdapter.getStudiosFeed).not.toHaveBeenCalled();
    expect(
      (stashdbAdapter.getStudiosFeed as unknown as jest.Mock).mock.calls,
    ).toHaveLength(0);
  });

  it('routes a primary TPDB studio directory to the TPDB adapter and maps local favorites', async () => {
    const tpdbIntegration = {
      integrationType: 'TPDB',
      providerKey: 'TPDB',
      label: 'ThePornDB',
      baseUrl: 'https://api.theporndb.net',
      apiKey: 'tpdb-key',
    };
    const tpdbAdapter = {
      getStudiosFeed: jest.fn().mockResolvedValue({
        total: 1,
        studios: [
          {
            id: '88',
            name: 'TPDB Site',
            isFavorite: false,
            canFavoriteNetwork: false,
            imageUrl: null,
            parentStudio: null,
            childStudios: [],
          },
        ],
      }),
    };
    const catalogFavorite = {
      findMany: jest.fn().mockResolvedValue([{ entityId: '88' }]),
    };
    const serviceWithTpdb = new StudiosService(
      {
        getConfiguredCatalogProvider: jest
          .fn()
          .mockResolvedValue(tpdbIntegration),
        getConfiguredCatalogProviders: jest
          .fn()
          .mockResolvedValue([tpdbIntegration]),
      } as unknown as CatalogProviderService,
      stashdbAdapter,
      {
        studioNetworkFavorite,
        catalogFavorite,
      } as unknown as PrismaService,
      tpdbAdapter as any,
    );

    const result = await serviceWithTpdb.getStudiosFeed();
    expect(tpdbAdapter.getStudiosFeed).toHaveBeenCalledWith({
      baseUrl: tpdbIntegration.baseUrl,
      apiKey: tpdbIntegration.apiKey,
      page: 1,
      perPage: 24,
      name: undefined,
      sort: 'NAME',
      direction: 'ASC',
    });
    expect(
      (stashdbAdapter.getStudiosFeed as unknown as jest.Mock).mock.calls,
    ).toHaveLength(0);
    expect(result.items).toEqual([
      expect.objectContaining({
        id: '88',
        name: 'TPDB Site',
        isFavorite: true,
        isNetworkFavorite: false,
      }),
    ]);
  });

  it('filters TPDB favorite studios by search before paging, dedupes and sorts them', async () => {
    const tpdbIntegration = {
      integrationType: 'TPDB',
      providerKey: 'TPDB',
      label: 'ThePornDB',
      baseUrl: 'https://api.theporndb.net',
      apiKey: 'tpdb-key',
    };
    const studioDetail = (id: string, name: string) => ({
      id,
      name,
      aliases: [],
      deleted: false,
      isFavorite: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
      imageUrl: null,
      images: [],
      urls: [],
      parentStudio: null,
      childStudios: [],
    });
    const details: Record<string, ReturnType<typeof studioDetail>> = {
      z: studioDetail('z', 'Zeta Site'),
      'a-z': studioDetail('a-z', 'Alpha Zeta'),
      b: studioDetail('b', 'Beta Site'),
      'a-a': studioDetail('a-a', 'Alpha Alpha'),
    };
    const tpdbAdapter = {
      getStudioById: jest.fn((id: string) => Promise.resolve(details[id])),
    };
    const serviceWithTpdb = new StudiosService(
      {
        getConfiguredCatalogProvider: jest
          .fn()
          .mockResolvedValue(tpdbIntegration),
        getConfiguredCatalogProviders: jest
          .fn()
          .mockResolvedValue([tpdbIntegration]),
      } as unknown as CatalogProviderService,
      stashdbAdapter,
      {
        studioNetworkFavorite,
        catalogFavorite: {
          findMany: jest
            .fn()
            .mockResolvedValue([
              { entityId: 'z' },
              { entityId: 'a-z' },
              { entityId: 'b' },
              { entityId: 'a-a' },
              { entityId: 'a-a' },
            ]),
        },
      } as unknown as PrismaService,
      tpdbAdapter as any,
    );

    const secondPage = await serviceWithTpdb.getStudiosFeed(2, 1, {
      source: 'TPDB',
      favoritesOnly: true,
      name: 'alpha',
      sort: 'NAME',
      direction: 'ASC',
    });

    expect(tpdbAdapter.getStudioById).toHaveBeenCalledTimes(4);
    expect(secondPage.items).toEqual([
      expect.objectContaining({
        id: 'a-z',
        name: 'Alpha Zeta',
        isFavorite: true,
        source: 'TPDB',
      }),
    ]);
    expect(secondPage.total).toBe(2);
    expect(secondPage).not.toHaveProperty('totalKind');
    expect(secondPage).not.toHaveProperty('limited');
  });

  it('does not report an exact zero when TPDB favorite studio details fail', async () => {
    const tpdbIntegration = {
      integrationType: 'TPDB',
      providerKey: 'TPDB',
      label: 'ThePornDB',
      baseUrl: 'https://api.theporndb.net',
      apiKey: 'tpdb-key',
    };
    const serviceWithTpdb = new StudiosService(
      {
        getConfiguredCatalogProvider: jest
          .fn()
          .mockResolvedValue(tpdbIntegration),
        getConfiguredCatalogProviders: jest
          .fn()
          .mockResolvedValue([tpdbIntegration]),
      } as unknown as CatalogProviderService,
      stashdbAdapter,
      {
        studioNetworkFavorite,
        catalogFavorite: {
          findMany: jest.fn().mockResolvedValue([{ entityId: 'gone' }]),
        },
      } as unknown as PrismaService,
      {
        getStudioById: jest.fn().mockRejectedValue(new Error('upstream down')),
      } as any,
    );

    const result = await serviceWithTpdb.getStudiosFeed(1, 24, {
      source: 'TPDB',
      favoritesOnly: true,
    });

    expect(result.total).toBe(0);
    expect(result.items).toEqual([]);
    expect(result.totalKind).toBe('UNKNOWN');
    expect(result).not.toHaveProperty('limited');
  });

  it('stops TPDB studio paging at the last reachable /sites row through the service', async () => {
    const sites = Array.from({ length: 25 }, (_, index) => ({
      id: index + 1,
      name: `Site ${String(index + 1).padStart(2, '0')}`,
    }));
    const transport = createFakeTransport(
      [
        {
          method: 'GET',
          path: '/sites',
          handler: (request) => {
            const page = Number(request.url.searchParams.get('page'));
            return jsonResponse({
              data: sites,
              meta: { total: 300, current_page: page, per_page: 25 },
            });
          },
        },
      ],
      { origin: 'http://tpdb.fixture' },
    );
    const originalFetch = global.fetch;
    global.fetch = transport.fetch;
    try {
      const tpdbIntegration = {
        integrationType: 'TPDB',
        providerKey: 'TPDB',
        label: 'ThePornDB',
        baseUrl: 'http://tpdb.fixture',
        apiKey: 'tpdb-key',
      };
      const serviceWithTpdb = new StudiosService(
        {
          getConfiguredCatalogProvider: jest
            .fn()
            .mockResolvedValue(tpdbIntegration),
          getConfiguredCatalogProviders: jest
            .fn()
            .mockResolvedValue([tpdbIntegration]),
        } as unknown as CatalogProviderService,
        stashdbAdapter,
        {
          catalogFavorite: { findMany: jest.fn().mockResolvedValue([]) },
          studioNetworkFavorite,
        } as unknown as PrismaService,
        new TpdbAdapter(),
      );

      const secondPage = await serviceWithTpdb.getStudiosFeed(2, 24, {
        source: 'TPDB',
      });
      expect(secondPage.total).toBe(300);
      expect(secondPage.totalKind).toBe('ESTIMATED');
      expect(secondPage.limited).toBe(true);
      expect(secondPage.hasMore).toBe(false);
      expect(secondPage.items).toHaveLength(1);

      const lastPage = await serviceWithTpdb.getStudiosFeed(9, 24, {
        source: 'TPDB',
      });
      expect(lastPage.items).toEqual([]);
      expect(lastPage.hasMore).toBe(false);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('keeps a missing TPDB /sites total honest through the studio service', async () => {
    const sites = Array.from({ length: 25 }, (_, index) => ({
      id: index + 1,
      name: `Site ${String(index + 1).padStart(2, '0')}`,
    }));
    const transport = createFakeTransport(
      [
        {
          method: 'GET',
          path: '/sites',
          handler: (request) => {
            const page = Number(request.url.searchParams.get('page'));
            return jsonResponse({
              data: page === 1 ? sites : [],
              meta: { current_page: page, per_page: 25 },
            });
          },
        },
      ],
      { origin: 'http://tpdb.fixture' },
    );
    const originalFetch = global.fetch;
    global.fetch = transport.fetch;
    try {
      const tpdbIntegration = {
        integrationType: 'TPDB',
        providerKey: 'TPDB',
        label: 'ThePornDB',
        baseUrl: 'http://tpdb.fixture',
        apiKey: 'tpdb-key',
      };
      const serviceWithTpdb = new StudiosService(
        {
          getConfiguredCatalogProvider: jest
            .fn()
            .mockResolvedValue(tpdbIntegration),
          getConfiguredCatalogProviders: jest
            .fn()
            .mockResolvedValue([tpdbIntegration]),
        } as unknown as CatalogProviderService,
        stashdbAdapter,
        {
          catalogFavorite: { findMany: jest.fn().mockResolvedValue([]) },
          studioNetworkFavorite,
        } as unknown as PrismaService,
        new TpdbAdapter(),
      );

      const secondPage = await serviceWithTpdb.getStudiosFeed(2, 24, {
        source: 'TPDB',
      });
      expect(secondPage.total).toBe(25);
      expect(secondPage.totalKind).toBe('UNKNOWN');
      expect(secondPage).not.toHaveProperty('limited');
      expect(secondPage.hasMore).toBe(false);
      expect(secondPage.items).toHaveLength(1);
    } finally {
      global.fetch = originalFetch;
    }
  });
});
