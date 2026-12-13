import { HttpErrorResponse } from '@angular/common/http';

/** Why a feed page request failed, used to pick copy and retry gating. */
export type FeedPageFailureKind = 'timeout' | 'rate-limit' | 'http' | 'unknown';

export interface FeedPageFailure {
  /** Ready-to-render message; already includes retry guidance for rate limits. */
  readonly message: string;
  /** Minimum wait before another request may be made, or null when unrestricted. */
  readonly retryAfterMs: number | null;
  readonly kind: FeedPageFailureKind;
}

/** One page recorded by the policy, independent of the page's item type. */
export interface FeedPageProgress {
  /** Page number that was requested. */
  readonly requestedPage: number;
  /** Page number the feed advances to; the current page when a response is rejected. */
  readonly page: number;
  /** Number of rows that were not already present (unique item ids). */
  readonly newItemCount: number;
  readonly hasMore: boolean;
}

/** One response page merged against the feed's existing rows. */
export interface FeedPageMerge<T> {
  /** Rows to render after the page; the existing rows when the page is rejected. */
  readonly items: T[];
  /** How many rows were new; zero means the page made no progress. */
  readonly newItemCount: number;
  /** Whether the response reported the requested page. */
  readonly accepted: boolean;
  /** Page the feed advances to; the current page when the page is rejected. */
  readonly page: number;
  /** Whether more rows may still exist after this page. */
  readonly hasMore: boolean;
  /** Accepted page that produced no new rows while more rows are claimed. */
  readonly stalled: boolean;
}

export interface FeedPageMergeInput<T> {
  readonly currentItems: readonly T[];
  readonly responseItems: readonly T[];
  /** Page the feed is currently on. */
  readonly currentPage: number;
  /** Page number that was requested. */
  readonly requestedPage: number;
  /** Page number reported by the response. */
  readonly responsePage: number;
  readonly responseHasMore: boolean;
}

/**
 * Merge a response page into the feed's existing rows.
 *
 * Rows are de-duplicated by `id` (the same key the templates track by), so a
 * page that repeats already-loaded rows adds nothing. A response for a page
 * other than the one requested is rejected outright: the feed keeps its rows
 * and page, and surfaces an explicit Retry for the expected page instead of
 * jumping backwards or forwards.
 */
export function mergeFeedPage<T extends { id: string }>(
  input: FeedPageMergeInput<T>,
): FeedPageMerge<T> {
  const { currentItems, responseItems, currentPage, requestedPage, responsePage, responseHasMore } =
    input;

  const accepted = responsePage === requestedPage && responsePage > 0;
  if (!accepted) {
    return {
      items: [...currentItems],
      newItemCount: 0,
      accepted: false,
      page: currentPage,
      hasMore: true,
      stalled: false,
    };
  }

  const seen = new Set(currentItems.map((item) => item.id));
  const items = [...currentItems];
  for (const item of responseItems) {
    if (seen.has(item.id)) {
      continue;
    }

    seen.add(item.id);
    items.push(item);
  }

  const newItemCount = items.length - currentItems.length;
  return {
    items,
    newItemCount,
    accepted: true,
    page: responsePage,
    hasMore: responseHasMore,
    stalled: responseHasMore && newItemCount === 0,
  };
}

/** Copy for a response that reported a different page than the one requested. */
export function unexpectedPageMessage(expectedPage: number, receivedPage: number): string {
  return `The feed returned page ${receivedPage} instead of page ${expectedPage}. Retry to load the expected page.`;
}

/**
 * Shared stop rules for the infinite-scroll feeds.
 *
 * Auto-loading is only allowed while the last page made progress, measured as
 * newly appended unique rows rather than the raw response length. A failed page
 * never retries by itself (the feed keeps its rows and shows an explicit Retry),
 * and a rate limit blocks Retry until its `Retry-After` window has elapsed.
 * Empty, duplicate-only or non-advancing pages halt auto-loading so a broken
 * cursor cannot spin forever; an explicit continuation clears that halt.
 */
