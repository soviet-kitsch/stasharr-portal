/**
 * Offline-by-default transport guard for sp-api unit tests.
 *
 * Loaded through `setupFilesAfterEnv` so it runs before any spec module. It
 * replaces the ambient fetch and the Node socket entry points with wrappers
 * that record the attempt and throw before any connection is made. Tests that
 * need HTTP must install their own explicit fetch mock (as the existing specs
 * do); that replacement is respected because this guard never re-installs
 * itself after a test starts.
 *
 * An attempt whose error is swallowed is still recorded. The `afterEach` hook
 * below fails the test with the pending violations, so silent egress cannot
 * pass unnoticed. Specs that assert the guard itself drain the expected
 * violation with `takeOfflineViolations()`.
 *
 * Rejection details never include URL credentials, query strings or fragments,
 * so a leaked token cannot reach a Jest log. The `afterAll` hook restores every
 * built-in network entry point this environment patched, so patches cannot leak
 * into another suite that reuses the worker process.
 */
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';

export interface TransportViolation {
  transport: string;
  detail: string;
  stack: string | undefined;
}

export interface OriginalTransportHandles {
  fetch: typeof fetch | undefined;
  socketConnect: (...args: any[]) => unknown;
  tlsConnect: (...args: any[]) => unknown;
  httpRequest: (...args: any[]) => unknown;
  httpGet: (...args: any[]) => unknown;
  httpsRequest: (...args: any[]) => unknown;
  httpsGet: (...args: any[]) => unknown;
}

interface OfflineGuardState {
  violations: TransportViolation[];
  installed: boolean;
  guardedFetch: typeof fetch;
  originals?: OriginalTransportHandles;
}

const STATE_KEY = Symbol.for('sp-api.offline-transport-guard');
const stateHost = globalThis as typeof globalThis & {
  [STATE_KEY]?: OfflineGuardState;
};

export class OfflineTransportError extends Error {
  readonly code = 'OFFLINE_TRANSPORT_BLOCKED';

  constructor(transport: string, detail: string) {
    super(
      `${transport} blocked by the offline unit-test guard (${detail}). ` +
        'Unit tests must not reach the network, an application API or a database; ' +
        'install an explicit per-test fetch mock instead.',
    );
    this.name = 'OfflineTransportError';
  }
}

/**
 * Keep only the transport target that is safe to log: origin and path. URL
 * credentials, query parameters (often API tokens) and fragments are removed.
 */
