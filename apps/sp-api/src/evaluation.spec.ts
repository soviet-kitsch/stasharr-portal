import { BadGatewayException } from '@nestjs/common';
import * as http from 'node:http';
import * as net from 'node:net';
import { StashAdapter } from './providers/stash/stash.adapter';
import { TpdbAdapter } from './providers/tpdb/tpdb.adapter';
import {
  createFakeTransport,
  jsonResponse,
  type FakeRoute,
  type FakeTransport,
} from '../test/evaluation/fake-transport';
import {
  OfflineTransportError,
  installOfflineTransportGuard,
  offlineGuardOriginalHandles,
  pendingOfflineViolations,
  restoreOfflineTransportGuard,
  takeOfflineViolations,
  throwIfPendingOfflineViolations,
} from '../test/evaluation/offline-guard';
import {
  TPDB_CALLER_PER_PAGE,
  TPDB_FEED_SIZE,
  TPDB_MAX_PER_PAGE,
  buildSharedPerformerScenes,
  buildTpdbFeedPage,
  completeStashAvailability,
  truncatedStashAvailability,
} from '../test/evaluation/synthetic-fixtures';

const guardedFetch = global.fetch;

async function expectBlocked(
  call: () => Promise<unknown>,
): Promise<OfflineTransportError> {
  const outcome = await call().then(
    () => null,
    (error: unknown) => error,
  );
  expect(outcome).toBeInstanceOf(OfflineTransportError);
  const violations = takeOfflineViolations();
  expect(violations).toHaveLength(1);
  expect(violations[0].transport).toBe('fetch');
  return outcome as OfflineTransportError;
}

