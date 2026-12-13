import { describe, expect, it } from 'vitest';
import { routes } from '../../app.routes';
import { requireAuthenticatedGuard } from '../guards/auth-route.guard';
import { requireSetupCompleteGuard } from '../guards/setup-route.guard';
import {
  parseDiscoveryCapabilities,
  type DiscoveryCapabilitiesParseResult,
} from './discovery-capabilities.parser';
import {
  DISCOVERY_CAPABILITIES_ROUTE_DATA_KEY,
  discoveryCapabilitiesFromData,
  discoveryFallbackParams,
  findDiscoveryChoice,
  listConfiguredDiscoverySources,
  listSupportedTrendingChoices,
  readDiscoveryCapabilitiesRouteState,
  readDiscoveryFilterBounds,
  readDiscoverySourceLabel,
  readUnsupportedDiscoveryReason,
} from './discovery-capabilities.route-state';
import {
  DISCOVERY_CAPABILITY_SORTS,
  DISCOVERY_CAPABILITY_SOURCES,
  type DiscoveryCapabilitySort,
  type DiscoveryCapabilitySource,
  type DiscoveryCapabilitySurface,
} from './discovery-capabilities.types';

type ConfiguredSource = Record<DiscoveryCapabilitySource, boolean>;

const SURFACE_SORTS: Record<DiscoveryCapabilitySurface, readonly DiscoveryCapabilitySort[]> = {
  SCENES: ['TRENDING', 'POPULARITY', 'DATE', 'TITLE', 'CREATED_AT', 'UPDATED_AT'],
  PERFORMERS: [
    'NAME',
    'BIRTHDATE',
    'DEATHDATE',
    'SCENE_COUNT',
    'POPULARITY',
    'CAREER_START_YEAR',
    'DEBUT',
    'LAST_SCENE',
    'CREATED_AT',
    'UPDATED_AT',
  ],
  STUDIOS: ['NAME', 'CREATED_AT', 'UPDATED_AT'],
  PERFORMER_SCENES: ['TITLE', 'DATE', 'TRENDING', 'CREATED_AT', 'UPDATED_AT'],
  STUDIO_SCENES: ['TRENDING', 'POPULARITY', 'DATE', 'TITLE', 'CREATED_AT', 'UPDATED_AT'],
  HOME: ['TRENDING', 'POPULARITY', 'DATE', 'TITLE', 'CREATED_AT', 'UPDATED_AT'],
};

const SURFACE_SOURCES: Record<DiscoveryCapabilitySurface, readonly DiscoveryCapabilitySource[]> = {
  SCENES: DISCOVERY_CAPABILITY_SOURCES,
  PERFORMERS: DISCOVERY_CAPABILITY_SOURCES,
  STUDIOS: DISCOVERY_CAPABILITY_SOURCES,
  PERFORMER_SCENES: DISCOVERY_CAPABILITY_SOURCES,
  STUDIO_SCENES: DISCOVERY_CAPABILITY_SOURCES,
  HOME: ['STASHDB', 'FANSDB', 'TPDB', 'STASH'],
};

const SOURCE_LABELS: Record<DiscoveryCapabilitySource, string> = {
  ALL: 'All Sources',
  STASHDB: 'StashDB',
  FANSDB: 'FansDB',
  TPDB: 'ThePornDB',
  STASH: 'Stash',
};

interface FixtureChoice {
  source: DiscoveryCapabilitySource;
  sort: DiscoveryCapabilitySort;
  supported: boolean;
  reason: string | null;
  fallback: { source: DiscoveryCapabilitySource; sort: DiscoveryCapabilitySort } | null;
  filters: ReturnType<typeof filtersFor>;
}

function configuredSources(
  catalogs: ReadonlyArray<'STASHDB' | 'FANSDB' | 'TPDB'>,
  stash: boolean,
): ConfiguredSource {
  return {
    ALL: catalogs.length > 0,
    STASHDB: catalogs.includes('STASHDB'),
    FANSDB: catalogs.includes('FANSDB'),
    TPDB: catalogs.includes('TPDB'),
    STASH: stash,
  };
}

