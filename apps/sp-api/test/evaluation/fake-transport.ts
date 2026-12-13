/**
 * Strict in-memory HTTP transport for evaluation specs.
 *
 * Every request must match an explicitly registered method + path route on the
 * configured synthetic origin. The transport is read-only: GET/HEAD on a
 * non-GraphQL path and a GraphQL POST carrying one JSON read query are the only
 * permitted requests, so a command, grab, delete or GraphQL mutation attempt is
 * blocked before any handler runs. A blocked request is recorded in the offline
 * guard as well, which means a caller that swallows the rejection still fails
 * the test at the guard boundary.
 *
 * Rejection details are redacted (no URL credentials, query string, fragment or
 * request body) so a fixture token or sensitive argument never reaches a Jest
 * log.
 */
import {
  recordTransportViolation,
  redactTransportTarget,
} from './offline-guard';

export interface FakeRequest {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body: string | null;
  init: RequestInit;
}

export type FakeRouteHandler = (
  request: FakeRequest,
) => Response | Promise<Response>;

export interface FakeRoute {
  method: string;
  path: string;
  handler: FakeRouteHandler;
}

export interface FakeTransportOptions {
  /**
   * The single synthetic origin this transport may answer, e.g.
   * http://tpdb.fixture. When omitted, only synthetic fixture hosts are
   * accepted; a real host is still blocked before any handler.
   */
  origin?: string;
}

export interface FakeTransport {
  fetch: typeof fetch;
  requests: FakeRequest[];
}

const SYNTHETIC_HOST_SUFFIXES = ['.fixture', '.test', '.localhost'];
const GRAPHQL_BODY_KEYS = new Set(['query', 'variables']);
const WRITE_OPERATION_PATTERN = /\b(?:mutation|subscription)\b/;

function headersToRecord(
  headers: HeadersInit | undefined,
): Record<string, string> {
  const result: Record<string, string> = {};
  if (!headers) {
    return result;
  }

  new Headers(headers).forEach((value, key) => {
    result[key.toLowerCase()] = value;
  });
  return result;
}

function requestUrl(input: RequestInfo | URL): URL {
  if (typeof input === 'string') {
    return new URL(input);
  }
  if (input instanceof URL) {
    return new URL(input.toString());
  }
  return new URL(input.url);
}

function requestMethod(input: RequestInfo | URL, init: RequestInit): string {
  if (typeof init.method === 'string' && init.method.trim().length > 0) {
    return init.method.toUpperCase();
  }
  if (typeof input === 'object' && input !== null && 'method' in input) {
    const method = (input as { method?: unknown }).method;
    if (typeof method === 'string' && method.trim().length > 0) {
      return method.toUpperCase();
    }
  }
  return 'GET';
}

function normalizeOrigin(origin: string): string {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    throw new TypeError(
      `FakeTransport: origin "${origin}" is not an absolute URL.`,
    );
  }
  if (parsed.origin === 'null') {
    throw new TypeError(
      `FakeTransport: origin "${origin}" has no usable scheme and host.`,
    );
  }
  return parsed.origin;
}

function isSyntheticOrigin(origin: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  return (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    SYNTHETIC_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))
  );
}

function isGraphqlPath(pathname: string): boolean {
  const normalized = pathname.replace(/\/+$/, '') || '/';
  return normalized === '/graphql' || normalized.endsWith('/graphql');
}

function isReadOnlyMethod(method: string): boolean {
  return method === 'GET' || method === 'HEAD';
}

interface GraphqlBodyVerdict {
  ok: boolean;
  reason: string;
}

/**
 * Accept only the narrow GraphQL read payload our fixtures and providers send:
 * one JSON object with a string `query` and optional object `variables`.
 * Mutation, subscription, mixed, batched, missing, non-JSON and otherwise
 * ambiguous documents fail closed. The reason is fixed text, never the body.
 */