export function redactTransportTarget(value: string): string {
  const trimmed = value.trim();
  try {
    const url = new URL(trimmed);
    return `${url.protocol}//${url.host}${url.pathname}`;
  } catch {
    return (
      trimmed
        .replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, '$1')
        .split(/[?#]/, 1)[0] ?? '<unparseable target>'
    );
  }
}

function describeTarget(input: unknown): string {
  if (typeof input === 'string') {
    return redactTransportTarget(input);
  }
  if (input instanceof URL) {
    return redactTransportTarget(input.toString());
  }
  if (typeof input === 'object' && input !== null) {
    const request = input as { url?: unknown };
    return typeof request.url === 'string'
      ? redactTransportTarget(request.url)
      : '<request>';
  }
  return redactTransportTarget(String(input));
}

function requestMethod(input: unknown, init?: RequestInit): string {
  if (typeof init?.method === 'string' && init.method.trim().length > 0) {
    return init.method.toUpperCase();
  }
  if (typeof input === 'object' && input !== null) {
    const method = (input as { method?: unknown }).method;
    if (typeof method === 'string' && method.trim().length > 0) {
      return method.toUpperCase();
    }
  }
  return 'GET';
}

function record(transport: string, detail: string): OfflineTransportError {
  const state = getState();
  state.violations.push({
    transport,
    detail,
    stack: new Error(`${transport} attempted`).stack,
  });
  return new OfflineTransportError(transport, detail);
}

/**
 * Record a blocked attempt that was detected outside the native wrappers, such
 * as the strict fake transport. The pending `afterEach` check sees it exactly
 * like a native attempt, so a caller that swallows the rejection cannot hide it.
 */
export function recordTransportViolation(
  transport: string,
  detail: string,
): OfflineTransportError {
  return record(transport, detail);
}

function getState(): OfflineGuardState {
  const existing = stateHost[STATE_KEY];
  if (existing) {
    return existing;
  }

  const guardedFetch = (() =>
    Promise.reject(
      new Error('Offline transport guard is not installed.'),
    )) as typeof fetch;

  const state: OfflineGuardState = {
    violations: [],
    installed: false,
    guardedFetch,
  };
  stateHost[STATE_KEY] = state;
  return state;
}

function captureOriginals(): OriginalTransportHandles {
  return {
    fetch: globalThis.fetch,
    // eslint-disable-next-line @typescript-eslint/unbound-method
    socketConnect: net.Socket.prototype.connect as (...args: any[]) => unknown,
    tlsConnect: (
      tls as unknown as {
        connect: (...args: any[]) => unknown;
      }
    ).connect,
    httpRequest: (
      http as unknown as {
        request: (...args: any[]) => unknown;
      }
    ).request,
    httpGet: (
      http as unknown as {
        get: (...args: any[]) => unknown;
      }
    ).get,
    httpsRequest: (
      https as unknown as {
        request: (...args: any[]) => unknown;
      }
    ).request,
    httpsGet: (
      https as unknown as {
        get: (...args: any[]) => unknown;
      }
    ).get,
  };
}

function blockTcpTransport(transport: string): never {
  throw record(transport, 'native socket connection');
}

export function installOfflineTransportGuard(): void {
  const state = getState();
  if (state.installed) {
    return;
  }

  state.originals ??= captureOriginals();
  state.guardedFetch = ((input: RequestInfo | URL, init?: RequestInit) =>
    Promise.reject(
      record('fetch', `${requestMethod(input, init)} ${describeTarget(input)}`),
    )) as typeof fetch;
  globalThis.fetch = state.guardedFetch;

  const socketPrototype = net.Socket.prototype as unknown as {
    connect: (...args: any[]) => net.Socket;
  };
  socketPrototype.connect = function offlineSocketConnect(
    this: net.Socket,
    ...args: any[]
  ): net.Socket {
    void args;
    blockTcpTransport('net.Socket.connect');
  };

  (tls as unknown as { connect: (...args: any[]) => unknown }).connect =
    function offlineTlsConnect(): never {
      blockTcpTransport('tls.connect');
    };

  const blockHttp = (
    name: string,
    module: typeof http | typeof https,
  ): void => {
    const target = module as unknown as Record<string, (...args: any[]) => any>;
    target[name.slice(name.indexOf('.') + 1)] = function offlineHttp(): never {
      blockTcpTransport(name);
    };
  };
  blockHttp('http.request', http);
  blockHttp('http.get', http);
  blockHttp('https.request', https);
  blockHttp('https.get', https);

  state.installed = true;
}

/**
 * Undo every monkeypatch this environment installed. Returns true only when a
 * patch was actually active, so repeated cleanup is harmless.
 */
export function restoreOfflineTransportGuard(): boolean {
  const state = getState();
  if (!state.installed || !state.originals) {
    return false;
  }

  globalThis.fetch = state.originals.fetch as typeof fetch;
  (
    net.Socket.prototype as unknown as {
      connect: (...args: any[]) => unknown;
    }
  ).connect = state.originals.socketConnect;
  (tls as unknown as { connect: (...args: any[]) => unknown }).connect =
    state.originals.tlsConnect;
  (http as unknown as { request: (...args: any[]) => unknown }).request =
    state.originals.httpRequest;
  (http as unknown as { get: (...args: any[]) => unknown }).get =
    state.originals.httpGet;
  (https as unknown as { request: (...args: any[]) => unknown }).request =
    state.originals.httpsRequest;
  (https as unknown as { get: (...args: any[]) => unknown }).get =
    state.originals.httpsGet;

  state.installed = false;
  return true;
}

/**
 * Read-only view of the built-in handles captured before the first install.
 * Exposed so a spec can prove the afterAll cleanup restores the real originals.
 */
export function offlineGuardOriginalHandles():
  | Readonly<OriginalTransportHandles>
  | undefined {
  return getState().originals;
}

export function pendingOfflineViolations(): readonly TransportViolation[] {
  return getState().violations;
}

export function takeOfflineViolations(): TransportViolation[] {
  return getState().violations.splice(0);
}

export function offlineViolationSummary(
  violations: readonly TransportViolation[],
): string {
  return violations
    .map(
      (violation, index) =>
        `  ${index + 1}. ${violation.transport}: ${violation.detail}\n` +
        (violation.stack ? `${violation.stack}\n` : ''),
    )
    .join('');
}

export function throwIfPendingOfflineViolations(context: string): void {
  const pending = takeOfflineViolations();
  if (pending.length === 0) {
    return;
  }

  throw new Error(
    `Offline transport guard: ${pending.length} unmocked network attempt(s) during "${context}".\n` +
      offlineViolationSummary(pending) +
      'Use an explicit per-test fetch mock, or drain the expected violation ' +
      'with takeOfflineViolations() when testing the guard itself.',
  );
}

installOfflineTransportGuard();

afterEach(() => {
  throwIfPendingOfflineViolations(
    expect.getState().currentTestName ?? '<unknown test>',
  );
});

afterAll(() => {
  throwIfPendingOfflineViolations(
    `afterAll:${expect.getState().testPath ?? '<unknown suite>'}`,
  );
  restoreOfflineTransportGuard();
});
