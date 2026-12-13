import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { ActivatedRouteSnapshot, RouterStateSnapshot } from '@angular/router';
import { NEVER, firstValueFrom, of, type Observable } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  parseDiscoveryCapabilities,
  type DiscoveryCapabilitiesParseResult,
} from './discovery-capabilities.parser';
import {
  DISCOVERY_CAPABILITIES_ROUTE_DATA_KEY,
  discoveryCapabilitiesFromData,
  findDiscoveryChoice,
  listSupportedTrendingChoices,
  readDiscoveryCapabilitiesRouteState,
  type DiscoveryCapabilitiesRouteData,
} from './discovery-capabilities.route-state';
import {
  DISCOVERY_CAPABILITIES_TIMEOUT_MS,
  discoveryCapabilitiesResolver,
} from './discovery-capabilities.resolver';
import {
  DISCOVERY_CAPABILITIES_URL,
  DiscoveryCapabilitiesService,
} from './discovery-capabilities.service';
import {
  DISCOVERY_CAPABILITY_SOURCES,
  type DiscoveryCapabilitySort,
  type DiscoveryCapabilitySource,
  type DiscoveryCapabilitySurface,
} from './discovery-capabilities.types';
import type { CatalogProviderType } from '../api/integrations.types';

const SURFACES: readonly DiscoveryCapabilitySurface[] = [
  'SCENES',
  'PERFORMERS',
  'STUDIOS',
  'PERFORMER_SCENES',
  'STUDIO_SCENES',
  'HOME',
];

const SORTS: Record<DiscoveryCapabilitySurface, DiscoveryCapabilitySort> = {
  SCENES: 'DATE',
  PERFORMERS: 'NAME',
  STUDIOS: 'NAME',
  PERFORMER_SCENES: 'DATE',
  STUDIO_SCENES: 'DATE',
  HOME: 'DATE',
};

const FILTERS = {
  maxPerformers: 0,
  maxStudios: 0,
  maxTags: 0,
  performerModes: [],
  tagModes: [],
  favorites: ['ALL', 'STUDIO', 'PERFORMER'],
  networkStudios: false,
  gender: false,
  studio: false,
  name: true,
};

interface PayloadOptions {
  catalogs?: ReadonlyArray<CatalogProviderType>;
  stash?: boolean;
}

/** Small valid wire payload; scenario flags drive source availability. */
function payload(options: PayloadOptions = {}): Record<string, unknown> {
  const catalogs = options.catalogs ?? ['STASHDB', 'TPDB'];
  const stash = options.stash ?? true;
  const configured: Record<DiscoveryCapabilitySource, boolean> = {
    ALL: catalogs.length > 0,
    STASHDB: catalogs.includes('STASHDB'),
    FANSDB: catalogs.includes('FANSDB'),
    TPDB: catalogs.includes('TPDB'),
    STASH: stash,
  };
  const primary = catalogs.length > 0 ? catalogs[0] : null;

  const surfaces: Record<string, unknown> = {};
  for (const surface of SURFACES) {
    const directory = surface === 'PERFORMERS' || surface === 'STUDIOS';
    const naturalSource: DiscoveryCapabilitySource =
      catalogs.length > 0 ? catalogs[0] : stash ? 'STASH' : surface === 'HOME' ? 'STASHDB' : 'ALL';
    const naturalSort: DiscoveryCapabilitySort =
      surface === 'HOME' && naturalSource === 'STASH' ? 'CREATED_AT' : SORTS[surface];

    const pairs: Array<{
      source: DiscoveryCapabilitySource;
      sort: DiscoveryCapabilitySort;
      supported: boolean;
    }> = [
      {
        source: naturalSource,
        sort: naturalSort,
        supported: configured[naturalSource] === true,
      },
      ...(surface === 'HOME'
        ? []
        : [
            {
              source: 'ALL' as const,
              sort: directory ? ('NAME' as const) : ('DATE' as const),
              supported: configured.ALL === true,
            },
            {
              source: 'ALL' as const,
              sort: 'TRENDING' as const,
              supported: false,
            },
          ]),
      {
        source: 'TPDB',
        sort: 'TRENDING',
        supported: configured.TPDB === true && surface !== 'PERFORMER_SCENES',
      },
      {
        source: 'TPDB',
        sort: 'DATE',
        supported: configured.TPDB === true && !directory,
      },
    ];

    const uniquePairs = pairs.filter(
      (pair, index) =>
        pairs.findIndex(
          (candidate) => candidate.source === pair.source && candidate.sort === pair.sort,
        ) === index,
    );

    const supportedPairs = uniquePairs.filter((pair) => pair.supported);
    const choices = uniquePairs.map((pair) => {
      const preferredFallback =
        pair.source === 'ALL' && pair.sort === 'TRENDING'
          ? supportedPairs.find(
              (candidate) => candidate.source === 'TPDB' && candidate.sort === 'TRENDING',
            )
          : null;
      const resolvedFallback = preferredFallback ?? supportedPairs[0];
      return {
        ...pair,
        reason: pair.supported
          ? null
          : `${pair.source} does not support ${pair.sort} on ${surface}.`,
        fallback:
          !pair.supported && configured[pair.source] && resolvedFallback
            ? {
                source: resolvedFallback.source,
                sort: resolvedFallback.sort,
              }
            : null,
        filters: FILTERS,
      };
    });

    surfaces[surface] = {
      fallback: supportedPairs[0] ?? {
        source: naturalSource,
        sort: naturalSort,
      },
      choices,
    };
  }

  return {
    primarySource: primary,
    sources: DISCOVERY_CAPABILITY_SOURCES.map((source) => ({
      source,
      label: source,
      configured: configured[source],
    })),
    surfaces,
  };
}

