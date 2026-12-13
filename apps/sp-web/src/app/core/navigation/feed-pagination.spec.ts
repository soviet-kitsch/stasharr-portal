import { HttpErrorResponse, HttpHeaders } from '@angular/common/http';
import {
  FeedPaginationPolicy,
  mergeFeedPage,
  parseRetryAfterMs,
  readFeedPageFailure,
  unexpectedPageMessage,
} from './feed-pagination';

function httpError(
  status: number,
  options: { message?: string; retryAfter?: string } = {},
): HttpErrorResponse {
  const headers = new HttpHeaders(
    options.retryAfter === undefined ? {} : { 'Retry-After': options.retryAfter },
  );
  return new HttpErrorResponse({
    status,
    headers,
    error: options.message === undefined ? null : { message: options.message },
  });
}

describe('FeedPaginationPolicy', () => {
  const productivePage = {
    requestedPage: 2,
    page: 2,
    newItemCount: 24,
    hasMore: true,
  };

  it('allows auto-advance after a productive page', () => {
    const policy = new FeedPaginationPolicy();

    policy.recordPage(productivePage);

    expect(policy.canAutoAdvance()).toBe(true);
  });

  it('halts auto-advance after an empty page and keeps it halted for repeated empties', () => {
    const policy = new FeedPaginationPolicy();

    policy.recordPage({ requestedPage: 2, page: 2, newItemCount: 0, hasMore: true });
    expect(policy.canAutoAdvance()).toBe(false);

    policy.recordPage({ requestedPage: 3, page: 3, newItemCount: 0, hasMore: true });
    expect(policy.canAutoAdvance()).toBe(false);
  });

  it('halts auto-advance when the response page does not advance', () => {
    const policy = new FeedPaginationPolicy();

    policy.recordPage({ requestedPage: 3, page: 2, newItemCount: 10, hasMore: true });

    expect(policy.canAutoAdvance()).toBe(false);
  });

  it('resets the stall halt when the feed reaches its end', () => {
    const policy = new FeedPaginationPolicy();
    policy.recordPage({ requestedPage: 2, page: 2, newItemCount: 0, hasMore: true });
    expect(policy.canAutoAdvance()).toBe(false);

    policy.recordPage({ requestedPage: 3, page: 3, newItemCount: 1, hasMore: false });

    expect(policy.canAutoAdvance()).toBe(true);
  });

  it('lets an explicit request continue past a stalled page', () => {
    const policy = new FeedPaginationPolicy();
    policy.recordPage({ requestedPage: 2, page: 2, newItemCount: 0, hasMore: true });
    expect(policy.canRequestExplicitly()).toBe(true);

    policy.beginExplicitRequest();

    expect(policy.canAutoAdvance()).toBe(true);
    expect(policy.canRequestExplicitly()).toBe(true);
  });

  it('stops auto-advance after a failure and allows an immediate explicit Retry', () => {
    const policy = new FeedPaginationPolicy();
    policy.recordFailure(readFeedPageFailure(httpError(503), 'Failed to load more scenes.'), 1_000);

    expect(policy.canAutoAdvance()).toBe(false);
    expect(policy.canRequestExplicitly(1_000)).toBe(true);

    policy.beginExplicitRequest(1_000);

    expect(policy.canAutoAdvance()).toBe(true);
  });

  it('respects a Retry-After window before allowing Retry', () => {
    const policy = new FeedPaginationPolicy();
    const failure = readFeedPageFailure(httpError(429, { retryAfter: '2' }), 'Failed to load more.', 1_000);
    policy.recordFailure(failure, 1_000);

    expect(policy.canRequestExplicitly(1_999)).toBe(false);
    expect(policy.canRequestExplicitly(3_000)).toBe(true);

    policy.beginExplicitRequest(1_999);
    expect(policy.canAutoAdvance()).toBe(false);

    policy.beginExplicitRequest(3_000);
    expect(policy.canAutoAdvance()).toBe(true);
  });

  it('clears failure and stall state on reset', () => {
    const policy = new FeedPaginationPolicy();
    policy.recordFailure(readFeedPageFailure(httpError(500), 'Failed.'), 0);
    policy.recordPage({ requestedPage: 2, page: 2, newItemCount: 0, hasMore: true });
    expect(policy.canAutoAdvance()).toBe(false);

    policy.reset();

    expect(policy.canAutoAdvance()).toBe(true);
    expect(policy.canRequestExplicitly()).toBe(true);
  });
});

