import 'reflect-metadata';
import {
  BadRequestException,
  GoneException,
  ValidationPipe,
} from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { IntegrationsService } from '../integrations/integrations.service';
import { LibrarySceneQueryService } from '../library/library-scene-query.service';
import { CatalogProviderService } from '../providers/catalog/catalog-provider.service';
import { StashAdapter } from '../providers/stash/stash.adapter';
import { StashdbAdapter } from '../providers/stashdb/stashdb.adapter';
import { TpdbAdapter } from '../providers/tpdb/tpdb.adapter';
import { WhisparrAdapter } from '../providers/whisparr/whisparr.adapter';
import { PrismaService } from '../prisma/prisma.service';
import { SceneStatusService } from '../scene-status/scene-status.service';
import {
  createFakeTransport,
  jsonResponse,
  type FakeRoute,
  type FakeTransport,
} from '../../test/evaluation/fake-transport';
import {
  buildTpdbScenes,
  type TpdbSceneFixture,
} from '../../test/evaluation/synthetic-fixtures';
import { ScenesQueryDto } from './dto/scenes-query.dto';
import { ScenesController } from './scenes.controller';
import { ScenesService } from './scenes.service';

const TPDB_ORIGIN = 'http://tpdb.fixture';
const SHARED_PERFORMERS = ['101', '102'] as const;
const TPDB_CALLER_PER_PAGE = 24;

const stashdbProvider = {
  integrationType: 'STASHDB' as const,
  providerKey: 'STASHDB' as const,
  label: 'StashDB',
  baseUrl: 'http://stashdb.fixture/graphql',
  apiKey: 'stashdb-key',
};

const tpdbProvider = {
  integrationType: 'TPDB' as const,
  providerKey: 'TPDB' as const,
  label: 'ThePornDB',
  baseUrl: TPDB_ORIGIN,
  apiKey: 'tpdb-key',
};

/**
 * Deterministic 100-scene catalog. The first 50 scenes carry tag 88, the rest
 * tag 89; the first 60 use studio 515, the rest 616. Two performer routes share
 * the same IDs so AND and OR are both exactly 100.
 */
function buildCatalog(): TpdbSceneFixture[] {
  return buildTpdbScenes(100).map((scene, index) => {
    const firstStudio = index < 60;
    const firstTag = index < 50;
    return {
      ...scene,
      site: {
        ...scene.site,
        id: firstStudio ? 515 : 616,
        uuid: firstStudio ? 'site-uuid-515' : 'site-uuid-616',
        name: firstStudio ? 'Synthetic Studio' : 'Second Synthetic Studio',
      },
      tags: [
        firstTag
          ? { id: 88, uuid: 'tag-uuid-88', name: 'Synthetic Tag' }
          : { id: 89, uuid: 'tag-uuid-89', name: 'Second Synthetic Tag' },
      ],
      performers: [
        { id: 'performer-uuid-101', _id: 101, name: 'Fixture Performer' },
      ],
    };
  });
}

interface RouteState {
  rateLimitOnce: boolean;
  omitTotal: boolean;
  shortPageOn: number | null;
}

function stashdbRow(id: string): Record<string, unknown> {
  return {
    id,
    title: `StashDB Scene ${id}`,
    details: null,
    imageUrl: null,
    studioId: 's1',
    studioName: 'StashDB Studio',
    studioImageUrl: null,
    date: '2026-12-20',
    releaseDate: '2026-12-20',
    productionDate: null,
    duration: 600,
    sourceUrls: [],
    performerNames: ['StashDB Performer'],
  };
}

