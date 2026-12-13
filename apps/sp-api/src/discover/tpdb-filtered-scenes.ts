import { BadRequestException } from '@nestjs/common';
import {
  TPDB_SCENES_MAX_PERFORMER_FANOUT,
  type TpdbAdapter,
} from '../providers/tpdb/tpdb.adapter';
import type {
  StashdbAdapterSceneFeedConfig,
  StashdbScene,
  StashdbSceneFeedFavorites,
  StashdbSceneFeedSort,
  StashdbSortDirection,
  StashdbTrendingScenesResult,
} from '../providers/stashdb/stashdb.adapter';

/**
 * Hard limits for a single filtered TPDB scene query. They are exported so the
 * caller can reason about truncation without reaching into the implementation.
 *
 * Every fetch is one `getScenesBySort` call. A cold, non-numeric performer
 * identity inside that call needs one extra `/performers/:id` lookup before its
 * page, so the HTTP request count for one query can reach twice the logical
 * page-fetch budget (`maxFetches`), while concurrent HTTP stays at the three
 * adapter calls the helper allows. Numeric or cached identities need one HTTP
 * request per fetch.
 */
export const TPDB_FILTERED_SCENES_LIMITS = {
  /** ThePornDB rejects scene per_page values above 25. */
  pageSize: 25,
  /** Shared page-fetch budget across every identity stream of one call. */
  maxFetches: 16,
  /** Never run more than three adapter calls at once. */
  maxConcurrentFetches: 3,
  /** Union/intersection is defined for at most four explicit performers. */
  maxExplicitPerformers: TPDB_SCENES_MAX_PERFORMER_FANOUT,
} as const;

/** Favorite native ids supplied by the caller for `config.favorites`. */
export interface TpdbFilteredScenesFavorites {
  performerIds: string[];
  studioIds: string[];
}

/**
 * Optional caller budget. The helper always applies its own hard caps first, so
 * a caller can lower the work but never raise it above the exported limits.
 */
export interface TpdbFilteredScenesBudget {
  /** Page fetches allowed across all streams (1..16). Defaults to 16. */
  maxFetches?: number;
  /** Concurrent adapter calls (1..3). Defaults to 3. */
  maxConcurrentFetches?: number;
  /** Epoch-millisecond deadline checked before every fetch batch. */
  deadlineAt?: number;
  /** Clock used for `deadlineAt`; defaults to `Date.now`. */
  now?: () => number;
}

type SupportedSort = Extract<
  StashdbSceneFeedSort,
  'DATE' | 'TITLE' | 'CREATED_AT' | 'UPDATED_AT'
>;

type PerformerMode = 'AND' | 'OR';

interface NormalizedRequest {
  page: number;
  perPage: number;
  sort: SupportedSort;
  direction: StashdbSortDirection;
  performerIds: string[];
  studioIds: string[];
  tagFilter?: { tagIds: string[]; mode: 'AND' | 'OR' };
  performerMode: PerformerMode;
  favoritesMode?: StashdbSceneFeedFavorites;
  favoritePerformerIds: string[];
  favoriteStudioIds: string[];
}

interface StreamPlan {
  config: StashdbAdapterSceneFeedConfig;
}

interface GroupPlan {
  mode: PerformerMode;
  streams: StreamPlan[];
}

interface StreamState {
  plan: StreamPlan;
  nextPage: number;
  scenes: StashdbScene[];
  seen: Set<string>;
  complete: boolean;
  truncated: boolean;
  anomaly: boolean;
  totalKnown: boolean;
  upstreamTotal: number | null;
}

interface PageEvidence {
  scenes: StashdbScene[];
  ids: string[];
  /** Upstream total, or null when the provider did not report a usable one. */
  count: number | null;
  malformed: boolean;
  adapterIncomplete: boolean;
}

interface GroupResult {
  scenes: Map<string, StashdbScene>;
  complete: boolean;
  totalKnown: boolean;
  /** A complete group proved empty, so any intersection with it is empty. */
  emptyProven: boolean;
}

interface FetchBudget {
  remaining: number;
  maxConcurrentFetches: number;
  deadlineAt: number | null;
  now: () => number;
}

