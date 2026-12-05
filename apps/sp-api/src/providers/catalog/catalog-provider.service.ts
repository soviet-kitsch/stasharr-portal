import {
  BadRequestException,
  ConflictException,
  Injectable,
} from '@nestjs/common';
import { IntegrationStatus, IntegrationType } from '@prisma/client';
import { IntegrationsService } from '../../integrations/integrations.service';
import { integrationBrowserBaseUrl } from '../../integrations/browser-url.util';
import {
  CATALOG_PROVIDER_KEYS,
  type CatalogProviderIntegrationType,
  type CatalogProviderKey,
  catalogProviderKeyFromIntegrationType,
  getCatalogProviderLabel,
  instanceCatalogProviderTypeFromIntegrations,
  isCatalogProviderReady,
  sortCatalogProviders,
} from './catalog-provider.util';

export interface ConfiguredCatalogProvider {
  integrationType: CatalogProviderIntegrationType;
  providerKey: CatalogProviderKey;
  label: string;
  baseUrl: string;
  apiKey: string | null;
  isPrimary?: boolean;
}

@Injectable()
export class CatalogProviderService {
  constructor(private readonly integrationsService: IntegrationsService) {}

  async getStashSource() {
    const config = await this.integrationsService.findOne(
      IntegrationType.STASH,
    );
    if (
      !config.enabled ||
      config.status !== IntegrationStatus.CONFIGURED ||
      !config.baseUrl?.trim()
    ) {
      return null;
    }
    return {
      providerKey: 'STASH' as const,
      baseUrl: config.baseUrl.trim(),
      apiKey: config.apiKey,
      browserBase: integrationBrowserBaseUrl(config),
    };
  }

  async getInstanceCatalogProviderType(): Promise<CatalogProviderIntegrationType | null> {
    const integrations = await this.integrationsService.findAll();
    return instanceCatalogProviderTypeFromIntegrations(
      integrations.map((integration) => ({
        type: integration.type,
        enabled: integration.enabled,
        status: integration.status,
        baseUrl: integration.baseUrl,
        config: integration.config,
      })),
    );
  }

  async getConfiguredCatalogProviderType(): Promise<CatalogProviderIntegrationType | null> {
    const selectedType = await this.getInstanceCatalogProviderType();
    if (!selectedType) {
      return null;
    }

    try {
      const integration = await this.integrationsService.findOne(
        selectedType as IntegrationType,
      );

      return isCatalogProviderReady(integration) ? selectedType : null;
    } catch {
      return null;
    }
  }

  async getConfiguredCatalogProviderOrNull(): Promise<ConfiguredCatalogProvider | null> {
    const selectedType = await this.getConfiguredCatalogProviderType();
    if (!selectedType) {
      return null;
    }

    return this.getCatalogProviderByKeyOrNull(selectedType, false);
  }

  async getConfiguredCatalogProvider(): Promise<ConfiguredCatalogProvider> {
    const selectedType = await this.getInstanceCatalogProviderType();
    if (!selectedType) {
      throw new ConflictException(
        'No catalog provider has been chosen for this Stasharr instance.',
      );
    }

    return this.getCatalogProviderByKey(selectedType);
  }

  async getConfiguredCatalogProviders(): Promise<ConfiguredCatalogProvider[]> {
    const integrations = await this.integrationsService.findAll();
    const primaryType = instanceCatalogProviderTypeFromIntegrations(
      integrations.map((integration) => ({
        type: integration.type,
        enabled: integration.enabled,
        status: integration.status,
        baseUrl: integration.baseUrl,
        config: integration.config,
      })),
    );
    const byType = new Map(
      integrations.map((integration) => [integration.type, integration]),
    );
    const ready: ConfiguredCatalogProvider[] = [];

    for (const providerKey of CATALOG_PROVIDER_KEYS) {
      const integration = byType.get(providerKey);
      if (!integration || !isCatalogProviderReady(integration)) {
        continue;
      }
      const baseUrl = integration.baseUrl?.trim();
      if (!baseUrl) {
        continue;
      }

      ready.push({
        integrationType: providerKey,
        providerKey,
        label: getCatalogProviderLabel(providerKey),
        baseUrl,
        apiKey: integration.apiKey,
        isPrimary: providerKey === primaryType,
      });
    }

    return sortCatalogProviders(ready);
  }

  async getCatalogProviderByKeyOrNull(
    providerKey: CatalogProviderKey,
    includePrimaryFlag = false,
  ): Promise<ConfiguredCatalogProvider | null> {
    try {
      const integration = await this.integrationsService.findOne(
        providerKey as IntegrationType,
      );

      if (!isCatalogProviderReady(integration)) {
        return null;
      }

      const baseUrl = integration.baseUrl?.trim();
      if (!baseUrl) {
        return null;
      }

      const provider: ConfiguredCatalogProvider = {
        integrationType: providerKey,
        providerKey: catalogProviderKeyFromIntegrationType(providerKey),
        label: getCatalogProviderLabel(providerKey),
        baseUrl,
        apiKey: integration.apiKey,
      };
      if (includePrimaryFlag) {
        const primaryType = await this.getInstanceCatalogProviderType();
        provider.isPrimary = providerKey === primaryType;
      }
      return provider;
    } catch {
      return null;
    }
  }

  async getCatalogProviderByKey(
    providerKey: CatalogProviderKey,
  ): Promise<ConfiguredCatalogProvider> {
    const integration = await this.integrationsService.findOne(
      providerKey as IntegrationType,
    );
    const label = getCatalogProviderLabel(providerKey);
    const baseUrl = integration.baseUrl?.trim();

    if (
      integration.status !== IntegrationStatus.CONFIGURED ||
      !integration.enabled ||
      !integration.lastHealthyAt
    ) {
      throw new ConflictException(`${label} catalog provider is not configured.`);
    }

    if (!baseUrl) {
      throw new BadRequestException(
        `${label} catalog provider is missing a base URL.`,
      );
    }

    return {
      integrationType: providerKey,
      providerKey: catalogProviderKeyFromIntegrationType(providerKey),
      label,
      baseUrl,
      apiKey: integration.apiKey,
    };
  }
}
