import {
  BadGatewayException,
  BadRequestException,
  GoneException,
} from '@nestjs/common';
import { IntegrationStatus } from '@prisma/client';
import { IntegrationsService } from '../integrations/integrations.service';
import { LibrarySceneQueryService } from '../library/library-scene-query.service';
import { CatalogProviderService } from '../providers/catalog/catalog-provider.service';
import { StashAdapter } from '../providers/stash/stash.adapter';
import { StashdbAdapter } from '../providers/stashdb/stashdb.adapter';
import { WhisparrAdapter } from '../providers/whisparr/whisparr.adapter';
import { PrismaService } from '../prisma/prisma.service';
import { SceneStatusService } from '../scene-status/scene-status.service';
import type { TpdbTrendingService } from '../tpdb-trending/tpdb-trending.service';
import { SCENES_COMBINED_LIMITS } from './scenes-combined-feed';
import { ScenesService } from './scenes.service';

const providers = [
  {
    integrationType: 'STASHDB',
    providerKey: 'STASHDB',
    label: 'StashDB',
    baseUrl: 'http://stashdb.fixture/graphql',
    apiKey: 'stashdb-key',
  },
  {
    integrationType: 'FANSDB',
    providerKey: 'FANSDB',
    label: 'FansDB',
    baseUrl: 'http://fansdb.fixture/graphql',
    apiKey: 'fansdb-key',
  },
  {
    integrationType: 'TPDB',
    providerKey: 'TPDB',
    label: 'ThePornDB',
    baseUrl: 'http://tpdb.fixture',
    apiKey: 'tpdb-key',
  },
];

interface ProviderSceneFixture {
  id: string;
  title: string;
  details: string | null;
  imageUrl: string | null;
  studioId: string | null;
  studioName: string | null;
  studioImageUrl: string | null;
  date: string | null;
  releaseDate: string | null;
  productionDate: string | null;
  duration: number | null;
  sourceUrls: string[];
  performerNames: string[];
}

function scene(
  id: string,
  date: string,
  extra: Partial<ProviderSceneFixture> = {},
): ProviderSceneFixture {
  return {
    id,
    title: `Scene ${id}`,
    details: null,
    imageUrl: `http://cdn.fixture/${id}.jpg`,
    studioId: 'studio-1',
    studioName: 'Studio One',
    studioImageUrl: null,
    date,
    releaseDate: date,
    productionDate: null,
    duration: 600,
    sourceUrls: [],
    performerNames: ['Performer One'],
    ...extra,
  };
}

function pageSlice<T>(items: T[], page: number, perPage: number): T[] {
  const start = (page - 1) * perPage;
  return items.slice(start, start + perPage);
}

function localScene(
  id: string,
  title: string,
  releaseDate: string,
): Record<string, unknown> {
  return {
    id,
    activeCatalogSceneId: null,
    title,
    description: null,
    imageUrl: null,
    cardImageUrl: null,
    studioId: null,
    studio: null,
    studioImageUrl: null,
    performerNames: [],
    releaseDate,
    duration: null,
    localCreatedAt: null,
    type: 'SCENE',
    source: 'STASH',
    sources: ['STASH'],
    viewUrl: `http://stash.fixture/scenes/${id}`,
  };
}

interface UncorroboratedPairOptions {
  title?: string;
  studioName?: string | null;
  date?: string;
  stashdbId?: string;
  fansdbId?: string;
  stashdbDuration?: number;
  fansdbDuration?: number;
}

/**
 * Two catalog rows that share only a title and date. Studio, duration,
 * performers and URLs deliberately disagree so the corroborated duplicate
 * heuristics in catalog-dedup.util cannot pair them.
 */
function uncorroboratedPair(options: UncorroboratedPairOptions = {}): {
  stashdb: ProviderSceneFixture;
  fansdb: ProviderSceneFixture;
} {
  const title = options.title ?? 'Generic Shared Title';
  const date = options.date ?? '2026-12-02';
  const studioName = options.studioName ?? null;
  const stashdbId = options.stashdbId ?? 'stashdb-twin';
  const fansdbId = options.fansdbId ?? 'fansdb-twin';
  return {
    stashdb: scene(stashdbId, date, {
      title,
      studioId: null,
      studioName,
      duration: options.stashdbDuration ?? 600,
      performerNames: ['StashDB Only Performer'],
      sourceUrls: [`https://source.fixture/stashdb/${stashdbId}`],
    }),
    fansdb: scene(fansdbId, date, {
      title,
      studioId: null,
      studioName,
      duration: options.fansdbDuration ?? 900,
      performerNames: ['FansDB Only Performer'],
      sourceUrls: [`https://source.fixture/fansdb/${fansdbId}`],
    }),
  };
}

const tpdbCatalog = Array.from({ length: 120 }, (_, index) =>
  scene(
    `tpdb-${String(index + 1).padStart(3, '0')}`,
    `2026-12-${String(28 - (index % 28)).padStart(2, '0')}`,
  ),
);

interface ProviderPageResult {
  total: number;
  scenes: ProviderSceneFixture[];
  totalKnown?: boolean;
  incomplete?: boolean;
}

interface ProviderSortConfig {
  baseUrl: string;
  page: number;
  perPage: number;
}

interface LocalFeedPage {
  total: number;
  page: number;
  perPage: number;
  hasMore: boolean;
  latestSyncAt: null;
  items: unknown[];
}