describe('offline unit-test transport', () => {
  it('rejects unmocked GET and command, grab or delete requests before dispatch', async () => {
    const getError = await expectBlocked(() =>
      fetch('http://whisparr.fixture/api/v3/movie/7', { method: 'GET' }),
    );
    expect(getError.message).toContain('GET http://whisparr.fixture');

    await expectBlocked(() =>
      fetch('http://whisparr.fixture/api/v3/command', {
        method: 'POST',
        body: JSON.stringify({ name: 'MoviesSearch', movieIds: [7] }),
      }),
    );
    await expectBlocked(() =>
      fetch('http://whisparr.fixture/api/v3/command', {
        method: 'POST',
        body: JSON.stringify({ name: 'MovieGrab', movieIds: [7] }),
      }),
    );
    await expectBlocked(() =>
      fetch('http://whisparr.fixture/api/v3/movie/7', { method: 'DELETE' }),
    );
  });

  it('rejects direct node socket egress before a connection exists', () => {
    let thrown: unknown;
    try {
      net.connect(5432, '127.0.0.1');
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(OfflineTransportError);
    let violations = takeOfflineViolations();
    expect(violations).toHaveLength(1);
    expect(violations[0].transport).toBe('net.Socket.connect');

    let httpThrown: unknown;
    try {
      http.request('http://whisparr.fixture/api/v3/movie/7');
    } catch (error) {
      httpThrown = error;
    }

    expect(httpThrown).toBeInstanceOf(OfflineTransportError);
    violations = takeOfflineViolations();
    expect(violations).toHaveLength(1);
    expect(violations[0].transport).toBe('http.request');
  });

  it('reports a swallowed transport failure after the test', async () => {
    await fetch('http://whisparr.fixture/api/v3/command', {
      method: 'POST',
      body: JSON.stringify({ name: 'MovieGrab' }),
    }).catch(() => undefined);

    const violations = takeOfflineViolations();
    expect(violations).toHaveLength(1);
    expect(violations[0].detail).toBe(
      'POST http://whisparr.fixture/api/v3/command',
    );
  });

  it('fails the test boundary when a violation is still pending', async () => {
    await fetch('http://whisparr.fixture/api/v3/movie/7', {
      method: 'DELETE',
    }).catch(() => undefined);

    expect(() => throwIfPendingOfflineViolations('self-test')).toThrow(
      /unmocked network attempt/,
    );
    expect(takeOfflineViolations()).toEqual([]);
  });

  it('leaves an explicit per-test fetch mock in control', async () => {
    const transport = createFakeTransport(
      [
        {
          method: 'GET',
          path: '/scenes',
          handler: () => jsonResponse({ data: [] }),
        },
      ],
      { origin: 'http://mock.fixture' },
    );
    global.fetch = transport.fetch;
    try {
      const response = await fetch('http://mock.fixture/scenes');
      expect(response.status).toBe(200);
      expect(transport.requests).toHaveLength(1);
      expect(takeOfflineViolations()).toEqual([]);
    } finally {
      global.fetch = guardedFetch;
    }
  });
});

describe('strict fake-transport isolation', () => {
  it('derives the method from a Request and refuses an unregistered DELETE', async () => {
    const handler = jest.fn(() => jsonResponse({ ok: true }));
    const transport = createFakeTransport(
      [{ method: 'GET', path: '/api/v3/movie/7', handler }],
      { origin: 'http://whisparr.fixture' },
    );
    global.fetch = transport.fetch;
    try {
      const outcome = await fetch(
        new Request('http://whisparr.fixture/api/v3/movie/7', {
          method: 'DELETE',
        }),
      ).then(
        () => null,
        (error: unknown) => error,
      );

      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).toContain('DELETE');
      expect(handler).not.toHaveBeenCalled();
      const violations = takeOfflineViolations();
      expect(violations).toHaveLength(1);
      expect(violations[0].transport).toBe('fake-transport');
      expect(violations[0].detail).toContain(
        'DELETE http://whisparr.fixture/api/v3/movie/7',
      );

      const recovered = await fetch('http://whisparr.fixture/api/v3/movie/7', {
        method: 'GET',
      });
      expect(recovered.status).toBe(200);
      expect(handler).toHaveBeenCalledTimes(1);
      expect(takeOfflineViolations()).toEqual([]);
    } finally {
      global.fetch = guardedFetch;
    }
  });

  it('refuses the same path on a different origin before the handler runs', async () => {
    const handler = jest.fn(() => jsonResponse({ data: [] }));
    const transport = createFakeTransport(
      [{ method: 'GET', path: '/api/v1/scenes', handler }],
      { origin: 'http://whisparr.fixture' },
    );
    global.fetch = transport.fetch;
    try {
      const outcome = await fetch('http://evil.fixture/api/v1/scenes', {
        method: 'GET',
      }).then(
        () => null,
        (error: unknown) => error,
      );

      expect(outcome).toBeInstanceOf(Error);
      expect(handler).not.toHaveBeenCalled();
      const violations = takeOfflineViolations();
      expect(violations).toHaveLength(1);
      expect(violations[0].transport).toBe('fake-transport');
      expect(violations[0].detail).toContain(
        'http://evil.fixture/api/v1/scenes',
      );
    } finally {
      global.fetch = guardedFetch;
    }
  });

  it('records a swallowed unregistered command or grab request', async () => {
    const handler = jest.fn(() => jsonResponse({ ok: true }));
    const transport = createFakeTransport(
      [{ method: 'POST', path: '/api/v3/command', handler }],
      { origin: 'http://whisparr.fixture' },
    );
    global.fetch = transport.fetch;
    try {
      await fetch('http://whisparr.fixture/api/v3/command', {
        method: 'POST',
        body: JSON.stringify({ name: 'MovieGrab', movieIds: [7] }),
      }).catch(() => undefined);

      expect(handler).not.toHaveBeenCalled();
      const violations = takeOfflineViolations();
      expect(violations).toHaveLength(1);
      expect(violations[0].transport).toBe('fake-transport');
      expect(violations[0].detail).toContain(
        'POST http://whisparr.fixture/api/v3/command',
      );
    } finally {
      global.fetch = guardedFetch;
    }
  });

  it('never includes URL credentials or query tokens in a rejection detail', async () => {
    const transport = createFakeTransport([], {
      origin: 'http://whisparr.fixture',
    });
    global.fetch = transport.fetch;
    try {
      await fetch(
        'http://user:topsecret@whisparr.fixture/api/v3/movie/7?apikey=tok123',
        { method: 'GET' },
      ).catch(() => undefined);

      const detail = takeOfflineViolations()[0].detail;
      expect(detail).toContain('http://whisparr.fixture/api/v3/movie/7');
      expect(detail).not.toContain('topsecret');
      expect(detail).not.toContain('tok123');
      expect(detail).not.toContain('apikey');
    } finally {
      global.fetch = guardedFetch;
    }
  });

  it('fails closed when a synthetic boot job attempts HTTP or a database socket', async () => {
    const bootJob = async () => {
      await fetch('http://boot.fixture/api/v3/command', {
        method: 'POST',
        body: JSON.stringify({ name: 'ApplicationCheck' }),
      }).catch(() => undefined);
      try {
        net.connect(5432, '127.0.0.1');
      } catch {
        // A boot job that swallows the failure still leaves a violation.
      }
    };

    await bootJob();

    const violations = takeOfflineViolations();
    expect(violations.map((violation) => violation.transport)).toEqual([
      'fetch',
      'net.Socket.connect',
    ]);
    expect(pendingOfflineViolations()).toHaveLength(0);
  });

  it('keeps an explicitly registered GraphQL POST read working', async () => {
    const handler = jest.fn(() =>
      jsonResponse({ data: { findScenes: { scenes: [] } } }),
    );
    const transport = createFakeTransport(
      [{ method: 'POST', path: '/graphql', handler }],
      { origin: 'http://stash.fixture' },
    );
    global.fetch = transport.fetch;
    try {
      const response = await fetch('http://stash.fixture/graphql', {
        method: 'POST',
        body: JSON.stringify({
          query: 'query { findScenes { scenes { id } } }',
        }),
      });

      expect(response.status).toBe(200);
      expect(handler).toHaveBeenCalledTimes(1);
      expect(transport.requests).toHaveLength(1);
      expect(takeOfflineViolations()).toEqual([]);
    } finally {
      global.fetch = guardedFetch;
    }
  });

  it('refuses an accidental GraphQL mutation on a registered read route and keeps reads working', async () => {
    const handler = jest.fn(() =>
      jsonResponse({ data: { findScenes: { scenes: [] } } }),
    );
    const transport = createFakeTransport(
      [{ method: 'POST', path: '/graphql', handler }],
      { origin: 'http://stashdb.fixture' },
    );
    global.fetch = transport.fetch;
    try {
      const read = await fetch('http://stashdb.fixture/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          query:
            'query FindScenes($filter: FindFilterType) { findScenes(filter: $filter) { count } }',
          variables: { filter: { page: 1, per_page: 1 } },
        }),
      });
      expect(read.status).toBe(200);
      expect(handler).toHaveBeenCalledTimes(1);

      const write = await fetch('http://stashdb.fixture/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          query:
            'mutation FavoriteStudio($id: ID!) { favoriteStudio(id: $id) }',
          variables: { id: 'studio-1' },
        }),
      }).then(
        () => null,
        (error: unknown) => error,
      );

      expect(write).toBeInstanceOf(OfflineTransportError);
      expect(handler).toHaveBeenCalledTimes(1);
      const violations = takeOfflineViolations();
      expect(violations).toHaveLength(1);
      expect(violations[0].transport).toBe('fake-transport');
      expect(violations[0].detail).toContain(
        'POST http://stashdb.fixture/graphql',
      );
      expect(violations[0].detail).not.toContain('FavoriteStudio');
      expect(violations[0].detail).not.toContain('studio-1');
      expect((write as Error).message).not.toContain('FavoriteStudio');

      const recovered = await fetch('http://stashdb.fixture/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          query: 'query ConnectivityCheck { __typename }',
        }),
      });
      expect(recovered.status).toBe(200);
      expect(handler).toHaveBeenCalledTimes(2);
      expect(takeOfflineViolations()).toEqual([]);
    } finally {
      global.fetch = guardedFetch;
    }
  });

  it('keeps a swallowed GraphQL mutation violation pending for the test boundary', async () => {
    const handler = jest.fn(() =>
      jsonResponse({ data: { favoriteStudio: true } }),
    );
    const transport = createFakeTransport(
      [{ method: 'POST', path: '/graphql', handler }],
      { origin: 'http://stashdb.fixture' },
    );
    global.fetch = transport.fetch;
    try {
      await fetch('http://stashdb.fixture/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          query:
            'mutation FavoriteStudio($id: ID!) { favoriteStudio(id: $id) }',
          variables: { id: 'studio-1' },
        }),
      }).catch(() => undefined);

      expect(handler).not.toHaveBeenCalled();
      const violations = takeOfflineViolations();
      expect(violations).toHaveLength(1);
      expect(violations[0].transport).toBe('fake-transport');
      expect(violations[0].detail).toContain(
        'POST http://stashdb.fixture/graphql',
      );
      expect(violations[0].detail).not.toContain('favoriteStudio');
      expect(violations[0].detail).not.toContain('studio-1');
    } finally {
      global.fetch = guardedFetch;
    }
  });

  it('reads a Request body without consuming it and refuses a mutation carried there', async () => {
    const handler = jest.fn(() => jsonResponse({ data: { __typename: 'Query' } }));
    const transport = createFakeTransport(
      [{ method: 'POST', path: '/graphql', handler }],
      { origin: 'http://stashdb.fixture' },
    );
    global.fetch = transport.fetch;
    try {
      const readRequest = new Request('http://stashdb.fixture/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'query { __typename }' }),
      });
      const read = await fetch(readRequest);
      expect(read.status).toBe(200);
      expect(handler).toHaveBeenCalledTimes(1);
      expect(readRequest.bodyUsed).toBe(false);
      expect(await readRequest.text()).toContain('__typename');

      const writeRequest = new Request('http://stashdb.fixture/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          query:
            'mutation FavoritePerformer($id: ID!) { favoritePerformer(id: $id) }',
          variables: { id: 'performer-1' },
        }),
      });
      const write = await fetch(writeRequest).then(
        () => null,
        (error: unknown) => error,
      );

      expect(write).toBeInstanceOf(OfflineTransportError);
      expect(handler).toHaveBeenCalledTimes(1);
      expect(writeRequest.bodyUsed).toBe(false);
      expect(await writeRequest.text()).toContain('favoritePerformer');
      const violations = takeOfflineViolations();
      expect(violations).toHaveLength(1);
      expect(violations[0].detail).toContain(
        'POST http://stashdb.fixture/graphql',
      );
      expect(violations[0].detail).not.toContain('FavoritePerformer');
      expect(violations[0].detail).not.toContain('performer-1');
    } finally {
      global.fetch = guardedFetch;
    }
  });

  it.each([
    [
      'a subscription document',
      JSON.stringify({
        query: 'subscription WatchScenes { findScenes { count } }',
      }),
      'WatchScenes',
    ],
    [
      'a document mixing a read and a mutation',
      JSON.stringify({
        query:
          'query FindScenes { findScenes { count } } mutation FavoriteStudio { favoriteStudio(id: "s") }',
      }),
      'favoriteStudio',
    ],
    [
      'a batched payload',
      JSON.stringify([
        { query: 'query { __typename }' },
        { query: 'query { __typename }' },
      ]),
      '__typename',
    ],
    [
      'a missing query',
      JSON.stringify({ variables: { page: 1 } }),
      'variables',
    ],
    [
      'a non-string query',
      JSON.stringify({ query: { text: 'query { __typename }' } }),
      'text',
    ],
    ['an opaque body', 'not-json', 'not-json'],
    ['an empty body', '', ''],
    [
      'an ambiguous payload with extensions',
      JSON.stringify({
        query: 'query { __typename }',
        extensions: { persistedQuery: { version: 1, sha256Hash: 'abc' } },
      }),
      'persistedQuery',
    ],
  ])(
    'refuses %s on a registered GraphQL read route',
    async (_label, body, token) => {
      const handler = jest.fn(() => jsonResponse({ data: { __typename: 'Query' } }));
      const transport = createFakeTransport(
        [{ method: 'POST', path: '/graphql', handler }],
        { origin: 'http://stashdb.fixture' },
      );
      global.fetch = transport.fetch;
      try {
        const outcome = await fetch('http://stashdb.fixture/graphql', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
        }).then(
          () => null,
          (error: unknown) => error,
        );

        expect(outcome).toBeInstanceOf(OfflineTransportError);
        expect(handler).not.toHaveBeenCalled();
        const violations = takeOfflineViolations();
        expect(violations).toHaveLength(1);
        expect(violations[0].transport).toBe('fake-transport');
        expect(violations[0].detail).toContain(
          'POST http://stashdb.fixture/graphql',
        );
        if (token.length > 0) {
          expect(violations[0].detail).not.toContain(token);
          expect((outcome as Error).message).not.toContain(token);
        }
      } finally {
        global.fetch = guardedFetch;
      }
    },
  );

  it('refuses a registered GET to a GraphQL endpoint as a read shortcut', async () => {
    const handler = jest.fn(() => jsonResponse({ data: { __typename: 'Query' } }));
    const transport = createFakeTransport(
      [{ method: 'GET', path: '/graphql', handler }],
      { origin: 'http://stashdb.fixture' },
    );
    global.fetch = transport.fetch;
    try {
      const outcome = await fetch('http://stashdb.fixture/graphql', {
        method: 'GET',
      }).then(
        () => null,
        (error: unknown) => error,
      );

      expect(outcome).toBeInstanceOf(OfflineTransportError);
      expect(handler).not.toHaveBeenCalled();
      const violations = takeOfflineViolations();
      expect(violations).toHaveLength(1);
      expect(violations[0].detail).toContain(
        'GET http://stashdb.fixture/graphql',
      );
    } finally {
      global.fetch = guardedFetch;
    }
  });

  it('redacts credentials and query tokens in the offline guard detail', async () => {
    await fetch(
      'http://user:topsecret@whisparr.fixture/api/v3/movie/7?apikey=tok123#frag',
    ).catch(() => undefined);

    const detail = takeOfflineViolations()[0].detail;
    expect(detail).toContain('http://whisparr.fixture/api/v3/movie/7');
    expect(detail).not.toContain('topsecret');
    expect(detail).not.toContain('tok123');
    expect(detail).not.toContain('apikey');
    expect(detail).not.toContain('frag');
  });

  it('restores the Node network entry points so another suite cannot inherit them', () => {
    const originals = offlineGuardOriginalHandles();
    expect(originals).toBeDefined();
    expect(restoreOfflineTransportGuard()).toBe(true);

    expect(globalThis.fetch).toBe(originals!.fetch);
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(net.Socket.prototype.connect).toBe(originals!.socketConnect);
    expect((http as unknown as { request: unknown }).request).toBe(
      originals!.httpRequest,
    );

    installOfflineTransportGuard();
    expect(globalThis.fetch).not.toBe(originals!.fetch);
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(net.Socket.prototype.connect).not.toBe(originals!.socketConnect);
    expect((http as unknown as { request: unknown }).request).not.toBe(
      originals!.httpRequest,
    );
    expect(pendingOfflineViolations()).toHaveLength(0);
  });
});

