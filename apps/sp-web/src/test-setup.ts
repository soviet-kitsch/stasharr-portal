import '@angular/compiler';
import { NgModule } from '@angular/core';
import { getTestBed, ɵgetCleanupHook as getCleanupHook } from '@angular/core/testing';
import { BrowserTestingModule, platformBrowserTesting } from '@angular/platform-browser/testing';
import { afterAll, afterEach, beforeEach } from 'vitest';

const ANGULAR_TESTBED_SETUP = Symbol.for('sp-web.angular-testbed-setup');
const OFFLINE_GUARD = Symbol.for('sp-web.offline-transport-guard');
const globalState = globalThis as typeof globalThis & Record<symbol, boolean | undefined>;

export interface TransportViolation {
  transport: string;
  detail: string;
  stack: string | undefined;
}

export interface OriginalBrowserHandles {
  fetch: typeof fetch | undefined;
  xhrOpen?: (...args: any[]) => void;
  xhrSend?: (...args: any[]) => void;
}

interface BrowserOfflineGuard {
  violations: TransportViolation[];
  installed: boolean;
  guardedFetch: typeof fetch;
  originals?: OriginalBrowserHandles;
}

const guardHost = globalThis as typeof globalThis & {
  [OFFLINE_GUARD]?: BrowserOfflineGuard;
};

export class OfflineTransportError extends Error {
  readonly code = 'OFFLINE_TRANSPORT_BLOCKED';

  constructor(transport: string, detail: string) {
    super(
      `${transport} blocked by the offline test guard (${detail}). ` +
        'Browser tests must not reach the network; install an explicit test double instead.',
    );
    this.name = 'OfflineTransportError';
  }
}

/**
 * Keep only the safe part of a target: origin and path. URL credentials, query
 * parameters (often tokens) and fragments never reach a test log.
 */
export function redactTransportTarget(value: string): string {
  const trimmed = value.trim();
  try {
    const url = new URL(trimmed);
    return `${url.protocol}//${url.host}${url.pathname}`;
  } catch {
    return (
      trimmed.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, '$1').split(/[?#]/, 1)[0] ??
      '<unparseable target>'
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
    return typeof request.url === 'string' ? redactTransportTarget(request.url) : '<request>';
  }
  return redactTransportTarget(String(input));
}

function getGuard(): BrowserOfflineGuard {
  const existing = guardHost[OFFLINE_GUARD];
  if (existing) {
    return existing;
  }

  const guard: BrowserOfflineGuard = {
    violations: [],
    installed: false,
    guardedFetch: (() =>
      Promise.reject(new Error('Offline test guard is not installed.'))) as typeof fetch,
  };
  guardHost[OFFLINE_GUARD] = guard;
  return guard;
}

function recordViolation(transport: string, detail: string): OfflineTransportError {
  getGuard().violations.push({
    transport,
    detail,
    stack: new Error(`${transport} attempted`).stack,
  });
  return new OfflineTransportError(transport, detail);
}

function captureOriginals(): OriginalBrowserHandles {
  const handles: OriginalBrowserHandles = {
    fetch: globalThis.fetch,
  };
  if (typeof XMLHttpRequest !== 'undefined') {
    const prototype = XMLHttpRequest.prototype as unknown as {
      open: (...args: any[]) => void;
      send: (...args: any[]) => void;
    };
    handles.xhrOpen = prototype.open;
    handles.xhrSend = prototype.send;
  }
  return handles;
}

export function installOfflineGuard(): void {
  const guard = getGuard();
  if (guard.installed) {
    return;
  }

  guard.originals ??= captureOriginals();
  guard.guardedFetch = ((input: RequestInfo | URL) =>
    Promise.reject(recordViolation('fetch', describeTarget(input)))) as typeof fetch;
  globalThis.fetch = guard.guardedFetch;

  if (typeof XMLHttpRequest !== 'undefined') {
    const xhrPrototype = XMLHttpRequest.prototype as XMLHttpRequest & {
      open: (...args: any[]) => void;
      send: (...args: any[]) => void;
    };
    xhrPrototype.open = function offlineXhrOpen(
      this: XMLHttpRequest,
      method: string,
      url: string | URL,
    ): never {
      throw recordViolation('xhr.open', `${String(method).toUpperCase()} ${describeTarget(url)}`);
    };
    xhrPrototype.send = function offlineXhrSend(): never {
      throw recordViolation('xhr.send', 'XMLHttpRequest.send');
    };
  }

  guard.installed = true;
}

/**
 * Undo every patch this environment installed. Returns true only when a patch
 * was active, so repeated cleanup from afterAll is harmless.
 */
export function restoreOfflineGuard(): boolean {
  const guard = getGuard();
  if (!guard.installed || !guard.originals) {
    return false;
  }

  globalThis.fetch = guard.originals.fetch as typeof fetch;
  if (typeof XMLHttpRequest !== 'undefined') {
    const prototype = XMLHttpRequest.prototype as unknown as {
      open: (...args: any[]) => void;
      send: (...args: any[]) => void;
    };
    if (guard.originals.xhrOpen) {
      prototype.open = guard.originals.xhrOpen;
    }
    if (guard.originals.xhrSend) {
      prototype.send = guard.originals.xhrSend;
    }
  }

  guard.installed = false;
  return true;
}

/**
 * Read-only view of the browser handles captured before the first install.
 * Exposed so a spec can prove the afterAll cleanup restores the originals.
 */
export function offlineGuardOriginalHandles(): Readonly<OriginalBrowserHandles> | undefined {
  return getGuard().originals;
}

export function pendingOfflineViolations(): readonly TransportViolation[] {
  return getGuard().violations;
}

export function takeOfflineViolations(): TransportViolation[] {
  return getGuard().violations.splice(0);
}

export function offlineViolationSummary(violations: readonly TransportViolation[]): string {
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
    `Offline test guard: ${pending.length} unmocked browser request(s) during "${context}".\n` +
      offlineViolationSummary(pending) +
      'Replace the transport with an Angular or explicit test double, or drain ' +
      'the expected violation with takeOfflineViolations() when testing the guard.',
  );
}

installOfflineGuard();

beforeEach(getCleanupHook(false));
afterEach(getCleanupHook(true));
afterEach(() => {
  throwIfPendingOfflineViolations('<test>');
});
afterAll(() => {
  throwIfPendingOfflineViolations('<afterAll>');
  restoreOfflineGuard();
});

if (!globalState[ANGULAR_TESTBED_SETUP]) {
  globalState[ANGULAR_TESTBED_SETUP] = true;

  @NgModule({})
  class TestModule {}

  getTestBed().initTestEnvironment([BrowserTestingModule, TestModule], platformBrowserTesting(), {
    errorOnUnknownElements: true,
    errorOnUnknownProperties: true,
  });
}