const SUPPORTED_SORTS: readonly SupportedSort[] = [
  'DATE',
  'TITLE',
  'CREATED_AT',
  'UPDATED_AT',
];

const FAVORITES_MODES: readonly StashdbSceneFeedFavorites[] = [
  'ALL',
  'PERFORMER',
  'STUDIO',
];

/**
 * Fetch a TPDB scene page with one tag/studio filter, one to four performers
 * combined with union or intersection, and optional performer/studio favorites.
 *
 * A single identity stream (unfiltered, one performer, one studio, or exactly
 * one favorite identity) keeps the normal paged feed fast path: only the pages
 * needed for the requested slice are fetched. More than one stream is fully
 * enumerated inside the hard budget, merged by native scene id, sorted locally
 * and then sliced, because a stable global order cannot be proven from partial
 * streams.
 *
 * Recovery contract:
 * - `incomplete: true` or `totalKnown: false` means the page or its total must
 *   not be presented as exact. Retry the same call with a fresh budget; the
 *   helper keeps no cursor and caches nothing.
 * - A complete page slice (no `incomplete`) may be cached for that page only.
 * - Upstream errors, including `TpdbRateLimitError`, are propagated. Honor
 *   `retryAfterMs` before retrying; no partial result is returned on failure.
 * - Favorites are applied only when `config.favorites` is set. Missing favorite
 *   lists mean an empty favorite set, never an unfiltered fallback.
 */
export async function getTpdbFilteredScenes(
  adapter: Pick<TpdbAdapter, 'getScenesBySort'>,
  config: StashdbAdapterSceneFeedConfig,
  favorites?: TpdbFilteredScenesFavorites,
  budget?: TpdbFilteredScenesBudget,
): Promise<StashdbTrendingScenesResult> {
  const request = normalizeRequest(config, favorites);
  const fetchBudget = normalizeBudget(budget);

  const tagFilter = request.tagFilter;
  const makeStream = (
    performerIds: string[],
    studioIds: string[],
  ): StreamPlan => ({
    config: {
      baseUrl: config.baseUrl,
      ...(config.apiKey !== undefined ? { apiKey: config.apiKey } : {}),
      page: 1,
      perPage: TPDB_FILTERED_SCENES_LIMITS.pageSize,
      sort: request.sort,
      direction: request.direction,
      ...(tagFilter ? { tagFilter: { ...tagFilter } } : {}),
      ...(performerIds.length > 0
        ? { performerIds: [...performerIds], performerMode: 'OR' as const }
        : {}),
      ...(studioIds.length > 0 ? { studioIds: [...studioIds] } : {}),
    },
  });

  const performerFavorites =
    request.favoritesMode === 'PERFORMER' || request.favoritesMode === 'ALL';
  const studioFavorites =
    request.favoritesMode === 'STUDIO' || request.favoritesMode === 'ALL';
  const hasStudioFavoriteStreams =
    studioFavorites && request.favoriteStudioIds.length > 0;
  const favoriteStreams: StreamPlan[] = [];
  if (request.favoritesMode && performerFavorites) {
    for (const performerId of request.favoritePerformerIds) {
      favoriteStreams.push(makeStream([performerId], request.studioIds));
    }
  }
  if (request.favoritesMode && studioFavorites) {
    for (const studioId of request.favoriteStudioIds) {
      favoriteStreams.push(makeStream([], [studioId]));
    }
  }

  if (request.favoritesMode && favoriteStreams.length === 0) {
    // An empty favorite set is a true zero, even with explicit filters.
    return { total: 0, scenes: [] };
  }

  const explicitGroupStreams: StreamPlan[] =
    request.performerIds.length > 0
      ? request.performerIds.map((performerId) =>
          makeStream([performerId], request.studioIds),
        )
      : [makeStream([], request.studioIds)];

  const needsExplicitGroup =
    request.performerIds.length > 0 ||
    request.favoritesMode === undefined ||
    (request.studioIds.length > 0 && hasStudioFavoriteStreams);

  const groups: GroupPlan[] = [];
  if (needsExplicitGroup) {
    groups.push({
      mode: request.performerIds.length > 0 ? request.performerMode : 'OR',
      streams: explicitGroupStreams,
    });
  }
  if (favoriteStreams.length > 0) {
    groups.push({ mode: 'OR', streams: favoriteStreams });
  }

  if (groups.length === 1 && groups[0].streams.length === 1) {
    return runFastPath(adapter, groups[0].streams[0], request, fetchBudget);
  }

  return runMergedPath(adapter, groups, request, fetchBudget);
}

