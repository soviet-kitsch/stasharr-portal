import type {
  CatalogProviderKey,
  DiscoverySourceFilter,
} from '../providers/catalog/catalog-provider.util';
import type { PerformerSort } from '../performers/dto/performers-query.dto';
import type { PerformerScenesSort } from '../performers/dto/performer-scenes-query.dto';
import type { SceneFeedSort } from '../scenes/dto/scenes-query.dto';
import type { StudioSort } from '../studios/dto/studios-query.dto';

/**
 * Server-owned source, sort and filter rules for the discovery surfaces.
 *
 * This module is intentionally free of Nest providers, Prisma, configuration
 * values and transport calls. `buildDiscoveryCapabilities` is a pure function
 * so the scenes, directory and Home services (and the web rules) can query the
 * same contract without bootstrapping an application or reaching a provider.
 * Every unavailable combination carries a short, actionable explanation and,
 * when the source is configured, a fallback that is itself a supported choice.
 */

export const DISCOVERY_CAPABILITY_SURFACES = [
  'SCENES',
  'PERFORMERS',
  'STUDIOS',
  'PERFORMER_SCENES',
  'STUDIO_SCENES',
  'HOME',
] as const;
export type DiscoveryCapabilitySurface =
  (typeof DISCOVERY_CAPABILITY_SURFACES)[number];

export const DISCOVERY_CAPABILITY_SOURCES = [
  'ALL',
  'STASHDB',
  'FANSDB',
  'TPDB',
  'STASH',
] as const;
export type DiscoveryCapabilitySource =
  (typeof DISCOVERY_CAPABILITY_SOURCES)[number];

/**
 * Home rails can only be stored for the catalog rail mode or local Stash. The
 * catalog mode's deep link can target any ready catalog provider, so Home lists
 * each configured catalog as its own choice rather than a synthetic All mode.
 */
const HOME_SOURCES: readonly DiscoveryCapabilitySource[] = [
  'STASHDB',
  'FANSDB',
  'TPDB',
  'STASH',
];
const CATALOG_SOURCES: readonly CatalogProviderKey[] = [
  'STASHDB',
  'FANSDB',
  'TPDB',
];

export const DISCOVERY_CAPABILITY_SOURCE_LABELS: Record<
  DiscoveryCapabilitySource,
  string
> = {
  ALL: 'All Sources',
  STASHDB: 'StashDB',
  FANSDB: 'FansDB',
  TPDB: 'ThePornDB',
  STASH: 'Stash',
};

export type DiscoveryCapabilityMatchMode = 'OR' | 'AND';
export type DiscoveryCapabilityFavorite = 'ALL' | 'STUDIO' | 'PERFORMER';

export type DiscoveryCapabilitySort =
  | SceneFeedSort
  | PerformerSort
  | PerformerScenesSort
  | StudioSort;

/**
 * Shared selection bounds. The service DTO caps performers at 20; studio and
 * tag arrays have no provider-side cap, so 20 is the product selection bound
 * that keeps a single request bounded. ThePornDB ordinary scene queries fan
 * out one request per performer, so they only support 4 performers, 1 studio
 * and 1 tag (the adapter otherwise silently uses the first of each).
 */
export const DISCOVERY_CAPABILITY_LIMITS = {
  selectionCap: 20,
  tpdbMultiPerformerCap: 4,
} as const;

export interface DiscoveryCapabilityFilters {
  maxPerformers: number;
  maxStudios: number;
  maxTags: number;
  performerModes: DiscoveryCapabilityMatchMode[];
  tagModes: DiscoveryCapabilityMatchMode[];
  /** Supported scene favourite scopes. Empty when the path has no favourite filter. */
  favorites: DiscoveryCapabilityFavorite[];
  /** Whether a `network:` studio id is expanded by the source. */
  networkStudios: boolean;
  gender: boolean;
  studio: boolean;
  name: boolean;
}

export interface DiscoveryCapabilityChoice {
  source: DiscoveryCapabilitySource;
  sort: DiscoveryCapabilitySort;
  supported: boolean;
  /** Null when supported; otherwise a short reason the choice is unavailable. */
  reason: string | null;
  /** Supported replacement when this choice is unavailable and its source is configured. */
  fallback: {
    source: DiscoveryCapabilitySource;
    sort: DiscoveryCapabilitySort;
  } | null;
  filters: DiscoveryCapabilityFilters;
}

