# Evaluation test harness

This document covers the deterministic evaluation transport guard and synthetic
fixtures for T0. It changes tests only; no product behaviour or deployment path
is involved.

## Commands

Run from the app directory with the existing dependencies already installed.
CI pins Node 22 and pnpm 10.32.0, so run the same Node 22 there; a locally
approved Node 22 binary is used below without installing anything.

Backend unit tests:

```powershell
cd apps/sp-api
node node_modules/jest/bin/jest.js --runInBand
node node_modules/jest/bin/jest.js --runInBand src/evaluation.spec.ts
node node_modules/jest/bin/jest.js --runInBand src/diagnostics/diagnostics.service.spec.ts
```

Frontend tests:

```powershell
cd apps/sp-web
node node_modules/vitest/vitest.mjs run
node node_modules/vitest/vitest.mjs run src/evaluation.spec.ts
```

`--localstorage-file` is only a Node 26 workaround: a broken
`globalThis.localStorage` on Node 26 needs it. It is not required, and must not
be added, on Node 22.

CI equivalents remain:

```text
pnpm --filter ./apps/sp-api test --runInBand
pnpm --filter ./apps/sp-web test
```

The isolated PostgreSQL upgrade proof stays in
`scripts/check-integration-upgrade.mjs`. This harness does not create, seed or
connect to any database.

## Offline transport guard

### Backend (Jest)

`apps/sp-api/package.json` adds
`setupFilesAfterEnv: ["<rootDir>/../test/evaluation/offline-guard.ts"]`.
The guard:

- replaces the ambient `fetch` with a rejecting wrapper for every method,
  including plain `GET`;
- reads the method from `init.method` first and then from a `Request` input, so
  `new Request(url, { method: 'DELETE' })` is not mistaken for a `GET`;
- blocks `net.Socket.prototype.connect`, `tls.connect`, `http.request`,
  `http.get`, `https.request` and `https.get` before a connection exists;
- records the attempt and throws `OfflineTransportError` synchronously or as a
  rejected promise, so no native transport is reached;
- keeps an `afterEach` check that fails the test with any pending violation,
  even when the code under test swallowed the error;
- strips URL credentials, query strings and fragments from every recorded
  detail, so a token cannot reach a Jest log;
- restores every patched Node built-in and `globalThis.fetch` from `afterAll`,
  so a process reused by a later suite cannot leak the guard.

Existing specs that assign their own `global.fetch` keep control: the guard is
installed once before the specs load and never re-installs itself after a test
begins. Per-test mocks remain the only way to answer HTTP in a unit test.

### Frontend (Vitest)

`apps/sp-web/src/test-setup.ts` blocks `globalThis.fetch` and
`XMLHttpRequest.prototype.open`/`send` in the same way, redacts rejection
details, fails the test from `afterEach` when a violation was swallowed, and
restores the original browser handles from `afterAll`. Angular's
`provideHttpClientTesting()` and explicit service doubles bypass the browser
transport, so existing tests need no changes.

## Adding a blocked-traffic check

Import the helpers from the guard module and drain exactly the expected
violation:

```ts
import {
  takeOfflineViolations,
  throwIfPendingOfflineViolations,
} from '../test/evaluation/offline-guard';

await fetch('http://whisparr.fixture/api/v3/command', {
  method: 'POST',
  body: JSON.stringify({ name: 'MovieGrab' }),
}).catch((error) => {
  expect(error.name).toBe('OfflineTransportError');
  expect(error.code).toBe('OFFLINE_TRANSPORT_BLOCKED');
});

expect(takeOfflineViolations()).toHaveLength(1);
```

Do not add an environment flag, a global allowlist or a product monkeypatch to
make traffic pass. If a test needs realistic HTTP, install the strict fake
transport:

```ts
import { createFakeTransport, jsonResponse } from '../test/evaluation/fake-transport';

const transport = createFakeTransport(
  [{ method: 'GET', path: '/scenes', handler: () => jsonResponse({ data: [] }) }],
  { origin: 'http://tpdb.fixture' },
);
const original = global.fetch;
global.fetch = transport.fetch;
try {
  // exercise the real adapter/service
} finally {
  global.fetch = original;
}
```

The fake transport is read-only and synthetic-only:

- every request must match both the configured origin and a registered
  method + path; the same path on any other host is blocked. Call sites that
  omit `origin` keep a synthetic-only fallback (`.fixture`, `.test`,
  `localhost` or loopback) and still block real hosts, but pinning `origin` is
  required for full host isolation;
- the method comes from `init.method` or the `Request` input, so a `DELETE`
  disguised as a `Request` cannot match a `GET` route;
- `GET`/`HEAD` are permitted only on a non-GraphQL path. Any path ending in
  `/graphql` accepts `POST` only, so a registered `GET` fixture cannot become a
  shortcut around the GraphQL read rule;
- a GraphQL `POST` must carry one JSON object with a string `query` and an
  optional object `variables`. The query must start with `query` or a `{`
  shorthand and must not contain a `mutation` or `subscription` operation. A
  mutation, subscription, document mixing a read with a write, batched array,
  missing or non-string query, non-JSON or opaque body, non-string body value or
  extra `extensions`-style key is refused before any handler runs;
- a `Request` body is read through a clone, so the caller's original body stays
  unconsumed; an explicit string `init.body` is used first;
- a refused request is recorded in the same pending-violation list as a native
  attempt, so a caller that swallows the rejection still fails at `afterEach`;
- every accepted request's URL, method, headers and effective body are captured
  for assertions, and rejection details are redacted. A rejection names only
  the origin and path plus a fixed reason; it never copies the request body or
  its arguments.

The fixtures deliberately omit API keys, so a leaked
`Authorization`/`ApiKey`/`X-Api-Key` header fails the assertion rather than
being masked.

