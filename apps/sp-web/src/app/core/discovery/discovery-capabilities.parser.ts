import { type CatalogProviderType, isCatalogProviderType } from '../api/integrations.types';
import {
  DISCOVERY_CAPABILITY_SOURCES,
  DISCOVERY_CAPABILITY_SORTS,
  DISCOVERY_CAPABILITY_SURFACES,
  type DiscoveryCapabilityChoice,
  type DiscoveryCapabilityFavorite,
  type DiscoveryCapabilityFilters,
  type DiscoveryCapabilityMatchMode,
  type DiscoveryCapabilitySelection,
  type DiscoveryCapabilitySort,
  type DiscoveryCapabilitySource,
  type DiscoveryCapabilitySourceEntry,
  type DiscoveryCapabilitySurface,
  type DiscoveryCapabilitySurfaceRules,
  type DiscoveryCapabilities,
} from './discovery-capabilities.types';

/**
 * Result of reading the capabilities response. A malformed payload is reported
 * instead of throwing so a route can fall back to its legacy controls without
 * hanging navigation.
 */
export type DiscoveryCapabilitiesParseResult =
  | { ok: true; capabilities: DiscoveryCapabilities }
  | { ok: false; reason: string };

const SOURCE_SET: ReadonlySet<string> = new Set(DISCOVERY_CAPABILITY_SOURCES);
const SORT_SET: ReadonlySet<string> = new Set(DISCOVERY_CAPABILITY_SORTS);
const MATCH_MODES: readonly DiscoveryCapabilityMatchMode[] = ['OR', 'AND'];
const FAVORITES: readonly DiscoveryCapabilityFavorite[] = ['ALL', 'STUDIO', 'PERFORMER'];

class CapabilityParseError extends Error {}

