import type {
  RequestDiagnosticEvent,
  RequestDiagnosticSync,
} from '@prisma/client';
import { DiagnosticsService } from './diagnostics.service';
import { evidenceId } from './diagnostics.util';
import { recordTransportViolation } from '../../test/evaluation/offline-guard';
import {
  buildHistoryRecords,
  fixedIso,
  FIXED_NOW,
} from '../../test/evaluation/synthetic-fixtures';

const baseUrl = 'http://whisparr.invalid';
const firstSource = evidenceId('WHISPARR', 'first', baseUrl);
const checkpoint = new Date(fixedIso(-86_400_000));
const checkedAt = new Date(fixedIso(-60_000));
const incomplete = 'History incomplete; previous checkpoint retained.';

function fixture() {
  const syncs = new Map<string, RequestDiagnosticSync>([
    [
      firstSource,
      { source: firstSource, since: checkpoint, checkedAt, error: null },
    ],
  ]);
  const events = new Map<string, Omit<RequestDiagnosticEvent, 'observedAt'>>();
  const historyRequests: string[] = [];
  const config = { id: 'first', baseUrl, enabled: true, status: 'CONFIGURED' };
  const state = {
    history: () => Response.json(buildHistoryRecords(2)),
    failCommit: false,
  };
  jest.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const request = input instanceof Request ? input : undefined;
    const url = new URL(input instanceof Request ? input.url : input);
    const method = init?.method ?? request?.method ?? 'GET';
    if (url.origin === baseUrl && method === 'GET') {
      if (url.pathname === '/api/v3/command')
        return Promise.resolve(Response.json([]));
      if (url.pathname === '/api/v3/history/since') {
        historyRequests.push(url.search);
        return Promise.resolve(state.history());
      }
    }
    throw recordTransportViolation(
      'history fixture',
      `${method} ${url.pathname}`,
    );
  });

  function storeCheckpoint(
    source: string,
    data: Partial<RequestDiagnosticSync>,
  ) {
    const sync = { ...syncs.get(source)!, ...data };
    syncs.set(source, sync);
    return sync;
  }

  type SyncWrite = {
    where: { source: string };
    data: Partial<RequestDiagnosticSync>;
  };
  type EventWrite = { create: Omit<RequestDiagnosticEvent, 'observedAt'> };
  const db = {
    requestDiagnosticSync: {
      upsert: jest.fn(
        ({
          where,
          create,
        }: {
          where: { source: string };
          create: Pick<RequestDiagnosticSync, 'source' | 'since'>;
        }) =>
          syncs.get(where.source) ??
          storeCheckpoint(where.source, {
            ...create,
            checkedAt: null,
            error: null,
          }),
      ),
      update: jest.fn(({ where, data }: SyncWrite) =>
        storeCheckpoint(where.source, data),
      ),
      updateMany: jest.fn(({ where, data }: SyncWrite) => {
        if (!syncs.has(where.source)) return { count: 0 };
        storeCheckpoint(where.source, data);
        return { count: 1 };
      }),
      findUnique: jest.fn(
        ({ where }: { where: { source: string } }) =>
          syncs.get(where.source) ?? null,
      ),
    },
    requestDiagnosticEvent: { findMany: jest.fn(() => [...events.values()]) },
    requestSearchAttempt: { findMany: jest.fn().mockResolvedValue([]) },
    requestAction: { findMany: jest.fn().mockResolvedValue([]) },
    request: { findUnique: jest.fn().mockResolvedValue(null) },
    sceneIndex: {
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn().mockResolvedValue(null),
    },
    requestDiagnosticObservation: { findMany: jest.fn().mockResolvedValue([]) },
  };
  const transaction = jest.fn(
    async (
      work: (tx: {
        requestDiagnosticEvent: { upsert: (input: EventWrite) => void };
        requestDiagnosticSync: { update: (input: SyncWrite) => void };
      }) => Promise<void>,
    ) => {
      const eventWrites: EventWrite[] = [];
      const syncWrites: SyncWrite[] = [];
      await work({
        requestDiagnosticEvent: {
          upsert: (input) => {
            eventWrites.push(input);
          },
        },
        requestDiagnosticSync: {
          update: (input) => {
            syncWrites.push(input);
          },
        },
      });
      if (state.failCommit) throw Error('synthetic sensitive storage failure');
      for (const { create } of eventWrites) {
        if (!events.has(create.id)) events.set(create.id, create);
      }
      for (const { where, data } of syncWrites)
        storeCheckpoint(where.source, data);
    },
  );
  const movieSnapshot = jest
    .fn()
    .mockResolvedValue([{ movieId: 7, stashId: 'scene' }]);
  const makeService = () =>
    new DiagnosticsService(
      ...([
        { ...db, $transaction: transaction },
        { findOne: jest.fn().mockResolvedValue(config) },
        { getAcquisitionEvidence: () => ({ sourcesReady: false, states: [] }) },
        { getMovieSnapshot: movieSnapshot },
        {},
        { getConfiguredCatalogProvider: () => ({ providerKey: 'STASHDB' }) },
        {},
      ] as unknown as ConstructorParameters<typeof DiagnosticsService>),
    );

  return {
    service: makeService(),
    makeService,
    syncs,
    events,
    state,
    db,
    movieSnapshot,
    config,
    historyRequests,
    transaction,
  };
}

