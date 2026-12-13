import type { SceneFavoritesFilter, SceneTagMatchMode } from '../../core/api/discover.types';
import type { Data } from '@angular/router';
import {
  discoveryFallbackParams,
  findDiscoveryChoice,
  listSupportedTrendingChoices,
  readDiscoveryCapabilitiesRouteState,
  readDiscoveryFilterBounds,
} from '../../core/discovery/discovery-capabilities.route-state';
import type {
  DiscoveryCapabilities,
  DiscoveryCapabilityFilters,
  DiscoveryCapabilitySort,
  DiscoveryCapabilitySource,
  DiscoveryCapabilitySurface,
} from '../../core/discovery/discovery-capabilities.types';

/**
 * Page-scoped glue for the server-owned discovery capabilities contract.
 *
 * The browser contract itself lives in `core/discovery`. This module only turns
 * validated route data into the small decisions the browse pages need: which
 * source and sort options to offer, which supported fallback replaces an
 * unavailable deep link, how far a filter selection may go, and what to say
 * when the contract is missing. It never invents a rule the server did not send.
 */

export interface DiscoverySurfaceContext {
  capabilities: DiscoveryCapabilities | null;
  /** Non-null only when the resolver ran and reported a failure. */
  notice: string | null;
}

/**
 * Read route data for a page. A legacy server (404), a timeout or a malformed
 * payload resolves to a readable note plus legacy controls; an absent resolver
 * (standalone or older routes) stays silent so page specs and legacy hosts keep
 * their previous behavior.
 */
export function readDiscoverySurface(data: Data | null | undefined): DiscoverySurfaceContext {
  const state = readDiscoveryCapabilitiesRouteState(data);
  if (state.status === 'ready') {
    return { capabilities: state.capabilities, notice: null };
  }
  if (state.status === 'failed') {
    return { capabilities: null, notice: state.message };
  }
  return { capabilities: null, notice: null };
}

export interface DiscoverySourceOption {
  label: string;
  value: DiscoveryCapabilitySource;
}

/**
 * Configured sources that can serve at least one sort on this surface. Returns
 * null when the contract is unavailable so the caller keeps its legacy list.
 */
export function discoverySourceChoices(
  capabilities: DiscoveryCapabilities | null,
  surface: DiscoveryCapabilitySurface,
): DiscoverySourceOption[] | null {
  if (!capabilities) {
    return null;
  }
  const rules = capabilities.surfaces[surface];
  if (!rules) {
    return null;
  }
  const supportedSources = new Set(
    rules.choices.filter((choice) => choice.supported).map((choice) => choice.source),
  );
  return capabilities.sources
    .filter((entry) => entry.configured && supportedSources.has(entry.source))
    .map((entry) => ({ label: entry.label, value: entry.source }));
}

export interface DiscoverySortOption<S extends string> {
  label: string;
  value: S;
}

/**
 * The page's own sort vocabulary filtered to the supported sorts for the
 * selected source. Sorts the page does not know (for example the server's
 * DEATHDATE, which the web performer feed does not model yet) stay unoffered
 * rather than being added unsafely. Null keeps the legacy list.
 */
export function discoverySortChoices<S extends DiscoveryCapabilitySort>(
  capabilities: DiscoveryCapabilities | null,
  surface: DiscoveryCapabilitySurface,
  source: DiscoveryCapabilitySource,
  ordered: readonly DiscoverySortOption<S>[],
): DiscoverySortOption<S>[] | null {
  if (!capabilities) {
    return null;
  }
  const rules = capabilities.surfaces[surface];
  if (!rules) {
    return null;
  }
  const supported = new Set(
    rules.choices
      .filter((choice) => choice.supported && choice.source === source)
      .map((choice) => choice.sort),
  );
  return ordered.filter((option) => supported.has(option.value));
}

