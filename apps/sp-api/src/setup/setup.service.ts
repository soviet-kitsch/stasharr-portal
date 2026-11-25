import { Injectable } from '@nestjs/common';
import { IntegrationStatus, IntegrationType } from '@prisma/client';
import { IntegrationsService } from '../integrations/integrations.service';
import { CatalogProviderService } from '../providers/catalog/catalog-provider.service';
import {
  CATALOG_PROVIDER_KEYS,
  type CatalogProviderIntegrationType,
  type CatalogProviderKey,
  isCatalogProviderReady,
} from '../providers/catalog/catalog-provider.util';

export interface SetupStatusResponse {
  setupComplete: boolean;
  required: {
    stash: boolean;
    catalog: boolean;
    whisparr: boolean;
  };
  catalogProvider: CatalogProviderIntegrationType | null;
  catalogProviders?: CatalogProviderKey[];
}

@Injectable()
export class SetupService {
  constructor(
    private readonly integrationsService: IntegrationsService,
    private readonly catalogProviderService: CatalogProviderService,
  ) {}

  async getStatus(): Promise<SetupStatusResponse> {
    const [integrations, catalogProvider, configuredCatalogProvider] =
      await Promise.all([
        this.integrationsService.findAll(),
        this.catalogProviderService.getInstanceCatalogProviderType(),
        this.catalogProviderService.getConfiguredCatalogProviderType(),
      ]);

    const isConfigured = (type: IntegrationType): boolean =>
      integrations.some(
        (integration) =>
          integration.type === type &&
          integration.enabled &&
          integration.status === IntegrationStatus.CONFIGURED &&
          !!integration.lastHealthyAt,
      );

    const byType = new Map(
      integrations.map((integration) => [integration.type, integration]),
    );
    const catalogProviders = CATALOG_PROVIDER_KEYS.filter((providerKey) =>
      isCatalogProviderReady(byType.get(providerKey)),
    );

    const required = {
      stash: isConfigured(IntegrationType.STASH),
      catalog:
        catalogProvider !== null &&
        configuredCatalogProvider === catalogProvider,
      whisparr: isConfigured(IntegrationType.WHISPARR),
    };

    return {
      setupComplete: required.stash && required.catalog && required.whisparr,
      required,
      catalogProvider,
      catalogProviders,
    };
  }
}