function normalizeRequest(
  config: StashdbAdapterSceneFeedConfig,
  favorites?: TpdbFilteredScenesFavorites,
): NormalizedRequest {
  if (!SUPPORTED_SORTS.includes(config.sort as SupportedSort)) {
    throw new BadRequestException(
      `ThePornDB filtered scenes do not support the ${config.sort} sort. Use DATE, TITLE, CREATED_AT or UPDATED_AT.`,
    );
  }
  const sort = config.sort as SupportedSort;

  const direction = config.direction ?? 'DESC';
  if (direction !== 'ASC' && direction !== 'DESC') {
    throw new BadRequestException(
      'ThePornDB filtered scenes direction must be ASC or DESC.',
    );
  }

  if (!Number.isInteger(config.page) || config.page < 1) {
    throw new BadRequestException(
      'ThePornDB filtered scenes page must be a positive integer.',
    );
  }
  if (!Number.isInteger(config.perPage) || config.perPage < 1) {
    throw new BadRequestException(
      'ThePornDB filtered scenes perPage must be a positive integer.',
    );
  }

  const performerIds = normalizeIds(config.performerIds);
  if (performerIds.length > TPDB_FILTERED_SCENES_LIMITS.maxExplicitPerformers) {
    throw new BadRequestException(
      `ThePornDB filtered scenes support at most ${TPDB_FILTERED_SCENES_LIMITS.maxExplicitPerformers} explicit performers.`,
    );
  }

  const studioIds = normalizeIds(config.studioIds);
  if (studioIds.length > 1) {
    throw new BadRequestException(
      'ThePornDB filtered scenes support at most one studio filter.',
    );
  }
  rejectNetworkFilters(studioIds, 'studio');

  const rawTagIds = normalizeIds(config.tagFilter?.tagIds);
  if (rawTagIds.length > 1) {
    throw new BadRequestException(
      'ThePornDB filtered scenes support at most one tag filter.',
    );
  }
  const tagMode = config.tagFilter?.mode ?? 'OR';
  if (tagMode !== 'OR' && tagMode !== 'AND') {
    throw new BadRequestException(
      'ThePornDB filtered scenes tag mode must be OR or AND.',
    );
  }
  const tagFilter =
    rawTagIds.length > 0
      ? { tagIds: [rawTagIds[0]], mode: tagMode }
      : undefined;

  const performerMode = config.performerMode ?? 'OR';
  if (performerMode !== 'OR' && performerMode !== 'AND') {
    throw new BadRequestException(
      'ThePornDB filtered scenes performer mode must be OR or AND.',
    );
  }

  if (
    config.favorites !== undefined &&
    !FAVORITES_MODES.includes(config.favorites)
  ) {
    throw new BadRequestException(
      'ThePornDB filtered scenes favorites must be ALL, PERFORMER or STUDIO.',
    );
  }

  if (normalizeIds(config.favoriteNetworkIds).length > 0) {
    throw new BadRequestException(
      'ThePornDB filtered scenes do not support favorite network filters.',
    );
  }

  const favoritePerformerIds =
    config.favorites !== undefined ? normalizeIds(favorites?.performerIds) : [];
  const favoriteStudioIds =
    config.favorites !== undefined ? normalizeIds(favorites?.studioIds) : [];
  rejectNetworkFilters(favoriteStudioIds, 'favorite studio');

  return {
    page: config.page,
    perPage: config.perPage,
    sort,
    direction,
    performerIds,
    studioIds,
    ...(tagFilter ? { tagFilter } : {}),
    performerMode,
    ...(config.favorites !== undefined
      ? { favoritesMode: config.favorites }
      : {}),
    favoritePerformerIds,
    favoriteStudioIds,
  };
}