describe('ScenesService ThePornDB filtered scenes wiring', () => {
  const catalog = buildCatalog();
  let state: RouteState;
  let transport: FakeTransport;
  let originalFetch: typeof fetch;
  let service: ScenesService;
  let controller: ScenesController;
  let favoriteRows: Array<{ entityType: string; entityId: string }>;
  let stashdbGetScenes: jest.Mock;
  let stashdbGetStudios: jest.Mock;
  let localGetScenes: jest.Mock;
  let configuredProviders: Array<typeof stashdbProvider | typeof tpdbProvider>;

  const validationPipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  });

  const callValidatedFeed = async (query: Record<string, unknown>) => {
    const dto = (await validationPipe.transform(
      { page: '1', perPage: '24', ...query },
      { type: 'query', metatype: ScenesQueryDto },
    )) as ScenesQueryDto;
    return controller.getScenesFeed(dto);
  };

  const expectNoProviderCalls = () => {
    expect(transport.requests).toHaveLength(0);
    expect(stashdbGetScenes).not.toHaveBeenCalled();
    expect(stashdbGetStudios).not.toHaveBeenCalled();
    expect(localGetScenes).not.toHaveBeenCalled();
  };

  const buildRoutes = (): FakeRoute[] => [
    {
      method: 'GET',
      path: '/scenes',
      handler: (request) => {
        const params = request.url.searchParams;
        if (state.rateLimitOnce) {
          state.rateLimitOnce = false;
          return new Response('', {
            status: 429,
            headers: { 'retry-after': '0' },
          });
        }

        const page = Number(params.get('page') ?? '1');
        const perPage = Number(params.get('per_page') ?? '25');
        if (state.shortPageOn === page) {
          return jsonResponse({
            data: [],
            meta: {
              total: catalog.length,
              current_page: page,
              per_page: perPage,
            },
          });
        }

        let items = catalog;
        const performerId = params.get('performer_id');
        if (
          performerId &&
          !SHARED_PERFORMERS.includes(
            performerId as (typeof SHARED_PERFORMERS)[number],
          )
        ) {
          items = [];
        }
        const tag = params.get('tag');
        if (tag) {
          items = items.filter((scene) =>
            scene.tags.some(
              (entry) => entry.uuid === tag || String(entry.id) === tag,
            ),
          );
        }
        const site = params.get('site_id');
        if (site) {
          items = items.filter(
            (scene) =>
              String(scene.site.id) === site || scene.site.uuid === site,
          );
        }

        const start = (page - 1) * perPage;
        const meta: {
          current_page: number;
          per_page: number;
          total?: number;
        } = {
          current_page: page,
          per_page: perPage,
        };
        if (!state.omitTotal) {
          meta.total = items.length;
        }
        return jsonResponse({
          data: items.slice(start, start + perPage),
          meta,
        });
      },
    },
  ];

  const callFeed = async (
    query: Record<string, unknown>,
  ): Promise<Awaited<ReturnType<ScenesController['getScenesFeed']>>> => {
    const dto = plainToInstance(ScenesQueryDto, {
      page: 1,
      perPage: TPDB_CALLER_PER_PAGE,
      sort: 'DATE',
      direction: 'DESC',
      ...query,
    });
    expect(await validate(dto)).toEqual([]);
    return controller.getScenesFeed(dto);
  };

  beforeEach(() => {
    state = { rateLimitOnce: false, omitTotal: false, shortPageOn: null };
    favoriteRows = [];
    transport = createFakeTransport(buildRoutes(), { origin: TPDB_ORIGIN });
    originalFetch = global.fetch;
    global.fetch = transport.fetch;

    configuredProviders = [stashdbProvider, tpdbProvider];
    const catalogProviderService = {
      getConfiguredCatalogProvider: jest
        .fn()
        .mockResolvedValue(stashdbProvider),
      getConfiguredCatalogProviders: jest.fn(() =>
        Promise.resolve(configuredProviders),
      ),
      getCatalogProviderByKey: jest.fn((key: string) =>
        configuredProviders.find((provider) => provider.providerKey === key),
      ),
      getStashSource: jest.fn().mockResolvedValue(null),
    };
    stashdbGetScenes = jest.fn().mockResolvedValue({
      total: 0,
      scenes: [],
    });
    stashdbGetStudios = jest.fn().mockResolvedValue({
      studios: [{ id: 'matched-studio', name: 'Synthetic Studio' }],
    });
    localGetScenes = jest.fn().mockResolvedValue({
      total: 0,
      items: [],
      hasMore: false,
    });
    const stashdbAdapter = {
      getScenesBySort: stashdbGetScenes,
      getStudiosFeed: stashdbGetStudios,
      favoriteStudio: jest.fn(),
      searchTags: jest.fn(),
    };
    const prisma = {
      catalogFavorite: {
        findMany: jest.fn(() => Promise.resolve(favoriteRows)),
      },
      librarySceneIndex: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      studioNetworkFavorite: {
        findMany: jest.fn().mockResolvedValue([]),
      },
    };

    service = new ScenesService(
      { findOne: jest.fn() } as unknown as IntegrationsService,
      catalogProviderService as unknown as CatalogProviderService,
      stashdbAdapter as unknown as StashdbAdapter,
      {
        resolveForScenes: jest.fn().mockResolvedValue(new Map()),
      } as unknown as SceneStatusService,
      {} as StashAdapter,
      {} as WhisparrAdapter,
      prisma as unknown as PrismaService,
      new TpdbAdapter(),
      { getScenesFeed: localGetScenes } as unknown as LibrarySceneQueryService,
    );
    controller = new ScenesController(service);
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it.each([
    ['TPDB', 'DATE', 'network:tpdb:515', {}],
    ['TPDB', 'TRENDING', 'network:tpdb:515', {}],
    ['TPDB', 'DATE', 'network:stashdb:515', { studioName: 'Synthetic Studio' }],
    ['ALL', 'DATE', 'network:tpdb:515', {}],
    ['ALL', 'TRENDING', 'network:tpdb:515', { studioName: 'Synthetic Studio' }],
  ])(
    'rejects a network studio on %s/%s (%s) and accepts a corrected studio request',
    async (source, sort, studioIds, identity) => {
      const request = { source, sort, studioIds, ...identity };
      const invalid = callValidatedFeed(request);
      await expect(invalid).rejects.toBeInstanceOf(BadRequestException);
      await expect(invalid).rejects.toThrow(
        /network studios.*individual studio/i,
      );
      expectNoProviderCalls();

      const recovered = await callValidatedFeed({
        ...request,
        studioIds: 'tpdb:515',
      });
      expect(recovered.items).toHaveLength(24);
      expect(transport.requests.length).toBeGreaterThan(0);
      expect(
        transport.requests.every(
          (request) => request.url.searchParams.get('site_id') === '515',
        ),
      ).toBe(true);
      if (source === 'ALL' && 'studioName' in identity) {
        expect(stashdbGetStudios).toHaveBeenCalledWith(
          expect.objectContaining({ name: 'Synthetic Studio' }),
        );
        expect(stashdbGetScenes).toHaveBeenCalledWith(
          expect.objectContaining({ studioIds: ['matched-studio'] }),
        );
      }
    },
  );

  it('accepts four performers across All Sources and partitions OR by provider', async () => {
    await callValidatedFeed({
      source: 'ALL',
      sort: 'DATE',
      performerIds: 'tpdb:101,tpdb:102,tpdb:103,stashdb:p1',
      performerMode: 'OR',
    });

    expect(
      new Set(
        transport.requests.map((request) =>
          request.url.searchParams.get('performer_id'),
        ),
      ),
    ).toEqual(new Set(['101', '102', '103']));
    expect(stashdbGetScenes).toHaveBeenCalledWith(
      expect.objectContaining({ performerIds: ['p1'], performerMode: 'OR' }),
    );
  });

  it.each([
    [
      'DATE',
      { performerIds: 'tpdb:101,tpdb:102,tpdb:103,tpdb:104,stashdb:p1' },
      /at most 4 performers/,
    ],
    ['DATE', { tagIds: 'tpdb:tag-uuid-88,stashdb:t1' }, /at most one tag/],
    ['DATE', { studioIds: 'tpdb:515,stashdb:s1' }, /at most one studio/],
    ['TRENDING', { studioIds: 'tpdb:515,stashdb:s1' }, /at most one studio/],
  ])(
    'enforces the overall All Sources %s selection cap for %j',
    async (sort, filters, reason) => {
      const invalid = callValidatedFeed({ source: 'ALL', sort, ...filters });
      await expect(invalid).rejects.toBeInstanceOf(BadRequestException);
      await expect(invalid).rejects.toThrow(reason);
      expectNoProviderCalls();
    },
  );

  it.each([
    [
      'ALL',
      { performerIds: 'tpdb:101,stashdb:p1', performerMode: 'AND' },
      /performers.*use OR or choose IDs from one source/i,
    ],
    [
      'TPDB',
      { performerIds: 'tpdb:101,stashdb:p1', performerMode: 'AND' },
      /performers.*use OR or choose IDs from one source/i,
    ],
    [
      'ALL',
      { tagIds: 'stashdb:t1,stash:t2', tagMode: 'AND' },
      /tags.*use OR or choose IDs from one source/i,
    ],
  ])('rejects partial AND on %s for %j', async (source, filters, reason) => {
    // The All Sources tag cap with ThePornDB would also reject two tags.
    // Exercise mixed-source AND independently with StashDB and local Stash.
    if ('tagIds' in filters) configuredProviders = [stashdbProvider];
    const invalid = callValidatedFeed({ source, sort: 'DATE', ...filters });
    await expect(invalid).rejects.toBeInstanceOf(BadRequestException);
    await expect(invalid).rejects.toThrow(reason);
    expectNoProviderCalls();
  });

  it('passes an allowed network studio through All Sources without ThePornDB', async () => {
    configuredProviders = [stashdbProvider];
    await callValidatedFeed({
      source: 'ALL',
      sort: 'DATE',
      studioIds: 'network:tpdb:515',
      studioName: 'Synthetic Studio',
    });
    expect(stashdbGetStudios).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Synthetic Studio' }),
    );
    expect(stashdbGetScenes).toHaveBeenCalledWith(
      expect.objectContaining({ studioIds: ['network:matched-studio'] }),
    );
    expect(transport.requests).toHaveLength(0);
  });

  it('checks explicit local sort and filters before the local feed and keeps the omitted sort default', async () => {
    const invalid = callValidatedFeed({ source: 'STASH', sort: 'TRENDING' });
    await expect(invalid).rejects.toBeInstanceOf(BadRequestException);
    await expect(invalid).rejects.toThrow(/Stash.*Use Release Date/);
    await expect(
      callValidatedFeed({
        source: 'STASH',
        sort: 'DATE',
        studioIds: Array.from({ length: 21 }, (_, index) => `stash:${index}`),
      }),
    ).rejects.toThrow(/at most 20 studios/);
    expectNoProviderCalls();

    await callValidatedFeed({
      source: 'STASH',
      studioIds: 'network:stash:515',
    });
    expect(localGetScenes).toHaveBeenCalledWith(
      1,
      24,
      expect.objectContaining({
        sort: 'RELEASE_DATE',
        studioIds: ['network:515'],
      }),
    );
  });

  it('returns Gone for an obsolete combined cursor even if the request has an unsupported filter', async () => {
    await expect(
      callValidatedFeed({
        page: '2',
        source: 'ALL',
        sort: 'DATE',
        studioIds: 'network:tpdb:515',
        cursor: 'obsolete',
      }),
    ).rejects.toBeInstanceOf(GoneException);
    expectNoProviderCalls();
  });

  it.each(['AND', 'OR'] as const)(
    'serves all 100 shared performer ids across five 24-item pages with %s without overlap',
    async (performerMode) => {
      const seen: string[] = [];
      const pageSizes: number[] = [];

      for (let page = 1; page <= 6; page += 1) {
        const feed = await callFeed({
          page,
          perPage: TPDB_CALLER_PER_PAGE,
          source: 'TPDB',
          performerIds: SHARED_PERFORMERS.map((id) => `tpdb:${id}`),
          performerMode,
        });
        const ids = feed.items.map((item) => item.id);
        pageSizes.push(ids.length);
        expect(new Set(ids).size).toBe(ids.length);
        seen.push(...ids);
        if (page < 6) {
          expect(feed.total).toBe(100);
        }
      }

      expect(pageSizes).toEqual([24, 24, 24, 24, 4, 0]);
      expect(seen).toHaveLength(100);
      expect(new Set(seen).size).toBe(100);
      expect(
        transport.requests.every(
          (request) =>
            Number(request.url.searchParams.get('per_page')) <= 25 &&
            ['101', '102'].includes(
              request.url.searchParams.get('performer_id') ?? '',
            ),
        ),
      ).toBe(true);
      expect(
        transport.requests.every(
          (request) => request.url.searchParams.get('per_page') === '25',
        ),
      ).toBe(true);
    },
  );

  it('applies a second tag and a second studio without broadening the result', async () => {
    const tag88 = await callFeed({
      source: 'TPDB',
      tagIds: ['tpdb:tag-uuid-88'],
    });
    const tag89 = await callFeed({
      source: 'TPDB',
      tagIds: ['tpdb:tag-uuid-89'],
    });
    const studio515 = await callFeed({
      source: 'TPDB',
      studioIds: ['tpdb:515'],
    });
    const studio616 = await callFeed({
      source: 'TPDB',
      studioIds: ['tpdb:616'],
    });

    expect(tag88.total).toBe(50);
    expect(tag89.total).toBe(50);
    expect(studio515.total).toBe(60);
    expect(studio616.total).toBe(40);
    expect(
      tag88.items.every((item) => Number(item.id.split('-').at(-1)) < 50),
    ).toBe(true);
    expect(
      tag89.items.every((item) => Number(item.id.split('-').at(-1)) >= 50),
    ).toBe(true);
    expect(
      studio515.items.every((item) => Number(item.id.split('-').at(-1)) < 60),
    ).toBe(true);
    expect(
      studio616.items.every((item) => Number(item.id.split('-').at(-1)) >= 60),
    ).toBe(true);
    expect(
      transport.requests.map((request) => request.url.searchParams.get('tag')),
    ).toEqual(['tag-uuid-88', 'tag-uuid-89', null, null]);
    expect(
      transport.requests.map((request) =>
        request.url.searchParams.get('site_id'),
      ),
    ).toEqual([null, null, '515', '616']);
  });

  it('partitions mixed performer filters per provider in All Sources', async () => {
    stashdbGetScenes.mockImplementation((config: { performerIds?: string[] }) =>
      Promise.resolve({
        total: 1,
        scenes:
          config.performerIds?.includes('p1') === true
            ? [stashdbRow('row-1')]
            : [],
      }),
    );

    const feed = await callFeed({
      source: 'ALL',
      performerIds: ['tpdb:101', 'stashdb:p1'],
      performerMode: 'OR',
    });

    const tpdbCalls = transport.requests;
    expect(tpdbCalls.length).toBeGreaterThan(0);
    expect(
      tpdbCalls.every(
        (request) => request.url.searchParams.get('performer_id') === '101',
      ),
    ).toBe(true);
    expect(stashdbGetScenes).toHaveBeenCalledWith(
      expect.objectContaining({
        performerIds: ['p1'],
        performerMode: 'OR',
      }),
    );
    expect(feed.items.some((item) => item.source === 'STASHDB')).toBe(true);
    expect(feed.items.some((item) => item.source === 'TPDB')).toBe(true);
    expect(
      feed.items.every((item) => ['STASHDB', 'TPDB'].includes(item.source)),
    ).toBe(true);
  });

  it('skips ThePornDB without traffic when every filter belongs to another provider', async () => {
    stashdbGetScenes.mockResolvedValue({
      total: 1,
      scenes: [stashdbRow('row-1')],
    });

    const feed = await callFeed({
      source: 'ALL',
      performerIds: ['stashdb:p1'],
    });

    expect(transport.requests).toHaveLength(0);
    expect(feed.items.map((item) => item.id)).toEqual(['row-1']);
    expect(feed.coverage).toContainEqual({
      source: 'TPDB',
      state: 'EXCLUDED',
      reason: 'FILTER',
    });
  });

  it('unions favorite performers and studios, and intersects them with explicit filters', async () => {
    favoriteRows = [
      { entityType: 'PERFORMER', entityId: '101' },
      { entityType: 'STUDIO', entityId: '515' },
    ];

    const all = await callFeed({ source: 'TPDB', favorites: 'ALL' });
    expect(all.total).toBe(100);
    expect(all.items).toHaveLength(24);
    expect(new Set(all.items.map((item) => item.id)).size).toBe(24);

    const performerFavorite = await callFeed({
      source: 'TPDB',
      favorites: 'PERFORMER',
    });
    expect(performerFavorite.total).toBe(100);

    const studioFavorite = await callFeed({
      source: 'TPDB',
      favorites: 'STUDIO',
    });
    expect(studioFavorite.total).toBe(60);

    const intersected = await callFeed({
      source: 'TPDB',
      favorites: 'PERFORMER',
      performerIds: ['tpdb:102'],
    });
    expect(intersected.total).toBe(100);

    const unrelated = await callFeed({
      source: 'TPDB',
      favorites: 'PERFORMER',
      performerIds: ['tpdb:999'],
    });
    expect(unrelated.total).toBe(0);
    expect(unrelated.items).toEqual([]);
  });

  it('returns a blank favorite set as a true zero before any provider traffic', async () => {
    favoriteRows = [];

    const feed = await callFeed({ source: 'TPDB', favorites: 'PERFORMER' });

    expect(feed.total).toBe(0);
    expect(feed.items).toEqual([]);
    expect(feed.totalKind).toBeUndefined();
    expect(feed.limited).toBeUndefined();
    expect(transport.requests).toHaveLength(0);
  });

  it('rejects ThePornDB filter matrix overflows before traffic', async () => {
    await expect(
      callFeed({
        source: 'TPDB',
        performerIds: ['101', '102', '103', '104', '105'].map(
          (id) => `tpdb:${id}`,
        ),
      }),
    ).rejects.toThrow(/at most 4 performers/);
    await expect(
      callFeed({
        source: 'TPDB',
        tagIds: ['tpdb:tag-a', 'tpdb:tag-b'],
      }),
    ).rejects.toThrow(/at most one tag/);
    await expect(
      callFeed({
        source: 'TPDB',
        studioIds: ['tpdb:515', 'tpdb:616'],
      }),
    ).rejects.toThrow(/at most one studio/);

    expect(transport.requests).toHaveLength(0);
  });

  it('rejects an All Sources filter or sort that ThePornDB cannot honour before any source is contacted', async () => {
    await expect(
      callFeed({
        source: 'ALL',
        performerIds: ['101', '102', '103', '104', '105'].map(
          (id) => `tpdb:${id}`,
        ),
      }),
    ).rejects.toThrow(/at most 4 performers/);

    await expect(
      callFeed({ source: 'ALL', sort: 'CREATED_AT' }),
    ).rejects.toThrow(/cannot be compared across All Sources.*Release Date/);
    await expect(
      callFeed({ source: 'ALL', sort: 'UPDATED_AT' }),
    ).rejects.toThrow(/cannot be compared across All Sources.*Release Date/);

    expect(stashdbGetScenes).not.toHaveBeenCalled();
    expect(transport.requests).toHaveLength(0);
  });

  it('labels a count-less page as an estimated limited total', async () => {
    state.omitTotal = true;

    const feed = await callFeed({ source: 'TPDB' });

    expect(feed.items).toHaveLength(24);
    expect(feed.totalKind).toBe('ESTIMATED');
    expect(feed.limited).toBe(true);
    expect(feed.hasMore).toBe(true);
  });

  it('labels an empty page before a declared total as partial instead of exact', async () => {
    state.shortPageOn = 2;

    const first = await callFeed({ source: 'TPDB', page: 1 });
    expect(first.total).toBe(100);
    expect(first.totalKind).toBeUndefined();
    expect(first.hasMore).toBe(true);

    const second = await callFeed({ source: 'TPDB', page: 2 });
    expect(second.items).toEqual([]);
    expect(second.total).toBe(100);
    expect(second.totalKind).toBe('ESTIMATED');
    expect(second.limited).toBe(true);
    expect(second.hasMore).toBe(false);
  });

  it('propagates a rate limit and recovers on a fresh call', async () => {
    state.rateLimitOnce = true;

    await expect(callFeed({ source: 'TPDB' })).rejects.toThrow(/429/);
    const recovered = await callFeed({ source: 'TPDB' });

    expect(recovered.items).toHaveLength(24);
    expect(recovered.total).toBe(100);
    expect(transport.requests).toHaveLength(2);
  });

  it('assembles a page above the provider limit from aligned 25-row pages', async () => {
    const feed = await callFeed({ source: 'TPDB', perPage: 50 });

    expect(feed.items).toHaveLength(50);
    expect(new Set(feed.items.map((item) => item.id)).size).toBe(50);
    expect(feed.total).toBe(100);
    expect(feed.hasMore).toBe(true);
    expect(transport.requests).toHaveLength(2);
    expect(
      transport.requests.every(
        (request) => request.url.searchParams.get('per_page') === '25',
      ),
    ).toBe(true);
  });
});