function fail(path: string, message: string): never {
  throw new CapabilityParseError(`${path}: ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function record(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) {
    fail(path, 'must be an object');
  }
  return value;
}

function array(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) {
    fail(path, 'must be an array');
  }
  return value;
}

function nonEmptyString(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    fail(path, 'must be a non-empty string');
  }
  return value.trim();
}

function boolean(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') {
    fail(path, 'must be a boolean');
  }
  return value;
}

function integerBound(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    fail(path, 'must be a non-negative integer');
  }
  return value;
}

function oneOf<T extends string>(
  value: unknown,
  allowed: ReadonlySet<string>,
  path: string,
  label: string,
): T {
  if (typeof value !== 'string' || !allowed.has(value)) {
    fail(path, `must be a known ${label}`);
  }
  return value as T;
}

function parsePrimarySource(value: unknown): DiscoveryCapabilities['primarySource'] {
  if (value === null) {
    return null;
  }
  if (typeof value !== 'string' || !isCatalogProviderType(value as CatalogProviderType)) {
    fail('primarySource', 'must be null or a catalog provider key');
  }
  return value as CatalogProviderType;
}

function parseSources(value: unknown): DiscoveryCapabilitySourceEntry[] {
  const entries = array(value, 'sources');
  const parsed = new Map<DiscoveryCapabilitySource, DiscoveryCapabilitySourceEntry>();

  entries.forEach((entry, index) => {
    const path = `sources[${index}]`;
    const item = record(entry, path);
    const { source: rawSource, label: rawLabel, configured: rawConfigured } = item;
    const source = oneOf<DiscoveryCapabilitySource>(
      rawSource,
      SOURCE_SET,
      `${path}.source`,
      'source',
    );
    if (parsed.has(source)) {
      fail(`${path}.source`, 'must not be repeated');
    }
    parsed.set(source, {
      source,
      label: nonEmptyString(rawLabel, `${path}.label`),
      configured: boolean(rawConfigured, `${path}.configured`),
    });
  });

  const sources = DISCOVERY_CAPABILITY_SOURCES.map((source) => parsed.get(source));
  const missing = DISCOVERY_CAPABILITY_SOURCES.filter((_, index) => !sources[index]);
  if (missing.length > 0) {
    fail('sources', `must include ${missing.join(', ')}`);
  }

  const resolved = sources as DiscoveryCapabilitySourceEntry[];
  const configuredCatalogs = resolved.filter(
    (entry) => entry.source !== 'ALL' && entry.source !== 'STASH' && entry.configured,
  );
  const all = resolved.find((entry) => entry.source === 'ALL');
  if (all && all.configured !== configuredCatalogs.length > 0) {
    fail('sources', 'ALL must be configured exactly when a catalog provider is configured');
  }

  return resolved;
}

function parseSelection(
  value: unknown,
  path: string,
  configured: ReadonlyMap<DiscoveryCapabilitySource, boolean>,
  requireConfiguredSource: boolean,
): DiscoveryCapabilitySelection {
  const item = record(value, path);
  const { source: rawSource, sort: rawSort } = item;
  const source = oneOf<DiscoveryCapabilitySource>(
    rawSource,
    SOURCE_SET,
    `${path}.source`,
    'source',
  );
  if (requireConfiguredSource && configured.get(source) !== true) {
    fail(`${path}.source`, 'must reference a configured source');
  }
  return {
    source,
    sort: oneOf<DiscoveryCapabilitySort>(rawSort, SORT_SET, `${path}.sort`, 'sort'),
  };
}

function parseStringArray<T extends string>(
  value: unknown,
  path: string,
  allowed: readonly T[],
  label: string,
): T[] {
  const allowedSet: ReadonlySet<string> = new Set(allowed);
  const seen = new Set<string>();
  return array(value, path).map((entry, index) => {
    const parsed = oneOf<T>(entry, allowedSet, `${path}[${index}]`, label);
    if (seen.has(parsed)) {
      fail(`${path}[${index}]`, 'must not be repeated');
    }
    seen.add(parsed);
    return parsed;
  });
}

function parseFilters(value: unknown, path: string): DiscoveryCapabilityFilters {
  const item = record(value, path);
  const {
    maxPerformers,
    maxStudios,
    maxTags,
    performerModes,
    tagModes,
    favorites,
    networkStudios,
    gender,
    studio,
    name,
  } = item;
  return {
    maxPerformers: integerBound(maxPerformers, `${path}.maxPerformers`),
    maxStudios: integerBound(maxStudios, `${path}.maxStudios`),
    maxTags: integerBound(maxTags, `${path}.maxTags`),
    performerModes: parseStringArray(
      performerModes,
      `${path}.performerModes`,
      MATCH_MODES,
      'match mode',
    ),
    tagModes: parseStringArray(tagModes, `${path}.tagModes`, MATCH_MODES, 'match mode'),
    favorites: parseStringArray(favorites, `${path}.favorites`, FAVORITES, 'favourite'),
    networkStudios: boolean(networkStudios, `${path}.networkStudios`),
    gender: boolean(gender, `${path}.gender`),
    studio: boolean(studio, `${path}.studio`),
    name: boolean(name, `${path}.name`),
  };
}

function parseChoice(
  value: unknown,
  path: string,
  configured: ReadonlyMap<DiscoveryCapabilitySource, boolean>,
): DiscoveryCapabilityChoice {
  const item = record(value, path);
  const {
    source: rawSource,
    sort: rawSort,
    supported: rawSupported,
    reason: rawReason,
    fallback: rawFallback,
    filters: rawFilters,
  } = item;
  const source = oneOf<DiscoveryCapabilitySource>(
    rawSource,
    SOURCE_SET,
    `${path}.source`,
    'source',
  );
  const sort = oneOf<DiscoveryCapabilitySort>(rawSort, SORT_SET, `${path}.sort`, 'sort');
  const supported = boolean(rawSupported, `${path}.supported`);
  const isConfigured = configured.get(source) === true;

  if (supported && !isConfigured) {
    fail(`${path}.supported`, 'a supported choice must use a configured source');
  }

  let reason: string | null;
  if (supported) {
    if (rawReason !== null) {
      fail(`${path}.reason`, 'a supported choice must not carry a reason');
    }
    reason = null;
  } else {
    reason = nonEmptyString(rawReason, `${path}.reason`);
  }

  let fallback: DiscoveryCapabilitySelection | null;
  if (rawFallback === null) {
    if (!supported && isConfigured) {
      fail(`${path}.fallback`, 'a configured unsupported choice must offer a fallback');
    }
    fallback = null;
  } else {
    if (supported) {
      fail(`${path}.fallback`, 'a supported choice must not carry a fallback');
    }
    fallback = parseSelection(rawFallback, `${path}.fallback`, configured, true);
  }

  return {
    source,
    sort,
    supported,
    reason,
    fallback,
    filters: parseFilters(rawFilters, `${path}.filters`),
  };
}

function parseSurface(
  surface: DiscoveryCapabilitySurface,
  value: unknown,
  configured: ReadonlyMap<DiscoveryCapabilitySource, boolean>,
): DiscoveryCapabilitySurfaceRules {
  const path = `surfaces.${surface}`;
  const item = record(value, path);
  const { choices: rawChoices, fallback: rawFallback } = item;
  const choices = array(rawChoices, `${path}.choices`).map((choice, index) =>
    parseChoice(choice, `${path}.choices[${index}]`, configured),
  );

  if (choices.length === 0) {
    fail(`${path}.choices`, 'must not be empty');
  }

  const choiceByPair = new Map<string, DiscoveryCapabilityChoice>();
  for (const choice of choices) {
    const key = `${choice.source}:${choice.sort}`;
    if (choiceByPair.has(key)) {
      fail(`${path}.choices`, `must not repeat ${key}`);
    }
    choiceByPair.set(key, choice);
  }

  for (const choice of choices) {
    if (!choice.fallback) {
      continue;
    }
    const target = choiceByPair.get(`${choice.fallback.source}:${choice.fallback.sort}`);
    if (!target) {
      fail(
        `${path}.choices`,
        `fallback ${choice.fallback.source}:${choice.fallback.sort} must exist in the same surface`,
      );
    }
    if (!target.supported) {
      fail(
        `${path}.choices`,
        `fallback ${choice.fallback.source}:${choice.fallback.sort} must be supported`,
      );
    }
  }

  const fallback = parseSelection(rawFallback, `${path}.fallback`, configured, false);
  const surfaceChoice = choiceByPair.get(`${fallback.source}:${fallback.sort}`);
  if (!surfaceChoice) {
    fail(`${path}.fallback`, 'must reference a choice in the same surface');
  }

  const hasSupportedChoice = choices.some((choice) => choice.supported);
  if (hasSupportedChoice && !surfaceChoice.supported) {
    fail(`${path}.fallback`, 'must be supported while the surface has a supported choice');
  }

  return { fallback, choices };
}

function parseCapabilities(value: unknown): DiscoveryCapabilities {
  const root = record(value, 'response');
  const { primarySource: rawPrimarySource, sources: rawSources, surfaces: rawSurfaces } = root;
  const primarySource = parsePrimarySource(rawPrimarySource);
  const sources = parseSources(rawSources);
  const configured = new Map(sources.map((entry) => [entry.source, entry.configured] as const));

  if (primarySource !== null && configured.get(primarySource) !== true) {
    fail('primarySource', 'must reference a configured catalog source');
  }

  const surfacesRecord = record(rawSurfaces, 'surfaces');
  const surfaces = {} as Record<DiscoveryCapabilitySurface, DiscoveryCapabilitySurfaceRules>;
  for (const surface of DISCOVERY_CAPABILITY_SURFACES) {
    if (!(surface in surfacesRecord)) {
      fail('surfaces', `must include ${surface}`);
    }
    surfaces[surface] = parseSurface(surface, surfacesRecord[surface], configured);
  }

  return { primarySource, sources, surfaces };
}

/**
 * Validate a capabilities payload before it reaches route data or helpers.
 * Unknown keys are ignored; every value the UI depends on is checked, and each
 * fallback must point at a supported choice in the same surface.
 */
export function parseDiscoveryCapabilities(value: unknown): DiscoveryCapabilitiesParseResult {
  try {
    return { ok: true, capabilities: parseCapabilities(value) };
  } catch (error) {
    return {
      ok: false,
      reason:
        error instanceof CapabilityParseError
          ? error.message
          : 'Response is not a discovery capabilities object.',
    };
  }
}