export interface DiscoveryCapabilitySurfaceRules {
  fallback: {
    source: DiscoveryCapabilitySource;
    sort: DiscoveryCapabilitySort;
  };
  choices: DiscoveryCapabilityChoice[];
}

export interface DiscoveryCapabilitySourceEntry {
  source: DiscoveryCapabilitySource;
  label: string;
  configured: boolean;
}

export interface DiscoveryCapabilities {
  primarySource: CatalogProviderKey | null;
  sources: DiscoveryCapabilitySourceEntry[];
  surfaces: Record<DiscoveryCapabilitySurface, DiscoveryCapabilitySurfaceRules>;
}

export interface DiscoveryCapabilitiesInput {
  /** Ready primary catalog provider, or null when none is configured. */
  primarySource: CatalogProviderKey | null;
  /** Ready catalog providers, most preferred first. */
  configuredCatalogSources: readonly CatalogProviderKey[];
  stashConfigured: boolean;
}

export const DISCOVERY_CAPABILITY_SORT_LABELS: Record<
  DiscoveryCapabilitySort,
  string
> = {
  DATE: 'Release Date',
  TITLE: 'Title',
  TRENDING: 'Trending',
  POPULARITY: 'Most popular',
  CREATED_AT: 'Created At',
  UPDATED_AT: 'Updated At',
  NAME: 'Name',
  BIRTHDATE: 'Birth date',
  DEATHDATE: 'Death date',
  SCENE_COUNT: 'Scene count',
  CAREER_START_YEAR: 'Career start year',
  DEBUT: 'Debut',
  LAST_SCENE: 'Last scene',
};

const SCENE_SORTS: readonly SceneFeedSort[] = [
  'TRENDING',
  'POPULARITY',
  'DATE',
  'TITLE',
  'CREATED_AT',
  'UPDATED_AT',
];
const PERFORMER_SCENE_SORTS: readonly PerformerScenesSort[] = [
  'TITLE',
  'DATE',
  'TRENDING',
  'CREATED_AT',
  'UPDATED_AT',
];
const PERFORMER_SORTS: readonly PerformerSort[] = [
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
];
const STUDIO_SORTS: readonly StudioSort[] = [
  'NAME',
  'CREATED_AT',
  'UPDATED_AT',
];

const SURFACE_SORTS: Record<
  DiscoveryCapabilitySurface,
  readonly DiscoveryCapabilitySort[]
> = {
  SCENES: SCENE_SORTS,
  PERFORMERS: PERFORMER_SORTS,
  STUDIOS: STUDIO_SORTS,
  PERFORMER_SCENES: PERFORMER_SCENE_SORTS,
  STUDIO_SCENES: SCENE_SORTS,
  HOME: SCENE_SORTS,
};

const SURFACE_SOURCES: Record<
  DiscoveryCapabilitySurface,
  readonly DiscoveryCapabilitySource[]
> = {
  SCENES: DISCOVERY_CAPABILITY_SOURCES,
  PERFORMERS: DISCOVERY_CAPABILITY_SOURCES,
  STUDIOS: DISCOVERY_CAPABILITY_SOURCES,
  PERFORMER_SCENES: DISCOVERY_CAPABILITY_SOURCES,
  STUDIO_SCENES: DISCOVERY_CAPABILITY_SOURCES,
  HOME: HOME_SOURCES,
};

/**
 * Sorts each adapter can honour for a surface. A missing pair means every sort
 * is unsupported for that source (used only for Home's non-storable sources).
 */
const SUPPORTED_SORTS: Record<
  DiscoveryCapabilitySurface,
  Partial<Record<DiscoveryCapabilitySource, readonly DiscoveryCapabilitySort[]>>
