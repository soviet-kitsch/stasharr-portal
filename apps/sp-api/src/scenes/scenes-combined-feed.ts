import { createHash, randomBytes } from 'node:crypto';
import type { LibrarySceneFeedItemDto } from '../library/dto/library-scenes-feed.dto';
import {
  buildSceneSourceRef,
  isPlausibleSceneReleaseDate,
  normalizeComparableText,
  sceneEvidenceUrl,
  sceneSourcePriority,
  type DeduplicatableScene,
} from '../providers/catalog/catalog-dedup.util';
import type {
  CatalogProviderKey,
  DiscoverySource,
  DiscoverySourceFilter,
} from '../providers/catalog/catalog-provider.util';
import type {
  ScenesFeedCoverageDto,
  ScenesFeedCoverageReason,
  ScenesFeedResponseDto,
  ScenesFeedTotalKind,
} from './dto/scenes-feed.dto';
import type {
  SceneFavoritesFilter,
  SceneFeedSort,
  SceneTagMatchMode,
  SortDirection,
} from './dto/scenes-query.dto';

/** Optional cursor arguments accepted by `ScenesService.getScenesFeed`. */
export interface ScenesFeedOptions {
  cursor?: string;
  retryFailed?: boolean;
}

/**
 * Bounds for the combined feed. Every value keeps one request, one cursor and
 * the in-memory session table finite; none of them depend on a live provider.
 */
export const SCENES_COMBINED_LIMITS = {
  cursorTtlMs: 10 * 60_000,
  maxCursorSessions: 64,
  maxRowsPerSession: 12_000,
  maxTotalRows: 120_000,
  maxLegacyHints: 32,
  fetchTimeoutMs: 8_000,
  maxFetchesPerRequest: 12,
  maxFetchesPerSourcePerRequest: 6,
  maxLegacyDepthRows: 240,
  maxLegacyFetchesPerRequest: 24,
} as const;

export interface CombinedFeedRow extends DeduplicatableScene {
  /** 0-based position inside this source's own native order. */
  sequenceIndex: number;
  localItem?: LibrarySceneFeedItemDto;
}

export interface CombinedFeedSourceFailure {
  reason: ScenesFeedCoverageReason;
  retryable: boolean;
  retryAfterMs?: number;
  /** Epoch millis; requests must not fetch this source before it. */
  cooldownUntil?: number;
}

export interface CombinedFeedSourceState {
  source: DiscoverySource;
  providerKey: CatalogProviderKey | null;
  initialised: boolean;
  nextPage: number;
  buffer: CombinedFeedRow[];
  fetchedCount: number;
  exhausted: boolean;
  total: number;
  totalKnown: boolean;
  lastPageFull: boolean;
  resolvedStudioIds: string[];
  failure?: CombinedFeedSourceFailure;
  degradedReason?: ScenesFeedCoverageReason;
  excludedReason?: ScenesFeedCoverageReason;
  limited?: boolean;
}

export interface CombinedFeedCursorState {
  version: 1;
  token: string;
  fingerprint: string;
  nextPage: number;
  perPage: number;
  sort: SceneFeedSort;
  direction: SortDirection;
  primaryProviderKey: CatalogProviderKey;
  providerKeys: CatalogProviderKey[];
  includeStash: boolean;
  sources: CombinedFeedSourceState[];
  seenRefs: string[];
  seenUrls: string[];
  seenSignatures: string[];
  seenGroups: string[];
  dedupRemoved: number;
  emittedCount: number;
  limited: boolean;
  terminal: boolean;
  createdAt: number;
  lastUsedAt: number;
  responseNormal?: ScenesFeedResponseDto;
  responseRetry?: ScenesFeedResponseDto;
}

export interface ScenesFeedCursorStoreOptions {
  ttlMs: number;
  maxSessions: number;
  maxRowsPerSession: number;
  maxTotalRows: number;
  maxLegacyHints: number;
  now: () => number;
}

interface LegacyHint {
  nextPage: number;
  token: string;
  lastUsedAt: number;
}

function defaultNow(): number {
  return Date.now();
}

