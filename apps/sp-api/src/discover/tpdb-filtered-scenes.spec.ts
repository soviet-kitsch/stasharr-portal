import { BadRequestException } from '@nestjs/common';
import type {
  StashdbAdapterSceneFeedConfig,
  StashdbScene,
  StashdbTrendingScenesResult,
} from '../providers/stashdb/stashdb.adapter';
import {
  getTpdbFilteredScenes,
  TPDB_FILTERED_SCENES_LIMITS,
  type TpdbFilteredScenesBudget,
  type TpdbFilteredScenesFavorites,
} from './tpdb-filtered-scenes';

type SceneOverrides = Partial<StashdbScene> & Record<string, unknown>;

function makeScene(id: string, overrides: SceneOverrides = {}): StashdbScene {
  return {
    id,
    title: `Scene ${id}`,
    details: null,
    imageUrl: null,
    studioId: null,
    studioName: null,
    studioImageUrl: null,
    date: '2026-01-01',
    releaseDate: '2026-01-01',
    productionDate: null,
    duration: 600,
    ...overrides,
  } as StashdbScene;
}

function makeScenes(
  prefix: string,
  count: number,
  overrides?: (index: number) => SceneOverrides,
): StashdbScene[] {
  return Array.from({ length: count }, (_, index) =>
    makeScene(`${prefix}-${index}`, overrides?.(index) ?? {}),
  );
}

function baseConfig(
  overrides: Partial<StashdbAdapterSceneFeedConfig> = {},
): StashdbAdapterSceneFeedConfig {
  return {
    baseUrl: 'https://api.theporndb.net',
    apiKey: 'test-token',
    page: 1,
    perPage: 24,
    sort: 'DATE',
    direction: 'DESC',
    ...overrides,
  };
}

function identityOf(config: StashdbAdapterSceneFeedConfig): string {
  const performerId = config.performerIds?.[0];
  if (performerId) {
    return `performer:${performerId}`;
  }
  const studioId = config.studioIds?.[0];
  if (studioId) {
    return `studio:${studioId}`;
  }
  return 'all';
}

function filterCatalog(
  scenes: StashdbScene[],
  config: StashdbAdapterSceneFeedConfig,
): StashdbScene[] {
  let result = scenes;
  const studioId = config.studioIds?.[0];
  if (studioId) {
    result = result.filter((scene) => scene.studioId === studioId);
  }
  const tagId = config.tagFilter?.tagIds[0];
  if (tagId) {
    result = result.filter((scene) =>
      (scene as StashdbScene & { tagIds?: string[] }).tagIds?.includes(tagId),
    );
  }
  return result;
}

interface ResolverOptions {
  totalKnown?: boolean | ((identity: string) => boolean);
  total?: (identity: string, catalog: StashdbScene[]) => number;
  pageScenes?: (args: {
    identity: string;
    page: number;
    catalog: StashdbScene[];
    pageScenes: StashdbScene[];
  }) => StashdbScene[];
  repeatFirstPage?: boolean;
  ignorePaging?: boolean;
  adapterIncomplete?: boolean;
}

type PageResolver = (
  config: StashdbAdapterSceneFeedConfig,
) => StashdbTrendingScenesResult;

function createResolver(
  catalogs: Record<string, StashdbScene[]>,
  options: ResolverOptions = {},
): PageResolver {
  return (config) => {
    const identity = identityOf(config);
    const catalog = filterCatalog(catalogs[identity] ?? [], config);
    const requestPerPage = Math.max(1, config.perPage);
    const start = (config.page - 1) * requestPerPage;
    let scenes = catalog.slice(start, start + requestPerPage);
    if (options.repeatFirstPage) {
      scenes = catalog.slice(0, requestPerPage);
    }
    if (options.ignorePaging) {
      scenes = catalog;
    }
    if (options.pageScenes) {
      scenes = options.pageScenes({
        identity,
        page: config.page,
        catalog,
        pageScenes: scenes,
      });
    }
    const totalKnown =
      typeof options.totalKnown === 'function'
        ? options.totalKnown(identity)
        : (options.totalKnown ?? true);
    return {
      total: options.total ? options.total(identity, catalog) : catalog.length,
      scenes,
      totalKnown,
      ...(options.adapterIncomplete ? { incomplete: true } : {}),
    };
  };
}

interface CallRecord {
  identity: string;
  page: number;
  perPage: number;
  config: StashdbAdapterSceneFeedConfig;
}

interface FakeAdapterOptions {
  failOnCall?: number;
  onCall?: () => void;
}