> = {
  SCENES: {
    ALL: ['DATE', 'TITLE'],
    STASHDB: SCENE_SORTS,
    FANSDB: SCENE_SORTS,
    // ThePornDB supports ordinary date/title/created/updated queries plus the
    // local ranked Trending snapshot, but it has no popularity metric.
    TPDB: ['DATE', 'TITLE', 'CREATED_AT', 'UPDATED_AT', 'TRENDING'],
    STASH: ['DATE', 'TITLE', 'CREATED_AT', 'UPDATED_AT'],
  },
  PERFORMERS: {
    // Combined directory feeds follow provider sequence; only Name is
    // comparable. ThePornDB scene counts are placeholders and service counts
    // are not known, so scene-count ordering is not comparable either.
    ALL: ['NAME'],
    STASHDB: PERFORMER_SORTS,
    FANSDB: PERFORMER_SORTS,
    TPDB: ['NAME', 'CREATED_AT', 'UPDATED_AT'],
    STASH: [
      'NAME',
      'BIRTHDATE',
      'SCENE_COUNT',
      'CAREER_START_YEAR',
      'LAST_SCENE',
      'CREATED_AT',
      'UPDATED_AT',
    ],
  },
  STUDIOS: {
    ALL: ['NAME'],
    STASHDB: STUDIO_SORTS,
    FANSDB: STUDIO_SORTS,
    // ThePornDB's studios endpoint ignores sort and direction.
    TPDB: ['NAME'],
    STASH: STUDIO_SORTS,
  },
  PERFORMER_SCENES: {
    ALL: ['DATE', 'TITLE'],
    STASHDB: PERFORMER_SCENE_SORTS,
    FANSDB: PERFORMER_SCENE_SORTS,
    // The performer-scenes adapter maps Trending to the date field, so claiming
    // a ranked order would be false.
    TPDB: ['DATE', 'TITLE', 'CREATED_AT', 'UPDATED_AT'],
    STASH: ['DATE', 'TITLE', 'CREATED_AT', 'UPDATED_AT'],
  },
  STUDIO_SCENES: {
    ALL: ['DATE', 'TITLE'],
    STASHDB: SCENE_SORTS,
    FANSDB: SCENE_SORTS,
    // The studio page uses the scenes feed, where ThePornDB Trending resolves
    // from the local ranked snapshot.
    TPDB: ['DATE', 'TITLE', 'CREATED_AT', 'UPDATED_AT', 'TRENDING'],
    STASH: ['DATE', 'TITLE', 'CREATED_AT', 'UPDATED_AT'],
  },
  HOME: {
    // Home catalog rails are loaded through the scenes feed as one catalog
    // deep link. The stored rail config accepts every scene sort except Most
    // popular, so each ready catalog can serve those sorts.
    STASHDB: ['DATE', 'TITLE', 'CREATED_AT', 'UPDATED_AT', 'TRENDING'],
    FANSDB: ['DATE', 'TITLE', 'CREATED_AT', 'UPDATED_AT', 'TRENDING'],
    TPDB: ['DATE', 'TITLE', 'CREATED_AT', 'UPDATED_AT', 'TRENDING'],
    // Local Home rails accept title/created/updated only.
    STASH: ['TITLE', 'CREATED_AT', 'UPDATED_AT'],
  },
};

const SURFACE_DEFAULT_SORTS: Record<
  DiscoveryCapabilitySurface,
  readonly DiscoveryCapabilitySort[]
> = {
  SCENES: ['DATE', 'TITLE'],
  PERFORMERS: ['NAME'],
  STUDIOS: ['NAME'],
  PERFORMER_SCENES: ['DATE', 'TITLE'],
  STUDIO_SCENES: ['DATE', 'TITLE'],
  HOME: ['DATE', 'CREATED_AT'],
};

interface BuildContext {
  primarySource: CatalogProviderKey | null;
  catalogSources: readonly CatalogProviderKey[];
  catalogSet: ReadonlySet<CatalogProviderKey>;
  stashConfigured: boolean;
}

export function buildDiscoveryCapabilities(
  input: DiscoveryCapabilitiesInput,
): DiscoveryCapabilities {
  const context = buildContext(input);
  const sources = DISCOVERY_CAPABILITY_SOURCES.map((source) => ({
    source,
    label: DISCOVERY_CAPABILITY_SOURCE_LABELS[source],
    configured: isSourceConfigured(source, context),
  }));

  const surfaces = {} as Record<
    DiscoveryCapabilitySurface,
    DiscoveryCapabilitySurfaceRules
  >;
  for (const surface of DISCOVERY_CAPABILITY_SURFACES) {
    const choices = buildSurfaceChoices(surface, context);
    surfaces[surface] = {
      fallback: resolveSurfaceFallback(surface, choices, context),
      choices,
    };
  }

  return {
    primarySource: context.primarySource,
    sources,
    surfaces,
  };
}