/**
 * Bounded, opaque, server-memory cursor store. Tokens are random and carry no
 * query, provider secret, request object or closure; state is plain data keyed
 * by the token and expires after a finite idle TTL.
 */
export class ScenesFeedCursorStore {
  private readonly entries = new Map<string, CombinedFeedCursorState>();
  private readonly legacyHints = new Map<string, LegacyHint>();
  private readonly options: ScenesFeedCursorStoreOptions;

  constructor(options: Partial<ScenesFeedCursorStoreOptions> = {}) {
    this.options = {
      ttlMs: SCENES_COMBINED_LIMITS.cursorTtlMs,
      maxSessions: SCENES_COMBINED_LIMITS.maxCursorSessions,
      maxRowsPerSession: SCENES_COMBINED_LIMITS.maxRowsPerSession,
      maxTotalRows: SCENES_COMBINED_LIMITS.maxTotalRows,
      maxLegacyHints: SCENES_COMBINED_LIMITS.maxLegacyHints,
      now: defaultNow,
      ...options,
    };
  }

  now(): number {
    return this.options.now();
  }

  nextToken(): string {
    return randomBytes(18).toString('base64url');
  }

  size(): number {
    this.purge();
    return this.entries.size;
  }

  totalRows(): number {
    let total = 0;
    for (const state of this.entries.values()) {
      total += this.rowsIn(state);
    }
    return total;
  }

  rowsIn(state: CombinedFeedCursorState): number {
    return (
      bufferRows(state.sources) +
      state.seenRefs.length +
      state.seenUrls.length +
      state.seenSignatures.length +
      state.seenGroups.length
    );
  }

  get(token: string): CombinedFeedCursorState | undefined {
    const now = this.options.now();
    this.purge(now);
    const state = this.entries.get(token);
    if (!state) {
      return undefined;
    }
    if (now - state.lastUsedAt > this.options.ttlMs) {
      this.entries.delete(token);
      return undefined;
    }
    state.lastUsedAt = now;
    // Refresh insertion order so eviction is least-recently-used.
    this.entries.delete(token);
    this.entries.set(token, state);
    return state;
  }

  /**
   * Store a state. Returns false when the state alone exceeds the row cap; the
   * caller must then stop the sequence with an explicit limited response rather
   * than silently continuing with lost rows.
   */
  set(state: CombinedFeedCursorState): boolean {
    const now = this.options.now();
    this.purge(now);
    state.lastUsedAt = now;
    if (this.rowsIn(state) > this.options.maxRowsPerSession) {
      return false;
    }
    this.entries.delete(state.token);
    this.entries.set(state.token, state);
    while (this.entries.size > this.options.maxSessions) {
      this.evictOldest();
    }
    while (this.totalRows() > this.options.maxTotalRows) {
      if (!this.evictOldest()) {
        break;
      }
    }
    return true;
  }

  delete(token: string): void {
    this.entries.delete(token);
  }

  clear(): void {
    this.entries.clear();
    this.legacyHints.clear();
  }

  rememberLegacy(fingerprint: string, nextPage: number, token: string): void {
    const now = this.options.now();
    this.purge(now);
    this.legacyHints.delete(fingerprint);
    this.legacyHints.set(fingerprint, {
      nextPage,
      token,
      lastUsedAt: now,
    });
    while (this.legacyHints.size > this.options.maxLegacyHints) {
      const oldest = this.legacyHints.keys().next();
      if (oldest.done) {
        break;
      }
      this.legacyHints.delete(oldest.value);
    }
  }

  readLegacy(
    fingerprint: string,
  ): { nextPage: number; token: string } | undefined {
    const now = this.options.now();
    this.purge(now);
    const hint = this.legacyHints.get(fingerprint);
    if (!hint) {
      return undefined;
    }
    if (now - hint.lastUsedAt > this.options.ttlMs) {
      this.legacyHints.delete(fingerprint);
      return undefined;
    }
    return { nextPage: hint.nextPage, token: hint.token };
  }

  forgetLegacy(fingerprint: string): void {
    this.legacyHints.delete(fingerprint);
  }