function classifyGraphqlReadBody(text: string | null): GraphqlBodyVerdict {
  if (text === null) {
    return { ok: false, reason: 'missing body' };
  }
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: 'empty body' };
  }

  let payload: unknown;
  try {
    payload = JSON.parse(trimmed);
  } catch {
    return { ok: false, reason: 'non-JSON body' };
  }

  if (Array.isArray(payload)) {
    return { ok: false, reason: 'batched payload' };
  }
  if (typeof payload !== 'object' || payload === null) {
    return { ok: false, reason: 'not a JSON object' };
  }

  const record = payload as Record<string, unknown>;
  if (Object.keys(record).some((key) => !GRAPHQL_BODY_KEYS.has(key))) {
    return { ok: false, reason: 'ambiguous payload shape' };
  }
  if (typeof record.query !== 'string') {
    return { ok: false, reason: 'missing query' };
  }
  if (
    record.variables !== undefined &&
    record.variables !== null &&
    (typeof record.variables !== 'object' ||
      Array.isArray(record.variables))
  ) {
    return { ok: false, reason: 'invalid variables' };
  }

  const document = record.query.trim();
  if (document.length === 0) {
    return { ok: false, reason: 'empty query' };
  }
  if (WRITE_OPERATION_PATTERN.test(document)) {
    return { ok: false, reason: 'write operation' };
  }

  const startsWithReadOperation =
    document.startsWith('{') || /^query(?:\s|\{)/.test(document);
  if (!startsWithReadOperation) {
    return { ok: false, reason: 'unsupported operation' };
  }

  return { ok: true, reason: '' };
}

/**
 * Read the body the caller actually sent. An explicit `init.body` string wins,
 * matching fetch semantics; otherwise a Request body is read through a clone so
 * the caller's original stream stays untouched and unconsumed.
 */
async function effectiveBody(
  input: RequestInfo | URL,
  init: RequestInit,
): Promise<{ text: string | null; opaque: boolean }> {
  if (typeof init.body === 'string') {
    return { text: init.body, opaque: false };
  }
  if (init.body !== undefined && init.body !== null) {
    return { text: null, opaque: true };
  }
  if (input instanceof Request) {
    if (input.body === null) {
      return { text: null, opaque: false };
    }
    if (input.bodyUsed) {
      return { text: null, opaque: true };
    }
    try {
      return { text: await input.clone().text(), opaque: false };
    } catch {
      return { text: null, opaque: true };
    }
  }
  return { text: null, opaque: false };
}

export function jsonResponse(
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: {
      'content-type': 'application/json',
      ...(init.headers ?? {}),
    },
  });
}

export function createFakeTransport(
  routes: readonly FakeRoute[],
  options: FakeTransportOptions = {},
): FakeTransport {
  const requests: FakeRequest[] = [];
  const allowedOrigin = options.origin
    ? normalizeOrigin(options.origin)
    : undefined;

  const fakeFetch = async (
    input: RequestInfo | URL,
    init: RequestInit = {},
  ): Promise<Response> => {
    const url = requestUrl(input);
    const method = requestMethod(input, init);
    const graphqlPath = isGraphqlPath(url.pathname);
    let bodyText: string | null =
      typeof init.body === 'string' ? init.body : null;
    let opaqueBody = false;
    if (graphqlPath && method === 'POST') {
      const effective = await effectiveBody(input, init);
      bodyText = effective.text;
      opaqueBody = effective.opaque;
    }
    const request: FakeRequest = {
      url,
      method,
      headers: headersToRecord(init.headers),
      body: bodyText,
      init,
    };
    requests.push(request);

    const target = `${method} ${redactTransportTarget(url.toString())}`;

    if (allowedOrigin && url.origin !== allowedOrigin) {
      throw recordTransportViolation(
        'fake-transport',
        `${target} (origin ${url.origin} is not the configured ${allowedOrigin})`,
      );
    }

    if (!allowedOrigin && !isSyntheticOrigin(url.origin)) {
      throw recordTransportViolation(
        'fake-transport',
        `${target} (origin ${url.origin} is not a synthetic fixture host)`,
      );
    }

    if (graphqlPath) {
      if (method !== 'POST') {
        throw recordTransportViolation(
          'fake-transport',
          `${target} (GraphQL endpoint only accepts a POST read query, not ${method})`,
        );
      }
      if (opaqueBody) {
        throw recordTransportViolation(
          'fake-transport',
          `${target} (GraphQL read rule refused an opaque request body)`,
        );
      }
      const verdict = classifyGraphqlReadBody(bodyText);
      if (!verdict.ok) {
        throw recordTransportViolation(
          'fake-transport',
          `${target} (GraphQL read rule refused ${verdict.reason})`,
        );
      }
    } else if (!isReadOnlyMethod(method)) {
      throw recordTransportViolation(
        'fake-transport',
        `${target} (read-only transport refuses command, grab or delete traffic)`,
      );
    }

    const route = routes.find(
      (candidate) =>
        candidate.method.toUpperCase() === method &&
        candidate.path === url.pathname,
    );
    if (!route) {
      throw recordTransportViolation(
        'fake-transport',
        `${target} (no explicit fixture route)`,
      );
    }
    return route.handler(request);
  };

  return {
    fetch: fakeFetch as typeof fetch,
    requests,
  };
}