/** Look up one rule without scanning the response in each consumer. */
export function findDiscoveryCapabilityChoice(
  capabilities: DiscoveryCapabilities,
  surface: DiscoveryCapabilitySurface,
  source: DiscoveryCapabilitySource,
  sort: DiscoveryCapabilitySort,
): DiscoveryCapabilityChoice | null {
  return (
    capabilities.surfaces[surface]?.choices.find(
      (choice) => choice.source === source && choice.sort === sort,
    ) ?? null
  );
}

export function isDiscoveryCapabilitySupported(
  capabilities: DiscoveryCapabilities,
  surface: DiscoveryCapabilitySurface,
  source: DiscoveryCapabilitySource,
  sort: DiscoveryCapabilitySort,
): boolean {
  return (
    findDiscoveryCapabilityChoice(capabilities, surface, source, sort)
      ?.supported === true
  );
}

function buildContext(input: DiscoveryCapabilitiesInput): BuildContext {
  const catalogSources: CatalogProviderKey[] = [];
  for (const source of input.configuredCatalogSources ?? []) {
    if (CATALOG_SOURCES.includes(source) && !catalogSources.includes(source)) {
      catalogSources.push(source);
    }
  }
  const catalogSet = new Set(catalogSources);
  const requestedPrimary = input.primarySource;
  const primarySource =
    requestedPrimary && catalogSet.has(requestedPrimary)
      ? requestedPrimary
      : (catalogSources[0] ?? null);

  return {
    primarySource,
    catalogSources,
    catalogSet,
    stashConfigured: input.stashConfigured === true,
  };
}

function isSourceConfigured(
  source: DiscoveryCapabilitySource,
  context: BuildContext,
): boolean {
  if (source === 'ALL') {
    // The combined feed resolves a ready catalog provider first; a local-only
    // instance cannot serve All Sources.
    return context.catalogSources.length > 0;
  }
  if (source === 'STASH') {
    return context.stashConfigured;
  }
  return context.catalogSet.has(source);
}

function buildSurfaceChoices(
  surface: DiscoveryCapabilitySurface,
  context: BuildContext,
): DiscoveryCapabilityChoice[] {
  const choices: DiscoveryCapabilityChoice[] = [];
  for (const source of SURFACE_SOURCES[surface]) {
    const configured = isSourceConfigured(source, context);
    const supportedSorts = SUPPORTED_SORTS[surface][source] ?? [];
    for (const sort of SURFACE_SORTS[surface]) {
      const supported = configured && supportedSorts.includes(sort);
      choices.push({
        source,
        sort,
        supported,
        reason: supported
          ? null
          : unsupportedReason(surface, source, sort, context),
        fallback: supported
          ? null
          : choiceFallback(surface, source, sort, context),
        filters: filtersFor(surface, source, sort, context),
      });
    }
  }
  return choices;
}

function resolveSurfaceFallback(
  surface: DiscoveryCapabilitySurface,
  choices: readonly DiscoveryCapabilityChoice[],
  context: BuildContext,
): { source: DiscoveryCapabilitySource; sort: DiscoveryCapabilitySort } {
  const preferredSources =
    surface === 'HOME'
      ? homeFallbackSources(context)
      : (['ALL', 'STASHDB', 'FANSDB', 'TPDB', 'STASH'] as const);
  const preferredSorts = SURFACE_DEFAULT_SORTS[surface];
  for (const source of preferredSources) {
    for (const sort of preferredSorts) {
      const choice = choices.find(
        (candidate) => candidate.source === source && candidate.sort === sort,
      );
      if (choice?.supported) {
        return { source, sort };
      }
    }
  }
  // Nothing is available yet: return the natural route for the surface so the
  // client can render its configuration prompt without inventing a source.
  return { source: preferredSources[0], sort: preferredSorts[0] };
}

/** Prefer the ready primary catalog, then the other catalogs, then local Stash. */
function homeFallbackSources(
  context: BuildContext,
): readonly DiscoveryCapabilitySource[] {
  const catalogs: DiscoveryCapabilitySource[] = [];
  if (context.primarySource) {
    catalogs.push(context.primarySource);
  }
  for (const source of context.catalogSources) {
    if (!catalogs.includes(source)) {
      catalogs.push(source);
    }
  }
  if (!catalogs.includes('STASHDB')) {
    // The natural catalog route even when nothing is configured yet.
    catalogs.push('STASHDB');
  }
  catalogs.push('STASH');
  return catalogs;
}