function rejectNetworkFilters(ids: readonly string[], label: string): void {
  if (ids.some((id) => /^network:/i.test(id))) {
    throw new BadRequestException(
      `ThePornDB filtered scenes do not support network: ${label} filters.`,
    );
  }
}

function normalizeIds(ids: readonly string[] | undefined): string[] {
  if (!Array.isArray(ids)) {
    return [];
  }
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of ids) {
    if (typeof raw !== 'string') {
      continue;
    }
    const id = raw.trim();
    if (!id || seen.has(id)) {
      continue;
    }
    seen.add(id);
    result.push(id);
  }
  return result;
}

function normalizeBudget(budget?: TpdbFilteredScenesBudget): FetchBudget {
  const requestedFetches = budget?.maxFetches;
  if (
    requestedFetches !== undefined &&
    (!Number.isInteger(requestedFetches) || requestedFetches < 1)
  ) {
    throw new BadRequestException(
      'ThePornDB filtered scenes maxFetches must be a positive integer.',
    );
  }
  const requestedConcurrency = budget?.maxConcurrentFetches;
  if (
    requestedConcurrency !== undefined &&
    (!Number.isInteger(requestedConcurrency) || requestedConcurrency < 1)
  ) {
    throw new BadRequestException(
      'ThePornDB filtered scenes maxConcurrentFetches must be a positive integer.',
    );
  }
  const deadlineAt = budget?.deadlineAt;
  if (
    deadlineAt !== undefined &&
    (typeof deadlineAt !== 'number' || !Number.isFinite(deadlineAt))
  ) {
    throw new BadRequestException(
      'ThePornDB filtered scenes deadlineAt must be a finite epoch millisecond value.',
    );
  }
  const now = budget?.now ?? Date.now;
  if (typeof now !== 'function') {
    throw new BadRequestException(
      'ThePornDB filtered scenes now must be a clock function.',
    );
  }

  return {
    remaining: Math.min(
      requestedFetches ?? TPDB_FILTERED_SCENES_LIMITS.maxFetches,
      TPDB_FILTERED_SCENES_LIMITS.maxFetches,
    ),
    maxConcurrentFetches: Math.min(
      requestedConcurrency ?? TPDB_FILTERED_SCENES_LIMITS.maxConcurrentFetches,
      TPDB_FILTERED_SCENES_LIMITS.maxConcurrentFetches,
    ),
    deadlineAt: deadlineAt ?? null,
    now,
  };
}

function budgetAvailable(budget: FetchBudget): boolean {
  if (budget.remaining <= 0) {
    return false;
  }
  return budget.deadlineAt === null || budget.now() < budget.deadlineAt;
}

function takeFetch(budget: FetchBudget): boolean {
  if (!budgetAvailable(budget)) {
    return false;
  }
  budget.remaining -= 1;
  return true;
}

async function runFastPath(
  adapter: Pick<TpdbAdapter, 'getScenesBySort'>,
  stream: StreamPlan,
  request: NormalizedRequest,
  budget: FetchBudget,
): Promise<StashdbTrendingScenesResult> {
  if (request.perPage <= TPDB_FILTERED_SCENES_LIMITS.pageSize) {
    return runDirectPage(adapter, stream, request, budget);
  }
  return runAlignedWindow(adapter, stream, request, budget);
}

/**
 * A single native page needs no local merge when it fits the provider limit.
 * The adapter already applies the upstream order, count and page slice.
 */
async function runDirectPage(
  adapter: Pick<TpdbAdapter, 'getScenesBySort'>,
  stream: StreamPlan,
  request: NormalizedRequest,
  budget: FetchBudget,
): Promise<StashdbTrendingScenesResult> {
  if (!takeFetch(budget)) {
    return unavailableResult();
  }

  const result = await adapter.getScenesBySort({
    ...stream.config,
    page: request.page,
    perPage: request.perPage,
  });
  const evidence = readPage(result, request.perPage);
  const offset = (request.page - 1) * request.perPage;
  const count = evidence.count;
  let incomplete = evidence.malformed || evidence.adapterIncomplete;

  if (count !== null) {
    if (offset >= count) {
      if (evidence.scenes.length > 0) {
        incomplete = true;
      }
    } else if (evidence.scenes.length === 0) {
      incomplete = true;
    } else if (offset + evidence.scenes.length > count) {
      incomplete = true;
    } else if (
      evidence.scenes.length < request.perPage &&
      offset + evidence.scenes.length < count
    ) {
      incomplete = true;
    }
  }

  const totalKnown = count !== null && !incomplete;
  const pageScenes = evidence.scenes.slice(0, request.perPage);
  const total = totalKnown ? count : Math.max(count ?? 0, pageScenes.length);
  const pageResult: StashdbTrendingScenesResult = {
    total,
    scenes: pageScenes,
  };
  if (!totalKnown) {
    pageResult.totalKnown = false;
  }
  if (incomplete) {
    pageResult.incomplete = true;
  }
  return pageResult;
}