beforeEach(() => {
  jest.useFakeTimers({ now: FIXED_NOW });
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

it('keeps the existing checkpoint and last success for 5,001 records while other observations continue', async () => {
  const f = fixture();
  f.state.history = () => Response.json(buildHistoryRecords(5001));
  await expect(f.service.observe()).rejects.toMatchObject({
    message: incomplete,
    status: 502,
  });
  jest.setSystemTime(new Date(fixedIso(15_000)));
  const [cooldown] = await Promise.allSettled([f.service.observe()]);
  expect(f.historyRequests).toHaveLength(1);
  expect(cooldown).toEqual({ status: 'fulfilled', value: undefined });
  expect((await f.service.details('scene')).sync).toEqual({
    source: firstSource,
    since: checkpoint,
    checkedAt,
    error: incomplete,
    incomplete: true,
    retryAt: fixedIso(60_000),
  });
  expect(f.transaction).not.toHaveBeenCalled();
  expect(f.events.size).toBe(0);

  expect(f.db.requestAction.findMany).toHaveBeenCalledTimes(2);
  expect(f.movieSnapshot).toHaveBeenCalledTimes(2);
  expect(f.db.sceneIndex.findMany).toHaveBeenCalledTimes(4);
  expect(f.db.requestDiagnosticObservation.findMany).toHaveBeenCalledTimes(2);

  f.config.id = 'second';
  f.state.history = () => Response.json([]);
  await f.service.observe();
  expect(f.historyRequests).toHaveLength(2);
  expect((await f.service.details('scene')).sync).toMatchObject({
    checkedAt: new Date(fixedIso(15_000)),
    error: null,
  });
  f.config.id = 'first';
  await f.service.observe();
  expect(f.historyRequests).toHaveLength(2);
  expect((await f.makeService().details('scene')).sync).toMatchObject({
    error: incomplete,
    incomplete: true,
    retryAt: null,
  });
});

it('keeps a valid leap-day timestamp when its offset changes the UTC day', async () => {
  const f = fixture();
  f.state.history = () =>
    Response.json(
      buildHistoryRecords(1, { date: '2024-02-29T00:15:00.1234567+01:00' }),
    );
  await f.service.observe();
  expect([...f.events.values()].map((event) => event.occurredAt)).toEqual([
    new Date('2024-02-28T23:15:00.123Z'),
  ]);
});

it.each([
  [
    'numeric date string',
    () => Response.json(buildHistoryRecords(1, { date: '1' })),
  ],
  [
    'nonexistent calendar day',
    () =>
      Response.json(
        buildHistoryRecords(1, { date: '2026-02-30T12:00:00.000Z' }),
      ),
  ],
  [
    'malformed row after a valid event',
    () =>
      Response.json([
        ...buildHistoryRecords(1),
        { id: 2, movieId: 7, date: 1, eventType: 'grabbed' },
      ]),
  ],
  [
    'unconfirmed records envelope',
    () => Response.json({ records: buildHistoryRecords(1) }),
  ],
  [
    'failed HTTP response',
    () => new Response('synthetic sensitive body', { status: 503 }),
  ],
  [
    'response above the byte guard',
    () => new Response(' '.repeat(8 * 1024 * 1024 + 1)),
  ],
])(
  'marks a %s incomplete without starting the event transaction',
  async (_label, payload) => {
    const f = fixture();
    f.state.history = payload;
    await expect(f.service.observe()).rejects.toThrow(incomplete);
    expect(f.syncs.get(firstSource)).toMatchObject({
      since: checkpoint,
      checkedAt,
      error: incomplete,
    });
    expect(f.transaction).not.toHaveBeenCalled();
    expect(f.events.size).toBe(0);
  },
);

it('retries the same window at the deadline, doubles the delay and caps it at fifteen minutes', async () => {
  const f = fixture();
  f.state.history = () => Response.json(buildHistoryRecords(5001));
  let elapsed = 0;
  for (const delay of [60_000, 120_000, 240_000, 480_000, 900_000, 900_000]) {
    jest.setSystemTime(new Date(fixedIso(elapsed)));
    await expect(f.service.observe()).rejects.toThrow(incomplete);
    elapsed += delay;
    expect((await f.service.details('scene')).sync).toMatchObject({
      since: checkpoint,
      checkedAt,
      retryAt: fixedIso(elapsed),
    });
    jest.setSystemTime(new Date(fixedIso(elapsed - 1)));
    await expect(f.service.observe()).resolves.toBeUndefined();
  }
  expect(f.historyRequests).toEqual(
    Array<string>(6).fill(
      `?date=${encodeURIComponent(new Date(+checkpoint - 300_000).toISOString())}`,
    ),
  );
  expect(f.transaction).not.toHaveBeenCalled();
});

it('retains the checkpoint after a failed commit, recovers and dedupes the overlap replay', async () => {
  const f = fixture();
  f.state.failCommit = true;
  await expect(f.service.observe()).rejects.toThrow(incomplete);
  expect(f.transaction).toHaveBeenCalledTimes(1);
  expect(f.events.size).toBe(0);
  expect(f.syncs.get(firstSource)).toMatchObject({
    since: checkpoint,
    checkedAt,
    error: incomplete,
  });

  f.state.failCommit = false;
  jest.setSystemTime(new Date(fixedIso(60_000)));
  await f.service.observe();
  expect(f.historyRequests[1]).toBe(f.historyRequests[0]);
  expect(f.events.size).toBe(2);
  expect((await f.service.details('scene')).sync).toEqual({
    source: firstSource,
    since: new Date(fixedIso(60_000)),
    checkedAt: new Date(fixedIso(60_000)),
    error: null,
  });

  jest.setSystemTime(new Date(fixedIso(75_000)));
  await f.service.observe();
  expect(f.historyRequests[2]).toBe(
    `?date=${encodeURIComponent(fixedIso(-240_000))}`,
  );
  expect(f.events.size).toBe(2);
  expect(f.transaction).toHaveBeenCalledTimes(3);

  f.state.failCommit = true;
  jest.setSystemTime(new Date(fixedIso(90_000)));
  await expect(f.service.observe()).rejects.toThrow(incomplete);
  expect((await f.service.details('scene')).sync).toMatchObject({
    since: new Date(fixedIso(75_000)),
    checkedAt: new Date(fixedIso(75_000)),
    retryAt: fixedIso(150_000),
  });
  expect(f.events.size).toBe(2);
});

it('preserves attempt type, state case, nullable counts and independent pagination flags', async () => {
  const f = fixture();
  const automatic = {
    id: 'a'.repeat(64),
    source: firstSource,
    mode: 'AUTOMATIC',
    state: 'completed',
    candidateCount: null,
    rejectedCount: null,
  };
  const diagnostic = {
    id: 'b'.repeat(64),
    source: firstSource,
    mode: 'DIAGNOSTIC',
    state: 'COMPLETED',
    candidateCount: 0,
    rejectedCount: 0,
  };
  f.db.requestSearchAttempt.findMany.mockResolvedValue([
    automatic,
    ...Array.from({ length: 50 }, (_, index) => ({
      ...diagnostic,
      id: evidenceId(diagnostic.id, index),
      createdAt: FIXED_NOW,
    })),
  ]);

  const details = await f.service.details('scene');
  expect(details.attempts).toHaveLength(50);
  expect(details.attempts[0]).toMatchObject(automatic);
  expect(details.attempts[1]).toMatchObject({
    mode: diagnostic.mode,
    state: diagnostic.state,
    candidateCount: 0,
    rejectedCount: 0,
  });
  expect(details.hasMoreAttempts).toBe(true);
  expect(details.nextAttemptCursor).toEqual(expect.any(String));
  expect(details.hasMoreEvents).toBe(false);
  expect(details.nextEventCursor).toBeUndefined();
  expect(f.historyRequests).toHaveLength(0);
});