function choiceFallback(
  surface: DiscoveryCapabilitySurface,
  source: DiscoveryCapabilitySource,
  sort: DiscoveryCapabilitySort,
  context: BuildContext,
): { source: DiscoveryCapabilitySource; sort: DiscoveryCapabilitySort } | null {
  if (!isSourceConfigured(source, context)) {
    return null;
  }

  if (source === 'ALL') {
    if (sort === 'TRENDING') {
      const ranked = rankedCatalogFor(surface, context);
      if (ranked) {
        return { source: ranked, sort: 'TRENDING' };
      }
    }
    if (
      sort === 'POPULARITY' &&
      (surface === 'SCENES' || surface === 'STUDIO_SCENES')
    ) {
      const popular = popularityCatalogFor(context);
      if (popular) {
        return { source: popular, sort: 'POPULARITY' };
      }
    }
    return { source: 'ALL', sort: defaultFallbackSort(surface, 'ALL') };
  }

  return { source, sort: defaultFallbackSort(surface, source) };
}

function defaultFallbackSort(
  surface: DiscoveryCapabilitySurface,
  source: DiscoveryCapabilitySource,
): DiscoveryCapabilitySort {
  if (surface === 'PERFORMERS' || surface === 'STUDIOS') {
    return 'NAME';
  }
  if (surface === 'HOME' && source === 'STASH') {
    return 'CREATED_AT';
  }
  return 'DATE';
}

function rankedCatalogFor(
  surface: DiscoveryCapabilitySurface,
  context: BuildContext,
): CatalogProviderKey | null {
  const supportsRanked = (source: CatalogProviderKey): boolean =>
    (SUPPORTED_SORTS[surface][source] ?? []).includes('TRENDING');
  const preferred = context.primarySource;
  if (
    preferred &&
    context.catalogSet.has(preferred) &&
    supportsRanked(preferred)
  ) {
    return preferred;
  }
  return context.catalogSources.find(supportsRanked) ?? null;
}

function popularityCatalogFor(
  context: BuildContext,
): CatalogProviderKey | null {
  if (
    context.primarySource &&
    (context.primarySource === 'STASHDB' || context.primarySource === 'FANSDB')
  ) {
    return context.primarySource;
  }
  return (
    context.catalogSources.find(
      (source) => source === 'STASHDB' || source === 'FANSDB',
    ) ?? null
  );
}