describe('mergeFeedPage', () => {
  function item(id: string) {
    return { id };
  }

  it('appends only newly seen ids so repeated rows cannot double up', () => {
    const merged = mergeFeedPage({
      currentItems: [item('a'), item('b')],
      responseItems: [item('b'), item('c'), item('c'), item('d')],
      currentPage: 1,
      requestedPage: 2,
      responsePage: 2,
      responseHasMore: true,
    });

    expect(merged.items.map((row) => row.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(merged.newItemCount).toBe(2);
    expect(merged.stalled).toBe(false);
    expect(merged.page).toBe(2);
  });

  it('marks an accepted duplicate-only page as stalled without dropping rows', () => {
    const merged = mergeFeedPage({
      currentItems: [item('a'), item('b')],
      responseItems: [item('a'), item('b')],
      currentPage: 1,
      requestedPage: 2,
      responsePage: 2,
      responseHasMore: true,
    });

    expect(merged.items.map((row) => row.id)).toEqual(['a', 'b']);
    expect(merged.newItemCount).toBe(0);
    expect(merged.accepted).toBe(true);
    expect(merged.stalled).toBe(true);
    expect(merged.page).toBe(2);
  });

  it('marks an empty first page that claims more as stalled but advances once', () => {
    const merged = mergeFeedPage({
      currentItems: [],
      responseItems: [],
      currentPage: 0,
      requestedPage: 1,
      responsePage: 1,
      responseHasMore: true,
    });

    expect(merged.stalled).toBe(true);
    expect(merged.page).toBe(1);
    expect(merged.hasMore).toBe(true);
  });

  it('does not treat a normal empty terminal page as a stall', () => {
    const merged = mergeFeedPage({
      currentItems: [item('a')],
      responseItems: [],
      currentPage: 1,
      requestedPage: 2,
      responsePage: 2,
      responseHasMore: false,
    });

    expect(merged.stalled).toBe(false);
    expect(merged.page).toBe(2);
    expect(merged.hasMore).toBe(false);
  });

  it('rejects a mismatched page and keeps the current rows and page', () => {
    const merged = mergeFeedPage({
      currentItems: [item('a')],
      responseItems: [item('b')],
      currentPage: 1,
      requestedPage: 2,
      responsePage: 1,
      responseHasMore: false,
    });

    expect(merged.accepted).toBe(false);
    expect(merged.items.map((row) => row.id)).toEqual(['a']);
    expect(merged.newItemCount).toBe(0);
    expect(merged.page).toBe(1);
    expect(merged.hasMore).toBe(true);
  });

  it('describes the expected page for a Retry message', () => {
    expect(unexpectedPageMessage(2, 1)).toBe(
      'The feed returned page 1 instead of page 2. Retry to load the expected page.',
    );
  });
});

describe('readFeedPageFailure', () => {
  it('reports the API message for a 503 without retry guidance', () => {
    const failure = readFeedPageFailure(
      httpError(503, { message: 'Catalog is temporarily unavailable' }),
      'Failed to load more scenes.',
    );

    expect(failure).toEqual({
      message: 'Catalog is temporarily unavailable',
      retryAfterMs: null,
      kind: 'http',
    });
  });

  it('joins validation message arrays and falls back when empty', () => {
    expect(
      readFeedPageFailure(
        new HttpErrorResponse({ status: 400, error: { message: ['One', 'Two'] } }),
        'Fallback.',
      ).message,
    ).toBe('One Two');
    expect(readFeedPageFailure(httpError(500), 'Fallback.').message).toBe('Fallback.');
  });

  it('describes a timeout without a retry delay', () => {
    const failure = readFeedPageFailure({ name: 'TimeoutError' }, 'Failed to load more scenes.');

    expect(failure).toEqual({
      message: 'Failed to load more scenes. The request timed out.',
      retryAfterMs: null,
      kind: 'timeout',
    });
  });

  it('turns a 429 Retry-After in seconds into a gated message', () => {
    const failure = readFeedPageFailure(
      httpError(429, { message: 'Slow down', retryAfter: '3' }),
      'Failed to load more scenes.',
      10_000,
    );

    expect(failure).toEqual({
      message: 'Slow down Try again in 3s.',
      retryAfterMs: 3_000,
      kind: 'rate-limit',
    });
  });

  it('parses an HTTP-date Retry-After relative to now', () => {
    const now = Date.parse('2026-12-12T12:00:00.000Z');
    const failure = readFeedPageFailure(
      httpError(429, { retryAfter: 'Sat, 12 Dec 2026 12:00:05 GMT' }),
      'Failed to load more scenes.',
      now,
    );

    expect(failure.retryAfterMs).toBe(5_000);
    expect(failure.message).toBe('Failed to load more scenes. Try again in 5s.');
  });

  it('ignores unusable Retry-After values', () => {
    expect(parseRetryAfterMs(null)).toBeNull();
    expect(parseRetryAfterMs('  ')).toBeNull();
    expect(parseRetryAfterMs('later')).toBeNull();
  });
});
