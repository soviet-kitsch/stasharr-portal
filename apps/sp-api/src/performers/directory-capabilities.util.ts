import { BadRequestException } from '@nestjs/common';
import {
  buildDiscoveryCapabilities,
  findDiscoveryCapabilityChoice,
  type DiscoveryCapabilities,
  type DiscoveryCapabilityChoice,
  type DiscoveryCapabilitySort,
  type DiscoveryCapabilitySource,
  type DiscoveryCapabilitySurface,
} from '../discover/discovery-capabilities';
import type { CatalogProviderKey } from '../providers/catalog/catalog-provider.util';

/**
 * Thin consumer helpers around the server-owned discovery capability matrix.
 *
 * The performers, studios and Home services call these before any provider
 * request so an unsupported explicit source/sort/filter combination fails with
 * the shared reason and supported fallback instead of being silently dropped.
 * No rules live here: `discovery-capabilities.ts` remains the only matrix.
 */
export function buildDirectoryCapabilities(input: {
  primarySource: CatalogProviderKey | null;
  configuredCatalogSources: readonly CatalogProviderKey[];
  stashConfigured: boolean;
}): DiscoveryCapabilities {
  return buildDiscoveryCapabilities({
    primarySource: input.primarySource,
    configuredCatalogSources: input.configuredCatalogSources,
    stashConfigured: input.stashConfigured,
  });
}

export function requireSupportedChoice(
  capabilities: DiscoveryCapabilities,
  surface: DiscoveryCapabilitySurface,
  source: DiscoveryCapabilitySource,
  sort: DiscoveryCapabilitySort,
): DiscoveryCapabilityChoice {
  const choice = findDiscoveryCapabilityChoice(
    capabilities,
    surface,
    source,
    sort,
  );
  if (!choice) {
    throw new BadRequestException(
      `${source} with ${sort} is not available on ${surface}. Choose a supported source and sort.`,
    );
  }
  if (!choice.supported) {
    throw new BadRequestException(
      unsupportedChoiceMessage(choice.reason, choice.fallback),
    );
  }
  return choice;
}

export function unsupportedChoiceMessage(
  reason: string | null,
  fallback: {
    source: DiscoveryCapabilitySource;
    sort: DiscoveryCapabilitySort;
  } | null,
): string {
  const base = reason?.trim().length
    ? reason
    : 'That source, sort and filter combination is not supported.';
  return fallback
    ? `${base} Supported fallback: ${fallback.source} with ${fallback.sort}.`
    : base;
}

export function rejectUnsupportedFilter(
  reason: string,
  fallback: {
    source: DiscoveryCapabilitySource;
    sort: DiscoveryCapabilitySort;
  } | null,
): never {
  throw new BadRequestException(unsupportedChoiceMessage(reason, fallback));
}
