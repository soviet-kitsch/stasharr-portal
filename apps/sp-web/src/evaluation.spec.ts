import {
  installOfflineGuard,
  offlineGuardOriginalHandles,
  restoreOfflineGuard,
  takeOfflineViolations,
  throwIfPendingOfflineViolations,
} from './test-setup';

const guardedFetch = globalThis.fetch;

async function expectBlockedFetch(
  url: string,
  init: RequestInit = {},
): Promise<Error & { code?: string }> {
  const outcome = await fetch(url, init).then(
    () => null,
    (error: unknown) => error,
  );
  const violations = takeOfflineViolations();
  expect(violations).toHaveLength(1);
  expect(violations[0].transport).toBe('fetch');
  expect(outcome).toBeInstanceOf(Error);
  const error = outcome as Error & { code?: string };
  expect(error.name).toBe('OfflineTransportError');
  expect(error.code).toBe('OFFLINE_TRANSPORT_BLOCKED');
  return error;
}

describe('offline browser transport', () => {
  afterEach(() => {
    expect(takeOfflineViolations()).toEqual([]);
  });

  it('rejects an unmocked browser fetch including a plain GET', async () => {
    const error = await expectBlockedFetch('http://sp-api.fixture/api/v1/scenes', {
      method: 'GET',
    });
    expect(error.code).toBe('OFFLINE_TRANSPORT_BLOCKED');
    expect(error.message).toContain('http://sp-api.fixture/api/v1/scenes');
  });

  it('rejects browser XHR before it can be sent', () => {
    const request = new XMLHttpRequest();
    let thrown: unknown;
    try {
      request.open('POST', 'http://sp-api.fixture/api/v1/requests');
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).name).toBe('OfflineTransportError');

    const violations = takeOfflineViolations();
    expect(violations).toHaveLength(1);
    expect(violations[0].transport).toBe('xhr.open');
    expect(violations[0].detail).toBe('POST http://sp-api.fixture/api/v1/requests');
  });

  it('reports a swallowed browser transport failure after the test', async () => {
    await fetch('http://sp-api.fixture/api/v1/requests', {
      method: 'POST',
      body: JSON.stringify({ action: 'grab' }),
    }).catch(() => undefined);

    const violations = takeOfflineViolations();
    expect(violations).toHaveLength(1);
    expect(violations[0].transport).toBe('fetch');
    expect(violations[0].detail).toBe('http://sp-api.fixture/api/v1/requests');
  });

  it('fails the test boundary when a violation is still pending', async () => {
    await fetch('http://sp-api.fixture/api/v1/requests', {
      method: 'DELETE',
    }).catch(() => undefined);

    expect(() => throwIfPendingOfflineViolations('self-test')).toThrowError(
      /unmocked browser request/,
    );
    expect(takeOfflineViolations()).toEqual([]);
  });

  it('leaves an explicit per-test fetch mock in control', async () => {
    const mockFetch = vi.fn(async () => new Response('{}', { status: 200 }));
    globalThis.fetch = mockFetch;
    try {
      const response = await fetch('http://mock.fixture/api/v1/status');
      expect(response.status).toBe(200);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(takeOfflineViolations()).toEqual([]);
    } finally {
      globalThis.fetch = guardedFetch;
    }
  });

  it('redacts credentials and query tokens from a rejected browser request', async () => {
    await fetch('http://user:topsecret@sp-api.fixture/api/v1/requests?token=tok123#frag', {
      method: 'POST',
    }).catch(() => undefined);

    const detail = takeOfflineViolations()[0].detail;
    expect(detail).toContain('http://sp-api.fixture/api/v1/requests');
    expect(detail).not.toContain('topsecret');
    expect(detail).not.toContain('tok123');
    expect(detail).not.toContain('token');
    expect(detail).not.toContain('frag');
  });

  it('restores the browser network entry points so another suite cannot inherit them', () => {
    const originals = offlineGuardOriginalHandles();
    expect(originals).toBeDefined();
    const patchedXhrOpen = XMLHttpRequest.prototype.open;
    expect(restoreOfflineGuard()).toBe(true);

    expect(globalThis.fetch).toBe(originals!.fetch);
    expect(XMLHttpRequest.prototype.open).toBe(originals!.xhrOpen);

    installOfflineGuard();
    expect(globalThis.fetch).not.toBe(originals!.fetch);
    expect(XMLHttpRequest.prototype.open).not.toBe(originals!.xhrOpen);
    expect(XMLHttpRequest.prototype.open).not.toBe(patchedXhrOpen);
    expect(takeOfflineViolations()).toEqual([]);
  });
});