describe('TPDB adapter with synthetic provider fixtures', () => {
  let transport: FakeTransport | undefined;

  const tpdbRoutes: FakeRoute[] = [
    {
      method: 'GET',
      path: '/scenes',
      handler: (request) =>
        jsonResponse(
          buildTpdbFeedPage({
            page: Number(request.url.searchParams.get('page') ?? '1'),
            perPage: Number(request.url.searchParams.get('per_page') ?? '25'),
          }),
        ),
    },
  ];

  beforeEach(() => {
    transport = createFakeTransport(tpdbRoutes, {
      origin: 'http://tpdb.fixture',
    });
    global.fetch = transport.fetch;
  });

  afterEach(() => {
    global.fetch = guardedFetch;
    transport = undefined;
    expect(takeOfflineViolations()).toEqual([]);
  });

  it('pages 120 distinct single-provider scenes over five 24-item pages and stops empty', async () => {
    const adapter = new TpdbAdapter();
    const seen = new Set<string>();

    for (let page = 1; page <= 5; page += 1) {
      const result = await adapter.getScenesBySort({
        baseUrl: 'http://tpdb.fixture',
        page,
        perPage: TPDB_CALLER_PER_PAGE,
        sort: 'DATE',
        direction: 'DESC',
      });

      expect(result.total).toBe(TPDB_FEED_SIZE);
      expect(result.scenes).toHaveLength(TPDB_CALLER_PER_PAGE);
      for (const scene of result.scenes) {
        seen.add(scene.id);
      }
      expect(seen.size).toBe(page * TPDB_CALLER_PER_PAGE);
    }

    const terminal = await adapter.getScenesBySort({
      baseUrl: 'http://tpdb.fixture',
      page: 6,
      perPage: TPDB_CALLER_PER_PAGE,
      sort: 'DATE',
      direction: 'DESC',
    });

    expect(terminal.scenes).toEqual([]);
    expect(seen.size).toBe(TPDB_FEED_SIZE);
    expect(transport?.requests).toHaveLength(6);
    expect(
      transport?.requests.map((request) =>
        request.url.searchParams.get('page'),
      ),
    ).toEqual(['1', '2', '3', '4', '5', '6']);
    expect(
      transport?.requests.every(
        (request) =>
          request.url.searchParams.get('per_page') ===
          String(TPDB_CALLER_PER_PAGE),
      ),
    ).toBe(true);
  });

  it('clamps an oversized page request to the 25-scene TPDB limit', async () => {
    const adapter = new TpdbAdapter();
    const result = await adapter.getScenesBySort({
      baseUrl: 'http://tpdb.fixture',
      page: 1,
      perPage: 100,
      sort: 'DATE',
      direction: 'DESC',
    });

    expect(transport?.requests[0].url.searchParams.get('per_page')).toBe(
      String(TPDB_MAX_PER_PAGE),
    );
    expect(result.total).toBe(TPDB_FEED_SIZE);
    expect(result.scenes).toHaveLength(TPDB_MAX_PER_PAGE);
    expect(new Set(result.scenes.map((scene) => scene.id)).size).toBe(
      TPDB_MAX_PER_PAGE,
    );
  });

  it('uses the numeric single-performer route and keeps credential headers absent', async () => {
    const adapter = new TpdbAdapter();
    const result = await adapter.getScenesBySort({
      baseUrl: 'http://tpdb.fixture',
      page: 3,
      perPage: TPDB_CALLER_PER_PAGE,
      sort: 'DATE',
      direction: 'DESC',
      performerIds: ['101'],
    });

    expect(transport?.requests).toHaveLength(1);
    const request = transport!.requests[0];
    expect(request.url.searchParams.get('performer_id')).toBe('101');
    expect(request.url.searchParams.get('page')).toBe('3');
    expect(request.url.searchParams.get('per_page')).toBe('24');
    expect(request.headers.authorization).toBeUndefined();
    expect(request.headers['x-api-key']).toBeUndefined();
    expect(result.scenes).toHaveLength(TPDB_CALLER_PER_PAGE);
    expect(result.scenes[0].id).toBe('tpdb-scene-048');
  });

  it('keeps the shared 100-ID two-performer fixture equivalent for later coverage', () => {
    const fixtures = buildSharedPerformerScenes();
    const left = fixtures.byPerformer[fixtures.performerIds[0]];
    const right = fixtures.byPerformer[fixtures.performerIds[1]];

    expect(left).toHaveLength(100);
    expect(right).toHaveLength(100);
    expect(left.map((scene) => scene.id)).toEqual(fixtures.sharedIds);
    expect(right.map((scene) => scene.id)).toEqual(fixtures.sharedIds);
    expect(new Set(fixtures.sharedIds).size).toBe(100);
  });
});