/**
 * A provider page is at most 25 rows, so a larger caller page is assembled
 * from the aligned 25-row pages that cover the requested window. Earlier pages
 * are never fetched, which keeps deep pages reachable inside the budget.
 */
async function runAlignedWindow(
  adapter: Pick<TpdbAdapter, 'getScenesBySort'>,
  stream: StreamPlan,
  request: NormalizedRequest,
  budget: FetchBudget,
): Promise<StashdbTrendingScenesResult> {
  const pageSize = TPDB_FILTERED_SCENES_LIMITS.pageSize;
  const offset = (request.page - 1) * request.perPage;
  const windowEnd = offset + request.perPage;
  const firstPage = Math.floor(offset / pageSize) + 1;
  const relativeStart = offset - (firstPage - 1) * pageSize;
  const relativeEnd = windowEnd - (firstPage - 1) * pageSize;
  const scenes: StashdbScene[] = [];
  const seen = new Set<string>();
  let page = firstPage;
  let previousIds: string[] | null = null;
  let reportedTotal: number | null = null;
  let totalKnown = true;
  let incomplete = false;
  let windowSatisfied = false;
  let exhausted = false;

  while (true) {
    if (!takeFetch(budget)) {
      incomplete = true;
      totalKnown = false;
      break;
    }

    const result = await adapter.getScenesBySort({
      ...stream.config,
      page,
      perPage: pageSize,
    });
    const evidence = readPage(result, pageSize);
    if (evidence.malformed || evidence.adapterIncomplete) {
      incomplete = true;
    }
    if (evidence.count === null) {
      totalKnown = false;
    } else if (reportedTotal === null) {
      reportedTotal = evidence.count;
    } else if (reportedTotal !== evidence.count) {
      incomplete = true;
      totalKnown = false;
    }

    const repeatsPrevious =
      previousIds !== null &&
      (sameIds(previousIds, evidence.ids) ||
        evidence.ids.some((id) => seen.has(id)));
    if (repeatsPrevious) {
      incomplete = true;
    }
    for (const scene of evidence.scenes) {
      if (seen.has(scene.id)) {
        continue;
      }
      seen.add(scene.id);
      scenes.push(scene);
    }

    if (evidence.malformed || evidence.adapterIncomplete) {
      break;
    }
    if (repeatsPrevious) {
      break;
    }

    if (evidence.count !== null) {
      if ((page - 1) * pageSize >= evidence.count) {
        if (evidence.scenes.length > 0) {
          incomplete = true;
        }
        exhausted = true;
        break;
      }
      if ((page - 1) * pageSize + evidence.scenes.length > evidence.count) {
        incomplete = true;
        exhausted = true;
        break;
      }
      if (page * pageSize >= evidence.count) {
        exhausted = true;
        break;
      }
      if (evidence.scenes.length < pageSize) {
        incomplete = true;
        break;
      }
    } else if (evidence.scenes.length < pageSize) {
      exhausted = true;
      break;
    }

    if (scenes.length >= relativeEnd) {
      windowSatisfied = true;
      break;
    }
    page += 1;
    previousIds = evidence.ids;
  }

  if (!windowSatisfied && !exhausted && !incomplete) {
    incomplete = true;
  }
  if (incomplete) {
    totalKnown = false;
  }

  const total =
    totalKnown && reportedTotal !== null
      ? reportedTotal
      : Math.max(
          (firstPage - 1) * pageSize + scenes.length,
          reportedTotal ?? 0,
        );
  const windowScenes = scenes.slice(
    relativeStart,
    relativeStart + request.perPage,
  );
  const pageResult: StashdbTrendingScenesResult = {
    total,
    scenes: windowScenes,
  };
  if (!totalKnown) {
    pageResult.totalKnown = false;
  }
  if (incomplete) {
    pageResult.incomplete = true;
  }
  return pageResult;
}

