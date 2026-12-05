import { ALL_CATALOG_PROVIDER_TYPES, integrationLabel } from './integrations.types';
import { type SetupStatusResponse } from './setup.types';

export const DISCOVERY_SOURCES = ['STASH', ...ALL_CATALOG_PROVIDER_TYPES] as const;
export type DiscoverySource = (typeof DISCOVERY_SOURCES)[number];
export type DiscoverySourceFilter = 'ALL' | DiscoverySource;

export function readSourceFilter(value?: string | null): DiscoverySourceFilter {
  const key = value?.trim().toUpperCase();
  return DISCOVERY_SOURCES.find((source) => source === key) ?? 'ALL';
}

export function discoverySourceOptions(
  status: SetupStatusResponse | null,
  selected: DiscoverySourceFilter,
) {
  const catalogs =
    status?.catalogProviders ?? (status?.catalogProvider ? [status.catalogProvider] : []);
  const available: DiscoverySource[] = status?.required.stash ? ['STASH', ...catalogs] : catalogs;
  return [
    { label: 'All Sources', value: 'ALL' as const },
    ...DISCOVERY_SOURCES.filter((source) => source === selected || available.includes(source)).map(
      (value) => ({ label: integrationLabel(value), value }),
    ),
  ];
}
