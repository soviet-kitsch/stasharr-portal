import { Controller, Get } from '@nestjs/common';
import { CatalogProviderService } from '../providers/catalog/catalog-provider.service';
import type { CatalogProviderKey } from '../providers/catalog/catalog-provider.util';
import {
  buildDiscoveryCapabilities,
  type DiscoveryCapabilities,
} from './discovery-capabilities';

/**
 * Global-guarded read-only contract for discovery source, sort and filter
 * support. Only source keys, labels, configuration booleans and rule values are
 * returned; provider URLs, keys, health fields and timestamps never leave the
 * service. Every request rebuilds the rule set, so disabling or re-enabling an
 * integration is reflected on the next call without a restart.
 */
@Controller('api/discovery')
export class DiscoveryCapabilitiesController {
  constructor(
    private readonly catalogProviderService: CatalogProviderService,
  ) {}

  @Get('capabilities')
  async getCapabilities(): Promise<DiscoveryCapabilities> {
    const [providers, stash] = await Promise.all([
      this.catalogProviderService.getConfiguredCatalogProviders(),
      this.catalogProviderService.getStashSource(),
    ]);

    const configuredCatalogSources: CatalogProviderKey[] = providers.map(
      (provider) => provider.providerKey,
    );
    const primarySource =
      providers.find((provider) => provider.isPrimary)?.providerKey ??
      configuredCatalogSources[0] ??
      null;

    return buildDiscoveryCapabilities({
      primarySource,
      configuredCatalogSources,
      stashConfigured: stash !== null,
    });
  }
}
