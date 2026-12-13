import type { TpdbTrendingSceneCandidate } from '../providers/tpdb/tpdb.adapter';
import {
  compareTrendingScenes,
  computeSevenDayGrowth,
  isWithinReleaseWindow,
  matchesTrendingFilters,
  selectBoundedPool,
  subtractUtcDays,
  summarizeTrendingError,
} from './tpdb-trending.util';

function makeCandidate(
  overrides: Partial<TpdbTrendingSceneCandidate> & { id: string },
): TpdbTrendingSceneCandidate {
  return {
    title: `Scene ${overrides.id}`,
    description: null,
    imageUrl: null,
    studioId: null,
    studioName: null,
    studioImageUrl: null,
    studioNetworkId: null,
    releaseDate: '2026-12-01',
    duration: 900,
    sourceUrls: [],
    performerIds: [],
    performerNames: [],
    tagIds: [],
    phashSubmissions: 0,
    ...overrides,
  };
}

describe('tpdb-trending.util', () => {
  it('validates 90-day release window and rejects future or bogus dates', () => {
    const today = '2026-12-06';
    const cutoff = subtractUtcDays(today, 90);

    expect(isWithinReleaseWindow('2026-12-06', cutoff, today)).toBe(true);
    expect(isWithinReleaseWindow(cutoff, cutoff, today)).toBe(true);
    expect(isWithinReleaseWindow('2026-09-06', cutoff, today)).toBe(false);
    expect(isWithinReleaseWindow('2026-12-07', cutoff, today)).toBe(false);
    expect(isWithinReleaseWindow('2029-11-12', cutoff, today)).toBe(false);
    expect(isWithinReleaseWindow('not-a-date', cutoff, today)).toBe(false);
    expect(isWithinReleaseWindow(null, cutoff, today)).toBe(false);
  });

  it('computes 7-day growth with early-snapshot fallback and non-negative clamp', () => {
    expect(computeSevenDayGrowth([])).toEqual({
      latestPhashCount: 0,
      sevenDayGrowth: 0,
      snapshotCount: 0,
    });

    expect(
      computeSevenDayGrowth([
        { snapshotDate: '2026-12-05', phashSubmissions: 4 },
      ]),
    ).toEqual({
      latestPhashCount: 4,
      sevenDayGrowth: 0,
      snapshotCount: 1,
    });

    // Less than 7 days of history: falls back to first successful snapshot.
    expect(
      computeSevenDayGrowth([
        { snapshotDate: '2026-12-03', phashSubmissions: 2 },
        { snapshotDate: '2026-12-05', phashSubmissions: 7 },
        { snapshotDate: '2026-12-06', phashSubmissions: 10 },
      ]),
    ).toEqual({
      latestPhashCount: 10,
      sevenDayGrowth: 8,
      snapshotCount: 3,
      evidence: {
        baselineDate: '2026-12-03',
        latestObservationDate: '2026-12-06',
        observedDays: 3,
        growth: 8,
        confidence: 'EARLY',
      },
    });

    // Rolling 7+ day history: chooses newest snapshot <= latest - 7 days.
    expect(
      computeSevenDayGrowth([
        { snapshotDate: '2026-11-26', phashSubmissions: 1 },
        { snapshotDate: '2026-11-29', phashSubmissions: 5 },
        { snapshotDate: '2026-12-02', phashSubmissions: 14 },
        { snapshotDate: '2026-12-06', phashSubmissions: 22 },
      ]),
    ).toEqual({
      latestPhashCount: 22,
      sevenDayGrowth: 17,
      snapshotCount: 4,
      evidence: {
        baselineDate: '2026-11-29',
        latestObservationDate: '2026-12-06',
        observedDays: 7,
        growth: 17,
        confidence: 'SEVEN_DAY',
      },
    });

    // Clamps negative growth cleanly when upstream hash count drops.
    expect(
      computeSevenDayGrowth([
        { snapshotDate: '2026-12-01', phashSubmissions: 9 },
        { snapshotDate: '2026-12-06', phashSubmissions: 7 },
      ]),
    ).toEqual({
      latestPhashCount: 7,
      sevenDayGrowth: 0,
      snapshotCount: 2,
      evidence: {
        baselineDate: '2026-12-01',
        latestObservationDate: '2026-12-06',
        observedDays: 5,
        growth: 0,
        confidence: 'EARLY',
      },
    });
  });

  it('bounds pool prioritizing PHASH-active scenes and previously tracked zero-hash scenes', () => {
    const today = '2026-12-06';
    const cutoff = subtractUtcDays(today, 90);
    const pool = selectBoundedPool(
      [
        makeCandidate({
          id: 'future',
          releaseDate: '2029-01-01',
          phashSubmissions: 99,
        }),
        makeCandidate({
          id: 'old',
          releaseDate: '2026-01-01',
          phashSubmissions: 99,
        }),
        makeCandidate({
          id: 'zero-new',
          releaseDate: '2026-12-06',
          phashSubmissions: 0,
        }),
        makeCandidate({
          id: 'zero-tracked',
          releaseDate: '2026-12-02',
          phashSubmissions: 0,
        }),
        makeCandidate({
          id: 'active-low',
          releaseDate: '2026-12-05',
          phashSubmissions: 3,
        }),
        makeCandidate({
          id: 'active-high',
          releaseDate: '2026-12-01',
          phashSubmissions: 12,
        }),
      ],
      cutoff,
      today,
      3,
      new Set(['zero-tracked']),
    );

    expect(pool.map((item) => item.id)).toEqual([
      'active-high',
      'active-low',
      'zero-tracked',
    ]);
  });

  it('filters scenes by studio/network, performer OR/AND, tag OR/AND, and favorites', () => {
    const scene = {
      studioId: 'studio-1',
      studioNetworkId: 'net-1',
      performerIds: ['perf-1', 'perf-2'],
      tagIds: ['tag-1', 'tag-2'],
    };

    expect(
      matchesTrendingFilters(scene, {
        studioIds: ['network:net-1'],
        performerIds: ['perf-1', 'perf-2'],
        performerMode: 'AND',
        tagFilter: { tagIds: ['tag-2', 'tag-9'], mode: 'OR' },
      }),
    ).toBe(true);

    expect(
      matchesTrendingFilters(scene, {
        performerIds: ['perf-1', 'perf-9'],
        performerMode: 'AND',
      }),
    ).toBe(false);

    expect(
      matchesTrendingFilters(scene, {
        tagFilter: { tagIds: ['tag-1', 'tag-9'], mode: 'AND' },
      }),
    ).toBe(false);

    expect(
      matchesTrendingFilters(scene, {
        favorites: 'STUDIO',
        favStudioIds: ['net-1'],
      }),
    ).toBe(true);

    expect(
      matchesTrendingFilters(scene, {
        favorites: 'PERFORMER',
        favPerformerIds: ['perf-9'],
      }),
    ).toBe(false);

    expect(
      matchesTrendingFilters(scene, {
        favorites: 'ALL',
        favPerformerIds: ['perf-2'],
        favStudioIds: [],
      }),
    ).toBe(true);
  });

  it('ranks by sevenDayGrowth and breaks ties by releaseDate descending', () => {
    const rows = [
      {
        tpdbSceneId: 'b',
        sevenDayGrowth: 5,
        releaseDate: '2026-12-01',
        latestPhashCount: 10,
      },
      {
        tpdbSceneId: 'a',
        sevenDayGrowth: 5,
        releaseDate: '2026-12-05',
        latestPhashCount: 8,
      },
      {
        tpdbSceneId: 'c',
        sevenDayGrowth: 9,
        releaseDate: '2026-11-20',
        latestPhashCount: 9,
      },
    ];

    expect(
      [...rows]
        .sort((x, y) => compareTrendingScenes(x, y, 'DESC'))
        .map((r) => r.tpdbSceneId),
    ).toEqual(['c', 'a', 'b']);
    expect(
      [...rows]
        .sort((x, y) => compareTrendingScenes(x, y, 'ASC'))
        .map((r) => r.tpdbSceneId),
    ).toEqual(['a', 'b', 'c']);
  });

  it('summarizes and redacts sync error strings', () => {
    expect(
      summarizeTrendingError(
        'Error: HTTP 502 with Bearer secret-token-123\n    at stack.ts:12',
      ),
    ).toBe('Error: HTTP 502 with Bearer [redacted]');
    expect(summarizeTrendingError(null)).toBeNull();
  });
});
