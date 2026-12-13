import type { Data } from '@angular/router';
import {
  parseDiscoveryCapabilities,
  type DiscoveryCapabilitiesParseResult,
} from './discovery-capabilities.parser';
import {
  type DiscoveryCapabilities,
  type DiscoveryCapabilityChoice,
  type DiscoveryCapabilityFilters,
  type DiscoveryCapabilitySelection,
  type DiscoveryCapabilitySort,
  type DiscoveryCapabilitySource,
  type DiscoveryCapabilitySourceEntry,
  type DiscoveryCapabilitySurface,
} from './discovery-capabilities.types';

/** Route data key consumed by discovery pages. */
export const DISCOVERY_CAPABILITIES_ROUTE_DATA_KEY = 'discoveryCapabilities';

export type DiscoveryCapabilitiesFailureReason =
  | 'http'
  | 'not-found'
  | 'timeout'
  | 'malformed'
  | 'unexpected';

export interface DiscoveryCapabilitiesReadyRouteData {
  status: 'ready';
  capabilities: DiscoveryCapabilities;
}

export interface DiscoveryCapabilitiesFailedRouteData {
  status: 'failed';
  reason: DiscoveryCapabilitiesFailureReason;
  message: string;
  retryable: boolean;
}

export type DiscoveryCapabilitiesRouteData =
  | DiscoveryCapabilitiesReadyRouteData
  | DiscoveryCapabilitiesFailedRouteData;

/** Missing covers pages that activate without the resolver (legacy/standalone). */
export type DiscoveryCapabilitiesRouteState =
  | DiscoveryCapabilitiesReadyRouteData
  | DiscoveryCapabilitiesFailedRouteData
  | { status: 'missing' };

export const DISCOVERY_CAPABILITIES_FAILURE_MESSAGES: Record<
  DiscoveryCapabilitiesFailureReason,
  string
> = {
  'not-found':
    'Discovery options are not available on this server. Continue with the existing discovery controls.',
  http: 'Discovery options could not be loaded. Retry to refresh the supported sources and sorts.',
  timeout:
    'Discovery options took too long to load. Retry to refresh the supported sources and sorts.',
  malformed:
    'Discovery options from the server were incomplete or invalid. Retry, or continue with the existing discovery controls.',
  unexpected:
    'Discovery options could not be loaded. Retry to refresh the supported sources and sorts.',
};

const FAILURE_REASONS: ReadonlySet<string> = new Set([
  'http',
  'not-found',
  'timeout',
  'malformed',
  'unexpected',
]);