function unsupportedReason(
  surface: DiscoveryCapabilitySurface,
  source: DiscoveryCapabilitySource,
  sort: DiscoveryCapabilitySort,
  context: BuildContext,
): string {
  if (!isSourceConfigured(source, context)) {
    return notConfiguredReason(source);
  }

  const sortLabel = DISCOVERY_CAPABILITY_SORT_LABELS[sort];

  // Directory and scene feeds share sort keys but have different fallbacks.
  if (surface === 'PERFORMERS') {
    if (source === 'ALL') {
      if (sort === 'POPULARITY') {
        return 'Most popular is not comparable across sources. Use Name.';
      }
      return 'Combined performer lists cannot order scene counts or provider timestamps. Use Name.';
    }
    if (source === 'STASH') {
      if (sort === 'POPULARITY') {
        return 'Stash does not track scene popularity. Use Name.';
      }
      return `Stash cannot sort performers by ${sortLabel}. Use Name.`;
    }
    if (source === 'TPDB') {
      return 'ThePornDB performer search sorts by Name, Created or Updated only. Use Name.';
    }
  }
  if (surface === 'STUDIOS') {
    if (source === 'ALL') {
      return 'Studio timestamps vary across sources. Use Name for the combined list.';
    }
    if (source === 'TPDB') {
      return `ThePornDB studio search cannot sort by ${sortLabel}. Use Name.`;
    }
  }

  if (surface === 'HOME') {
    if (source === 'STASH') {
      if (sort === 'TRENDING') {
        return 'Local Home rails have no ranked Trending. Use Created At.';
      }
      if (sort === 'POPULARITY') {
        return 'Local Home rails do not track popularity. Use Created At.';
      }
      if (sort === 'DATE') {
        return 'Local Home rails cannot sort by release date. Use Created At.';
      }
    }
    if (source !== 'STASH' && sort === 'POPULARITY') {
      return 'Stored catalog rails do not offer Most popular. Use Release Date.';
    }
  }

  if (source === 'ALL') {
    if (sort === 'TRENDING') {
      return 'Trending ranks are per source. Choose one catalog source for ranked Trending.';
    }
    if (sort === 'POPULARITY') {
      return 'Most popular is not comparable across sources. Use Release Date.';
    }
    if (sort === 'CREATED_AT') {
      return 'Creation time is per source. Use Release Date for combined scenes.';
    }
    if (sort === 'UPDATED_AT') {
      return 'Update time is per source. Use Release Date for combined scenes.';
    }
  }

  if (source === 'STASH') {
    if (sort === 'TRENDING') {
      if (surface === 'PERFORMER_SCENES') {
        return 'Stash has no ranked Trending feed. Use Date.';
      }
      return 'Stash has no ranked Trending feed. Use Release Date.';
    }
    if (sort === 'POPULARITY') {
      return 'Stash does not track scene popularity. Use Release Date.';
    }
  }

  if (source === 'TPDB') {
    if (sort === 'POPULARITY') {
      return 'ThePornDB does not expose scene popularity. Use Release Date.';
    }
    if (surface === 'PERFORMER_SCENES' && sort === 'TRENDING') {
      return 'ThePornDB performer scenes fall back to release date. Use Date.';
    }
  }

  return `${DISCOVERY_CAPABILITY_SOURCE_LABELS[source]} does not support ${sortLabel} here.`;
}

function notConfiguredReason(source: DiscoveryCapabilitySource): string {
  if (source === 'ALL') {
    return 'No catalog provider is configured. Enable StashDB or FansDB in Settings.';
  }
  if (source === 'STASH') {
    return 'Stash is not configured. Connect Stash in Settings.';
  }
  return `${DISCOVERY_CAPABILITY_SOURCE_LABELS[source]} is not configured. Enable it in Settings.`;
}