function isDirectory(surface: DiscoveryCapabilitySurface): boolean {
  return surface === 'PERFORMERS' || surface === 'STUDIOS';
}

function fullSupport(
  surface: DiscoveryCapabilitySurface,
  source: DiscoveryCapabilitySource,
  sort: DiscoveryCapabilitySort,
): boolean {
  if (surface === 'HOME') {
    if (source === 'STASH') {
      return sort === 'TITLE' || sort === 'CREATED_AT' || sort === 'UPDATED_AT';
    }
    return (
      sort === 'DATE' ||
      sort === 'TITLE' ||
      sort === 'CREATED_AT' ||
      sort === 'UPDATED_AT' ||
      sort === 'TRENDING'
    );
  }

  if (source === 'ALL') {
    if (isDirectory(surface)) {
      return sort === 'NAME';
    }
    return sort === 'DATE' || sort === 'TITLE';
  }

  if (source === 'TPDB') {
    if (sort === 'POPULARITY') {
      return false;
    }
    if (surface === 'PERFORMERS') {
      return sort === 'NAME' || sort === 'CREATED_AT' || sort === 'UPDATED_AT';
    }
    if (surface === 'STUDIOS') {
      return sort === 'NAME';
    }
    if (surface === 'PERFORMER_SCENES' && sort === 'TRENDING') {
      return false;
    }
    return true;
  }

  if (source === 'STASH') {
    if (sort === 'TRENDING' || sort === 'POPULARITY') {
      return false;
    }
    if (surface === 'PERFORMERS') {
      return (
        sort === 'NAME' ||
        sort === 'BIRTHDATE' ||
        sort === 'SCENE_COUNT' ||
        sort === 'CAREER_START_YEAR' ||
        sort === 'LAST_SCENE' ||
        sort === 'CREATED_AT' ||
        sort === 'UPDATED_AT'
      );
    }
    return true;
  }

  return true;
}

function filtersFor(
  surface: DiscoveryCapabilitySurface,
  source: DiscoveryCapabilitySource,
  sort: DiscoveryCapabilitySort,
  tpdbConfigured: boolean,
) {
  const cap = 20;
  const tpdbCap = 4;
  const favorites: Array<'ALL' | 'STUDIO' | 'PERFORMER'> =
    surface === 'PERFORMERS'
      ? ['PERFORMER']
      : surface === 'STUDIOS'
        ? ['STUDIO']
        : source === 'TPDB' && (surface === 'PERFORMER_SCENES' || surface === 'STUDIO_SCENES')
          ? []
          : ['ALL', 'STUDIO', 'PERFORMER'];

  if (surface === 'PERFORMERS') {
    return {
      maxPerformers: 0,
      maxStudios: source === 'TPDB' ? 0 : 1,
      maxTags: 0,
      performerModes: [],
      tagModes: [],
      favorites,
      networkStudios: false,
      gender: true,
      studio: source !== 'TPDB',
      name: true,
    };
  }
  if (surface === 'STUDIOS') {
    return {
      maxPerformers: 0,
      maxStudios: 0,
      maxTags: 0,
      performerModes: [],
      tagModes: [],
      favorites,
      networkStudios: false,
      gender: false,
      studio: false,
      name: true,
    };
  }
  if (surface === 'PERFORMER_SCENES') {
    return {
      maxPerformers: 0,
      maxStudios: source === 'TPDB' ? 1 : cap,
      maxTags: source === 'TPDB' ? 1 : cap,
      performerModes: [],
      tagModes: ['OR'],
      favorites,
      networkStudios: source !== 'TPDB',
      gender: false,
      studio: true,
      name: false,
    };
  }

  const fixedStudio = surface === 'STUDIO_SCENES';
  const tpdbMulti = source === 'TPDB' && sort !== 'TRENDING';
  const allWithTpdb = source === 'ALL' && tpdbConfigured;
  const studioSceneCap = fixedStudio || tpdbMulti || allWithTpdb;
  return {
    maxPerformers: tpdbMulti || allWithTpdb ? tpdbCap : cap,
    maxStudios: studioSceneCap ? 1 : cap,
    maxTags: tpdbMulti || allWithTpdb ? 1 : cap,
    performerModes: ['OR', 'AND'] as Array<'OR' | 'AND'>,
    tagModes: ['OR', 'AND'] as Array<'OR' | 'AND'>,
    favorites,
    networkStudios: !(tpdbMulti || allWithTpdb),
    gender: false,
    studio: true,
    name: false,
  };
}