describe('ScenesService combined feed', () => {
  const integrationsService = {
    findOne: jest.fn(),
    findAll: jest.fn(),
  };
  const catalogProviderService = {
    getConfiguredCatalogProvider: jest.fn(),
    getConfiguredCatalogProviders: jest.fn(),
    getCatalogProviderByKey: jest.fn(),
    getStashSource: jest.fn(),
  };
  const stashdbAdapter = {
    getScenesBySort: jest.fn<
      Promise<ProviderPageResult>,
      [ProviderSortConfig]
    >(),
  };
  const tpdbAdapter = {
    getScenesBySort: jest.fn<
      Promise<ProviderPageResult>,
      [ProviderSortConfig]
    >(),
    getStudiosFeed: jest.fn(),
  };
  const tpdbTrendingService = {
    getTrendingScenesFeed: jest.fn<Promise<unknown>, [unknown]>(),
    triggerRefreshIfDue: jest.fn(),
  };
  const libraryScenes = {
    getScenesFeed: jest.fn<Promise<LocalFeedPage>, [number, number]>(),
  };
  const sceneStatusService = {
    resolveForScenes: jest.fn<Promise<Map<string, unknown>>, [string[]]>(),
  };
  const stashAdapter = {} as unknown as StashAdapter;
  const whisparrAdapter = {} as unknown as WhisparrAdapter;
  const prisma = {
    librarySceneIndex: { findMany: jest.fn() },
    studioNetworkFavorite: { findMany: jest.fn(), findUnique: jest.fn() },
    catalogFavorite: {
      findMany: jest.fn(),
      findUnique: jest.fn(),
      createMany: jest.fn(),
      deleteMany: jest.fn(),
    },
    sceneIndex: { findUnique: jest.fn() },
    tpdbTrendingScene: { findMany: jest.fn() },
    syncState: { findUnique: jest.fn() },
  };

  let service: ScenesService;

  const buildService = (): ScenesService =>
    new ScenesService(
      integrationsService as unknown as IntegrationsService,
      catalogProviderService as unknown as CatalogProviderService,
      stashdbAdapter as unknown as StashdbAdapter,
      sceneStatusService as unknown as SceneStatusService,
      stashAdapter,
      whisparrAdapter,
      prisma as unknown as PrismaService,
      tpdbAdapter as never,
      libraryScenes as unknown as LibrarySceneQueryService,
      tpdbTrendingService as unknown as TpdbTrendingService,
    );

  const mockProviderPair = (pair: {
    stashdb: ProviderSceneFixture;
    fansdb: ProviderSceneFixture;
  }): void => {
    stashdbAdapter.getScenesBySort.mockImplementation(
      (config: { baseUrl: string }) =>
        Promise.resolve(
          config.baseUrl.includes('fansdb')
            ? { total: 1, scenes: [pair.fansdb] }
            : { total: 1, scenes: [pair.stashdb] },
        ),
    );
  };

  const totalProviderCalls = (): number =>
    stashdbAdapter.getScenesBySort.mock.calls.length +
    tpdbAdapter.getScenesBySort.mock.calls.length +
    libraryScenes.getScenesFeed.mock.calls.length;

  /** Focused access so a bounded-session response can be exercised without 12k rows. */
  const boundCursorStore = (maxRowsPerSession: number): void => {
    const store = (
      service as unknown as {
        combinedFeedCursors: {
          options: { maxRowsPerSession: number };
        };
      }
    ).combinedFeedCursors;
    store.options.maxRowsPerSession = maxRowsPerSession;
  };

  const getFeed = (
    options: {
      page?: number;
      perPage?: number;
      sort?: string;
      source?: string;
      studioIds?: string[];
      cursor?: string;
      retryFailed?: boolean;
      omitSource?: boolean;
    } = {},
  ) =>
    service.getScenesFeed(
      options.page ?? 1,
      options.perPage ?? 24,
      (options.sort ?? 'DATE') as never,
      'DESC',
      [],
      'OR',
      undefined,
      options.studioIds ?? [],
      [],
      'OR',
      (options.omitSource ? undefined : (options.source ?? 'ALL')) as never,
      undefined,
      options.cursor !== undefined || options.retryFailed !== undefined
        ? {
            ...(options.cursor !== undefined ? { cursor: options.cursor } : {}),
            ...(options.retryFailed !== undefined
              ? { retryFailed: options.retryFailed }
              : {}),
          }
        : undefined,
    );

  beforeEach(() => {
    jest.clearAllMocks();
    service = buildService();

    integrationsService.findOne.mockResolvedValue({
      enabled: false,
      status: IntegrationStatus.NOT_CONFIGURED,
      baseUrl: null,
      apiKey: null,
    });
    catalogProviderService.getConfiguredCatalogProvider.mockResolvedValue(
      providers[0],
    );
    catalogProviderService.getConfiguredCatalogProviders.mockResolvedValue(
      providers,
    );
    catalogProviderService.getCatalogProviderByKey.mockImplementation(
      (key: string) =>
        providers.find((provider) => provider.providerKey === key),
    );
    catalogProviderService.getStashSource.mockResolvedValue({
      providerKey: 'STASH',
      baseUrl: 'http://stash.fixture',
      apiKey: null,
      browserBase: null,
    });

    stashdbAdapter.getScenesBySort.mockResolvedValue({
      total: 0,
      scenes: [],
    });
    tpdbAdapter.getScenesBySort.mockResolvedValue({
      total: 0,
      scenes: [],
    });
    sceneStatusService.resolveForScenes.mockResolvedValue(new Map());
    libraryScenes.getScenesFeed.mockImplementation(
      (page: number, perPage: number) =>
        Promise.resolve({
          total: 0,
          page,
          perPage,
          hasMore: false,
          latestSyncAt: null,
          items: [],
        }),
    );

    prisma.librarySceneIndex.findMany.mockResolvedValue([]);
    prisma.studioNetworkFavorite.findMany.mockResolvedValue([]);
    prisma.studioNetworkFavorite.findUnique.mockResolvedValue(null);
    prisma.catalogFavorite.findMany.mockResolvedValue([]);
    prisma.sceneIndex.findUnique.mockResolvedValue(null);
    prisma.tpdbTrendingScene.findMany.mockResolvedValue([]);
    prisma.syncState.findUnique.mockResolvedValue(null);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('serves 120 TPDB scenes plus three empty sources as five full pages and an explicit empty sixth page', async () => {
    tpdbAdapter.getScenesBySort.mockImplementation(
      (config: { page: number; perPage: number }) =>
        Promise.resolve({
          total: tpdbCatalog.length,
          scenes: pageSlice(tpdbCatalog, config.page, config.perPage),
        }),
    );

    const first = await getFeed({ page: 1 });
    expect(first.page).toBe(1);
    expect(first.perPage).toBe(24);
    expect(first.total).toBe(120);
    expect(first.totalKind).toBe('EXACT');
    expect(first.hasMore).toBe(true);
    expect(first.limited).toBeUndefined();
    expect(first.coverage).toEqual([
      { source: 'STASHDB', state: 'OK' },
      { source: 'FANSDB', state: 'OK' },
      { source: 'TPDB', state: 'OK' },
      { source: 'STASH', state: 'OK' },
    ]);
    expect(first.nextCursor).toEqual(expect.any(String));

    const seen = new Set(first.items.map((item) => item.id));
    let cursor = first.nextCursor!;
    let pageFiveCursor = '';
    let pageFive = first;

    for (let pageNumber = 2; pageNumber <= 5; pageNumber += 1) {
      pageFiveCursor = cursor;
      const page = await getFeed({ page: pageNumber, cursor });
      expect(page.page).toBe(pageNumber);
      expect(page.items).toHaveLength(24);
      expect(page.total).toBe(120);
      expect(page.totalKind).toBe('EXACT');
      page.items.forEach((item) => seen.add(item.id));
      pageFive = page;
      cursor = page.nextCursor!;
    }

    expect(seen.size).toBe(120);
    expect(pageFive.hasMore).toBe(false);
    expect(tpdbAdapter.getScenesBySort).toHaveBeenCalledTimes(5);
    expect(
      tpdbAdapter.getScenesBySort.mock.calls.map(([config]) => [
        config.page,
        config.perPage,
      ]),
    ).toEqual([
      [1, 24],
      [2, 24],
      [3, 24],
      [4, 24],
      [5, 24],
    ]);

    const callsAfterPageFive = totalProviderCalls();
    const terminal = await getFeed({ page: 6, cursor });
    expect(terminal.page).toBe(6);
    expect(terminal.items).toEqual([]);
    expect(terminal.hasMore).toBe(false);
    expect(terminal.totalKind).toBe('EXACT');
    expect(totalProviderCalls()).toBe(callsAfterPageFive);

    const replayed = await getFeed({ page: 5, cursor: pageFiveCursor });
    expect(replayed).toEqual(pageFive);
    expect(totalProviderCalls()).toBe(callsAfterPageFive);
  });

  it('chains a page-only legacy sequence through the terminal page without new upstream calls', async () => {
    tpdbAdapter.getScenesBySort.mockImplementation(
      (config: { page: number; perPage: number }) =>
        Promise.resolve({
          total: tpdbCatalog.length,
          scenes: pageSlice(tpdbCatalog, config.page, config.perPage),
        }),
    );

    const seen = new Set<string>();
    let last: Awaited<ReturnType<typeof getFeed>> | null = null;
    for (let pageNumber = 1; pageNumber <= 5; pageNumber += 1) {
      last = await getFeed({ page: pageNumber });
      expect(last.items).toHaveLength(24);
      last.items.forEach((item) => seen.add(item.id));
    }
    expect(seen.size).toBe(120);
    expect(last?.hasMore).toBe(false);
    expect(tpdbAdapter.getScenesBySort).toHaveBeenCalledTimes(5);

    const terminal = await getFeed({ page: 6 });
    expect(terminal.items).toEqual([]);
    expect(terminal.hasMore).toBe(false);
    expect(tpdbAdapter.getScenesBySort).toHaveBeenCalledTimes(5);
  });

  it('keeps native TRENDING source rank, interleaves deterministically and reports coverage instead of a root status', async () => {
    stashdbAdapter.getScenesBySort.mockImplementation(
      (config: { baseUrl: string }) =>
        config.baseUrl.includes('fansdb')
          ? Promise.resolve({ total: 0, scenes: [] })
          : Promise.resolve({
              total: 1,
              scenes: [scene('stashdb-trend', '2026-12-10')],
            }),
    );
    tpdbTrendingService.getTrendingScenesFeed.mockResolvedValue({
      total: 3,
      scenes: [
        scene('older', '2026-01-01'),
        scene('newer', '2026-12-05'),
        scene('tie', '2026-12-05'),
      ],
      trendingStatus: {
        provider: 'TPDB',
        state: 'READY',
        trackedCount: 3,
        rankedCount: 3,
        lastUpdatedAt: '2026-12-12T00:00:00.000Z',
        lastError: null,
      },
    });

    const open = await service.getScenesFeed(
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
    );

    expect(open.items.map((item) => item.id)).toEqual([
      'stashdb-trend',
      'tpdb:older',
      'tpdb:newer',
      'tpdb:tie',
    ]);
    expect(open.trendingStatus).toBeUndefined();
    expect(open.coverage).toEqual([
      { source: 'STASHDB', state: 'OK' },
      { source: 'FANSDB', state: 'OK' },
      { source: 'TPDB', state: 'OK' },
    ]);
    expect(open.totalKind).toBe('EXACT');
  });

  it('reports a BUILDING TPDB rank as DEGRADED coverage while keeping healthy rows', async () => {
    stashdbAdapter.getScenesBySort.mockResolvedValue({
      total: 1,
      scenes: [scene('stashdb-trend', '2026-12-10')],
    });
    tpdbTrendingService.getTrendingScenesFeed.mockResolvedValue({
      total: 0,
      scenes: [],
      trendingStatus: {
        provider: 'TPDB',
        state: 'BUILDING',
        trackedCount: 7,
        rankedCount: 0,
        lastUpdatedAt: null,
        lastError: null,
      },
    });

    const open = await service.getScenesFeed(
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
    );

    expect(open.items.map((item) => item.id)).toEqual(['stashdb-trend']);
    expect(open.trendingStatus).toBeUndefined();
    expect(open.coverage).toContainEqual({
      source: 'TPDB',
      state: 'DEGRADED',
      reason: 'BUILDING',
    });
    expect(open.totalKind).toBe('ESTIMATED');
  });

  it('breaks date ties by source priority and keeps the same raw id from two providers distinct', async () => {
    stashdbAdapter.getScenesBySort.mockImplementation(
      (config: { baseUrl: string }) =>
        config.baseUrl.includes('fansdb')
          ? Promise.resolve({
              total: 1,
              scenes: [
                scene('shared', '2026-12-01', {
                  title: 'FansDB exclusive title',
                  studioName: 'FansDB Studio',
                }),
              ],
            })
          : Promise.resolve({
              total: 1,
              scenes: [
                scene('shared', '2026-12-01', {
                  title: 'StashDB exclusive title',
                  studioName: 'StashDB Studio',
                }),
              ],
            }),
    );

    const open = await service.getScenesFeed(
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
    );

    expect(open.items.map((item) => item.id)).toEqual([
      'shared',
      'fansdb:shared',
    ]);
    expect(open.items.map((item) => item.source)).toEqual([
      'STASHDB',
      'FANSDB',
    ]);
  });

  it('refills a skewed source before emitting past it and preserves the sorted head merge', async () => {
    const stashdbPages: Record<number, ProviderSceneFixture[]> = {
      1: [scene('a-10', '2026-12-10'), scene('a-09', '2026-12-09')],
      2: [
        scene('a-08', '2026-12-08'),
        scene('a-03', '2026-12-03'),
        scene('a-02', '2026-12-02'),
        scene('a-01', '2026-12-01'),
      ],
    };
    stashdbAdapter.getScenesBySort.mockImplementation(
      (config: { baseUrl: string; page: number }) => {
        if (config.baseUrl.includes('fansdb')) {
          return Promise.resolve({
            total: 4,
            scenes: [
              scene('b-07', '2026-12-07'),
              scene('b-06', '2026-12-06'),
              scene('b-05', '2026-12-05'),
              scene('b-04', '2026-12-04'),
            ],
          });
        }
        return Promise.resolve({
          total: 6,
          scenes: stashdbPages[config.page] ?? [],
        });
      },
    );

    const open = await service.getScenesFeed(
      1,
      4,
      'DATE',
      'DESC',
      [],
      'OR',
      undefined,
      [],
      [],
      'OR',
    );

    expect(open.items.map((item) => item.id)).toEqual([
      'a-10',
      'a-09',
      'a-08',
      'fansdb:b-07',
    ]);
    expect(
      stashdbAdapter.getScenesBySort.mock.calls
        .filter(([config]) => !config.baseUrl.includes('fansdb'))
        .map(([config]) => config.page),
    ).toEqual([1, 2]);
  });

  it('drops a repeated provider row and keeps a same-provider URL repeat across windows', async () => {
    tpdbAdapter.getScenesBySort.mockImplementation((config: { page: number }) =>
      Promise.resolve({
        total: 26,
        scenes:
          config.page === 1
            ? tpdbCatalog.slice(0, 24)
            : [tpdbCatalog[23], tpdbCatalog[24]],
      }),
    );

    const first = await getFeed({ page: 1 });
    expect(first.items).toHaveLength(24);
    const firstIds = new Set(first.items.map((item) => item.id));

    const second = await getFeed({ page: 2, cursor: first.nextCursor! });
    expect(second.items.map((item) => item.id)).toEqual(['tpdb:tpdb-025']);
    expect(second.items.every((item) => !firstIds.has(item.id))).toBe(true);

    jest.clearAllMocks();
    service = buildService();
    tpdbAdapter.getScenesBySort.mockResolvedValue({
      total: 0,
      scenes: [],
    });
    const sharedUrl = 'https://source.fixture/scenes/shared-page';
    stashdbAdapter.getScenesBySort.mockImplementation(
      (config: { baseUrl: string; page: number }) => {
        if (config.baseUrl.includes('fansdb')) {
          return Promise.resolve({ total: 0, scenes: [] });
        }
        return Promise.resolve({
          total: 2,
          scenes:
            config.page === 1
              ? [scene('url-a', '2026-12-02', { sourceUrls: [sharedUrl] })]
              : [
                  scene('url-b', '2026-12-01', {
                    title: 'Different title',
                    sourceUrls: [sharedUrl],
                  }),
                ],
        });
      },
    );

    const urlPage = await service.getScenesFeed(
      1,
      2,
      'DATE',
      'DESC',
      [],
      'OR',
      undefined,
      [],
      [],
      'OR',
    );
    // A URL is only cross-source evidence: the same provider repeating it still
    // emits a distinct row.
    expect(urlPage.items.map((item) => item.id)).toEqual(['url-a', 'url-b']);
    expect(urlPage.total).toBe(2);
    expect(urlPage.totalKind).toBe('EXACT');
    expect(urlPage.hasMore).toBe(false);
  });

  it('still suppresses a cross-source URL repeat fetched on a later page', async () => {
    // Provider name mapping for these fixtures: the StashDB adapter mock serves
    // both the STASHDB and FANSDB endpoints, selected by `baseUrl` ('fansdb' ->
    // FANSDB); TPDB is a separate adapter. Both pages below are real requests,
    // so the suppression assertion cannot pass without fetching the row.
    const sharedUrl = 'https://source.fixture/scenes/shared-cross-source';
    const distinctUrl = 'https://source.fixture/scenes/distinct-cross-source';
    const run = async (secondUrl: string) => {
      stashdbAdapter.getScenesBySort.mockImplementation(
        (config: { baseUrl: string; page: number }) =>
          config.baseUrl.includes('fansdb')
            ? Promise.resolve({
                total: 2,
                scenes:
                  config.page === 1
                    ? [
                        scene('cross-url-filler', '2026-12-01', {
                          title: 'Different title',
                        }),
                      ]
                    : [
                        scene('cross-url-b', '2026-12-02', {
                          title: 'Different title',
                          sourceUrls: [secondUrl],
                        }),
                      ],
              })
            : Promise.resolve({
                total: 1,
                scenes:
                  config.page === 1
                    ? [
                        scene('cross-url-a', '2026-12-03', {
                          sourceUrls: [sharedUrl],
                        }),
                      ]
                    : [],
              }),
      );

      const first = await getFeed({ perPage: 1 });
      const second = await getFeed({
        page: 2,
        perPage: 1,
        cursor: first.nextCursor!,
      });
      const third = await getFeed({
        page: 3,
        perPage: 1,
        cursor: second.nextCursor!,
      });
      const calls = stashdbAdapter.getScenesBySort.mock.calls.map(
        ([config]) =>
          `${config.baseUrl.includes('fansdb') ? 'FANSDB' : 'STASHDB'}:${config.page}`,
      );
      return { first, second, third, calls };
    };

    const suppressed = await run(sharedUrl);
    expect(suppressed.first.items.map((item) => item.id)).toEqual([
      'cross-url-a',
    ]);
    // The row is really fetched on the reachable later page; without this the
    // empty page 3 below could pass for the wrong reason.
    expect(suppressed.calls).toContain('FANSDB:2');
    expect(suppressed.second.items.map((item) => item.id)).toEqual([
      'fansdb:cross-url-filler',
    ]);
    expect(suppressed.third.items).toEqual([]);
    expect(suppressed.third.hasMore).toBe(false);
    expect(suppressed.third.totalKind).toBe('ESTIMATED');

    // Only the URL varies: this control fails if the suppression assertion is
    // satisfied by an empty later page instead of a deduplicated row.
    const distinct = await run(distinctUrl);
    expect(distinct.calls).toContain('FANSDB:2');
    expect(distinct.third.items.map((item) => item.id)).toEqual([
      'fansdb:cross-url-b',
    ]);
  });

  it('serves a distinct anchor that sorts after its URL siblings across a page cut', async () => {
    const sharedUrl = 'https://source.fixture/scenes/late-anchor-url';
    const mockLateUrlSiblings = () => {
      const pageOf = (
        rows: ProviderSceneFixture[],
        config: { page: number; perPage: number },
      ) => {
        const start = (config.page - 1) * config.perPage;
        return {
          total: rows.length,
          scenes: rows.slice(start, start + config.perPage),
        };
      };
      stashdbAdapter.getScenesBySort.mockImplementation(
        (config: { baseUrl: string; page: number; perPage: number }) =>
          config.baseUrl.includes('fansdb')
            ? Promise.resolve({ total: 0, scenes: [] })
            : Promise.resolve(
                pageOf(
                  [
                    scene('late-anchor', '2026-12-01', {
                      title: 'Late Anchor Scene',
                      sourceUrls: [sharedUrl],
                    }),
                  ],
                  config,
                ),
              ),
      );
      tpdbAdapter.getScenesBySort.mockImplementation(
        (config: { page: number; perPage: number }) =>
          Promise.resolve(
            pageOf(
              [
                scene('late-sib1', '2026-12-13', {
                  title: 'Late Anchor Scene',
                  sourceUrls: [sharedUrl],
                }),
                scene('late-sib2', '2026-12-12', {
                  title: 'Late Anchor Scene',
                  sourceUrls: [sharedUrl],
                }),
              ],
              config,
            ),
          ),
      );
    };

    mockLateUrlSiblings();
    const first = await getFeed({ perPage: 2 });
    expect(first.items.map((item) => item.id)).toEqual([
      'tpdb:late-sib1',
      'tpdb:late-sib2',
    ]);
    const second = await getFeed({
      page: 2,
      perPage: 2,
      cursor: first.nextCursor!,
    });
    // The buffered anchor was a distinct identity in the first window: it is
    // still served even though its siblings recorded the shared URL first.
    expect(second.items.map((item) => item.id)).toEqual(['late-anchor']);
    expect(second.items[0]?.sources).toEqual(['STASHDB']);
    expect(second.total).toBe(3);
    expect(second.totalKind).toBe('EXACT');
    expect(second.hasMore).toBe(false);

    jest.clearAllMocks();
    service = buildService();
    mockLateUrlSiblings();
    const one = await getFeed({ perPage: 1 });
    expect(one.items.map((item) => item.id)).toEqual(['late-anchor']);
    expect(one.items[0]?.sources).toEqual(['STASHDB', 'TPDB']);
    expect(one.items[0]?.matchReasons).toEqual(['SOURCE_URL']);
    const next = await getFeed({
      page: 2,
      perPage: 1,
      cursor: one.nextCursor!,
    });
    expect(next.items.map((item) => item.id)).toEqual(['tpdb:late-sib2']);
    expect(next.hasMore).toBe(false);
  });

  it('serves a distinct FANSDB anchor that shares its signature with earlier siblings', async () => {
    const shared = {
      title: 'Late Signature Scene',
      studioName: 'Late Signature Studio',
    };
    stashdbAdapter.getScenesBySort.mockImplementation(
      (config: { baseUrl: string; page: number; perPage: number }) => {
        const rows = config.baseUrl.includes('fansdb')
          ? [scene('late-sig-anchor', '2026-12-10', shared)]
          : [
              scene('late-sig-s1', '2026-12-10', shared),
              scene('late-sig-s2', '2026-12-10', shared),
            ];
        const start = (config.page - 1) * config.perPage;
        return Promise.resolve({
          total: rows.length,
          scenes: rows.slice(start, start + config.perPage),
        });
      },
    );

    const first = await getFeed({ perPage: 2 });
    expect(first.items.map((item) => item.id)).toEqual([
      'late-sig-s1',
      'late-sig-s2',
    ]);
    const second = await getFeed({
      page: 2,
      perPage: 2,
      cursor: first.nextCursor!,
    });
    // The title/date/studio signature was co-owned by two distinct identities,
    // so it is ambiguous evidence and cannot suppress the FANSDB anchor.
    expect(second.items.map((item) => item.id)).toEqual([
      'fansdb:late-sig-anchor',
    ]);
    expect(second.total).toBe(3);
    expect(second.totalKind).toBe('EXACT');
    expect(second.hasMore).toBe(false);
  });

  it('does not hide a distinct same-provider row after a prior cross-source merge', async () => {
    const sharedUrl = 'https://source.fixture/scenes/shared-after-merge';
    const merged = { title: 'Probe Merge Page', sourceUrls: [sharedUrl] };
    stashdbAdapter.getScenesBySort.mockImplementation(
      (config: { baseUrl: string; page: number }) =>
        config.baseUrl.includes('fansdb')
          ? Promise.resolve({ total: 0, scenes: [] })
          : Promise.resolve({
              total: 1,
              scenes:
                config.page === 1
                  ? [scene('merge-url-a', '2026-12-05', merged)]
                  : [],
            }),
    );
    tpdbAdapter.getScenesBySort.mockImplementation((config: { page: number }) =>
      Promise.resolve({
        total: 2,
        scenes:
          config.page === 1
            ? [scene('merge-url-b1', '2026-12-05', merged)]
            : [scene('merge-url-b2', '2026-12-05', merged)],
      }),
    );

    const first = await getFeed({ perPage: 1 });
    expect(first.items.map((item) => item.id)).toEqual(['merge-url-a']);
    expect(first.items[0]?.sources).toEqual(['STASHDB', 'TPDB']);
    expect(first.items[0]?.matchReasons).toEqual(['SOURCE_URL']);

    const second = await getFeed({
      page: 2,
      perPage: 1,
      cursor: first.nextCursor!,
    });
    expect(second.items.map((item) => item.id)).toEqual(['tpdb:merge-url-b2']);
    expect(second.items[0]?.sources).toEqual(['TPDB']);
    expect('matchReasons' in (second.items[0] as object)).toBe(false);
  });

  it('serves every distinct same-provider id when a third-source anchor corroborates', async () => {
    const shared = { title: 'Probe Feed Swallow' };
    stashdbAdapter.getScenesBySort.mockImplementation(
      (config: { baseUrl: string }) =>
        config.baseUrl.includes('fansdb')
          ? Promise.resolve({ total: 0, scenes: [] })
          : Promise.resolve({
              total: 1,
              scenes: [scene('swallow-anchor', '2026-12-12', shared)],
            }),
    );
    tpdbAdapter.getScenesBySort.mockResolvedValue({
      total: 2,
      scenes: [
        scene('swallow-b1', '2026-12-12', shared),
        scene('swallow-b2', '2026-12-12', shared),
      ],
    });

    const response = await getFeed({ page: 1 });

    expect(response.items.map((item) => item.id).sort()).toEqual([
      'swallow-anchor',
      'tpdb:swallow-b1',
      'tpdb:swallow-b2',
    ]);
    expect(
      response.items.every((item) => (item.sources ?? []).length === 1),
    ).toBe(true);
    expect(
      response.items.every((item) => item.matchReasons === undefined),
    ).toBe(true);
    expect(response.total).toBe(3);
    expect(response.totalKind).toBe('EXACT');
  });

  it('gives no cross-ref evidence when a library group claims two ids from one provider', async () => {
    prisma.librarySceneIndex.findMany.mockResolvedValue([
      {
        linkedCatalogRefs: ['STASHDB|conflict-feed-a', 'TPDB|conflict-feed-b1'],
      },
      {
        linkedCatalogRefs: ['STASHDB|conflict-feed-a', 'TPDB|conflict-feed-b2'],
      },
    ]);
    stashdbAdapter.getScenesBySort.mockImplementation(
      (config: { baseUrl: string; page: number }) =>
        config.baseUrl.includes('fansdb')
          ? Promise.resolve({ total: 0, scenes: [] })
          : Promise.resolve({
              total: 1,
              scenes:
                config.page === 1
                  ? [scene('conflict-feed-a', '2026-12-06')]
                  : [],
            }),
    );
    tpdbAdapter.getScenesBySort.mockImplementation((config: { page: number }) =>
      Promise.resolve({
        total: 2,
        scenes:
          config.page === 1
            ? [scene('conflict-feed-b1', '2026-12-04')]
            : [scene('conflict-feed-b2', '2026-12-03')],
      }),
    );

    const first = await getFeed({ perPage: 1 });
    expect(first.items.map((item) => item.id)).toEqual(['conflict-feed-a']);
    // Library membership still reports the linked catalog sources on the DTO,
    // but a contradictory group must not claim a cross-reference merge.
    expect(first.items[0]?.sources).toContain('STASHDB');
    expect('matchReasons' in (first.items[0] as object)).toBe(false);

    const second = await getFeed({
      page: 2,
      perPage: 1,
      cursor: first.nextCursor!,
    });
    // B1 was never merged into the anchor, so it is still its own row.
    expect(second.items.map((item) => item.id)).toEqual([
      'tpdb:conflict-feed-b1',
    ]);
    expect('matchReasons' in (second.items[0] as object)).toBe(false);

    const third = await getFeed({
      page: 3,
      perPage: 1,
      cursor: second.nextCursor!,
    });
    expect(third.items.map((item) => item.id)).toEqual([
      'tpdb:conflict-feed-b2',
    ]);
    expect('matchReasons' in (third.items[0] as object)).toBe(false);
  });

  it('retries only failed retryable sources after cooldown and preserves normal continuation', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-12T12:00:00.000Z'));

    const stashdbPageOne = Array.from({ length: 24 }, (_, index) =>
      scene(
        `stashdb-${String(index + 1).padStart(2, '0')}`,
        `2026-11-${String(28 - (index % 28)).padStart(2, '0')}`,
      ),
    );
    stashdbAdapter.getScenesBySort.mockImplementation(
      (config: { baseUrl: string; page: number }) =>
        config.baseUrl.includes('fansdb')
          ? Promise.resolve({ total: 0, scenes: [] })
          : Promise.resolve({
              total: 48,
              scenes:
                config.page === 1
                  ? stashdbPageOne
                  : Array.from({ length: 24 }, (_, index) =>
                      scene(
                        `stashdb-page-two-${String(index + 1).padStart(2, '0')}`,
                        `2026-10-${String(28 - (index % 28)).padStart(2, '0')}`,
                      ),
                    ),
            }),
    );

    const rateLimited = Object.assign(new Error('upstream 429 detail'), {
      retryAfterMs: 60_000,
    });
    tpdbAdapter.getScenesBySort.mockRejectedValueOnce(rateLimited);

    const first = await getFeed({ page: 1 });
    expect(first.items).toHaveLength(24);
    expect(first.coverage).toContainEqual({
      source: 'TPDB',
      state: 'FAILED',
      reason: 'RATE_LIMITED',
      retryAfterMs: 60_000,
    });
    expect(first.totalKind).toBe('ESTIMATED');
    expect(JSON.stringify(first)).not.toContain('upstream 429 detail');

    const healthyCalls = stashdbAdapter.getScenesBySort.mock.calls.length;
    const tpdbCallsBeforeRetry = tpdbAdapter.getScenesBySort.mock.calls.length;

    const coolingDown = await getFeed({
      page: 2,
      cursor: first.nextCursor!,
      retryFailed: true,
    });
    expect(coolingDown.items).toEqual([]);
    expect(coolingDown.coverage).toContainEqual(
      expect.objectContaining({
        source: 'TPDB',
        state: 'FAILED',
        reason: 'RATE_LIMITED',
      }),
    );
    expect(tpdbAdapter.getScenesBySort.mock.calls.length).toBe(
      tpdbCallsBeforeRetry,
    );
    expect(stashdbAdapter.getScenesBySort.mock.calls.length).toBe(healthyCalls);

    jest.setSystemTime(Date.now() + 60_001);
    tpdbAdapter.getScenesBySort.mockImplementation(
      (config: { page: number; perPage: number }) =>
        Promise.resolve({
          total: 48,
          scenes: pageSlice(
            Array.from({ length: 48 }, (_, index) =>
              scene(
                `tpdb-recovered-${String(index + 1).padStart(2, '0')}`,
                `2026-09-${String(28 - (index % 28)).padStart(2, '0')}`,
              ),
            ),
            config.page,
            config.perPage,
          ),
        }),
    );

    const recovered = await getFeed({
      page: 3,
      cursor: coolingDown.nextCursor!,
      retryFailed: true,
    });
    expect(recovered.items).toHaveLength(24);
    expect(recovered.items.map((item) => item.id)).toEqual(
      expect.arrayContaining(['tpdb:tpdb-recovered-01']),
    );
    expect(recovered.coverage).toContainEqual({
      source: 'TPDB',
      state: 'OK',
    });
    expect(recovered.page).toBe(3);
    expect(stashdbAdapter.getScenesBySort.mock.calls.length).toBe(healthyCalls);
    expect(tpdbAdapter.getScenesBySort.mock.calls.length).toBe(
      tpdbCallsBeforeRetry + 1,
    );
    expect(tpdbAdapter.getScenesBySort.mock.calls.at(-1)?.[0]).toMatchObject({
      page: 1,
      perPage: 24,
    });

    const recoveredIds = new Set(recovered.items.map((item) => item.id));
    const continuation = await getFeed({
      page: 4,
      cursor: recovered.nextCursor!,
    });
    expect(continuation.page).toBe(4);
    expect(continuation.items).toHaveLength(24);
    expect(continuation.items.some((item) => recoveredIds.has(item.id))).toBe(
      false,
    );
  });

  it('marks a hung source as a timeout and never commits its late rows', async () => {
    jest.useFakeTimers();
    let resolveFansDb: ((value: ProviderPageResult) => void) | undefined;
    const hung = new Promise<ProviderPageResult>((resolve) => {
      resolveFansDb = resolve;
    });

    stashdbAdapter.getScenesBySort.mockImplementation(
      (config: { baseUrl: string }) =>
        config.baseUrl.includes('fansdb')
          ? hung
          : Promise.resolve({
              total: 1,
              scenes: [scene('stashdb-ok', '2026-12-05')],
            }),
    );

    const pending = getFeed({ page: 1 });
    await jest.advanceTimersByTimeAsync(
      SCENES_COMBINED_LIMITS.fetchTimeoutMs + 100,
    );
    const response = await pending;

    expect(response.items.map((item) => item.id)).toEqual(['stashdb-ok']);
    expect(response.coverage).toContainEqual({
      source: 'FANSDB',
      state: 'FAILED',
      reason: 'TIMEOUT',
    });

    resolveFansDb?.({
      total: 10,
      scenes: [scene('fansdb-late', '2026-12-09')],
    });
    await Promise.resolve();

    const next = await getFeed({
      page: 2,
      cursor: response.nextCursor!,
    });
    expect(next.items.map((item) => item.id)).not.toContain('fansdb-late');
    expect(next.coverage).toContainEqual({
      source: 'FANSDB',
      state: 'FAILED',
      reason: 'TIMEOUT',
    });
    expect(
      stashdbAdapter.getScenesBySort.mock.calls.filter(([config]) =>
        config.baseUrl.includes('fansdb'),
      ),
    ).toHaveLength(1);
  });

  it('returns a safe 502 with coverage when every catalog fails and Stash is empty', async () => {
    const secret = 'SECRET upstream provider detail';
    stashdbAdapter.getScenesBySort.mockRejectedValue(new Error(secret));
    tpdbAdapter.getScenesBySort.mockRejectedValue(new Error(secret));

    const error = await getFeed({ page: 1 }).catch((value: unknown) => value);
    expect(error).toBeInstanceOf(BadGatewayException);
    const body = (error as BadGatewayException).getResponse() as {
      message: string;
      coverage: Array<{ source: string; state: string; reason?: string }>;
    };
    expect(body.message).toBe(
      'No catalog source returned scenes for this feed.',
    );
    expect(body.coverage).toEqual([
      { source: 'STASHDB', state: 'FAILED', reason: 'UNAVAILABLE' },
      { source: 'FANSDB', state: 'FAILED', reason: 'UNAVAILABLE' },
      { source: 'TPDB', state: 'FAILED', reason: 'UNAVAILABLE' },
      { source: 'STASH', state: 'OK' },
    ]);
    expect(JSON.stringify(body)).not.toContain(secret);
  });

  it('returns partial local rows when every catalog fails', async () => {
    stashdbAdapter.getScenesBySort.mockRejectedValue(new Error('down'));
    tpdbAdapter.getScenesBySort.mockRejectedValue(new Error('down'));
    libraryScenes.getScenesFeed.mockResolvedValue({
      total: 2,
      page: 1,
      perPage: 24,
      hasMore: false,
      latestSyncAt: null,
      items: [
        {
          id: 'local-1',
          activeCatalogSceneId: null,
          title: 'Local One',
          description: null,
          imageUrl: null,
          cardImageUrl: null,
          studioId: null,
          studio: null,
          studioImageUrl: null,
          performerNames: [],
          releaseDate: '2026-12-02',
          duration: null,
          localCreatedAt: null,
          type: 'SCENE',
          source: 'STASH',
          sources: ['STASH'],
          viewUrl: 'http://stash.fixture/scenes/local-1',
        },
        {
          id: 'local-2',
          activeCatalogSceneId: null,
          title: 'Local Two',
          description: null,
          imageUrl: null,
          cardImageUrl: null,
          studioId: null,
          studio: null,
          studioImageUrl: null,
          performerNames: [],
          releaseDate: '2026-12-01',
          duration: null,
          localCreatedAt: null,
          type: 'SCENE',
          source: 'STASH',
          sources: ['STASH'],
          viewUrl: 'http://stash.fixture/scenes/local-2',
        },
      ],
    });

    const response = await getFeed({ page: 1 });

    expect(response.items.map((item) => item.id)).toEqual([
      'stash:local-1',
      'stash:local-2',
    ]);
    expect(response.totalKind).toBe('ESTIMATED');
    expect(response.coverage).toContainEqual({
      source: 'STASHDB',
      state: 'FAILED',
      reason: 'UNAVAILABLE',
    });
    expect(response.coverage).toContainEqual({
      source: 'STASH',
      state: 'OK',
    });
  });

  it('excludes a mismatched filter source without fetching it', async () => {
    stashdbAdapter.getScenesBySort.mockImplementation(
      (config: { baseUrl: string }) =>
        config.baseUrl.includes('fansdb')
          ? Promise.resolve({
              total: 1,
              scenes: [scene('fansdb-studio-scene', '2026-12-01')],
            })
          : Promise.resolve({ total: 0, scenes: [] }),
    );

    const response = await getFeed({
      page: 1,
      studioIds: ['fansdb:studio-1'],
    });

    expect(response.items.map((item) => item.id)).toEqual([
      'fansdb:fansdb-studio-scene',
    ]);
    expect(response.coverage).toContainEqual({
      source: 'STASHDB',
      state: 'EXCLUDED',
      reason: 'FILTER',
    });
    expect(response.coverage).toContainEqual({
      source: 'TPDB',
      state: 'EXCLUDED',
      reason: 'FILTER',
    });
    expect(tpdbAdapter.getScenesBySort).not.toHaveBeenCalled();
    expect(
      stashdbAdapter.getScenesBySort.mock.calls.map(
        ([config]) => config.baseUrl,
      ),
    ).toEqual(['http://fansdb.fixture/graphql']);
  });

  it('marks local rows as an unlabeled-date fallback under TRENDING instead of mixing rank', async () => {
    stashdbAdapter.getScenesBySort.mockImplementation(
      (config: { baseUrl: string }) =>
        config.baseUrl.includes('fansdb')
          ? Promise.resolve({ total: 0, scenes: [] })
          : Promise.resolve({ total: 0, scenes: [] }),
    );
    tpdbTrendingService.getTrendingScenesFeed.mockResolvedValue({
      total: 1,
      scenes: [scene('ranked', '2026-01-01')],
      trendingStatus: {
        provider: 'TPDB',
        state: 'READY',
        trackedCount: 1,
        rankedCount: 1,
        lastUpdatedAt: '2026-12-12T00:00:00.000Z',
        lastError: null,
      },
    });
    libraryScenes.getScenesFeed.mockResolvedValue({
      total: 1,
      page: 1,
      perPage: 24,
      hasMore: false,
      latestSyncAt: null,
      items: [
        {
          id: 'local-newest',
          activeCatalogSceneId: null,
          title: 'Newest local scene',
          description: null,
          imageUrl: null,
          cardImageUrl: null,
          studioId: null,
          studio: null,
          studioImageUrl: null,
          performerNames: [],
          releaseDate: '2026-12-31',
          duration: null,
          localCreatedAt: null,
          type: 'SCENE',
          source: 'STASH',
          sources: ['STASH'],
          viewUrl: 'http://stash.fixture/scenes/local-newest',
        },
      ],
    });

    const response = await getFeed({ page: 1, sort: 'TRENDING' });

    expect(response.items.map((item) => item.id)).toEqual([
      'tpdb:ranked',
      'stash:local-newest',
    ]);
    expect(response.coverage).toContainEqual({
      source: 'STASH',
      state: 'DEGRADED',
      reason: 'UNSUPPORTED',
    });
  });

  it('labels an incomplete or count-less source as coverage debt rather than a false exact total', async () => {
    stashdbAdapter.getScenesBySort.mockImplementation(
      (config: { baseUrl: string }) =>
        config.baseUrl.includes('fansdb')
          ? Promise.resolve({ total: 0, scenes: [] })
          : Promise.resolve({
              total: 0,
              totalKnown: false,
              incomplete: true,
              scenes: [
                scene('partial-a', '2026-12-02'),
                scene('partial-b', '2026-12-01'),
              ],
            }),
    );

    const response = await getFeed({ page: 1 });

    expect(response.items).toHaveLength(2);
    expect(response.totalKind).toBe('UNKNOWN');
    expect(response.coverage).toContainEqual({
      source: 'STASHDB',
      state: 'DEGRADED',
      reason: 'INCOMPLETE',
    });
  });

  it('labels a request that hits the bounded fetch budget as limited instead of scanning further', async () => {
    const repeatedPage = Array.from({ length: 25 }, (_, index) =>
      scene(
        `repeated-${String(index + 1).padStart(2, '0')}`,
        `2026-12-${String(28 - (index % 28)).padStart(2, '0')}`,
      ),
    );
    stashdbAdapter.getScenesBySort.mockResolvedValue({
      total: 100,
      scenes: repeatedPage,
    });
    tpdbAdapter.getScenesBySort.mockResolvedValue({
      total: 100,
      scenes: repeatedPage,
    });

    const response = await getFeed({ page: 1, perPage: 50 });

    expect(response.items).toHaveLength(25);
    expect(response.limited).toBe(true);
    expect(response.totalKind).toBe('ESTIMATED');
    expect(
      response.coverage?.some(
        (entry) => entry.state === 'DEGRADED' && entry.reason === 'LIMIT',
      ),
    ).toBe(true);
  });

  it('turns a max-row continuation into a non-exact limited terminal', async () => {
    boundCursorStore(60);
    const catalog = Array.from({ length: 50 }, (_, index) =>
      scene(
        `bounded-${String(index + 1).padStart(2, '0')}`,
        `2026-11-${String(28 - (index % 28)).padStart(2, '0')}`,
        { title: `Bounded scene ${index + 1}` },
      ),
    );
    tpdbAdapter.getScenesBySort.mockImplementation(
      (config: { page: number; perPage: number }) =>
        Promise.resolve({
          total: catalog.length,
          scenes: pageSlice(catalog, config.page, config.perPage),
        }),
    );

    const first = await getFeed({ page: 1, perPage: 25 });
    expect(first.items).toHaveLength(25);
    expect(first.totalKind).toBe('EXACT');
    expect(first.limited).toBeUndefined();

    const second = await getFeed({
      page: 2,
      perPage: 25,
      cursor: first.nextCursor!,
    });
    expect(second.items).toHaveLength(25);
    expect(second.limited).toBe(true);
    expect(second.hasMore).toBe(false);
    expect(second.totalKind).toBe('ESTIMATED');

    const terminal = await getFeed({
      page: 3,
      perPage: 25,
      cursor: second.nextCursor!,
    });
    expect(terminal.items).toEqual([]);
    expect(terminal.hasMore).toBe(false);
    expect(terminal.limited).toBe(true);
    expect(terminal.totalKind).toBe('ESTIMATED');
  });

  it('does not retry a source after a limited terminal cleared its seen sets', async () => {
    boundCursorStore(60);
    const healthy = Array.from({ length: 50 }, (_, index) =>
      scene(
        `healthy-${String(index + 1).padStart(2, '0')}`,
        `2026-10-${String(28 - (index % 28)).padStart(2, '0')}`,
        { title: `Healthy scene ${index + 1}` },
      ),
    );
    stashdbAdapter.getScenesBySort.mockImplementation(
      (config: { baseUrl: string; page: number; perPage: number }) =>
        config.baseUrl.includes('fansdb')
          ? Promise.resolve({ total: 0, scenes: [] })
          : Promise.resolve({
              total: healthy.length,
              scenes: pageSlice(healthy, config.page, config.perPage),
            }),
    );
    tpdbAdapter.getScenesBySort.mockRejectedValueOnce(
      new Error('tpdb temporarily unavailable'),
    );

    const first = await getFeed({ page: 1, perPage: 25 });
    expect(first.coverage).toContainEqual(
      expect.objectContaining({ source: 'TPDB', state: 'FAILED' }),
    );

    const second = await getFeed({
      page: 2,
      perPage: 25,
      cursor: first.nextCursor!,
    });
    expect(second.limited).toBe(true);
    expect(second.hasMore).toBe(false);

    const tpdbCallsBeforeRetry = tpdbAdapter.getScenesBySort.mock.calls.length;
    const retry = await getFeed({
      page: 3,
      perPage: 25,
      cursor: second.nextCursor!,
      retryFailed: true,
    });
    expect(retry.items).toEqual([]);
    expect(retry.hasMore).toBe(false);
    expect(tpdbAdapter.getScenesBySort.mock.calls.length).toBe(
      tpdbCallsBeforeRetry,
    );
  });

  it('rejects combined cursors and retries on single-source requests before any fetch', async () => {
    tpdbAdapter.getScenesBySort.mockImplementation(
      (config: { page: number; perPage: number }) =>
        Promise.resolve({
          total: tpdbCatalog.length,
          scenes: pageSlice(tpdbCatalog, config.page, config.perPage),
        }),
    );

    const first = await getFeed({ page: 1 });
    const cursor = first.nextCursor!;
    const callsAfterFirst = totalProviderCalls();
    const localCallsAfterFirst = libraryScenes.getScenesFeed.mock.calls.length;

    await expect(
      getFeed({ page: 2, cursor, source: 'STASH' }),
    ).rejects.toBeInstanceOf(GoneException);
    await expect(
      getFeed({ page: 2, cursor, source: 'STASHDB' }),
    ).rejects.toBeInstanceOf(GoneException);
    await expect(
      getFeed({ page: 2, cursor, source: 'TPDB' }),
    ).rejects.toBeInstanceOf(GoneException);

    catalogProviderService.getConfiguredCatalogProviders.mockResolvedValue([
      providers[0],
    ]);
    await expect(
      getFeed({ page: 2, cursor, omitSource: true }),
    ).rejects.toBeInstanceOf(GoneException);

    await expect(
      getFeed({ page: 2, retryFailed: true }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      getFeed({ page: 2, omitSource: true, retryFailed: true }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      getFeed({ page: 2, cursor: '   ', retryFailed: true }),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(totalProviderCalls()).toBe(callsAfterFirst);
    expect(libraryScenes.getScenesFeed.mock.calls.length).toBe(
      localCallsAfterFirst,
    );
  });

  it('rejects a continuation when the primary provider changed without changing the provider set', async () => {
    tpdbAdapter.getScenesBySort.mockImplementation(
      (config: { page: number; perPage: number }) =>
        Promise.resolve({
          total: tpdbCatalog.length,
          scenes: pageSlice(tpdbCatalog, config.page, config.perPage),
        }),
    );

    const first = await getFeed({ page: 1 });
    const callsAfterFirst = totalProviderCalls();
    catalogProviderService.getConfiguredCatalogProvider.mockResolvedValue(
      providers[1],
    );

    await expect(
      getFeed({ page: 2, cursor: first.nextCursor! }),
    ).rejects.toBeInstanceOf(GoneException);
    expect(totalProviderCalls()).toBe(callsAfterFirst);
  });

  it('keeps different ids from one provider with identical title, date and studio across pages', async () => {
    const identical = { title: 'Identical Title', studioName: null };
    stashdbAdapter.getScenesBySort.mockImplementation(
      (config: { baseUrl: string; page: number }) =>
        config.baseUrl.includes('fansdb')
          ? Promise.resolve({ total: 0, scenes: [] })
          : Promise.resolve({
              total: 4,
              scenes:
                config.page === 1
                  ? [
                      scene('same-a', '2026-12-01', {
                        ...identical,
                        sourceUrls: ['https://source.fixture/same-a'],
                      }),
                      scene('same-b', '2026-12-01', {
                        ...identical,
                        sourceUrls: ['https://source.fixture/same-b'],
                      }),
                    ]
                  : [
                      scene('same-c', '2026-12-01', {
                        ...identical,
                        sourceUrls: ['https://source.fixture/same-c'],
                      }),
                      scene('same-d', '2026-12-01', {
                        ...identical,
                        sourceUrls: ['https://source.fixture/same-d'],
                      }),
                    ],
            }),
    );

    const first = await getFeed({ page: 1, perPage: 2 });
    expect(first.items.map((item) => item.id)).toEqual(['same-a', 'same-b']);
    expect(first.items.map((item) => item.title)).toEqual([
      'Identical Title',
      'Identical Title',
    ]);

    const second = await getFeed({
      page: 2,
      perPage: 2,
      cursor: first.nextCursor!,
    });
    expect(second.items.map((item) => item.id)).toEqual(['same-c', 'same-d']);
    expect(second.totalKind).toBe('EXACT');
  });

  it('keeps different local ids with identical metadata across pages', async () => {
    const locals = ['local-a', 'local-b', 'local-c', 'local-d'].map((id) =>
      localScene(id, 'Local Identical', '2026-12-01'),
    );
    libraryScenes.getScenesFeed.mockImplementation(
      (page: number, perPage: number) =>
        Promise.resolve({
          total: locals.length,
          page,
          perPage,
          hasMore: page * perPage < locals.length,
          latestSyncAt: null,
          items: pageSlice(locals, page, perPage),
        }),
    );

    const first = await getFeed({ page: 1, perPage: 2 });
    expect(first.items.map((item) => item.id)).toEqual([
      'stash:local-a',
      'stash:local-b',
    ]);

    const second = await getFeed({
      page: 2,
      perPage: 2,
      cursor: first.nextCursor!,
    });
    expect(second.items.map((item) => item.id)).toEqual([
      'stash:local-c',
      'stash:local-d',
    ]);
  });

  it('suppresses a cross-provider title/date/studio repeat across pages', async () => {
    const shared = {
      title: 'Shared Scene',
      studioName: 'Studio One',
      sourceUrls: [] as string[],
    };
    stashdbAdapter.getScenesBySort.mockImplementation(
      (config: { baseUrl: string; page: number }) => {
        if (config.baseUrl.includes('fansdb')) {
          return Promise.resolve({
            total: 2,
            scenes:
              config.page === 1
                ? [
                    scene('fans-different', '2026-12-03', {
                      title: 'Different Scene',
                    }),
                  ]
                : [scene('fans-copy', '2026-12-04', shared)],
          });
        }
        return Promise.resolve({
          total: 1,
          scenes: [scene('stashdb-origin', '2026-12-04', shared)],
        });
      },
    );

    const first = await getFeed({ page: 1, perPage: 2 });
    expect(first.items.map((item) => item.id)).toEqual([
      'stashdb-origin',
      'fansdb:fans-different',
    ]);
    expect(first.hasMore).toBe(true);

    const second = await getFeed({
      page: 2,
      perPage: 2,
      cursor: first.nextCursor!,
    });
    expect(second.items).toEqual([]);
    expect(second.hasMore).toBe(false);
    expect(second.totalKind).toBe('ESTIMATED');
  });

  it('refills a seen source head before emitting a lower-priority older row', async () => {
    stashdbAdapter.getScenesBySort.mockImplementation(
      (config: { baseUrl: string; page: number }) => {
        if (config.baseUrl.includes('fansdb')) {
          return Promise.resolve({
            total: 2,
            scenes: [scene('b-05', '2026-12-05'), scene('b-04', '2026-12-04')],
          });
        }
        const pages: Record<number, ProviderSceneFixture[]> = {
          1: [scene('a-10', '2026-12-10'), scene('a-09', '2026-12-09')],
          2: [scene('a-10', '2026-12-10'), scene('a-09', '2026-12-09')],
          3: [scene('a-08', '2026-12-08'), scene('a-07', '2026-12-07')],
        };
        return Promise.resolve({
          total: 6,
          scenes: pages[config.page] ?? [],
        });
      },
    );

    const first = await getFeed({ page: 1, perPage: 2 });
    expect(first.items.map((item) => item.id)).toEqual(['a-10', 'a-09']);

    const second = await getFeed({
      page: 2,
      perPage: 2,
      cursor: first.nextCursor!,
    });
    expect(second.items.map((item) => item.id)).toEqual(['a-08', 'a-07']);

    const third = await getFeed({
      page: 3,
      perPage: 2,
      cursor: second.nextCursor!,
    });
    expect(third.items.map((item) => item.id)).toEqual([
      'fansdb:b-05',
      'fansdb:b-04',
    ]);
  });

  it('estimates an open multi-provider sum until every source is closed', async () => {
    const stashdbRows = Array.from({ length: 48 }, (_, index) =>
      scene(
        `sum-stashdb-${String(index + 1).padStart(2, '0')}`,
        `2026-12-${String(28 - (index % 28)).padStart(2, '0')}`,
        { title: `StashDB sum ${index + 1}` },
      ),
    );
    const fansdbRows = Array.from({ length: 48 }, (_, index) =>
      scene(
        `sum-fansdb-${String(index + 1).padStart(2, '0')}`,
        `2026-11-${String(28 - (index % 28)).padStart(2, '0')}`,
        { title: `FansDB sum ${index + 1}` },
      ),
    );
    stashdbAdapter.getScenesBySort.mockImplementation(
      (config: { baseUrl: string; page: number; perPage: number }) =>
        Promise.resolve({
          total: 48,
          scenes: pageSlice(
            config.baseUrl.includes('fansdb') ? fansdbRows : stashdbRows,
            config.page,
            config.perPage,
          ),
        }),
    );

    const seen = new Set<string>();
    let cursor: string | undefined;
    let page = await getFeed({ page: 1 });
    for (let pageNumber = 1; pageNumber <= 4; pageNumber += 1) {
      if (pageNumber > 1) {
        page = await getFeed({ page: pageNumber, cursor });
      }
      expect(page.total).toBe(96);
      page.items.forEach((item) => seen.add(item.id));
      cursor = page.nextCursor;
      if (pageNumber === 1) {
        expect(page.totalKind).toBe('ESTIMATED');
      }
    }

    expect(seen.size).toBe(96);
    expect(page.totalKind).toBe('EXACT');
    const terminal = await getFeed({ page: 5, cursor });
    expect(terminal.hasMore).toBe(false);
    expect(terminal.totalKind).toBe('EXACT');
  });

  it('refills after a seen leftover head instead of ending the page short', async () => {
    // The local copy is linked to a2. An overlapping Stash page repeats
    // that exact copy behind b2, leaving a known duplicate at the next head.
    prisma.librarySceneIndex.findMany.mockResolvedValue([
      { stashSceneId: 'l1', linkedCatalogRefs: ['STASHDB|a2'] },
    ]);
    stashdbAdapter.getScenesBySort.mockImplementation(
      (config: { baseUrl: string }) =>
        config.baseUrl.includes('fansdb')
          ? Promise.resolve({
              total: 2,
              scenes: [
                scene('b1', '2026-12-19', { title: 'B One' }),
                scene('b2', '2026-12-18', { title: 'B Two' }),
              ],
            })
          : Promise.resolve({
              total: 2,
              scenes: [
                scene('a1', '2026-12-20', { title: 'A One' }),
                scene('a2', '2026-12-18', {
                  title: 'Same Local Title',
                  studioId: null,
                  studioName: null,
                  duration: null,
                  performerNames: [],
                }),
              ],
            }),
    );
    const localPages: Record<number, Record<string, unknown>[]> = {
      1: [localScene('l1', 'Same Local Title', '2026-12-18')],
      2: [localScene('l1', 'Same Local Title', '2026-12-18')],
      3: [
        localScene('l2', 'Local Two', '2026-12-10'),
        localScene('l3', 'Local Three', '2026-12-09'),
      ],
    };
    libraryScenes.getScenesFeed.mockImplementation((page: number) =>
      Promise.resolve({
        total: 4,
        page,
        perPage: 2,
        hasMore: page < 3,
        latestSyncAt: null,
        items: localPages[page] ?? [],
      }),
    );

    const first = await getFeed({ page: 1, perPage: 2 });
    expect(first.items.map((item) => item.id)).toEqual(['a1', 'fansdb:b1']);

    const second = await getFeed({
      page: 2,
      perPage: 2,
      cursor: first.nextCursor!,
    });
    expect(second.items.map((item) => item.id)).toEqual(['a2', 'fansdb:b2']);
    expect(second.items[0].sources).toContain('STASH');
    expect(second.items[0].matchReasons).toEqual(['CROSS_REFERENCE']);
    expect(libraryScenes.getScenesFeed).toHaveBeenCalledTimes(2);

    const third = await getFeed({
      page: 3,
      perPage: 2,
      cursor: second.nextCursor!,
    });
    expect(third.items.map((item) => item.id)).toEqual([
      'stash:l2',
      'stash:l3',
    ]);
    expect(libraryScenes.getScenesFeed).toHaveBeenCalledTimes(3);
    expect(third.limited).toBeUndefined();
  });

  it('stops a source that returns an empty page before a known positive total', async () => {
    const catalog = Array.from({ length: 100 }, (_, index) =>
      scene(
        `stall-${String(index + 1).padStart(3, '0')}`,
        `2026-11-${String(28 - (index % 28)).padStart(2, '0')}`,
        { title: `Stall scene ${index + 1}` },
      ),
    );
    tpdbAdapter.getScenesBySort.mockImplementation(
      (config: { page: number }) =>
        config.page === 1
          ? Promise.resolve({
              total: catalog.length,
              scenes: catalog.slice(0, 30),
            })
          : Promise.resolve({ total: catalog.length, scenes: [] }),
    );

    const first = await getFeed({ page: 1 });
    expect(first.items).toHaveLength(24);
    expect(first.hasMore).toBe(true);

    const second = await getFeed({
      page: 2,
      cursor: first.nextCursor!,
    });
    expect(second.items).toHaveLength(6);
    expect(second.hasMore).toBe(false);
    expect(second.totalKind).toBe('ESTIMATED');
    expect(second.coverage).toContainEqual({
      source: 'TPDB',
      state: 'DEGRADED',
      reason: 'INCOMPLETE',
    });
    expect(
      tpdbAdapter.getScenesBySort.mock.calls.map(([config]) => [
        config.page,
        config.perPage,
      ]),
    ).toEqual([
      [1, 24],
      [2, 24],
    ]);

    const terminal = await getFeed({
      page: 3,
      cursor: second.nextCursor!,
    });
    expect(terminal.items).toEqual([]);
    expect(terminal.hasMore).toBe(false);
    expect(tpdbAdapter.getScenesBySort).toHaveBeenCalledTimes(2);
  });

  it('keeps a genuinely empty TRENDING combined feed healthy instead of a local fault', async () => {
    tpdbTrendingService.getTrendingScenesFeed.mockResolvedValue({
      total: 0,
      scenes: [],
      trendingStatus: {
        provider: 'TPDB',
        state: 'READY',
        trackedCount: 0,
        rankedCount: 0,
        lastUpdatedAt: null,
        lastError: null,
      },
    });

    const response = await getFeed({ page: 1, sort: 'TRENDING' });

    expect(response.items).toEqual([]);
    expect(response.coverage).toEqual([
      { source: 'STASHDB', state: 'OK' },
      { source: 'FANSDB', state: 'OK' },
      { source: 'TPDB', state: 'OK' },
      { source: 'STASH', state: 'OK' },
    ]);
    expect(response.totalKind).toBe('EXACT');
  });

  it('reports the remaining 429 wait on passive pages instead of restarting the full wait', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-12T12:00:00.000Z'));
    tpdbAdapter.getScenesBySort.mockRejectedValue(
      Object.assign(new Error('upstream 429'), { retryAfterMs: 60_000 }),
    );

    const first = await getFeed({ page: 1 });
    expect(first.coverage).toContainEqual({
      source: 'TPDB',
      state: 'FAILED',
      reason: 'RATE_LIMITED',
      retryAfterMs: 60_000,
    });

    jest.setSystemTime(Date.now() + 20_000);
    const passive = await getFeed({
      page: 2,
      cursor: first.nextCursor!,
    });
    expect(passive.coverage).toContainEqual({
      source: 'TPDB',
      state: 'FAILED',
      reason: 'RATE_LIMITED',
      retryAfterMs: 40_000,
    });
  });

  it('returns 410 without touching a provider for expired, mismatched, restarted and deep cursors', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-12T12:00:00.000Z'));
    tpdbAdapter.getScenesBySort.mockImplementation(
      (config: { page: number; perPage: number }) =>
        Promise.resolve({
          total: tpdbCatalog.length,
          scenes: pageSlice(tpdbCatalog, config.page, config.perPage),
        }),
    );

    const first = await getFeed({ page: 1 });
    const cursor = first.nextCursor!;

    const callsAfterFirst = totalProviderCalls();
    await expect(getFeed({ page: 3, cursor })).rejects.toBeInstanceOf(
      GoneException,
    );
    await expect(
      getFeed({ page: 2, cursor, sort: 'TITLE' }),
    ).rejects.toBeInstanceOf(GoneException);
    await expect(
      getFeed({ page: 2, cursor: 'not-a-real-cursor' }),
    ).rejects.toBeInstanceOf(GoneException);
    expect(totalProviderCalls()).toBe(callsAfterFirst);

    const restarted = buildService();
    await expect(
      restarted.getScenesFeed(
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
        undefined,
        { cursor },
      ),
    ).rejects.toBeInstanceOf(GoneException);
    expect(totalProviderCalls()).toBe(callsAfterFirst);

    jest.setSystemTime(Date.now() + SCENES_COMBINED_LIMITS.cursorTtlMs + 1_000);
    await expect(getFeed({ page: 2, cursor })).rejects.toBeInstanceOf(
      GoneException,
    );
    expect(totalProviderCalls()).toBe(callsAfterFirst);

    await expect(getFeed({ page: 11 })).rejects.toBeInstanceOf(GoneException);
    expect(totalProviderCalls()).toBe(callsAfterFirst);
  });

  it('marks a corroborated cross-source duplicate with honest metadata provenance', async () => {
    const pair = uncorroboratedPair({
      title: 'Corroborated Shared Title',
      studioName: 'Studio One',
      stashdbDuration: 600,
      fansdbDuration: 600,
    });
    mockProviderPair(pair);

    const response = await getFeed({ page: 1 });

    expect(response.items).toHaveLength(1);
    expect(response.items[0]).toMatchObject({
      id: pair.stashdb.id,
      source: 'STASHDB',
      sources: ['STASHDB', 'FANSDB'],
      matchReasons: ['SCENE_METADATA'],
    });
    expect(response.total).toBe(1);
    // A merged pair can never prove an exact raw total across sources.
    expect(response.totalKind).toBe('ESTIMATED');
  });

  it('keeps a same-title/date pair with a conflicting substring studio distinct', async () => {
    stashdbAdapter.getScenesBySort.mockImplementation(
      (config: { baseUrl: string }) =>
        config.baseUrl.includes('fansdb')
          ? Promise.resolve({
              total: 1,
              scenes: [
                scene('fansdb-substring', '2026-12-06', {
                  title: 'Shared Studio Conflict',
                  studioName: 'Studio One Extended',
                  duration: 600,
                  performerNames: ['Jane Doe'],
                }),
              ],
            })
          : Promise.resolve({
              total: 1,
              scenes: [
                scene('stashdb-substring', '2026-12-06', {
                  title: 'Shared Studio Conflict',
                  studioName: 'Studio One',
                  duration: 600,
                  performerNames: ['Jane Doe'],
                }),
              ],
            }),
    );

    const response = await getFeed({ page: 1 });

    expect(response.items.map((item) => item.id)).toEqual([
      'stashdb-substring',
      'fansdb:fansdb-substring',
    ]);
    expect(response.items.map((item) => item.matchReasons)).toEqual([
      undefined,
      undefined,
    ]);
    expect(response.total).toBe(2);
  });

  it('keeps two providers with the same generic title and date when no studio corroborates a duplicate', async () => {
    const pair = uncorroboratedPair();
    mockProviderPair(pair);

    const response = await getFeed({ page: 1 });

    expect(response.items.map((item) => item.id)).toEqual([
      pair.stashdb.id,
      `fansdb:${pair.fansdb.id}`,
    ]);
    expect(response.items.map((item) => item.source)).toEqual([
      'STASHDB',
      'FANSDB',
    ]);
    expect(response.items.map((item) => item.duration)).toEqual([600, 900]);
    expect(response.items.map((item) => item.matchReasons)).toEqual([
      undefined,
      undefined,
    ]);
    expect(response.total).toBe(2);
    expect(response.totalKind).toBe('EXACT');
    expect(response.hasMore).toBe(false);
  });

  it('keeps both uncorroborated providers across a perPage=1 cursor sequence', async () => {
    const pair = uncorroboratedPair();
    mockProviderPair(pair);

    const first = await getFeed({ page: 1, perPage: 1 });
    expect(first.items.map((item) => item.id)).toEqual([pair.stashdb.id]);
    expect(first.items).toHaveLength(1);
    expect(first.hasMore).toBe(true);
    expect(first.total).toBe(2);

    const second = await getFeed({
      page: 2,
      perPage: 1,
      cursor: first.nextCursor!,
    });
    expect(second.items.map((item) => item.id)).toEqual([
      `fansdb:${pair.fansdb.id}`,
    ]);
    expect(second.items.map((item) => item.source)).toEqual(['FANSDB']);
    expect(second.hasMore).toBe(false);
    expect(second.total).toBe(2);
    expect(second.totalKind).toBe('EXACT');

    const callsAfterSecond = totalProviderCalls();
    const terminal = await getFeed({
      page: 3,
      perPage: 1,
      cursor: second.nextCursor!,
    });
    expect(terminal.items).toEqual([]);
    expect(terminal.hasMore).toBe(false);
    expect(terminal.total).toBe(2);
    expect(totalProviderCalls()).toBe(callsAfterSecond);
  });

  it('keeps cross-provider rows that share only a short title and date', async () => {
    const pair = uncorroboratedPair({ title: 'Go' });
    mockProviderPair(pair);

    const response = await getFeed({ page: 1 });

    expect(response.items.map((item) => item.id)).toEqual([
      pair.stashdb.id,
      `fansdb:${pair.fansdb.id}`,
    ]);
    expect(response.items.map((item) => item.title)).toEqual(['Go', 'Go']);
    expect(response.items.map((item) => item.source)).toEqual([
      'STASHDB',
      'FANSDB',
    ]);
  });

  it('keeps cross-provider rows whose shared studio name is too short to corroborate', async () => {
    const pair = uncorroboratedPair({ studioName: 'AB' });
    mockProviderPair(pair);

    const response = await getFeed({ page: 1 });

    expect(response.items.map((item) => item.id)).toEqual([
      pair.stashdb.id,
      `fansdb:${pair.fansdb.id}`,
    ]);
    expect(response.items.map((item) => item.studio)).toEqual(['AB', 'AB']);
    expect(response.items.map((item) => item.source)).toEqual([
      'STASHDB',
      'FANSDB',
    ]);
  });

  it('keeps an unrelated local Stash row that mirrors a catalog title and date without a link', async () => {
    const title = 'Local Mirror Title';
    const date = '2026-12-03';
    const catalogRow = scene('stashdb-local-twin', date, {
      title,
      studioId: null,
      studioName: null,
      duration: 600,
      performerNames: ['Catalog Only Performer'],
      sourceUrls: ['https://source.fixture/stashdb/local-twin'],
    });
    stashdbAdapter.getScenesBySort.mockImplementation(
      (config: { baseUrl: string }) =>
        Promise.resolve(
          config.baseUrl.includes('fansdb')
            ? { total: 0, scenes: [] }
            : { total: 1, scenes: [catalogRow] },
        ),
    );
    libraryScenes.getScenesFeed.mockImplementation(
      (page: number, perPage: number) =>
        Promise.resolve({
          total: 1,
          page,
          perPage,
          hasMore: false,
          latestSyncAt: null,
          items: page === 1 ? [localScene('local-mirror', title, date)] : [],
        }),
    );

    const response = await getFeed({ page: 1 });

    expect(response.items.map((item) => item.id)).toEqual([
      catalogRow.id,
      'stash:local-mirror',
    ]);
    expect(response.items.map((item) => item.source)).toEqual([
      'STASHDB',
      'STASH',
    ]);
    expect(response.total).toBe(2);
    expect(response.totalKind).toBe('EXACT');
  });
});