describe('Stash availability fixtures', () => {
  let transport: FakeTransport | undefined;

  const payloads = [completeStashAvailability(2), truncatedStashAvailability()];

  beforeEach(() => {
    transport = createFakeTransport(
      [
        {
          method: 'POST',
          path: '/graphql',
          handler: () => jsonResponse(payloads.shift()),
        },
      ],
      { origin: 'http://stash.fixture' },
    );
    global.fetch = transport.fetch;
  });

  afterEach(() => {
    global.fetch = guardedFetch;
    transport = undefined;
    expect(takeOfflineViolations()).toEqual([]);
  });

  it('accepts a complete Stash response and rejects a truncated one as unknown', async () => {
    const adapter = new StashAdapter({
      recordSuccess: jest.fn(),
      recordFailure: jest.fn(),
    } as never);

    const complete = await adapter.findScenesByStashId(
      'scene-1',
      { baseUrl: 'http://stash.fixture' },
      { requireComplete: true },
    );
    expect(complete.map((match) => match.id)).toEqual([
      'local-stash-01',
      'local-stash-00',
    ]);

    const truncated = await adapter
      .findScenesByStashId(
        'scene-1',
        { baseUrl: 'http://stash.fixture' },
        { requireComplete: true },
      )
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(truncated).toBeInstanceOf(BadGatewayException);
    expect((truncated as Error).message).toContain('incomplete');

    expect(transport?.requests).toHaveLength(2);
    expect(
      transport?.requests.every((request) =>
        request.body?.includes('findScenes'),
      ),
    ).toBe(true);
    expect(
      transport?.requests.every(
        (request) =>
          request.headers.authorization === undefined &&
          request.headers.apikey === undefined,
      ),
    ).toBe(true);
  });
});