  private purge(now = this.options.now()): void {
    for (const [token, state] of this.entries) {
      if (now - state.lastUsedAt > this.options.ttlMs) {
        this.entries.delete(token);
      }
    }
    for (const [fingerprint, hint] of this.legacyHints) {
      if (now - hint.lastUsedAt > this.options.ttlMs) {
        this.legacyHints.delete(fingerprint);
      }
    }
  }

  private evictOldest(): boolean {
    const oldest = this.entries.keys().next();
    if (oldest.done) {
      return false;
    }
    this.entries.delete(oldest.value);
    return true;
  }
}

export function bufferRows(
  sources: readonly CombinedFeedSourceState[],
): number {
  return sources.reduce((total, source) => total + source.buffer.length, 0);
}

export interface CombinedFeedFingerprintInput {
  sort: SceneFeedSort;
  direction: SortDirection;
  perPage: number;
  tagIds: string[];
  tagMode: SceneTagMatchMode;
  favorites?: SceneFavoritesFilter;
  studioIds: string[];
  performerIds: string[];
  performerMode: SceneTagMatchMode;
  source?: DiscoverySourceFilter;
  studioIdentity?: { name: string; parentName?: string };
  providers: ReadonlyArray<{
    providerKey: CatalogProviderKey;
    baseUrl: string;
  }>;
  includeStash: boolean;
}

function normalizedIdList(ids: readonly string[]): string[] {
  return [...new Set(ids.map((id) => id.trim()).filter(Boolean))].sort();
}