function filtersFor(
  surface: DiscoveryCapabilitySurface,
  source: DiscoveryCapabilitySource,
  sort: DiscoveryCapabilitySort,
  context: BuildContext,
): DiscoveryCapabilityFilters {
  const cap = DISCOVERY_CAPABILITY_LIMITS.selectionCap;
  const tpdbMultiPerformerCap =
    DISCOVERY_CAPABILITY_LIMITS.tpdbMultiPerformerCap;

  if (surface === 'SCENES' || surface === 'STUDIO_SCENES') {
    const fixedStudio = surface === 'STUDIO_SCENES' ? 1 : cap;
    if (source === 'ALL') {
      const tpdb = context.catalogSet.has('TPDB');
      return {
        maxPerformers: tpdb ? tpdbMultiPerformerCap : cap,
        maxStudios: surface === 'STUDIO_SCENES' ? 1 : tpdb ? 1 : cap,
        maxTags: tpdb ? 1 : cap,
        performerModes: ['OR', 'AND'],
        tagModes: ['OR', 'AND'],
        favorites: ['ALL', 'STUDIO', 'PERFORMER'],
        networkStudios: !tpdb,
        gender: false,
        studio: true,
        name: false,
      };
    }
    if (source === 'TPDB') {
      if (sort === 'TRENDING') {
        return {
          maxPerformers: cap,
          maxStudios: fixedStudio,
          maxTags: cap,
          performerModes: ['OR', 'AND'],
          tagModes: ['OR', 'AND'],
          favorites: ['ALL', 'STUDIO', 'PERFORMER'],
          networkStudios: false,
          gender: false,
          studio: true,
          name: false,
        };
      }
      return {
        maxPerformers: tpdbMultiPerformerCap,
        maxStudios: 1,
        maxTags: 1,
        performerModes: ['OR', 'AND'],
        tagModes: ['OR', 'AND'],
        favorites: ['ALL', 'STUDIO', 'PERFORMER'],
        networkStudios: false,
        gender: false,
        studio: true,
        name: false,
      };
    }
    if (source === 'STASH') {
      return {
        maxPerformers: cap,
        maxStudios: surface === 'STUDIO_SCENES' ? 1 : cap,
        maxTags: cap,
        performerModes: ['OR', 'AND'],
        tagModes: ['OR', 'AND'],
        favorites: ['ALL', 'STUDIO', 'PERFORMER'],
        networkStudios: true,
        gender: false,
        studio: true,
        name: false,
      };
    }
    return {
      maxPerformers: cap,
      maxStudios: surface === 'STUDIO_SCENES' ? 1 : cap,
      maxTags: cap,
      performerModes: ['OR', 'AND'],
      tagModes: ['OR', 'AND'],
      favorites: ['ALL', 'STUDIO', 'PERFORMER'],
      networkStudios: true,
      gender: false,
      studio: true,
      name: false,
    };
  }

  if (surface === 'PERFORMER_SCENES') {
    const favorites: DiscoveryCapabilityFavorite[] =
      source === 'TPDB' ? [] : ['STUDIO'];
    if (source === 'ALL') {
      const tpdb = context.catalogSet.has('TPDB');
      return {
        maxPerformers: 0,
        maxStudios: tpdb ? 1 : cap,
        maxTags: tpdb ? 1 : cap,
        performerModes: [],
        // The performer-scenes adapter always sends INCLUDES for tags.
        tagModes: ['OR'],
        favorites,
        networkStudios: !tpdb,
        gender: false,
        studio: true,
        name: false,
      };
    }
    if (source === 'TPDB') {
      return {
        maxPerformers: 0,
        maxStudios: 1,
        maxTags: 1,
        performerModes: [],
        tagModes: ['OR'],
        favorites,
        networkStudios: false,
        gender: false,
        studio: true,
        name: false,
      };
    }
    return {
      maxPerformers: 0,
      maxStudios: cap,
      maxTags: cap,
      performerModes: [],
      tagModes: ['OR'],
      favorites,
      networkStudios: true,
      gender: false,
      studio: true,
      name: false,
    };
  }

  if (surface === 'PERFORMERS') {
    if (source === 'TPDB') {
      return {
        maxPerformers: 0,
        maxStudios: 0,
        maxTags: 0,
        performerModes: [],
        tagModes: [],
        favorites: ['PERFORMER'],
        networkStudios: false,
        gender: true,
        // ThePornDB performer search has no studio filter and returns empty.
        studio: false,
        name: true,
      };
    }
    return {
      maxPerformers: 0,
      maxStudios: 1,
      maxTags: 0,
      performerModes: [],
      tagModes: [],
      favorites: ['PERFORMER'],
      networkStudios: false,
      gender: true,
      studio: true,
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
      favorites: ['STUDIO'],
      networkStudios: false,
      gender: false,
      studio: false,
      name: true,
    };
  }

  // HOME
  if (source === 'STASH') {
    return {
      maxPerformers: 0,
      maxStudios: cap,
      maxTags: cap,
      performerModes: [],
      tagModes: ['OR', 'AND'],
      favorites: ['STUDIO', 'PERFORMER'],
      networkStudios: true,
      gender: false,
      studio: true,
      name: true,
    };
  }
  if (source === 'TPDB') {
    // A date/title/created/updated catalog rail uses the ordinary scene query,
    // which honours only the first studio and tag. Trending reads the ranked
    // snapshot and can filter several locally.
    const trending = sort === 'TRENDING';
    return {
      maxPerformers: 0,
      maxStudios: trending ? cap : 1,
      maxTags: trending ? cap : 1,
      performerModes: [],
      tagModes: ['OR', 'AND'],
      favorites: ['ALL', 'STUDIO', 'PERFORMER'],
      networkStudios: false,
      gender: false,
      studio: true,
      name: false,
    };
  }
  return {
    maxPerformers: 0,
    maxStudios: cap,
    maxTags: cap,
    performerModes: [],
    tagModes: ['OR', 'AND'],
    favorites: ['ALL', 'STUDIO', 'PERFORMER'],
    networkStudios: true,
    gender: false,
    studio: true,
    name: false,
  };
}

// Keeps the exported source union aligned with the catalog/source utility.
const sourceFilterCompatibility: readonly DiscoverySourceFilter[] =
  DISCOVERY_CAPABILITY_SOURCES;
void sourceFilterCompatibility;