export interface DiscoverySelectionResolution<S extends DiscoveryCapabilitySort> {
  /** Supported source and sort the page should actually request and show. */
  source: DiscoveryCapabilitySource;
  sort: S;
  requestedSource: DiscoveryCapabilitySource;
  requestedSort: S;
  /** True when an unavailable requested pair was replaced by a supported one. */
  adjusted: boolean;
  /** True when nothing on the surface is supported, so no feed may be requested. */
  unavailable: boolean;
  /** Server-written explanation for the unavailable pair, when one exists. */
  reason: string | null;
}

/**
 * Resolve a requested source/sort pair against the server rules. A supported
 * pair passes through untouched. An unavailable pair becomes the server-written
 * fallback (or the surface fallback when the choice has none), so no page ever
 * issues a feed request for a combination the server declared unsupported.
 */
export function resolveDiscoverySelection<S extends DiscoveryCapabilitySort>(
  capabilities: DiscoveryCapabilities | null,
  surface: DiscoveryCapabilitySurface,
  requested: { source: DiscoveryCapabilitySource; sort: S },
  legacyDefault: { source: DiscoveryCapabilitySource; sort: S },
  pageSorts?: readonly DiscoverySortOption<S>[],
): DiscoverySelectionResolution<S> {
  if (!capabilities) {
    return {
      source: requested.source,
      sort: requested.sort,
      requestedSource: requested.source,
      requestedSort: requested.sort,
      adjusted: false,
      unavailable: false,
      reason: null,
    };
  }

  const choice = findDiscoveryChoice(capabilities, surface, requested.source, requested.sort);
  if (choice?.supported) {
    return {
      source: requested.source,
      sort: requested.sort,
      requestedSource: requested.source,
      requestedSort: requested.sort,
      adjusted: false,
      unavailable: false,
      reason: null,
    };
  }

  const surfaceFallback = capabilities.surfaces[surface]?.fallback ?? legacyDefault;
  const validated = discoveryFallbackParams(
    capabilities,
    surface,
    requested.source,
    requested.sort,
  );
  const contractTarget =
    validated ??
    (findDiscoveryChoice(capabilities, surface, surfaceFallback.source, surfaceFallback.sort)
      ?.supported
      ? surfaceFallback
      : null);

  const targetSort =
    pageSorts && contractTarget
      ? pageSorts.find((option) => option.value === contractTarget.sort)?.value
      : (contractTarget?.sort as S | undefined);
  const target =
    contractTarget && targetSort ? { source: contractTarget.source, sort: targetSort } : null;

  if (!target) {
    return {
      source: requested.source,
      sort: requested.sort,
      requestedSource: requested.source,
      requestedSort: requested.sort,
      adjusted: false,
      unavailable: true,
      reason: choice?.reason ?? null,
    };
  }

  return {
    source: target.source,
    sort: target.sort,
    requestedSource: requested.source,
    requestedSort: requested.sort,
    adjusted: target.source !== requested.source || target.sort !== requested.sort,
    unavailable: false,
    reason: choice?.reason ?? null,
  };
}

export interface DiscoveryNotice {
  message: string;
  actionLabel: string | null;
  actionQueryParams: Record<string, string | null> | null;
}

/**
 * Explain a replaced deep link and offer one link back to the supported view.
 * The message is the server reason when present; the page adds the effective
 * source and sort so the visible scope is never implied rather than stated.
 */
export function discoverySelectionNotice<S extends DiscoveryCapabilitySort>(
  resolution: DiscoverySelectionResolution<S>,
  describeSource: (source: DiscoveryCapabilitySource) => string,
  describeSort: (sort: S) => string,
  actionQueryParams: Record<string, string | null>,
): DiscoveryNotice | null {
  if (!resolution.adjusted) {
    return null;
  }

  const reason =
    resolution.reason ?? 'That source and sort are not available together on this page.';
  return {
    message: `${reason} Showing ${describeSort(resolution.sort)} for ${describeSource(
      resolution.source,
    )}.`,
    actionLabel: 'Open the supported view',
    actionQueryParams,
  };
}