interface PayloadOptions {
  catalogs?: ReadonlyArray<'STASHDB' | 'FANSDB' | 'TPDB'>;
  stash?: boolean;
  primary?: 'STASHDB' | 'FANSDB' | 'TPDB' | null;
  supported?: (
    surface: DiscoveryCapabilitySurface,
    source: DiscoveryCapabilitySource,
    sort: DiscoveryCapabilitySort,
  ) => boolean;
}

/** Builds a wire-shaped response; the default rules mirror the backend matrix. */
function capabilityPayload(options: PayloadOptions = {}): Record<string, unknown> {
  const catalogs = options.catalogs ?? ['STASHDB', 'FANSDB', 'TPDB'];
  const configured = configuredSources(catalogs, options.stash ?? true);
  const primary = options.primary === undefined ? (catalogs[0] ?? null) : options.primary;
  const supported = options.supported ?? fullSupport;
  const tpdbConfigured = configured.TPDB;

  const surfaces: Record<string, unknown> = {};
  for (const surface of Object.keys(SURFACE_SORTS) as DiscoveryCapabilitySurface[]) {
    const sorts = SURFACE_SORTS[surface];
    const supportedPairs: Array<{
      source: DiscoveryCapabilitySource;
      sort: DiscoveryCapabilitySort;
    }> = [];
    const choices: FixtureChoice[] = SURFACE_SOURCES[surface].flatMap((source) =>
      sorts.map((sort) => {
        const isSupported = configured[source] && supported(surface, source, sort);
        if (isSupported) {
          supportedPairs.push({ source, sort });
        }
        return {
          source,
          sort,
          supported: isSupported,
          reason: isSupported ? null : `${source} does not support ${sort} on ${surface}.`,
          fallback: null,
          filters: filtersFor(surface, source, sort, tpdbConfigured),
        };
      }),
    );

    const fallbackChoice = (source: DiscoveryCapabilitySource, sort: DiscoveryCapabilitySort) =>
      supportedPairs.find((pair) => pair.source === source && pair.sort === sort) ?? null;

    for (const choice of choices) {
      if (choice.supported || !configured[choice.source]) {
        continue;
      }
      const target =
        choice.source === 'ALL' && choice.sort === 'TRENDING'
          ? fallbackChoice('TPDB', 'TRENDING')
          : null;
      const resolved = target ?? supportedPairs[0] ?? null;
      choice.fallback = resolved ? { ...resolved } : null;
    }

    const surfaceFallback = supportedPairs[0] ?? {
      source: surface === 'HOME' ? 'STASHDB' : 'ALL',
      sort: sorts[0],
    };
    surfaces[surface] = { fallback: surfaceFallback, choices };
  }

  return {
    primarySource: primary,
    sources: DISCOVERY_CAPABILITY_SOURCES.map((source) => ({
      source,
      label: SOURCE_LABELS[source],
      configured: configured[source],
    })),
    surfaces,
  };
}