function normalizedText(value: string | null | undefined): string {
  return (value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function normalizedBaseUrl(value: string): string {
  const trimmed = value.trim();
  try {
    const url = new URL(trimmed);
    url.search = '';
    url.hash = '';
    url.username = '';
    url.password = '';
    return `${url.protocol}//${url.host}${url.pathname}`.replace(/\/+$/, '');
  } catch {
    return trimmed.replace(/\/+$/, '').toLowerCase();
  }
}

/**
 * Binds a cursor to the normalized query and provider configuration. The
 * provider API key is deliberately absent, and the result is a one-way digest
 * so no provider URL or secret is persisted in the cursor table.
 */
export function combinedFeedFingerprint(
  input: CombinedFeedFingerprintInput,
): string {
  const payload = JSON.stringify({
    version: 1,
    sort: input.sort,
    direction: input.direction,
    perPage: input.perPage,
    tagIds: normalizedIdList(input.tagIds),
    tagMode: input.tagMode,
    favorites: input.favorites ?? null,
    studioIds: normalizedIdList(input.studioIds),
    performerIds: normalizedIdList(input.performerIds),
    performerMode: input.performerMode,
    source: input.source ?? null,
    includeStash: input.includeStash,
    studioIdentity: input.studioIdentity
      ? [
          normalizedText(input.studioIdentity.name),
          normalizedText(input.studioIdentity.parentName),
        ]
      : null,
    providers: input.providers
      .map((provider) => [
        provider.providerKey,
        normalizedBaseUrl(provider.baseUrl),
      ])
      .sort((a, b) => `${a[0]}`.localeCompare(`${b[0]}`)),
  });
  return createHash('sha256').update(payload).digest('hex');
}

export function combinedFeedSourceRef(row: CombinedFeedRow): string {
  return (
    buildSceneSourceRef(row.source, row.rawId) ?? `${row.source}|${row.rawId}`
  );
}

function normalizedDate(value: string | null | undefined): string {
  const trimmed = (value ?? '').trim();
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(trimmed);
  return match ? match[1] : '';
}

export function combinedFeedRowDate(row: CombinedFeedRow): string {
  return normalizedDate(row.releaseDate ?? row.productionDate ?? row.date);
}

export function combinedFeedRowSignature(row: CombinedFeedRow): string {
  // Normalize exactly like the cross-source matcher so a persisted cursor
  // signature cannot disagree with the in-window duplicate decision.
  const title = normalizeComparableText(row.title);
  const date = combinedFeedRowDate(row);
  const studio = normalizeComparableText(row.studioName);
  if (!title || !date || !isPlausibleSceneReleaseDate(date)) {
    return '';
  }
  return `${title}|${date}|${studio}`;
}

/**
 * Provider-qualified duplicate signature. A common title/date/studio pair only
 * identifies a cross-source duplicate; two rows of the same provider (or two
 * local rows) can legitimately share every comparable field and must not
 * disappear from the feed.
 */
export function combinedFeedRowSourceSignature(row: CombinedFeedRow): string {
  const signature = combinedFeedRowSignature(row);
  return signature ? `${row.source}\u0000${signature}` : '';
}

/** Splits a persisted source-qualified signature entry. */
export function parseCombinedFeedSourceSignature(
  value: string,
): { source: DiscoverySource; signature: string } | null {
  const separator = value.indexOf('\u0000');
  if (separator <= 0) {
    return null;
  }
  return {
    source: value.slice(0, separator) as DiscoverySource,
    signature: value.slice(separator + 1),
  };
}

export function combinedFeedRowUrls(row: CombinedFeedRow): string[] {
  return [
    ...new Set(
      (row.sourceUrls ?? [])
        .map((url) => sceneEvidenceUrl(url))
        .filter((url): url is string => !!url),
    ),
  ];
}

/**
 * Source-qualified suppression entry. A URL or a library cross-ref group only
 * proves a duplicate across sources, so the cursor must remember which source
 * supplied it: the same provider repeating that evidence still emits a
 * distinct row, exactly like the in-window matcher.
 */
export function combinedFeedSourceScopedEntry(
  source: DiscoverySource,
  value: string,
): string {
  return `${source}\u0000${value}`;
}

/** Splits a persisted source-qualified URL or cross-ref group entry. */
export function parseCombinedFeedSourceScopedEntry(
  value: string,
): { source: DiscoverySource; value: string } | null {
  const separator = value.indexOf('\u0000');
  if (separator <= 0) {
    return null;
  }
  const scoped = value.slice(separator + 1);
  if (!scoped) {
    return null;
  }
  return {
    source: value.slice(0, separator) as DiscoverySource,
    value: scoped,
  };
}

/**
 * Deterministic ordering used by the head merge. TRENDING keeps each source's
 * native rank and interleaves equal ranks by source priority; local Stash rows
 * are unranked and follow the ranked catalog rows (a date fallback). Other
 * sorts keep the existing release-date/title behavior and then decide ties by
 * source priority and qualified ref before falling back to the native rank, so
 * two providers can never be ordered by an unrelated per-source sequence.
 */
export function compareCombinedFeedRows(
  sort: SceneFeedSort,
  direction: SortDirection,
): (a: CombinedFeedRow, b: CombinedFeedRow) => number {
  const dir = direction === 'ASC' ? 1 : -1;
  const identityTieBreak = (a: CombinedFeedRow, b: CombinedFeedRow): number => {
    const priority =
      sceneSourcePriority(a.source) - sceneSourcePriority(b.source);
    if (priority !== 0) {
      return priority;
    }
    const aRef = combinedFeedSourceRef(a);
    const bRef = combinedFeedSourceRef(b);
    if (aRef !== bRef) {
      return aRef.localeCompare(bRef);
    }
    return a.sequenceIndex - b.sequenceIndex;
  };

  return (a, b) => {
    if (sort === 'TRENDING') {
      const aLocal = a.source === 'STASH' ? 1 : 0;
      const bLocal = b.source === 'STASH' ? 1 : 0;
      if (aLocal !== bLocal) {
        return aLocal - bLocal;
      }
      if (a.sequenceIndex !== b.sequenceIndex) {
        return a.sequenceIndex - b.sequenceIndex;
      }
    } else if (sort === 'TITLE') {
      const cmp = a.title.localeCompare(b.title);
      if (cmp !== 0) {
        return cmp * dir;
      }
    } else {
      const aDate = combinedFeedRowDate(a);
      const bDate = combinedFeedRowDate(b);
      if (aDate !== bDate) {
        if (!aDate) {
          return 1;
        }
        if (!bDate) {
          return -1;
        }
        return aDate.localeCompare(bDate) * dir;
      }
    }

    return identityTieBreak(a, b);
  };
}

export function sortCombinedFeedRows(
  rows: readonly CombinedFeedRow[],
  sort: SceneFeedSort,
  direction: SortDirection,
): CombinedFeedRow[] {
  return [...rows].sort(compareCombinedFeedRows(sort, direction));
}

export function combinedFeedSourceHasMore(
  source: CombinedFeedSourceState,
): boolean {
  if (source.excludedReason || source.failure) {
    return false;
  }
  if (source.buffer.length > 0) {
    return true;
  }
  if (source.exhausted) {
    return false;
  }
  if (source.totalKnown) {
    return source.fetchedCount < source.total;
  }
  return source.lastPageFull;
}

export function combinedFeedHasMore(
  sources: readonly CombinedFeedSourceState[],
): boolean {
  return sources.some(combinedFeedSourceHasMore);
}

export function combinedFeedCoverage(
  sources: readonly CombinedFeedSourceState[],
): ScenesFeedCoverageDto[] {
  return sources.map((source) => {
    if (source.excludedReason) {
      return {
        source: source.source,
        state: 'EXCLUDED',
        reason: source.excludedReason,
      } satisfies ScenesFeedCoverageDto;
    }
    if (source.failure) {
      return {
        source: source.source,
        state: 'FAILED',
        reason: source.failure.reason,
        ...(typeof source.failure.retryAfterMs === 'number'
          ? { retryAfterMs: source.failure.retryAfterMs }
          : {}),
      } satisfies ScenesFeedCoverageDto;
    }
    if (source.degradedReason) {
      return {
        source: source.source,
        state: 'DEGRADED',
        reason: source.degradedReason,
      } satisfies ScenesFeedCoverageDto;
    }
    return {
      source: source.source,
      state: 'OK',
    } satisfies ScenesFeedCoverageDto;
  });
}

export function combinedFeedLimited(
  sources: readonly CombinedFeedSourceState[],
): boolean {
  return sources.some(
    (source) => source.limited || source.degradedReason === 'LIMIT',
  );
}

export interface CombinedFeedTotals {
  total: number;
  totalKind: ScenesFeedTotalKind;
  limited: boolean;
}

/**
 * Never claims an exact total across a failed, incomplete, limited or
 * deduplicated window. Sources excluded by a filter contribute nothing.
 */
export function summarizeCombinedFeed(
  sources: readonly CombinedFeedSourceState[],
  emittedCount: number,
  dedupRemoved: number,
  requestLimited = false,
): CombinedFeedTotals {
  const relevant = sources.filter((source) => !source.excludedReason);
  const knownSum = relevant.reduce(
    (sum, source) => sum + (source.totalKnown ? source.total : 0),
    0,
  );
  const anyUnknown = relevant.some((source) => !source.totalKnown);
  const anyFailure = relevant.some((source) => !!source.failure);
  const anyDegraded = relevant.some((source) => !!source.degradedReason);
  const limited = requestLimited || combinedFeedLimited(sources);
  const total = Math.max(emittedCount, knownSum - dedupRemoved);

  if (total === 0 && relevant.length === 0) {
    return { total: 0, totalKind: 'EXACT', limited };
  }
  if (knownSum === 0 && anyUnknown) {
    return { total, totalKind: 'UNKNOWN', limited };
  }
  // A sum over more than one populated source is only a lower bound until every
  // source is exhausted, because rows that are still unseen may dedup later.
  const populated = relevant.filter((source) =>
    source.totalKnown ? source.total > 0 : source.fetchedCount > 0,
  );
  const unprovenMultiSourceSum =
    populated.length > 1 && relevant.some((source) => !source.exhausted);
  const exact =
    !anyUnknown &&
    !anyFailure &&
    !anyDegraded &&
    !limited &&
    dedupRemoved === 0 &&
    !unprovenMultiSourceSum;
  return {
    total,
    totalKind: exact
      ? 'EXACT'
      : knownSum > 0 || emittedCount > 0
        ? 'ESTIMATED'
        : 'UNKNOWN',
    limited,
  };
}

export function createTimeoutError(): Error & { timedOut: true } {
  const error = new Error('Combined feed source timed out.') as Error & {
    timedOut: true;
  };
  error.timedOut = true;
  return error;
}

export function withCombinedFeedTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      reject(createTimeoutError());
    }, timeoutMs);
    promise.then(
      (value) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        reject(error as Error);
      },
    );
  });
}