export function discoveryCapabilitiesFailure(
  reason: DiscoveryCapabilitiesFailureReason,
): DiscoveryCapabilitiesFailedRouteData {
  return {
    status: 'failed',
    reason,
    message: DISCOVERY_CAPABILITIES_FAILURE_MESSAGES[reason],
    retryable: reason !== 'not-found',
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function malformedRouteData(): DiscoveryCapabilitiesFailedRouteData {
  return discoveryCapabilitiesFailure('malformed');
}

function readFailedRouteData(
  value: Record<string, unknown>,
): DiscoveryCapabilitiesFailedRouteData | null {
  const { reason, message, retryable } = value;
  if (
    typeof reason !== 'string' ||
    !FAILURE_REASONS.has(reason) ||
    typeof message !== 'string' ||
    message.trim().length === 0 ||
    typeof retryable !== 'boolean'
  ) {
    return null;
  }

  return {
    status: 'failed',
    reason: reason as DiscoveryCapabilitiesFailureReason,
    message,
    retryable,
  };
}

/**
 * Read typed discovery state from route data. Absent data is `missing` rather
 * than an error, and any malformed ready/failed payload becomes a clear
 * `malformed` failure so an old or standalone page can keep its controls.
 */
export function readDiscoveryCapabilitiesRouteState(
  data: Data | null | undefined,
): DiscoveryCapabilitiesRouteState {
  const value = data?.[DISCOVERY_CAPABILITIES_ROUTE_DATA_KEY];
  if (value === undefined || value === null) {
    return { status: 'missing' };
  }
  if (!isRecord(value)) {
    return malformedRouteData();
  }
  const { status, capabilities } = value;
  if (status === 'failed') {
    return readFailedRouteData(value) ?? malformedRouteData();
  }
  if (status !== 'ready') {
    return malformedRouteData();
  }

  const parsed: DiscoveryCapabilitiesParseResult = parseDiscoveryCapabilities(capabilities);
  return parsed.ok ? { status: 'ready', capabilities: parsed.capabilities } : malformedRouteData();
}

/** Convenience for consumers that only need capabilities when they are valid. */
export function discoveryCapabilitiesFromData(
  data: Data | null | undefined,
): DiscoveryCapabilities | null {
  const state = readDiscoveryCapabilitiesRouteState(data);
  return state.status === 'ready' ? state.capabilities : null;
}

export function findDiscoveryChoice(
  capabilities: DiscoveryCapabilities | null | undefined,
  surface: DiscoveryCapabilitySurface,
  source: DiscoveryCapabilitySource,
  sort: DiscoveryCapabilitySort,
): DiscoveryCapabilityChoice | null {
  return (
    capabilities?.surfaces[surface]?.choices.find(
      (choice) => choice.source === source && choice.sort === sort,
    ) ?? null
  );
}

/** Server-configured sources in canonical order, including ALL when available. */
export function listConfiguredDiscoverySources(
  capabilities: DiscoveryCapabilities | null | undefined,
): DiscoveryCapabilitySourceEntry[] {
  return capabilities?.sources.filter((entry) => entry.configured) ?? [];
}

export function readDiscoverySourceLabel(
  capabilities: DiscoveryCapabilities | null | undefined,
  source: DiscoveryCapabilitySource,
): string | null {
  return capabilities?.sources.find((entry) => entry.source === source)?.label ?? null;
}

/**
 * Ranked Trending is only meaningful for a single provider, so the combined
 * ALL source is excluded even when the server offers it for other sorts.
 */
export function listSupportedTrendingChoices(
  capabilities: DiscoveryCapabilities | null | undefined,
  surface: DiscoveryCapabilitySurface,
): Array<{ source: DiscoveryCapabilitySource; label: string }> {
  const choices = capabilities?.surfaces[surface]?.choices ?? [];
  return choices
    .filter((choice) => choice.supported && choice.sort === 'TRENDING' && choice.source !== 'ALL')
    .map((choice) => ({
      source: choice.source,
      label:
        capabilities?.sources.find((entry) => entry.source === choice.source)?.label ??
        choice.source,
    }));
}

/** Server-written explanation for an unavailable choice, or null. */
export function readUnsupportedDiscoveryReason(
  capabilities: DiscoveryCapabilities | null | undefined,
  surface: DiscoveryCapabilitySurface,
  source: DiscoveryCapabilitySource,
  sort: DiscoveryCapabilitySort,
): string | null {
  const choice = findDiscoveryChoice(capabilities, surface, source, sort);
  return choice && !choice.supported ? choice.reason : null;
}

/**
 * Validated source/sort query parameters for an unavailable choice. Only the
 * server-approved fallback is returned; no URL, cursor or arbitrary value can
 * pass through, and a supported choice has no fallback to apply.
 */
export function discoveryFallbackParams(
  capabilities: DiscoveryCapabilities | null | undefined,
  surface: DiscoveryCapabilitySurface,
  source: DiscoveryCapabilitySource,
  sort: DiscoveryCapabilitySort,
): DiscoveryCapabilitySelection | null {
  const choice = findDiscoveryChoice(capabilities, surface, source, sort);
  if (!choice || choice.supported || !choice.fallback) {
    return null;
  }

  const target = findDiscoveryChoice(
    capabilities,
    surface,
    choice.fallback.source,
    choice.fallback.sort,
  );
  if (!target?.supported) {
    return null;
  }

  return { source: target.source, sort: target.sort };
}

/** Selection and filter bounds the server applies to a supported choice. */
export function readDiscoveryFilterBounds(
  capabilities: DiscoveryCapabilities | null | undefined,
  surface: DiscoveryCapabilitySurface,
  source: DiscoveryCapabilitySource,
  sort: DiscoveryCapabilitySort,
): DiscoveryCapabilityFilters | null {
  const choice = findDiscoveryChoice(capabilities, surface, source, sort);
  return choice?.supported ? choice.filters : null;
}