export class FeedPaginationPolicy {
  /** Consecutive empty/non-advancing pages tolerated before auto-loading stops. */
  static readonly MAX_STALLED_PAGES = 1;

  private failed = false;
  private halted = false;
  private stalledPages = 0;
  private retryNotBefore = 0;

  /** Record an accepted page and update the progress/stall rules. */
  recordPage(progress: FeedPageProgress): void {
    this.failed = false;
    this.retryNotBefore = 0;

    if (!progress.hasMore) {
      this.stalledPages = 0;
      this.halted = false;
      return;
    }

    const advanced =
      progress.newItemCount > 0 &&
      progress.page === progress.requestedPage &&
      progress.page > 0;
    if (advanced) {
      this.stalledPages = 0;
      this.halted = false;
      return;
    }

    this.stalledPages += 1;
    if (this.stalledPages >= FeedPaginationPolicy.MAX_STALLED_PAGES) {
      this.halted = true;
    }
  }

  /** Record a failed page. Auto-loading stops until an explicit Retry. */
  recordFailure(failure: FeedPageFailure, now = Date.now()): void {
    this.failed = true;
    this.stalledPages = 0;
    this.retryNotBefore =
      failure.retryAfterMs !== null && failure.retryAfterMs > 0
        ? now + failure.retryAfterMs
        : 0;
  }

  /** Whether the sentinel/finalize hook may request the next page on its own. */
  canAutoAdvance(): boolean {
    return !this.failed && !this.halted;
  }

  /** Whether an explicit Retry may issue a request now. */
  canRequestExplicitly(now = Date.now()): boolean {
    return !this.failed || now >= this.retryNotBefore;
  }

  /** Clear the failure/halt state ahead of a user-requested continuation. */
  beginExplicitRequest(now = Date.now()): void {
    if (!this.canRequestExplicitly(now)) {
      return;
    }

    this.failed = false;
    this.halted = false;
    this.stalledPages = 0;
    this.retryNotBefore = 0;
  }

  /** Forget all state, e.g. when the feed is reset or restored. */
  reset(): void {
    this.failed = false;
    this.halted = false;
    this.stalledPages = 0;
    this.retryNotBefore = 0;
  }
}

/** Milliseconds until a `Retry-After` header permits another request. */
export function parseRetryAfterMs(value: string | null, now = Date.now()): number | null {
  if (value === null) {
    return null;
  }

  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }

  const seconds = Number(trimmed);
  if (Number.isFinite(seconds)) {
    return Math.max(0, Math.round(seconds * 1000));
  }

  const date = Date.parse(trimmed);
  if (!Number.isNaN(date)) {
    return Math.max(0, date - now);
  }

  return null;
}

/** Turn an unknown feed error into display copy plus retry guidance. */
export function readFeedPageFailure(
  error: unknown,
  fallback: string,
  now = Date.now(),
): FeedPageFailure {
  if (isTimeoutError(error)) {
    return {
      message: `${fallback} The request timed out.`,
      retryAfterMs: null,
      kind: 'timeout',
    };
  }

  if (error instanceof HttpErrorResponse) {
    const base = readHttpErrorMessage(error, fallback);
    const retryAfterMs =
      error.status === 429 ? parseRetryAfterMs(error.headers?.get('Retry-After') ?? null, now) : null;
    const message =
      retryAfterMs !== null && retryAfterMs > 0
        ? `${base} Try again in ${Math.ceil(retryAfterMs / 1000)}s.`
        : base;

    return {
      message,
      retryAfterMs,
      kind: error.status === 429 ? 'rate-limit' : 'http',
    };
  }

  return { message: fallback, retryAfterMs: null, kind: 'unknown' };
}

function readHttpErrorMessage(error: HttpErrorResponse, fallback: string): string {
  const message = error.error?.message;
  if (typeof message === 'string' && message.trim().length > 0) {
    return message;
  }

  if (Array.isArray(message) && message.length > 0) {
    return message.join(' ');
  }

  return fallback;
}

function isTimeoutError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { name?: unknown }).name === 'TimeoutError'
  );
}
