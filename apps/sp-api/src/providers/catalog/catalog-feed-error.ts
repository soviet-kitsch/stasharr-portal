import { BadGatewayException } from '@nestjs/common';

/**
 * Shared rate-limit signal for combined catalog feeds. Provider-specific
 * errors keep their own names so existing typed handling still matches.
 */
export class CatalogFeedRateLimitError extends BadGatewayException {
  constructor(
    public readonly retryAfterMs: number | null,
    message: string,
  ) {
    super(message);
    this.name = 'CatalogFeedRateLimitError';
  }
}

/**
 * Parse Retry-After (seconds or HTTP date) and X-RateLimit-Reset into the exact
 * remaining delay in milliseconds. Consumers apply their own wait ceilings.
 */
export function parseRetryAfterMs(headers?: Headers | null): number | null {
  const exactDelay = (ms: number): number | null => {
    if (!Number.isFinite(ms) || ms <= 0) {
      return null;
    }
    return Math.round(ms);
  };

  const retryAfter = headers?.get?.('retry-after')?.trim();
  if (retryAfter) {
    if (/^\d+(\.\d+)?$/.test(retryAfter)) {
      return exactDelay(Number(retryAfter) * 1000);
    }
    const parsedDate = Date.parse(retryAfter);
    if (Number.isFinite(parsedDate)) {
      return exactDelay(parsedDate - Date.now());
    }
  }

  const rateLimitReset = headers?.get?.('x-ratelimit-reset')?.trim();
  if (rateLimitReset && /^\d+(\.\d+)?$/.test(rateLimitReset)) {
    const numeric = Number(rateLimitReset);
    if (numeric > 1_000_000_000) {
      return exactDelay(numeric * 1000 - Date.now());
    }
    return exactDelay(numeric * 1000);
  }

  return null;
}

/** Return a usable upstream count, or null when the count is missing or invalid. */
export function normalizeFeedCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

/** Detect an aborted/timed-out fetch without treating ordinary network errors as timeouts. */
export function isTimeoutFailure(error: unknown): boolean {
  const seen = new Set<unknown>();

  const visit = (value: unknown, depth: number): boolean => {
    if (!value || typeof value !== 'object' || depth > 4 || seen.has(value)) {
      return false;
    }
    seen.add(value);

    const candidate = value as {
      name?: unknown;
      cause?: unknown;
      errors?: unknown;
    };
    if (candidate.name === 'TimeoutError' || candidate.name === 'AbortError') {
      return true;
    }
    if (
      Array.isArray(candidate.errors) &&
      candidate.errors.some((nested) => visit(nested, depth + 1))
    ) {
      return true;
    }
    return visit(candidate.cause, depth + 1);
  };

  return visit(error, 0);
}

/** Attach the optional timedOut marker when the underlying failure is a timeout. */
export function markTimeoutFailure<T extends object>(
  error: T,
  cause: unknown,
): T {
  if (isTimeoutFailure(cause)) {
    (error as T & { timedOut?: boolean }).timedOut = true;
  }
  return error;
}