function parsedPayload(options: PayloadOptions = {}) {
  const result = parseDiscoveryCapabilities(payload(options));
  if (!result.ok) {
    throw new Error(result.reason);
  }
  return result.capabilities;
}

function resolve() {
  return TestBed.runInInjectionContext(() =>
    firstValueFrom(
      discoveryCapabilitiesResolver(
        {} as ActivatedRouteSnapshot,
        {} as RouterStateSnapshot,
      ) as Observable<DiscoveryCapabilitiesRouteData>,
    ),
  );
}

describe('DiscoveryCapabilitiesService with the resolver', () => {
  let httpMock: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    httpMock = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    httpMock.verify();
  });

  it('does not fetch until an authenticated discovery route resolves', () => {
    httpMock.expectNone(DISCOVERY_CAPABILITIES_URL);
    expect(TestBed.inject(DiscoveryCapabilitiesService)).toBeDefined();
    httpMock.expectNone(DISCOVERY_CAPABILITIES_URL);
  });

  it('fetches capabilities once and resolves supported choices including ALL', async () => {
    const resultPromise = resolve();
    const request = httpMock.expectOne(DISCOVERY_CAPABILITIES_URL);
    expect(request.request.method).toBe('GET');
    request.flush(payload());

    const state = await resultPromise;
    expect(state.status).toBe('ready');
    if (state.status !== 'ready') return;

    expect(state.capabilities.primarySource).toBe('STASHDB');
    expect(findDiscoveryChoice(state.capabilities, 'SCENES', 'ALL', 'DATE')?.supported).toBe(true);
    expect(findDiscoveryChoice(state.capabilities, 'SCENES', 'TPDB', 'TRENDING')?.supported).toBe(
      true,
    );
    expect(
      readDiscoveryCapabilitiesRouteState({
        [DISCOVERY_CAPABILITIES_ROUTE_DATA_KEY]: state,
      }).status,
    ).toBe('ready');
    httpMock.expectNone(DISCOVERY_CAPABILITIES_URL);
  });

  it('surfaces single-source Trending and local-only configurations', async () => {
    const singlePromise = resolve();
    httpMock
      .expectOne(DISCOVERY_CAPABILITIES_URL)
      .flush(payload({ catalogs: ['TPDB'], stash: false }));
    const single = await singlePromise;
    expect(single.status).toBe('ready');
    if (single.status === 'ready') {
      expect(
        listSupportedTrendingChoices(single.capabilities, 'SCENES').map((entry) => entry.source),
      ).toEqual(['TPDB']);
      expect(findDiscoveryChoice(single.capabilities, 'SCENES', 'ALL', 'TRENDING')).toMatchObject({
        supported: false,
        fallback: { source: 'TPDB', sort: 'TRENDING' },
      });
    }

    const localPromise = resolve();
    httpMock.expectOne(DISCOVERY_CAPABILITIES_URL).flush(payload({ catalogs: [], stash: true }));
    const local = await localPromise;
    expect(local.status).toBe('ready');
    if (local.status === 'ready') {
      expect(local.capabilities.primarySource).toBeNull();
      expect(findDiscoveryChoice(local.capabilities, 'SCENES', 'ALL', 'DATE')).toMatchObject({
        supported: false,
        fallback: null,
      });
      expect(listSupportedTrendingChoices(local.capabilities, 'SCENES')).toEqual([]);
    }
  });

  it('resolves a malformed payload to a clear failure instead of throwing', async () => {
    const resultPromise = resolve();
    httpMock.expectOne(DISCOVERY_CAPABILITIES_URL).flush({ surfaces: {} });

    const state = await resultPromise;
    expect(state).toMatchObject({
      status: 'failed',
      reason: 'malformed',
      retryable: true,
    });
    if (state.status === 'failed') {
      expect(state.message).toContain('invalid');
    }
    expect(
      discoveryCapabilitiesFromData({ [DISCOVERY_CAPABILITIES_ROUTE_DATA_KEY]: state }),
    ).toBeNull();
  });

  it('distinguishes a missing legacy endpoint from a transient failure', async () => {
    const missingPromise = resolve();
    httpMock
      .expectOne(DISCOVERY_CAPABILITIES_URL)
      .flush({ message: 'Not found' }, { status: 404, statusText: 'Not Found' });
    const missing = await missingPromise;
    expect(missing).toMatchObject({
      status: 'failed',
      reason: 'not-found',
      retryable: false,
    });

    const failedPromise = resolve();
    httpMock
      .expectOne(DISCOVERY_CAPABILITIES_URL)
      .flush({ message: 'Server error' }, { status: 500, statusText: 'Server Error' });
    const failed = await failedPromise;
    expect(failed).toMatchObject({
      status: 'failed',
      reason: 'http',
      retryable: true,
    });
    if (failed.status === 'failed') {
      expect(failed.message).toContain('Retry');
    }
  });

  it('refetches on fresh entry so stale configuration is not reused', async () => {
    const firstPromise = resolve();
    httpMock
      .expectOne(DISCOVERY_CAPABILITIES_URL)
      .flush(payload({ catalogs: ['TPDB'], stash: false }));
    const first = await firstPromise;

    const secondPromise = resolve();
    httpMock
      .expectOne(DISCOVERY_CAPABILITIES_URL)
      .flush(payload({ catalogs: ['STASHDB'], stash: false }));
    const second = await secondPromise;

    expect(first.status).toBe('ready');
    expect(second.status).toBe('ready');
    if (first.status === 'ready' && second.status === 'ready') {
      expect(first.capabilities.primarySource).toBe('TPDB');
      expect(second.capabilities.primarySource).toBe('STASHDB');
    }
    httpMock.expectNone(DISCOVERY_CAPABILITIES_URL);
  });
});

describe('discoveryCapabilitiesResolver timeout and recovery', () => {
  it('times out and recovers on re-entry without hanging navigation', async () => {
    vi.useFakeTimers();
    const capabilities = parsedPayload({ catalogs: ['STASHDB'], stash: false });
    const getCapabilities = vi
      .fn<() => Observable<DiscoveryCapabilitiesParseResult>>()
      .mockReturnValueOnce(NEVER)
      .mockReturnValueOnce(of({ ok: true, capabilities }));

    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        {
          provide: DiscoveryCapabilitiesService,
          useValue: { getCapabilities },
        },
      ],
    });

    try {
      const timedOutPromise = resolve();
      await vi.advanceTimersByTimeAsync(DISCOVERY_CAPABILITIES_TIMEOUT_MS + 1);
      const timedOut = await timedOutPromise;
      expect(timedOut).toMatchObject({
        status: 'failed',
        reason: 'timeout',
        retryable: true,
      });
      if (timedOut.status === 'failed') {
        expect(timedOut.message).toContain('too long');
      }

      const recovered = await resolve();
      expect(recovered.status).toBe('ready');
      if (recovered.status === 'ready') {
        expect(recovered.capabilities.primarySource).toBe('STASHDB');
      }
      expect(getCapabilities).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