function unavailableResult(): StashdbTrendingScenesResult {
  return {
    total: 0,
    scenes: [],
    totalKnown: false,
    incomplete: true,
  };
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return (
    left.length === right.length &&
    left.every((id, index) => id === right[index])
  );
}

async function runMergedPath(
  adapter: Pick<TpdbAdapter, 'getScenesBySort'>,
  groups: GroupPlan[],
  request: NormalizedRequest,
  budget: FetchBudget,
): Promise<StashdbTrendingScenesResult> {
  const groupStates: StreamState[][] = [];
  const states: StreamState[] = [];
  for (const group of groups) {
    const streams: StreamState[] = [];
    for (const stream of group.streams) {
      const state: StreamState = {
        plan: stream,
        nextPage: 1,
        scenes: [],
        seen: new Set<string>(),
        complete: false,
        truncated: false,
        anomaly: false,
        totalKnown: true,
        upstreamTotal: null,
      };
      states.push(state);
      streams.push(state);
    }
    groupStates.push(streams);
  }

  const queue: StreamState[] = [...states];
  const concurrency = Math.min(
    budget.maxConcurrentFetches,
    TPDB_FILTERED_SCENES_LIMITS.maxConcurrentFetches,
    Math.max(1, budget.remaining),
  );

  while (queue.length > 0) {
    if (!budgetAvailable(budget)) {
      break;
    }
    const batchSize = Math.min(concurrency, budget.remaining, queue.length);
    if (batchSize <= 0) {
      break;
    }
    const batch = queue.splice(0, batchSize);
    let failed = false;
    let firstFailure: unknown;
    await Promise.all(
      batch.map(async (state) => {
        budget.remaining -= 1;
        try {
          const result = await adapter.getScenesBySort({
            ...state.plan.config,
            page: state.nextPage,
          });
          advanceStream(
            state,
            readPage(result, TPDB_FILTERED_SCENES_LIMITS.pageSize),
          );
        } catch (error) {
          // Record the first failure and let this batch settle before
          // rethrowing, so no provider request outlives the rejection and no
          // further batch starts.
          if (!failed) {
            failed = true;
            firstFailure = error;
          }
        }
      }),
    );
    if (failed) {
      throw firstFailure;
    }
    // Allocate the last few fetches in request order, regardless of latency.
    for (const state of batch) {
      if (!state.complete && !state.anomaly && !state.truncated) {
        state.nextPage += 1;
        queue.push(state);
      }
    }
  }

  for (const state of states) {
    if (!state.complete && !state.anomaly) {
      state.truncated = true;
    }
  }

  const groupResults = groups.map((group, groupIndex) =>
    combineGroup(group, groupStates[groupIndex]),
  );
  const combined = intersectGroups(groupResults);
  const sorted = sortScenes([...combined.scenes.values()], request);
  const offset = (request.page - 1) * request.perPage;
  const pageScenes = sorted.slice(offset, offset + request.perPage);
  const total = sorted.length;

  const result: StashdbTrendingScenesResult = {
    total,
    scenes: pageScenes,
  };
  if (!combined.totalKnown) {
    result.totalKnown = false;
  }
  if (!combined.complete) {
    result.totalKnown = false;
    result.incomplete = true;
  }
  return result;
}

/**
 * Read one upstream page, keeping only records that carry a usable native id.
 * A malformed payload never contributes rows but is always reported as
 * anomalous so the caller cannot mistake a partial page for an exact one.
 */