The frontend equivalent drains from `./test-setup`; replace the browser
transport with an explicit test double and restore it in `finally`.

Synthetic boot callbacks and non-disposable database writes are covered the
same way: a boot callback that tries `fetch` or `net.connect` fails closed at
the guard with no real traffic, and the pending list is empty after the expected
violations are drained.

## Synthetic fixtures

`apps/sp-api/test/evaluation/synthetic-fixtures.ts` provides deterministic,
credential-free builders:

- `buildTpdbScenes()` / `buildTpdbFeedPage()`: 120 distinct TPDB scenes, paged by
  the requested `page`/`per_page`. The adapter clamp to 25 is asserted with a
  caller request of 100; normal pagination is asserted over pages 1-5 at 24
  items plus an empty page 6.
- `buildSharedPerformerScenes()`: two performer queries sharing the same 100
  scene IDs, so union and intersection are both 100. This fixture is reserved
  for the All Sources work; the current multi-performer truncation is not
  asserted as a passing outcome.
- `completeStashAvailability()` / `truncatedStashAvailability()`: a count that
  matches its rows, and a count of two with one row. The Stash adapter spec
  proves the first is accepted and the second is rejected as incomplete.
- `buildHistoryRecords(5000 | 5001)`: valid integer IDs, a mapped movie, fixed
  timestamps and a known event type. `FIXED_NOW` and `fixedIso()` keep the
  diagnostics checkpoint deterministic when fake timers are used.
- `buildTpdbScene()`, `buildStashScene()` and `historyRecords` overrides for
  narrower cases.

All fixtures use the `*.fixture` hosts and no real credentials.

## Assumptions and known gaps

- The guard covers unit/Vitest runs only. The separate e2e Jest config and
  supertest are unchanged because they intentionally start an ephemeral server.
- The Node socket guard cannot intercept a native database driver that bypasses
  Node's `net`/`http` modules. Unit specs replace Prisma with in-memory doubles;
  the real PostgreSQL proof remains the isolated upgrade script.
- Test-runner IPC is not a TCP connection and is not used by the guard.
- The GraphQL transport rule is a conservative shape check, not a GraphQL
  parser. It supports only the single `{ query, variables }` read documents the
  current fixtures and providers send; a future read shape must be added
  deliberately with a positive fixture rather than loosening the rule.
- This change is harness-only. Existing T2 adapter and service coverage is
  unchanged; All Sources multi-provider pagination, fallback identity dispatch
  and other T2-T5 behaviour are still deliberately not asserted as working.
  Only the real TPDB single-provider adapter path, the real Stash read query,
  the 25-scene clamp and the existing diagnostics 5,000/5,001 observer boundary
  are exercised.

## Library metadata triage

The library table shows the last indexed Stash data.
`IndexingService.syncLibraryProjection` (every five minutes, or a manual
`library` sync job) pages `StashAdapter.getLocalLibraryScenePage` and upserts
each scene's Stash fields into `LibrarySceneIndex`
(`apps/sp-api/src/providers/stash/stash.adapter.ts`,
`apps/sp-api/src/indexing/indexing.service.ts`). The adapter normalizes
`performerIds`/`performerNames`, `tagIds`/`tagNames`, `studioId`/`studioName`
and `releaseDate` before indexing. `toNamedEntities` keeps the id
and name arrays aligned and drops any performer or tag that lacks an id or a
name. Nothing is inferred from the title and no catalog data is merged into
these arrays.

- **Missing performers or tags.** Empty `performerIds` or `tagIds` can mean
  Stash supplied no records or that every record lacked an ID or a name.
  The adapter checks favorites on the original records separately. A scene
  can therefore match a favorites filter even when its indexed list is empty.
- **Missing studio and release date.** `studioId` is null when Stash has no
  studio. The default `RELEASE_DATE` sort sets no null ordering, so undated
  scenes can appear ahead of dated ones under PostgreSQL's descending default.
- **Filter and order effects.** Tag filters use `hasSome` or `hasEvery` on
  `tagIds`. Studio filters use `in` on `studioId`
  (`apps/sp-api/src/library/library-scene-query.service.ts`). An empty tag
  list or null studio cannot match the corresponding filter. The library
  controller supports tag, studio, source and favorites filters. Filtering by
  performer ID is internal to the query service. Library scene responses include
  `performerNames`.
  `GET /api/library/tags` unnests both tag arrays, so an empty array yields no
  option. `GET /api/library/studios` lists indexed studios with both an ID and
  a name and can also include parent networks from Stash. Title and
  created/updated sorts do not depend on these fields.
- **Overlapping gaps.** Metadata hydration fills `SceneIndex` from the catalog
  by `stashId`. It updates title, description, image, studio, release date and
  duration. It leaves performer and tag arrays and `LibrarySceneIndex`
  untouched. A hydrated scene row and its library row can therefore
  disagree about studio or date, and a catalog correction cannot repair a
  library performer/tag gap.
- **Unlinked scenes.** `catalogSources` is derived only from Stash `stash_ids`,
  so the library source filter excludes scenes without a catalog reference even
  though they remain in the library.

Check read-only before changing anything:

- the Stash scene page for its performers, tags, studio and date;
- `GET /api/indexing/status` for sync state and the metadata backlog counters;
- `GET /api/library/scenes` for the same scene with and without
  `tagIds`, `studioIds` and the `favorite*Only` filters;
- `GET /api/library/tags?query=` and `GET /api/library/studios?query=` for
  option coverage.

Do not guess a missing performer or tag from a title, merge or deduplicate
records by hand, or backfill projection rows directly. Correct the Stash
metadata or the catalog link and let the next library sync re-project it.