/** Bounds the server applies to a supported choice, or null without a contract. */
export function discoveryFilterBounds(
  capabilities: DiscoveryCapabilities | null,
  surface: DiscoveryCapabilitySurface,
  source: DiscoveryCapabilitySource,
  sort: DiscoveryCapabilitySort,
): DiscoveryCapabilityFilters | null {
  return readDiscoveryFilterBounds(capabilities, surface, source, sort);
}

export interface DiscoveryTrendingChoice {
  source: DiscoveryCapabilitySource;
  label: string;
}

/** Ranked Trending is per source; the combined ALL source is never offered. */
export function discoveryTrendingChoices(
  capabilities: DiscoveryCapabilities | null,
  surface: DiscoveryCapabilitySurface,
): DiscoveryTrendingChoice[] {
  return listSupportedTrendingChoices(capabilities, surface);
}

export function supportsDiscoverySort(
  capabilities: DiscoveryCapabilities | null,
  surface: DiscoveryCapabilitySurface,
  source: DiscoveryCapabilitySource,
  sort: DiscoveryCapabilitySort,
): boolean {
  return findDiscoveryChoice(capabilities, surface, source, sort)?.supported === true;
}

/** Honest count text: an unknown total is never rendered as zero. */
export function formatTotal(total: number, totalKind: string | undefined): string {
  return totalKind === 'UNKNOWN'
    ? 'unknown'
    : totalKind === 'ESTIMATED'
      ? `about ${total}`
      : String(total);
}

export function discoveryFilterIssues(
  filters: DiscoveryCapabilityFilters | null,
  source: DiscoveryCapabilitySource,
  selection: {
    tags?: readonly string[];
    studios?: readonly string[];
    performers?: readonly string[];
    tagMode?: SceneTagMatchMode;
    performerMode?: SceneTagMatchMode;
    favorites?: SceneFavoritesFilter;
    network?: boolean;
  },
  unqualifiedSource?: DiscoveryCapabilitySource | null,
): string[] {
  if (!filters) return [];

  const issues: string[] = [];
  const groups = [
    { label: 'studio', ids: selection.studios ?? [], max: filters.maxStudios },
    { label: 'tag', ids: selection.tags ?? [], max: filters.maxTags },
    { label: 'performer', ids: selection.performers ?? [], max: filters.maxPerformers },
  ];
  for (const { label, ids, max } of groups) {
    if (ids.length > max) {
      issues.push(
        max === 0
          ? `No ${label} filters are supported.`
          : `Choose at most ${max} ${label} filter${max === 1 ? '' : 's'}.`,
      );
    }
    const sources = new Set<string>();
    for (const id of ids) {
      const owner = /^(?:network:)?(stashdb|fansdb|tpdb|stash):/i.exec(id)?.[1]?.toUpperCase();
      const idSource = owner ?? (source !== 'STASH' ? unqualifiedSource : null);
      if (idSource) sources.add(idSource);
    }
    if (source !== 'ALL' && [...sources].some((owner) => owner !== source)) {
      issues.push(`Remove ${label} filters from other sources.`);
    } else if (
      sources.size > 1 &&
      ((label === 'performer' && selection.performerMode === 'AND') ||
        (label === 'tag' && selection.tagMode === 'AND'))
    ) {
      issues.push(`For AND, choose ${label}s from one source or switch to OR.`);
    }
  }

  if (
    !filters.networkStudios &&
    (selection.network || selection.studios?.some((id) => id.startsWith('network:')))
  ) {
    issues.push('Studio network expansion is unavailable.');
  }
  if (selection.favorites && !filters.favorites.includes(selection.favorites)) {
    issues.push('This favorites filter is unavailable.');
  }
  if (
    (selection.tags?.length ?? 0) > 0 &&
    selection.tagMode &&
    !filters.tagModes.includes(selection.tagMode)
  ) {
    issues.push('Choose a supported tag match mode.');
  }
  if (
    (selection.performers?.length ?? 0) > 0 &&
    selection.performerMode &&
    !filters.performerModes.includes(selection.performerMode)
  ) {
    issues.push('Choose a supported performer match mode.');
  }
  return issues;
}