function readPage(
  result: StashdbTrendingScenesResult,
  pageSize: number,
): PageEvidence {
  const rawScenes = result.scenes as unknown;
  if (!Array.isArray(rawScenes)) {
    return {
      scenes: [],
      ids: [],
      count: readCount(result),
      malformed: true,
      adapterIncomplete: result.incomplete === true,
    };
  }

  const scenes: StashdbScene[] = [];
  const ids: string[] = [];
  const seen = new Set<string>();
  let malformed = rawScenes.length > pageSize;

  for (const entry of rawScenes) {
    const scene = entry as StashdbScene | null;
    if (
      !scene ||
      typeof scene.id !== 'string' ||
      scene.id.trim().length === 0
    ) {
      malformed = true;
      continue;
    }
    const id = scene.id.trim();
    if (seen.has(id)) {
      malformed = true;
      continue;
    }
    seen.add(id);
    ids.push(id);
    const title = typeof scene.title === 'string' ? scene.title : '';
    if (title !== scene.title) {
      malformed = true;
    }
    scenes.push(
      scene.id === id && title === scene.title
        ? scene
        : { ...scene, id, title },
    );
  }

  return {
    scenes,
    ids,
    count: readCount(result),
    malformed,
    adapterIncomplete: result.incomplete === true,
  };
}

function readCount(result: StashdbTrendingScenesResult): number | null {
  if (result.totalKnown === false) {
    return null;
  }
  if (
    typeof result.total === 'number' &&
    Number.isSafeInteger(result.total) &&
    result.total >= 0
  ) {
    return result.total;
  }
  return null;
}

function advanceStream(state: StreamState, evidence: PageEvidence): void {
  if (evidence.malformed || evidence.adapterIncomplete) {
    state.anomaly = true;
  }
  if (evidence.count === null) {
    state.totalKnown = false;
  } else if (state.upstreamTotal === null) {
    state.upstreamTotal = evidence.count;
  } else if (state.upstreamTotal !== evidence.count) {
    state.anomaly = true;
    state.totalKnown = false;
  }

  const repeatsPrevious =
    state.nextPage > 1 && evidence.ids.some((id) => state.seen.has(id));
  if (repeatsPrevious) {
    state.anomaly = true;
  }
  for (const scene of evidence.scenes) {
    if (state.seen.has(scene.id)) {
      continue;
    }
    state.seen.add(scene.id);
    state.scenes.push(scene);
  }

  if (state.anomaly) {
    return;
  }
  if (
    state.upstreamTotal !== null &&
    state.scenes.length > state.upstreamTotal
  ) {
    state.anomaly = true;
    return;
  }
  if (repeatsPrevious) {
    return;
  }

  if (evidence.count !== null) {
    if (state.scenes.length >= evidence.count) {
      state.complete = true;
      return;
    }
    if (evidence.scenes.length < TPDB_FILTERED_SCENES_LIMITS.pageSize) {
      // A short page before the declared total means rows were dropped.
      state.anomaly = true;
    }
    return;
  }

  if (evidence.scenes.length < TPDB_FILTERED_SCENES_LIMITS.pageSize) {
    state.complete = true;
  }
}

function combineGroup(group: GroupPlan, states: StreamState[]): GroupResult {
  if (group.mode === 'OR') {
    const scenes = new Map<string, StashdbScene>();
    for (const state of states) {
      for (const scene of state.scenes) {
        if (!scenes.has(scene.id)) {
          scenes.set(scene.id, scene);
        }
      }
    }
    const complete = states.every(
      (state) => state.complete && !state.anomaly && !state.truncated,
    );
    return {
      scenes,
      complete,
      totalKnown: complete && states.every((state) => state.totalKnown),
      emptyProven: complete && scenes.size === 0,
    };
  }

  const provenEmpty = states.find(
    (state) =>
      state.complete &&
      !state.anomaly &&
      !state.truncated &&
      state.scenes.length === 0,
  );
  if (provenEmpty) {
    return {
      scenes: new Map<string, StashdbScene>(),
      complete: true,
      totalKnown: true,
      emptyProven: true,
    };
  }

  if (states.length === 0) {
    return {
      scenes: new Map<string, StashdbScene>(),
      complete: false,
      totalKnown: false,
      emptyProven: false,
    };
  }

  const scenes = new Map<string, StashdbScene>();
  for (const scene of states[0].scenes) {
    if (states.slice(1).every((state) => state.seen.has(scene.id))) {
      scenes.set(scene.id, scene);
    }
  }
  const complete = states.every(
    (state) => state.complete && !state.anomaly && !state.truncated,
  );
  return {
    scenes,
    complete,
    totalKnown: complete && states.every((state) => state.totalKnown),
    emptyProven: false,
  };
}