function parsed(payload: unknown) {
  const result = parseDiscoveryCapabilities(payload);
  if (!result.ok) {
    throw new Error(result.reason);
  }
  return result.capabilities;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function mutationTarget(payload: Record<string, unknown>): Record<string, any> {
  return payload as Record<string, any>;
}

describe('parseDiscoveryCapabilities', () => {
  it('accepts a full response with ALL and provider-specific Trending choices', () => {
    const result = parseDiscoveryCapabilities(capabilityPayload());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const capabilities = result.capabilities;
    expect(capabilities.primarySource).toBe('STASHDB');
    expect(capabilities.sources).toHaveLength(5);
    expect(findDiscoveryChoice(capabilities, 'SCENES', 'ALL', 'DATE')?.supported).toBe(true);
    expect(findDiscoveryChoice(capabilities, 'SCENES', 'ALL', 'TRENDING')).toMatchObject({
      supported: false,
      fallback: { source: 'TPDB', sort: 'TRENDING' },
    });
    expect(findDiscoveryChoice(capabilities, 'SCENES', 'TPDB', 'TRENDING')?.supported).toBe(true);
    expect(capabilities.surfaces.HOME.choices.some((choice) => choice.source === 'ALL')).toBe(
      false,
    );
  });

  it('accepts single-source, local-only and empty configurations', () => {
    const single = parseDiscoveryCapabilities(
      capabilityPayload({ catalogs: ['TPDB'], stash: false }),
    );
    expect(single.ok).toBe(true);
    if (single.ok) {
      expect(single.capabilities.primarySource).toBe('TPDB');
      expect(findDiscoveryChoice(single.capabilities, 'SCENES', 'ALL', 'DATE')).toMatchObject({
        supported: true,
        fallback: null,
      });
      expect(findDiscoveryChoice(single.capabilities, 'SCENES', 'ALL', 'TRENDING')).toMatchObject({
        supported: false,
        fallback: { source: 'TPDB', sort: 'TRENDING' },
      });
      expect(
        listSupportedTrendingChoices(single.capabilities, 'SCENES').map((entry) => entry.source),
      ).toEqual(['TPDB']);
    }

    const localOnly = parseDiscoveryCapabilities(
      capabilityPayload({ catalogs: [], stash: true, primary: null }),
    );
    expect(localOnly.ok).toBe(true);
    if (localOnly.ok) {
      expect(localOnly.capabilities.primarySource).toBeNull();
      expect(findDiscoveryChoice(localOnly.capabilities, 'SCENES', 'ALL', 'DATE')).toMatchObject({
        supported: false,
        fallback: null,
      });
      expect(
        listConfiguredDiscoverySources(localOnly.capabilities).map((entry) => entry.source),
      ).toEqual(['STASH']);
      expect(listSupportedTrendingChoices(localOnly.capabilities, 'SCENES')).toEqual([]);
    }

    const empty = parseDiscoveryCapabilities(
      capabilityPayload({ catalogs: [], stash: false, primary: null }),
    );
    expect(empty.ok).toBe(true);
    if (empty.ok) {
      expect(empty.capabilities.surfaces.SCENES.choices.some((choice) => choice.supported)).toBe(
        false,
      );
      expect(empty.capabilities.surfaces.SCENES.fallback).toEqual({
        source: 'ALL',
        sort: 'TRENDING',
      });
    }
  });

  it('accepts the complete server sort vocabulary, including DEATHDATE', () => {
    expect(DISCOVERY_CAPABILITY_SORTS).toContain('DEATHDATE');
    expect(parseDiscoveryCapabilities(capabilityPayload()).ok).toBe(true);
  });

  it('rejects a non-object, a missing surface and an unknown value', () => {
    expect(parseDiscoveryCapabilities(null)).toMatchObject({ ok: false });
    expect(parseDiscoveryCapabilities([])).toMatchObject({ ok: false });

    const missingSurface = mutationTarget(clone(capabilityPayload()));
    delete missingSurface['surfaces'].HOME;
    expect(parseDiscoveryCapabilities(missingSurface)).toMatchObject({ ok: false });

    const unknownSort = mutationTarget(clone(capabilityPayload()));
    unknownSort['surfaces'].SCENES.choices[0].sort = 'SIDEWAYS';
    expect(parseDiscoveryCapabilities(unknownSort)).toMatchObject({ ok: false });

    const unknownSource = mutationTarget(clone(capabilityPayload()));
    unknownSource['surfaces'].SCENES.choices[0].source = 'IMDB';
    expect(parseDiscoveryCapabilities(unknownSource)).toMatchObject({ ok: false });
  });

  it('rejects a supported choice on an unconfigured source', () => {
    const payload = mutationTarget(clone(capabilityPayload({ catalogs: ['TPDB'], stash: false })));
    const stashChoice = payload['surfaces'].SCENES.choices.find(
      (choice: { source: string }) => choice.source === 'STASH',
    );
    stashChoice.supported = true;
    stashChoice.reason = null;
    stashChoice.fallback = null;

    expect(parseDiscoveryCapabilities(payload)).toMatchObject({ ok: false });
  });

  it('rejects a configured unsupported choice without a fallback', () => {
    const payload = mutationTarget(clone(capabilityPayload()));
    const choice = payload['surfaces'].SCENES.choices.find(
      (candidate: { source: string; sort: string; supported: boolean }) =>
        candidate.source === 'STASH' && candidate.sort === 'TRENDING',
    );
    expect(choice.supported).toBe(false);
    choice.fallback = null;

    expect(parseDiscoveryCapabilities(payload)).toMatchObject({ ok: false });
  });

  it('rejects a fallback that is unsupported, missing or unconfigured', () => {
    const unsupportedTarget = mutationTarget(clone(capabilityPayload()));
    const unsupportedChoice = unsupportedTarget['surfaces'].SCENES.choices.find(
      (candidate: { source: string; sort: string; supported: boolean }) =>
        candidate.source === 'ALL' && candidate.sort === 'TRENDING',
    );
    unsupportedChoice.fallback = { source: 'STASH', sort: 'TRENDING' };
    expect(parseDiscoveryCapabilities(unsupportedTarget)).toMatchObject({ ok: false });

    const missingTarget = mutationTarget(clone(capabilityPayload()));
    const missingChoice = missingTarget['surfaces'].SCENES.choices.find(
      (candidate: { source: string; sort: string; supported: boolean }) =>
        candidate.source === 'ALL' && candidate.sort === 'TRENDING',
    );
    missingChoice.fallback = { source: 'STASHDB', sort: 'SIDEWAYS' };
    expect(parseDiscoveryCapabilities(missingTarget)).toMatchObject({ ok: false });

    const unconfiguredTarget = mutationTarget(
      clone(capabilityPayload({ catalogs: [], stash: false, primary: null })),
    );
    const unconfiguredChoice = unconfiguredTarget['surfaces'].SCENES.choices.find(
      (candidate: { source: string; sort: string }) =>
        candidate.source === 'STASHDB' && candidate.sort === 'DATE',
    );
    unconfiguredChoice.fallback = { source: 'ALL', sort: 'TRENDING' };
    expect(parseDiscoveryCapabilities(unconfiguredTarget)).toMatchObject({ ok: false });
  });

  it('rejects inconsistent support reasons and malformed filters', () => {
    const supportedWithReason = mutationTarget(clone(capabilityPayload()));
    supportedWithReason['surfaces'].SCENES.choices.find(
      (choice: { source: string; sort: string; supported: boolean }) =>
        choice.source === 'STASHDB' && choice.sort === 'DATE',
    ).reason = 'Should not be here';
    expect(parseDiscoveryCapabilities(supportedWithReason)).toMatchObject({ ok: false });

    const unsupportedWithoutReason = mutationTarget(clone(capabilityPayload()));
    unsupportedWithoutReason['surfaces'].SCENES.choices.find(
      (choice: { source: string; sort: string; supported: boolean }) =>
        choice.source === 'STASH' && choice.sort === 'TRENDING',
    ).reason = '';
    expect(parseDiscoveryCapabilities(unsupportedWithoutReason)).toMatchObject({ ok: false });

    const negativeBound = mutationTarget(clone(capabilityPayload()));
    negativeBound['surfaces'].SCENES.choices[0].filters.maxPerformers = -1;
    expect(parseDiscoveryCapabilities(negativeBound)).toMatchObject({ ok: false });

    const fractionalBound = mutationTarget(clone(capabilityPayload()));
    fractionalBound['surfaces'].SCENES.choices[0].filters.maxTags = 1.5;
    expect(parseDiscoveryCapabilities(fractionalBound)).toMatchObject({ ok: false });

    const badMode = mutationTarget(clone(capabilityPayload()));
    badMode['surfaces'].SCENES.choices[0].filters.performerModes = ['XOR'];
    expect(parseDiscoveryCapabilities(badMode)).toMatchObject({ ok: false });

    const missingBoolean = mutationTarget(clone(capabilityPayload()));
    delete missingBoolean['surfaces'].SCENES.choices[0].filters.studio;
    expect(parseDiscoveryCapabilities(missingBoolean)).toMatchObject({ ok: false });
  });

  it('rejects duplicated choices, missing sources and an unconfigured primary', () => {
    const duplicate = mutationTarget(clone(capabilityPayload()));
    duplicate['surfaces'].SCENES.choices.push(clone(duplicate['surfaces'].SCENES.choices[0]));
    expect(parseDiscoveryCapabilities(duplicate)).toMatchObject({ ok: false });

    const missingSource = mutationTarget(clone(capabilityPayload()));
    missingSource['sources'] = missingSource['sources'].filter(
      (entry: { source: string }) => entry.source !== 'STASH',
    );
    expect(parseDiscoveryCapabilities(missingSource)).toMatchObject({ ok: false });

    const unconfiguredPrimary = mutationTarget(
      clone(capabilityPayload({ catalogs: ['TPDB'], stash: false })),
    );
    unconfiguredPrimary['primarySource'] = 'FANSDB';
    expect(parseDiscoveryCapabilities(unconfiguredPrimary)).toMatchObject({ ok: false });

    const inconsistentAll = mutationTarget(clone(capabilityPayload()));
    inconsistentAll['sources'].find(
      (entry: { source: string }) => entry.source === 'ALL',
    ).configured = false;
    expect(parseDiscoveryCapabilities(inconsistentAll)).toMatchObject({ ok: false });
  });

  it('returns a safe reason instead of throwing', () => {
    const result: DiscoveryCapabilitiesParseResult = parseDiscoveryCapabilities({
      nope: true,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason.length).toBeGreaterThan(0);
    }
  });
});

describe('discovery capability route helpers', () => {
  const capabilities = parsed(capabilityPayload());
  const readyData = {
    [DISCOVERY_CAPABILITIES_ROUTE_DATA_KEY]: {
      status: 'ready',
      capabilities,
    },
  };

  it('distinguishes missing legacy data from failed and malformed data', () => {
    expect(readDiscoveryCapabilitiesRouteState(undefined)).toEqual({ status: 'missing' });
    expect(readDiscoveryCapabilitiesRouteState(null)).toEqual({ status: 'missing' });
    expect(readDiscoveryCapabilitiesRouteState({})).toEqual({ status: 'missing' });
    expect(readDiscoveryCapabilitiesRouteState(readyData).status).toBe('ready');
    expect(discoveryCapabilitiesFromData(readyData)).toEqual(capabilities);
    expect(discoveryCapabilitiesFromData({})).toBeNull();

    const failed = {
      status: 'failed',
      reason: 'not-found',
      message: 'Not here',
      retryable: false,
    };
    expect(
      readDiscoveryCapabilitiesRouteState({
        [DISCOVERY_CAPABILITIES_ROUTE_DATA_KEY]: failed,
      }),
    ).toEqual(failed);

    expect(
      readDiscoveryCapabilitiesRouteState({
        [DISCOVERY_CAPABILITIES_ROUTE_DATA_KEY]: { status: 'ready', capabilities: {} },
      }),
    ).toMatchObject({ status: 'failed', reason: 'malformed' });

    expect(
      readDiscoveryCapabilitiesRouteState({
        [DISCOVERY_CAPABILITIES_ROUTE_DATA_KEY]: { status: 'failed', reason: 'nope' },
      }),
    ).toMatchObject({ status: 'failed', reason: 'malformed' });
  });

  it('finds choices, configured sources and labels from server data', () => {
    expect(findDiscoveryChoice(capabilities, 'SCENES', 'ALL', 'DATE')?.supported).toBe(true);
    expect(findDiscoveryChoice(capabilities, 'SCENES', 'NOPE' as never, 'DATE')).toBeNull();
    expect(listConfiguredDiscoverySources(capabilities).map((entry) => entry.source)).toEqual([
      'ALL',
      'STASHDB',
      'FANSDB',
      'TPDB',
      'STASH',
    ]);
    expect(readDiscoverySourceLabel(capabilities, 'TPDB')).toBe('ThePornDB');
    expect(readDiscoverySourceLabel(null, 'TPDB')).toBeNull();
  });

  it('exposes only supported provider-specific Trending choices', () => {
    expect(listSupportedTrendingChoices(capabilities, 'SCENES')).toEqual([
      { source: 'STASHDB', label: 'StashDB' },
      { source: 'FANSDB', label: 'FansDB' },
      { source: 'TPDB', label: 'ThePornDB' },
    ]);
    expect(listSupportedTrendingChoices(capabilities, 'PERFORMER_SCENES')).toEqual([
      { source: 'STASHDB', label: 'StashDB' },
      { source: 'FANSDB', label: 'FansDB' },
    ]);
    expect(listSupportedTrendingChoices(null, 'SCENES')).toEqual([]);
  });

  it('reports reasons and validated fallback query parameters', () => {
    expect(readUnsupportedDiscoveryReason(capabilities, 'SCENES', 'ALL', 'TRENDING')).toContain(
      'does not support',
    );
    expect(readUnsupportedDiscoveryReason(capabilities, 'SCENES', 'ALL', 'DATE')).toBeNull();

    const params = discoveryFallbackParams(capabilities, 'SCENES', 'ALL', 'TRENDING');
    expect(params).toEqual({ source: 'TPDB', sort: 'TRENDING' });
    expect(Object.keys(params ?? {})).toEqual(['source', 'sort']);
    expect(params).not.toHaveProperty('cursor');
    expect(discoveryFallbackParams(capabilities, 'SCENES', 'ALL', 'DATE')).toBeNull();
    expect(discoveryFallbackParams(null, 'SCENES', 'ALL', 'TRENDING')).toBeNull();
    expect(discoveryFallbackParams(capabilities, 'SCENES', 'STASH' as never, 'DATE')).toBeNull();
  });

  it('returns the server filter and selection bounds for a supported choice', () => {
    const bounds = readDiscoveryFilterBounds(capabilities, 'SCENES', 'TPDB', 'DATE');
    expect(bounds).toMatchObject({
      maxPerformers: 4,
      maxStudios: 1,
      maxTags: 1,
      networkStudios: false,
    });
    expect(readDiscoveryFilterBounds(capabilities, 'SCENES', 'ALL', 'TRENDING')).toBeNull();
    expect(readDiscoveryFilterBounds(null, 'SCENES', 'TPDB', 'DATE')).toBeNull();
  });
});

describe('discovery route wiring', () => {
  const shell = routes.find((route) => route.path === '');
  const children = shell?.children ?? [];

  it('resolves capabilities only on authenticated discovery entries', () => {
    const withResolver = children
      .filter((route) => route.resolve?.['discoveryCapabilities'])
      .map((route) => route.path);
    expect(withResolver).toEqual([
      'home',
      'scenes',
      'performers',
      'studios',
      'performer/:performerId',
      'studio/:studioId',
    ]);

    for (const path of ['scene/:stashId', 'acquisition', 'library', 'settings', '']) {
      const route = children.find((candidate) => candidate.path === path);
      expect(route?.resolve ?? null).toBeNull();
    }
  });

  it('keeps the existing guard order and avoids query-only refetches', () => {
    expect(shell?.canActivate).toEqual([requireAuthenticatedGuard, requireSetupCompleteGuard]);

    for (const route of children) {
      if (!route.resolve?.['discoveryCapabilities']) continue;
      expect(route.runGuardsAndResolvers).toBe('pathParamsChange');
      expect(route.canActivate ?? null).toBeNull();
    }
  });
});