function createFakeAdapter(
  resolver: PageResolver,
  options: FakeAdapterOptions = {},
) {
  const calls: CallRecord[] = [];
  let active = 0;
  let maxActive = 0;
  let callCount = 0;

  const getScenesBySort = jest.fn(
    async (
      config: StashdbAdapterSceneFeedConfig,
    ): Promise<StashdbTrendingScenesResult> => {
      callCount += 1;
      if (options.failOnCall === callCount) {
        throw new Error('upstream failure');
      }
      active += 1;
      maxActive = Math.max(maxActive, active);
      options.onCall?.();
      try {
        await Promise.resolve();
        const payload = resolver(config);
        calls.push({
          identity: identityOf(config),
          page: config.page,
          perPage: config.perPage,
          config,
        });
        return payload;
      } finally {
        active -= 1;
      }
    },
  );

  return {
    adapter: { getScenesBySort },
    getScenesBySort,
    calls,
    get maxActive(): number {
      return maxActive;
    },
  };
}

function pagesFor(calls: CallRecord[], identity: string): number[] {
  return calls
    .filter((call) => call.identity === identity)
    .map((call) => call.page);
}

describe('getTpdbFilteredScenes', () => {
  describe('validation before upstream traffic', () => {
    it('rejects TRENDING and POPULARITY sorts', async () => {
      const fake = createFakeAdapter(createResolver({}));

      for (const sort of ['TRENDING', 'POPULARITY'] as const) {
        await expect(
          getTpdbFilteredScenes(fake.adapter, baseConfig({ sort })),
        ).rejects.toBeInstanceOf(BadRequestException);
      }
      expect(fake.getScenesBySort).not.toHaveBeenCalled();
    });

    it('rejects a second tag, a second studio, network filters and more than four performers', async () => {
      const invalidConfigs: Array<{
        config: StashdbAdapterSceneFeedConfig;
        favorites?: TpdbFilteredScenesFavorites;
      }> = [
        {
          config: baseConfig({
            tagFilter: { tagIds: ['t1', 't2'], mode: 'AND' },
          }),
        },
        { config: baseConfig({ studioIds: ['s1', 's2'] }) },
        { config: baseConfig({ studioIds: ['network:1'] }) },
        {
          config: baseConfig({
            performerIds: ['1', '2', '3', '4', '5'],
          }),
        },
        {
          config: baseConfig({
            favorites: 'ALL',
            favoriteNetworkIds: ['network:1'],
          }),
        },
        {
          config: baseConfig({ favorites: 'ALL' }),
          favorites: { performerIds: [], studioIds: ['network:2'] },
        },
      ];

      for (const entry of invalidConfigs) {
        const fake = createFakeAdapter(createResolver({}));
        await expect(
          getTpdbFilteredScenes(fake.adapter, entry.config, entry.favorites),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(fake.getScenesBySort).not.toHaveBeenCalled();
      }
    });

    it('rejects invalid paging, direction, favorites and budget values', async () => {
      const invalidBudgets: TpdbFilteredScenesBudget[] = [
        { maxFetches: 0 },
        { maxConcurrentFetches: 0 },
        { deadlineAt: Number.NaN },
      ];

      for (const budget of invalidBudgets) {
        const fake = createFakeAdapter(createResolver({}));
        await expect(
          getTpdbFilteredScenes(fake.adapter, baseConfig(), undefined, budget),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(fake.getScenesBySort).not.toHaveBeenCalled();
      }

      const fake = createFakeAdapter(createResolver({}));
      await expect(
        getTpdbFilteredScenes(
          fake.adapter,
          baseConfig({
            direction: 'SIDEWAYS' as unknown as 'ASC',
          }),
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        getTpdbFilteredScenes(fake.adapter, baseConfig({ page: 0 })),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        getTpdbFilteredScenes(fake.adapter, baseConfig({ perPage: 0 })),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        getTpdbFilteredScenes(
          fake.adapter,
          baseConfig({ favorites: 'SOMETHING' as unknown as 'ALL' }),
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(fake.getScenesBySort).not.toHaveBeenCalled();
    });
  });

  describe('single-stream fast path', () => {
    it('serves the first unfiltered page with one upstream request', async () => {
      const catalog = makeScenes('s', 100);
      const fake = createFakeAdapter(createResolver({ all: catalog }));

      const result = await getTpdbFilteredScenes(fake.adapter, baseConfig());

      expect(fake.calls).toHaveLength(1);
      expect(fake.calls[0]).toMatchObject({
        identity: 'all',
        page: 1,
        perPage: 24,
      });
      expect(result.total).toBe(100);
      expect(result.totalKnown).toBeUndefined();
      expect(result.incomplete).toBeUndefined();
      expect(result.scenes.map((scene) => scene.id)).toEqual(
        catalog.slice(0, 24).map((scene) => scene.id),
      );
    });

    it('serves a later page with one upstream request', async () => {
      const catalog = makeScenes('s', 100);
      const fake = createFakeAdapter(createResolver({ all: catalog }));

      const result = await getTpdbFilteredScenes(
        fake.adapter,
        baseConfig({ page: 3, perPage: 24 }),
      );

      expect(fake.calls.map((call) => call.page)).toEqual([3]);
      expect(result.total).toBe(100);
      expect(result.scenes.map((scene) => scene.id)).toEqual(
        catalog.slice(48, 72).map((scene) => scene.id),
      );
    });

    it('serves a deep page without fetching earlier pages', async () => {
      const catalog = makeScenes('s', 1000);
      const fake = createFakeAdapter(createResolver({ all: catalog }));

      const result = await getTpdbFilteredScenes(
        fake.adapter,
        baseConfig({ page: 40, perPage: 24 }),
      );

      expect(fake.calls.map((call) => call.page)).toEqual([40]);
      expect(result.total).toBe(1000);
      expect(result.scenes.map((scene) => scene.id)).toEqual(
        catalog.slice(936, 960).map((scene) => scene.id),
      );
    });

    it('assembles a perPage above the provider limit from aligned pages', async () => {
      const catalog = makeScenes('s', 100);
      const fake = createFakeAdapter(createResolver({ all: catalog }));

      const result = await getTpdbFilteredScenes(
        fake.adapter,
        baseConfig({ page: 1, perPage: 50 }),
      );

      expect(fake.calls.map((call) => call.page)).toEqual([1, 2]);
      expect(result.total).toBe(100);
      expect(result.scenes.map((scene) => scene.id)).toEqual(
        catalog.slice(0, 50).map((scene) => scene.id),
      );
    });

    it('assembles a later over-limit page from its aligned window', async () => {
      const catalog = makeScenes('s', 100);
      const fake = createFakeAdapter(createResolver({ all: catalog }));

      const result = await getTpdbFilteredScenes(
        fake.adapter,
        baseConfig({ page: 2, perPage: 50 }),
      );

      expect(fake.calls.map((call) => call.page)).toEqual([3, 4]);
      expect(result.total).toBe(100);
      expect(result.scenes.map((scene) => scene.id)).toEqual(
        catalog.slice(50, 100).map((scene) => scene.id),
      );
    });

    it('serves one performer through the fast path even in AND mode', async () => {
      const catalog = makeScenes('p', 100);
      const fake = createFakeAdapter(
        createResolver({ 'performer:10': catalog }),
      );

      const result = await getTpdbFilteredScenes(
        fake.adapter,
        baseConfig({ performerIds: ['10'], performerMode: 'AND' }),
      );

      expect(fake.calls).toHaveLength(1);
      expect(fake.calls[0]?.config.performerIds).toEqual(['10']);
      expect(result.total).toBe(100);
      expect(result.incomplete).toBeUndefined();
    });

    it('forwards one tag and one studio filter unchanged', async () => {
      const catalog = makeScenes('st', 10, () => ({
        studioId: 'S1',
        tagIds: ['T1'],
      }));
      const fake = createFakeAdapter(createResolver({ 'studio:S1': catalog }));

      const result = await getTpdbFilteredScenes(
        fake.adapter,
        baseConfig({
          studioIds: ['S1'],
          tagFilter: { tagIds: ['T1'], mode: 'AND' },
        }),
      );

      expect(fake.calls).toHaveLength(1);
      expect(fake.calls[0]?.config.studioIds).toEqual(['S1']);
      expect(fake.calls[0]?.config.tagFilter).toEqual({
        tagIds: ['T1'],
        mode: 'AND',
      });
      expect(result.total).toBe(10);
    });
  });

  describe('multi-performer union and intersection', () => {
    it('unions two identical 100-scene catalogs across every page without duplicates', async () => {
      const shared = makeScenes('shared', 100);
      const fake = createFakeAdapter(
        createResolver({
          'performer:1': shared,
          'performer:2': shared,
        }),
      );

      const result = await getTpdbFilteredScenes(
        fake.adapter,
        baseConfig({ performerIds: ['1', '2'], performerMode: 'OR' }),
      );

      expect(fake.calls).toHaveLength(8);
      expect(pagesFor(fake.calls, 'performer:1')).toEqual([1, 2, 3, 4]);
      expect(pagesFor(fake.calls, 'performer:2')).toEqual([1, 2, 3, 4]);
      expect(result.total).toBe(100);
      expect(result.totalKnown).toBeUndefined();
      expect(result.incomplete).toBeUndefined();
      expect(new Set(result.scenes.map((scene) => scene.id)).size).toBe(
        result.scenes.length,
      );
      expect(result.scenes).toHaveLength(24);
    });

    it('intersects two identical 100-scene catalogs across every page', async () => {
      const shared = makeScenes('shared', 100);
      const fake = createFakeAdapter(
        createResolver({
          'performer:1': shared,
          'performer:2': shared,
        }),
      );

      const result = await getTpdbFilteredScenes(
        fake.adapter,
        baseConfig({ performerIds: ['1', '2'], performerMode: 'AND' }),
      );

      expect(fake.calls).toHaveLength(8);
      expect(result.total).toBe(100);
      expect(result.incomplete).toBeUndefined();
      const catalogIds = new Set(shared.map((scene) => scene.id));
      expect(result.scenes.every((scene) => catalogIds.has(scene.id))).toBe(
        true,
      );
    });

    it('unions two disjoint 100-scene catalogs to 200 unique ids', async () => {
      const left = makeScenes('a', 100);
      const right = makeScenes('b', 100);
      const fake = createFakeAdapter(
        createResolver({
          'performer:1': left,
          'performer:2': right,
        }),
      );

      const result = await getTpdbFilteredScenes(
        fake.adapter,
        baseConfig({ performerIds: ['1', '2'], performerMode: 'OR' }),
      );

      expect(result.total).toBe(200);
      expect(result.incomplete).toBeUndefined();
      expect(result.scenes).toHaveLength(24);
      expect(
        result.scenes.every(
          (scene) =>
            left.some((entry) => entry.id === scene.id) ||
            right.some((entry) => entry.id === scene.id),
        ),
      ).toBe(true);
    });

    it('returns exact zero for two disjoint catalogs in AND mode', async () => {
      const fake = createFakeAdapter(
        createResolver({
          'performer:1': makeScenes('a', 100),
          'performer:2': makeScenes('b', 100),
        }),
      );

      const result = await getTpdbFilteredScenes(
        fake.adapter,
        baseConfig({ performerIds: ['1', '2'], performerMode: 'AND' }),
      );

      expect(result.total).toBe(0);
      expect(result.scenes).toEqual([]);
      expect(result.totalKnown).toBeUndefined();
      expect(result.incomplete).toBeUndefined();
    });

    it('deduplicates overlapping ids into one union', async () => {
      const left = makeScenes('shared', 60);
      const right = Array.from({ length: 60 }, (_, index) =>
        makeScene(`shared-${index + 40}`),
      );
      const fake = createFakeAdapter(
        createResolver({
          'performer:1': left,
          'performer:2': right,
        }),
      );

      const result = await getTpdbFilteredScenes(
        fake.adapter,
        baseConfig({ performerIds: ['1', '2'], performerMode: 'OR' }),
      );

      expect(result.total).toBe(100);
      expect(fake.calls).toHaveLength(6);
    });
  });

  describe('deterministic sorting', () => {
    it('sorts DATE by direction, keeps nulls last and breaks ties by id', async () => {
      const left = [
        makeScene('b', { date: '2026-01-01', releaseDate: '2026-01-01' }),
        makeScene('c', { date: '2025-01-01', releaseDate: '2025-01-01' }),
      ];
      const right = [
        makeScene('a', { date: '2026-01-01', releaseDate: '2026-01-01' }),
        makeScene('d', { date: null, releaseDate: null }),
      ];

      const descending = await getTpdbFilteredScenes(
        createFakeAdapter(
          createResolver({ 'performer:1': left, 'performer:2': right }),
        ).adapter,
        baseConfig({
          performerIds: ['1', '2'],
          sort: 'DATE',
          direction: 'DESC',
        }),
      );
      expect(descending.scenes.map((scene) => scene.id)).toEqual([
        'a',
        'b',
        'c',
        'd',
      ]);

      const ascending = await getTpdbFilteredScenes(
        createFakeAdapter(
          createResolver({ 'performer:1': left, 'performer:2': right }),
        ).adapter,
        baseConfig({
          performerIds: ['1', '2'],
          sort: 'DATE',
          direction: 'ASC',
        }),
      );
      expect(ascending.scenes.map((scene) => scene.id)).toEqual([
        'c',
        'a',
        'b',
        'd',
      ]);
    });

    it('sorts TITLE by direction and breaks ties by id', async () => {
      const left = [
        makeScene('z', { title: 'Alpha' }),
        makeScene('m', { title: 'Beta' }),
      ];
      const right = [
        makeScene('a', { title: 'Alpha' }),
        makeScene('n', { title: 'Gamma' }),
      ];

      const ascending = await getTpdbFilteredScenes(
        createFakeAdapter(
          createResolver({ 'performer:1': left, 'performer:2': right }),
        ).adapter,
        baseConfig({
          performerIds: ['1', '2'],
          sort: 'TITLE',
          direction: 'ASC',
        }),
      );
      expect(ascending.scenes.map((scene) => scene.id)).toEqual([
        'a',
        'z',
        'm',
        'n',
      ]);

      const descending = await getTpdbFilteredScenes(
        createFakeAdapter(
          createResolver({ 'performer:1': left, 'performer:2': right }),
        ).adapter,
        baseConfig({
          performerIds: ['1', '2'],
          sort: 'TITLE',
          direction: 'DESC',
        }),
      );
      expect(descending.scenes.map((scene) => scene.id)).toEqual([
        'n',
        'm',
        'a',
        'z',
      ]);
    });

    it('sorts CREATED_AT from normalized timestamps', async () => {
      const left = [
        makeScene('old', { createdAt: '2024-01-01T00:00:00.000Z' }),
        makeScene('new', { createdAt: '2026-01-01T00:00:00.000Z' }),
      ];
      const right = [
        makeScene('mid', { createdAt: '2025-01-01T00:00:00.000Z' }),
      ];

      const result = await getTpdbFilteredScenes(
        createFakeAdapter(
          createResolver({ 'performer:1': left, 'performer:2': right }),
        ).adapter,
        baseConfig({ performerIds: ['1', '2'], sort: 'CREATED_AT' }),
      );

      expect(result.scenes.map((scene) => scene.id)).toEqual([
        'new',
        'mid',
        'old',
      ]);
    });

    it('sorts UPDATED_AT from normalized timestamps', async () => {
      const left = [
        makeScene('old', { updatedAt: '2024-06-01T00:00:00.000Z' }),
        makeScene('new', { updatedAt: '2026-06-01T00:00:00.000Z' }),
      ];
      const right = [
        makeScene('mid', { updatedAt: '2025-06-01T00:00:00.000Z' }),
      ];

      const result = await getTpdbFilteredScenes(
        createFakeAdapter(
          createResolver({ 'performer:1': left, 'performer:2': right }),
        ).adapter,
        baseConfig({ performerIds: ['1', '2'], sort: 'UPDATED_AT' }),
      );

      expect(result.scenes.map((scene) => scene.id)).toEqual([
        'new',
        'mid',
        'old',
      ]);
    });

    it('rejects CREATED_AT when merged scenes do not expose timestamps', async () => {
      const fake = createFakeAdapter(
        createResolver({
          'performer:1': [makeScene('one')],
          'performer:2': [makeScene('two')],
        }),
      );

      await expect(
        getTpdbFilteredScenes(
          fake.adapter,
          baseConfig({ performerIds: ['1', '2'], sort: 'CREATED_AT' }),
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('favorites', () => {
    it('returns a true zero with no upstream calls for empty favorites', async () => {
      for (const favoritesMode of ['ALL', 'PERFORMER', 'STUDIO'] as const) {
        const fake = createFakeAdapter(createResolver({}));
        const result = await getTpdbFilteredScenes(
          fake.adapter,
          baseConfig({ favorites: favoritesMode, performerIds: ['1'] }),
          { performerIds: [], studioIds: [] },
        );

        expect(result).toEqual({ total: 0, scenes: [] });
        expect(fake.getScenesBySort).not.toHaveBeenCalled();
      }
    });

    it('unions favorite performers', async () => {
      const fake = createFakeAdapter(
        createResolver({
          'performer:FA': makeScenes('fa', 3),
          'performer:FB': makeScenes('fb', 2),
        }),
      );

      const result = await getTpdbFilteredScenes(
        fake.adapter,
        baseConfig({ favorites: 'PERFORMER' }),
        { performerIds: ['FA', 'FB'], studioIds: [] },
      );

      expect(fake.calls).toHaveLength(2);
      expect(result.total).toBe(5);
      expect(result.incomplete).toBeUndefined();
    });

    it('unions favorite studios', async () => {
      const fake = createFakeAdapter(
        createResolver({
          'studio:S1': makeScenes('s1', 3, () => ({ studioId: 'S1' })),
          'studio:S2': makeScenes('s2', 2, () => ({ studioId: 'S2' })),
        }),
      );

      const result = await getTpdbFilteredScenes(
        fake.adapter,
        baseConfig({ favorites: 'STUDIO' }),
        { performerIds: [], studioIds: ['S1', 'S2'] },
      );

      expect(result.total).toBe(5);
      expect(result.incomplete).toBeUndefined();
    });

    it('unions favorite performers and studios for ALL and deduplicates ids', async () => {
      const fake = createFakeAdapter(
        createResolver({
          'performer:FA': [makeScene('shared-1'), makeScene('only-p')],
          'studio:S1': [
            makeScene('shared-1', { studioId: 'S1' }),
            makeScene('only-s', { studioId: 'S1' }),
          ],
        }),
      );

      const result = await getTpdbFilteredScenes(
        fake.adapter,
        baseConfig({ favorites: 'ALL' }),
        { performerIds: ['FA'], studioIds: ['S1'] },
      );

      expect(result.total).toBe(3);
      expect(result.scenes.map((scene) => scene.id).sort()).toEqual([
        'only-p',
        'only-s',
        'shared-1',
      ]);
    });

    it('intersects favorites with an explicit performer filter without leaking', async () => {
      const fake = createFakeAdapter(
        createResolver({
          'performer:FA': [makeScene('a1'), makeScene('a2')],
          'performer:FB': [makeScene('b1')],
          'performer:FC': [makeScene('a2'), makeScene('c1')],
        }),
      );

      const result = await getTpdbFilteredScenes(
        fake.adapter,
        baseConfig({
          favorites: 'PERFORMER',
          performerIds: ['FC'],
        }),
        { performerIds: ['FA', 'FB'], studioIds: [] },
      );

      expect(fake.calls).toHaveLength(3);
      expect(result.total).toBe(1);
      expect(result.scenes.map((scene) => scene.id)).toEqual(['a2']);
      expect(result.incomplete).toBeUndefined();
    });

    it('returns zero when the explicit performer is not a favorite', async () => {
      const fake = createFakeAdapter(
        createResolver({
          'performer:FA': [makeScene('a1')],
          'performer:FC': [makeScene('c1')],
        }),
      );

      const result = await getTpdbFilteredScenes(
        fake.adapter,
        baseConfig({
          favorites: 'PERFORMER',
          performerIds: ['FC'],
        }),
        { performerIds: ['FA'], studioIds: [] },
      );

      expect(result.total).toBe(0);
      expect(result.scenes).toEqual([]);
      expect(result.incomplete).toBeUndefined();
    });

    it('intersects favorite studios with an explicit studio filter', async () => {
      const fake = createFakeAdapter(
        createResolver({
          'studio:S1': makeScenes('s1', 3, () => ({ studioId: 'S1' })),
          'studio:S2': makeScenes('s2', 2, () => ({ studioId: 'S2' })),
        }),
      );

      const result = await getTpdbFilteredScenes(
        fake.adapter,
        baseConfig({
          favorites: 'STUDIO',
          studioIds: ['S2'],
        }),
        { performerIds: [], studioIds: ['S1', 'S2'] },
      );

      expect(result.total).toBe(2);
      expect(result.scenes.every((scene) => scene.studioId === 'S2')).toBe(
        true,
      );
      expect(result.incomplete).toBeUndefined();
    });

    it('applies an explicit studio inside a single favorite performer stream', async () => {
      const fake = createFakeAdapter(
        createResolver({
          'performer:FA': [
            makeScene('a-s1', { studioId: 'S1' }),
            makeScene('a-s2', { studioId: 'S2' }),
          ],
        }),
      );

      const result = await getTpdbFilteredScenes(
        fake.adapter,
        baseConfig({
          favorites: 'PERFORMER',
          studioIds: ['S1'],
        }),
        { performerIds: ['FA'], studioIds: [] },
      );

      expect(fake.calls).toHaveLength(1);
      expect(fake.calls[0]?.config.studioIds).toEqual(['S1']);
      expect(result.total).toBe(1);
      expect(result.scenes.map((scene) => scene.id)).toEqual(['a-s1']);
    });

    it('does not add a redundant studio stream when ALL has no studio favorites', async () => {
      const fake = createFakeAdapter(
        createResolver({
          'performer:FA': [
            makeScene('a-s1', { studioId: 'S1' }),
            makeScene('a-s2', { studioId: 'S2' }),
          ],
        }),
      );

      const result = await getTpdbFilteredScenes(
        fake.adapter,
        baseConfig({
          favorites: 'ALL',
          studioIds: ['S1'],
        }),
        { performerIds: ['FA'], studioIds: [] },
      );

      expect(fake.calls).toHaveLength(1);
      expect(result.total).toBe(1);
      expect(result.scenes.map((scene) => scene.id)).toEqual(['a-s1']);
    });
  });

  describe('incomplete evidence and budgets', () => {
    it('reports missing upstream counts as totalKnown false without claiming incompleteness', async () => {
      const shared = makeScenes('mc', 30);
      const fake = createFakeAdapter(
        createResolver(
          { 'performer:1': shared, 'performer:2': shared },
          { totalKnown: false },
        ),
      );

      const result = await getTpdbFilteredScenes(
        fake.adapter,
        baseConfig({ performerIds: ['1', '2'] }),
      );

      expect(fake.calls).toHaveLength(4);
      expect(result.total).toBe(30);
      expect(result.totalKnown).toBe(false);
      expect(result.incomplete).toBeUndefined();
    });

    it('stops at the caller budget and qualifies the partial result', async () => {
      const fake = createFakeAdapter(
        createResolver({
          'performer:1': makeScenes('a', 100),
          'performer:2': makeScenes('b', 100),
        }),
      );

      const result = await getTpdbFilteredScenes(
        fake.adapter,
        baseConfig({ performerIds: ['1', '2'] }),
        undefined,
        { maxFetches: 4 },
      );

      expect(fake.calls).toHaveLength(4);
      expect(result.total).toBe(100);
      expect(result.totalKnown).toBe(false);
      expect(result.incomplete).toBe(true);
      expect(new Set(result.scenes.map((scene) => scene.id)).size).toBe(
        result.scenes.length,
      );
    });

    it('allocates the last fetch to the same stream when responses arrive in reverse order', async () => {
      const resolve = createResolver({
        'performer:1': makeScenes('a', 100),
        'performer:2': makeScenes('b', 100),
      });
      const run = (slowId: string) =>
        getTpdbFilteredScenes(
          {
            async getScenesBySort(config) {
              if (config.performerIds?.[0] === slowId) await Promise.resolve();
              return resolve(config);
            },
          },
          baseConfig({ performerIds: ['1', '2'], page: 2 }),
          undefined,
          { maxFetches: 3 },
        );

      const first = await run('1');
      expect(first.incomplete).toBe(true);
      expect(first.scenes).toHaveLength(24);
      expect(await run('2')).toEqual(first);
    });

    it('never exceeds the hard fetch cap even when the caller asks for more', async () => {
      const fake = createFakeAdapter(
        createResolver({
          'performer:1': makeScenes('a', 1000),
          'performer:2': makeScenes('b', 1000),
        }),
      );

      const result = await getTpdbFilteredScenes(
        fake.adapter,
        baseConfig({ performerIds: ['1', '2'] }),
        undefined,
        { maxFetches: 100 },
      );

      expect(fake.calls).toHaveLength(TPDB_FILTERED_SCENES_LIMITS.maxFetches);
      expect(result.incomplete).toBe(true);
      expect(result.totalKnown).toBe(false);
    });

    it('never returns an unqualified partial intersection', async () => {
      const shared = makeScenes('shared', 100);
      const fake = createFakeAdapter(
        createResolver({
          'performer:1': shared,
          'performer:2': shared,
        }),
      );

      const result = await getTpdbFilteredScenes(
        fake.adapter,
        baseConfig({ performerIds: ['1', '2'], performerMode: 'AND' }),
        undefined,
        { maxFetches: 4 },
      );

      expect(fake.calls).toHaveLength(4);
      expect(result.total).toBe(50);
      expect(result.totalKnown).toBe(false);
      expect(result.incomplete).toBe(true);
    });

    it('cancels before traffic when the deadline already passed', async () => {
      const fake = createFakeAdapter(
        createResolver({ all: makeScenes('all', 100) }),
      );

      const result = await getTpdbFilteredScenes(
        fake.adapter,
        baseConfig({ page: 2 }),
        undefined,
        { deadlineAt: 0, now: () => 0 },
      );

      expect(fake.getScenesBySort).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        total: 0,
        scenes: [],
        totalKnown: false,
        incomplete: true,
      });
    });

    it('stops between batches when the deadline is reached', async () => {
      const clock = { value: 0 };
      const fake = createFakeAdapter(
        createResolver({
          'performer:1': makeScenes('shared', 100),
          'performer:2': makeScenes('shared', 100),
          'performer:3': makeScenes('shared', 100),
          'performer:4': makeScenes('shared', 100),
        }),
        {
          onCall: () => {
            clock.value += 1;
          },
        },
      );

      const result = await getTpdbFilteredScenes(
        fake.adapter,
        baseConfig({
          performerIds: ['1', '2', '3', '4'],
          performerMode: 'OR',
        }),
        undefined,
        { deadlineAt: 2, now: () => clock.value },
      );

      expect(fake.calls).toHaveLength(3);
      expect(result.incomplete).toBe(true);
      expect(result.totalKnown).toBe(false);
    });

    it('keeps upstream concurrency at three or fewer', async () => {
      const shared = makeScenes('shared', 100);
      const fake = createFakeAdapter(
        createResolver({
          'performer:1': shared,
          'performer:2': shared,
          'performer:3': shared,
          'performer:4': shared,
        }),
      );

      const result = await getTpdbFilteredScenes(
        fake.adapter,
        baseConfig({
          performerIds: ['1', '2', '3', '4'],
          performerMode: 'OR',
        }),
        undefined,
        { maxConcurrentFetches: 10 },
      );

      expect(fake.maxActive).toBe(3);
      expect(fake.calls).toHaveLength(16);
      expect(result.total).toBe(100);
      expect(result.incomplete).toBeUndefined();
    });

    it('lets the caller lower concurrency without changing the fetch budget', async () => {
      const fake = createFakeAdapter(
        createResolver({
          'performer:1': makeScenes('a', 100),
          'performer:2': makeScenes('b', 100),
        }),
      );

      const result = await getTpdbFilteredScenes(
        fake.adapter,
        baseConfig({ performerIds: ['1', '2'] }),
        undefined,
        { maxConcurrentFetches: 1 },
      );

      expect(fake.maxActive).toBe(1);
      expect(fake.calls).toHaveLength(8);
      expect(result.total).toBe(200);
      expect(result.incomplete).toBeUndefined();
    });

    it('settles the in-flight batch before rethrowing and starts no new work', async () => {
      const identities: string[] = [];
      let active = 0;
      let maxActive = 0;
      const getScenesBySort = jest.fn(
        async (
          config: StashdbAdapterSceneFeedConfig,
        ): Promise<StashdbTrendingScenesResult> => {
          const identity = identityOf(config);
          identities.push(identity);
          active += 1;
          maxActive = Math.max(maxActive, active);
          try {
            await Promise.resolve();
            if (identity === 'performer:2') {
              throw new Error('upstream failure');
            }
            return { total: 0, scenes: [] };
          } finally {
            active -= 1;
          }
        },
      );

      await expect(
        getTpdbFilteredScenes(
          { getScenesBySort },
          baseConfig({ performerIds: ['1', '2', '3', '4'] }),
        ),
      ).rejects.toThrow('upstream failure');

      expect(identities).toEqual(['performer:1', 'performer:2', 'performer:3']);
      expect(maxActive).toBe(3);
      expect(active).toBe(0);
      await Promise.resolve();
      expect(identities).toHaveLength(3);
    });

    it('detects repeated pages and never claims an exact total', async () => {
      const fake = createFakeAdapter(
        createResolver(
          {
            'performer:1': makeScenes('shared', 100),
            'performer:2': makeScenes('shared', 100),
          },
          { repeatFirstPage: true },
        ),
      );

      const result = await getTpdbFilteredScenes(
        fake.adapter,
        baseConfig({ performerIds: ['1', '2'] }),
      );

      expect(fake.calls).toHaveLength(4);
      expect(result.total).toBe(25);
      expect(result.totalKnown).toBe(false);
      expect(result.incomplete).toBe(true);
    });

    it('reports a malformed page as incomplete instead of returning a false exact result', async () => {
      const fake = createFakeAdapter(() => ({
        total: 10,
        scenes: null as unknown as StashdbScene[],
      }));

      const result = await getTpdbFilteredScenes(fake.adapter, baseConfig());

      expect(fake.calls).toHaveLength(1);
      expect(result.scenes).toEqual([]);
      expect(result.totalKnown).toBe(false);
      expect(result.incomplete).toBe(true);
    });

    it('keeps identifiable ids when only the title is malformed', async () => {
      const fake = createFakeAdapter(() => ({
        total: 2,
        scenes: [
          makeScene('with-title'),
          { id: 'without-title' } as unknown as StashdbScene,
        ],
      }));

      const result = await getTpdbFilteredScenes(fake.adapter, baseConfig());

      expect(result.scenes.map((scene) => scene.id)).toEqual([
        'with-title',
        'without-title',
      ]);
      expect(result.totalKnown).toBe(false);
      expect(result.incomplete).toBe(true);
    });

    it('treats an adapter-incomplete page as incomplete evidence', async () => {
      const fake = createFakeAdapter(
        createResolver(
          { all: makeScenes('partial', 10) },
          { adapterIncomplete: true },
        ),
      );

      const result = await getTpdbFilteredScenes(fake.adapter, baseConfig());

      expect(result.scenes).toHaveLength(10);
      expect(result.totalKnown).toBe(false);
      expect(result.incomplete).toBe(true);
    });

    it('rejects an overfull page instead of claiming an exact total', async () => {
      const fake = createFakeAdapter(
        createResolver(
          { all: makeScenes('overfull', 30) },
          { ignorePaging: true },
        ),
      );

      const result = await getTpdbFilteredScenes(fake.adapter, baseConfig());

      expect(fake.calls).toHaveLength(1);
      expect(result.scenes).toHaveLength(24);
      expect(new Set(result.scenes.map((scene) => scene.id)).size).toBe(
        result.scenes.length,
      );
      expect(result.totalKnown).toBe(false);
      expect(result.incomplete).toBe(true);
    });

    it('propagates an upstream failure and recovers on a fresh call', async () => {
      const catalog = makeScenes('recover', 100);
      const failing = createFakeAdapter(createResolver({ all: catalog }), {
        failOnCall: 1,
      });

      await expect(
        getTpdbFilteredScenes(failing.adapter, baseConfig()),
      ).rejects.toThrow('upstream failure');

      const healthy = createFakeAdapter(createResolver({ all: catalog }));
      const result = await getTpdbFilteredScenes(healthy.adapter, baseConfig());

      expect(result.total).toBe(100);
      expect(result.incomplete).toBeUndefined();
      expect(result.scenes).toHaveLength(24);
    });
  });
});