function intersectGroups(groups: GroupResult[]): GroupResult {
  if (groups.length === 0) {
    return {
      scenes: new Map<string, StashdbScene>(),
      complete: true,
      totalKnown: true,
      emptyProven: true,
    };
  }
  if (groups.some((group) => group.emptyProven)) {
    return {
      scenes: new Map<string, StashdbScene>(),
      complete: true,
      totalKnown: true,
      emptyProven: true,
    };
  }

  const [first, ...rest] = groups;
  const scenes = new Map<string, StashdbScene>();
  for (const [id, scene] of first.scenes) {
    if (rest.every((group) => group.scenes.has(id))) {
      scenes.set(id, scene);
    }
  }
  const complete = groups.every((group) => group.complete);
  return {
    scenes,
    complete,
    totalKnown: complete && groups.every((group) => group.totalKnown),
    emptyProven: complete && scenes.size === 0,
  };
}

function sortScenes(
  scenes: StashdbScene[],
  request: NormalizedRequest,
): StashdbScene[] {
  const direction = request.direction === 'ASC' ? 1 : -1;
  const sorted = [...scenes];

  if (request.sort === 'CREATED_AT' || request.sort === 'UPDATED_AT') {
    const keys = new Map<string, number>();
    for (const scene of sorted) {
      const key = sortTimestamp(scene, request.sort);
      if (key === null) {
        throw new BadRequestException(
          `ThePornDB scene ${scene.id} does not expose a normalized ${request.sort === 'CREATED_AT' ? 'createdAt' : 'updatedAt'} value, so merged streams cannot be sorted by ${request.sort}.`,
        );
      }
      keys.set(scene.id, key);
    }
    sorted.sort((a, b) => {
      const aKey = keys.get(a.id) as number;
      const bKey = keys.get(b.id) as number;
      if (aKey !== bKey) {
        return (aKey - bKey) * direction;
      }
      return a.id.localeCompare(b.id);
    });
    return sorted;
  }

  if (request.sort === 'TITLE') {
    sorted.sort((a, b) => {
      const comparison = a.title.localeCompare(b.title);
      if (comparison !== 0) {
        return comparison * direction;
      }
      return a.id.localeCompare(b.id);
    });
    return sorted;
  }

  sorted.sort((a, b) => {
    const aDate = sortDate(a);
    const bDate = sortDate(b);
    if (aDate !== bDate) {
      if (!aDate) {
        return 1;
      }
      if (!bDate) {
        return -1;
      }
      return aDate.localeCompare(bDate) * direction;
    }
    return a.id.localeCompare(b.id);
  });
  return sorted;
}

function sortDate(scene: StashdbScene): string {
  for (const raw of [scene.releaseDate, scene.productionDate, scene.date]) {
    if (typeof raw !== 'string') {
      continue;
    }
    const match = /^(\d{4}-\d{2}-\d{2})/.exec(raw.trim());
    if (match) {
      return match[1];
    }
  }
  return '';
}

type TimestampScene = StashdbScene & {
  createdAt?: unknown;
  updatedAt?: unknown;
  created_at?: unknown;
  updated_at?: unknown;
  created?: unknown;
  updated?: unknown;
};

function sortTimestamp(
  scene: StashdbScene,
  sort: 'CREATED_AT' | 'UPDATED_AT',
): number | null {
  const record = scene as TimestampScene;
  const raw =
    sort === 'CREATED_AT'
      ? (record.createdAt ?? record.created_at ?? record.created)
      : (record.updatedAt ?? record.updated_at ?? record.updated);

  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw;
  }
  if (typeof raw !== 'string') {
    return null;
  }
  const normalized = raw.trim();
  if (!normalized) {
    return null;
  }
  if (/^\d+$/.test(normalized)) {
    const numeric = Number(normalized);
    return Number.isFinite(numeric) ? numeric : null;
  }
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}
