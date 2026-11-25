import {
  IntegrationStatus,
  IntegrationType,
  Prisma,
  RuntimeHealthServiceKey,
} from '@prisma/client';
import { StashAdapter } from '../providers/stash/stash.adapter';
import { StashdbAdapter } from '../providers/stashdb/stashdb.adapter';
import { WhisparrAdapter } from '../providers/whisparr/whisparr.adapter';
import { buildCatalogProviderSelectionConfig } from '../providers/catalog/catalog-provider.util';
import { PrismaService } from '../prisma/prisma.service';
import { RuntimeHealthService } from '../runtime-health/runtime-health.service';
import { IntegrationsService } from './integrations.service';

describe('IntegrationsService', () => {
  const upsert = jest.fn<Promise<unknown>, [Record<string, unknown>]>();
  const updateMany = jest.fn<Promise<unknown>, [Record<string, unknown>]>();
  const findMany = jest.fn();
  const findUnique = jest.fn();
  const transaction = jest.fn();
  const stashTestConnection = jest.fn();
  const stashProbeConnection = jest.fn();
  const stashdbTestConnection = jest.fn();
  const stashdbProbeConnection = jest.fn();
  const whisparrTestConnection = jest.fn();
  const whisparrProbeConnection = jest.fn();
  const clearRuntimeHealth = jest.fn();
  const clearAllRuntimeHealth = jest.fn();
  const recordManualRecovery = jest.fn();
  const getRuntimeHealthSummary = jest.fn();

  const prisma = {
    integrationConfig: {
      upsert,
      updateMany,
      findMany,
      findUnique,
    },
    $transaction: transaction,
  } as unknown as PrismaService;

  const stashAdapter = {
    testConnection: stashTestConnection,
    probeConnection: stashProbeConnection,
  } as unknown as StashAdapter;

  const stashdbAdapter = {
    testConnection: stashdbTestConnection,
    probeConnection: stashdbProbeConnection,
  } as unknown as StashdbAdapter;

  const whisparrAdapter = {
    testConnection: whisparrTestConnection,
    probeConnection: whisparrProbeConnection,
  } as unknown as WhisparrAdapter;

  const runtimeHealthService = {
    clearService: clearRuntimeHealth,
    clearAllServices: clearAllRuntimeHealth,
    recordManualRecovery,
    getSummary: getRuntimeHealthSummary,
  } as unknown as RuntimeHealthService;

  let service: IntegrationsService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new IntegrationsService(
      prisma,
      stashAdapter,
      stashdbAdapter,
      whisparrAdapter,
      runtimeHealthService,
    );
  });

  it('resets a single integration to NOT_CONFIGURED with cleared config', async () => {
    upsert.mockResolvedValue({
      type: IntegrationType.STASH,
    });

    await service.reset(IntegrationType.STASH);

    expect(upsert).toHaveBeenCalledWith({
      where: { type: IntegrationType.STASH },
      update: {
        enabled: true,
        name: null,
        baseUrl: null,
        apiKey: null,
        browserUrl: null,
        defaultRootFolderPath: null,
        defaultQualityProfileId: null,
        config: Prisma.JsonNull,
        status: IntegrationStatus.NOT_CONFIGURED,
        lastHealthyAt: null,
        lastErrorAt: null,
        lastErrorMessage: null,
      },
      create: {
        type: IntegrationType.STASH,
        enabled: true,
        name: null,
        baseUrl: null,
        apiKey: null,
        browserUrl: null,
        defaultRootFolderPath: null,
        defaultQualityProfileId: null,
        config: Prisma.JsonNull,
        status: IntegrationStatus.NOT_CONFIGURED,
        lastHealthyAt: null,
        lastErrorAt: null,
        lastErrorMessage: null,
      },
    });
    expect(clearRuntimeHealth).toHaveBeenCalledWith(
      RuntimeHealthServiceKey.STASH,
    );
  });

  it('resets all integrations and returns them sorted by type', async () => {
    transaction.mockResolvedValue([
      { type: IntegrationType.WHISPARR },
      { type: IntegrationType.STASH },
      { type: IntegrationType.FANSDB },
      { type: IntegrationType.STASHDB },
    ]);

    const result = await service.resetAll();

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(clearAllRuntimeHealth).toHaveBeenCalledTimes(1);
    expect(result.map((integration) => integration.type)).toEqual([
      IntegrationType.FANSDB,
      IntegrationType.STASH,
      IntegrationType.STASHDB,
      IntegrationType.WHISPARR,
    ]);
  });

  it('saves an additional catalog provider without resetting the chosen primary catalog integration', async () => {
    findMany.mockResolvedValue([
      {
        type: IntegrationType.STASHDB,
        enabled: true,
        status: IntegrationStatus.CONFIGURED,
        baseUrl: 'http://stashdb.old/graphql',
        config: buildCatalogProviderSelectionConfig(),
      },
      {
        type: IntegrationType.FANSDB,
        enabled: true,
        status: IntegrationStatus.NOT_CONFIGURED,
        baseUrl: null,
        config: null,
      },
    ]);
    findUnique.mockResolvedValue(null);
    upsert.mockResolvedValue({
      type: IntegrationType.FANSDB,
      enabled: true,
    });

    await expect(
      service.upsert(IntegrationType.FANSDB, {
        baseUrl: 'http://fansdb.local/graphql',
      }),
    ).resolves.toMatchObject({
      type: IntegrationType.FANSDB,
      enabled: true,
    });

    expect(updateMany).not.toHaveBeenCalled();
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { type: IntegrationType.FANSDB },
        update: expect.objectContaining({
          enabled: true,
          baseUrl: 'http://fansdb.local/graphql',
          config: { additionalCatalogProvider: true },
          status: IntegrationStatus.NOT_CONFIGURED,
        }),
      }),
    );
    expect(clearRuntimeHealth).not.toHaveBeenCalled();
  });

  it('preserves the stored API key when saving without a new one and clears readiness on connection changes', async () => {
    findUnique.mockResolvedValue({
      type: IntegrationType.STASH,
      enabled: true,
      name: 'Local Stash',
      baseUrl: 'http://stash.old',
      apiKey: 'existing-token',
      status: IntegrationStatus.CONFIGURED,
      lastHealthyAt: new Date('2026-04-01T00:00:00.000Z'),
      lastErrorAt: null,
      lastErrorMessage: null,
    });
    upsert.mockResolvedValue({
      type: IntegrationType.STASH,
      enabled: true,
      status: IntegrationStatus.NOT_CONFIGURED,
      hasApiKey: true,
    });

    await service.upsert(IntegrationType.STASH, {
      baseUrl: 'http://stash.new',
    });

    expect(upsert).toHaveBeenCalledWith({
      where: { type: IntegrationType.STASH },
      update: expect.objectContaining({
        enabled: true,
        name: 'Local Stash',
        baseUrl: 'http://stash.new',
        apiKey: 'existing-token',
        status: IntegrationStatus.NOT_CONFIGURED,
        lastHealthyAt: null,
        lastErrorAt: null,
        lastErrorMessage: null,
      }),
      create: expect.objectContaining({
        type: IntegrationType.STASH,
        enabled: true,
        name: 'Local Stash',
        baseUrl: 'http://stash.new',
        apiKey: 'existing-token',
        status: IntegrationStatus.NOT_CONFIGURED,
        lastHealthyAt: null,
        lastErrorAt: null,
        lastErrorMessage: null,
      }),
    });
    expect(clearRuntimeHealth).toHaveBeenCalledWith(
      RuntimeHealthServiceKey.STASH,
    );
  });

  it('preserves runtime health when saving without a material connection change', async () => {
    findUnique.mockResolvedValue({
      type: IntegrationType.STASH,
      enabled: true,
      name: 'Local Stash',
      baseUrl: 'http://stash.local',
      apiKey: 'existing-token',
      status: IntegrationStatus.CONFIGURED,
      lastHealthyAt: new Date('2026-04-01T00:00:00.000Z'),
      lastErrorAt: null,
      lastErrorMessage: null,
    });
    upsert.mockResolvedValue({
      type: IntegrationType.STASH,
      enabled: true,
      status: IntegrationStatus.CONFIGURED,
    });

    await service.upsert(IntegrationType.STASH, {
      name: 'Renamed Stash',
    });

    expect(clearRuntimeHealth).not.toHaveBeenCalled();
  });

  it('rejects clearing primary catalog settings until catalog setup is reset', async () => {
    findUnique.mockResolvedValue(null);
    findMany.mockResolvedValue([
      {
        type: IntegrationType.FANSDB,
        enabled: true,
        status: IntegrationStatus.CONFIGURED,
        baseUrl: 'http://fansdb.local/graphql',
        config: buildCatalogProviderSelectionConfig(),
      },
    ]);

    await expect(
      service.upsert(IntegrationType.FANSDB, {}),
    ).rejects.toThrow(
      'This Stasharr instance is configured for FansDB. Reset catalog setup before clearing or changing the catalog provider.',
    );

    expect(upsert).not.toHaveBeenCalled();
  });

  it('resets only the targeted catalog provider and clears runtime health only for the primary catalog', async () => {
    findMany.mockResolvedValue([
      {
        type: IntegrationType.STASHDB,
        enabled: true,
        status: IntegrationStatus.CONFIGURED,
        baseUrl: 'http://stashdb.local/graphql',
        config: buildCatalogProviderSelectionConfig(),
      },
      {
        type: IntegrationType.FANSDB,
        enabled: true,
        status: IntegrationStatus.CONFIGURED,
        baseUrl: 'http://fansdb.local/graphql',
        config: { additionalCatalogProvider: true },
      },
    ]);
    upsert.mockResolvedValue({
      type: IntegrationType.FANSDB,
    });

    const result = await service.reset(IntegrationType.FANSDB);

    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { type: IntegrationType.FANSDB },
      }),
    );
    expect(clearRuntimeHealth).not.toHaveBeenCalled();
    expect(result).toEqual({ type: IntegrationType.FANSDB });
  });

  it('tests stash integration and stores success metadata', async () => {
    findUnique.mockResolvedValue({
      type: IntegrationType.STASH,
      enabled: true,
      name: 'Local Stash',
      baseUrl: 'http://stash.local',
      apiKey: 'token',
    });
    (stashAdapter.testConnection as jest.Mock).mockResolvedValue(undefined);
    upsert.mockResolvedValue({
      type: IntegrationType.STASH,
      status: IntegrationStatus.CONFIGURED,
      lastErrorMessage: null,
    });

    await expect(
      service.testIntegration(IntegrationType.STASH, {}),
    ).resolves.toMatchObject({
      type: IntegrationType.STASH,
      status: IntegrationStatus.CONFIGURED,
    });

    expect(stashTestConnection).toHaveBeenCalledWith({
      baseUrl: 'http://stash.local',
      apiKey: 'token',
    });
    const stashUpsertCall = upsert.mock.calls[0]?.[0] as {
      where: { type: IntegrationType };
      update: {
        enabled: boolean;
        name: string | null;
        baseUrl: string | null;
        apiKey: string | null;
        status: IntegrationStatus;
        lastHealthyAt: Date | null;
        lastErrorAt: Date | null;
        lastErrorMessage: string | null;
      };
    };
    expect(stashUpsertCall.where.type).toBe(IntegrationType.STASH);
    expect(stashUpsertCall.update.enabled).toBe(true);
    expect(stashUpsertCall.update.name).toBe('Local Stash');
    expect(stashUpsertCall.update.baseUrl).toBe('http://stash.local');
    expect(stashUpsertCall.update.apiKey).toBe('token');
    expect(stashUpsertCall.update.status).toBe(IntegrationStatus.CONFIGURED);
    expect(stashUpsertCall.update.lastHealthyAt).toBeInstanceOf(Date);
    expect(stashUpsertCall.update.lastErrorAt).toBeNull();
    expect(stashUpsertCall.update.lastErrorMessage).toBeNull();
    expect(recordManualRecovery).toHaveBeenCalledWith(
      RuntimeHealthServiceKey.STASH,
    );
  });

  it('persists the config that was tested when the test succeeds', async () => {
    findUnique.mockResolvedValue({
      type: IntegrationType.STASH,
      enabled: true,
      name: 'Local Stash',
      baseUrl: 'http://stash.old',
      apiKey: 'old-token',
      status: IntegrationStatus.ERROR,
      lastHealthyAt: null,
      lastErrorAt: new Date('2026-03-31T00:00:00.000Z'),
      lastErrorMessage: 'bad credentials',
    });
    stashTestConnection.mockResolvedValue(undefined);
    upsert.mockResolvedValue({
      type: IntegrationType.STASH,
      status: IntegrationStatus.CONFIGURED,
      baseUrl: 'http://stash.new',
      apiKey: 'new-token',
    });

    await service.testIntegration(IntegrationType.STASH, {
      baseUrl: 'http://stash.new',
      apiKey: 'new-token',
    });

    expect(stashTestConnection).toHaveBeenCalledWith({
      baseUrl: 'http://stash.new',
      apiKey: 'new-token',
    });
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { type: IntegrationType.STASH },
        update: expect.objectContaining({
          baseUrl: 'http://stash.new',
          apiKey: 'new-token',
          status: IntegrationStatus.CONFIGURED,
        }),
      }),
    );
    expect(recordManualRecovery).toHaveBeenCalledWith(
      RuntimeHealthServiceKey.STASH,
    );
  });

  it('marks the catalog runtime service healthy after a successful catalog repair test', async () => {
    findMany.mockResolvedValue([]);
    findUnique.mockResolvedValue({
      type: IntegrationType.STASHDB,
      enabled: true,
      baseUrl: 'http://stashdb.local/graphql',
      apiKey: null,
      status: IntegrationStatus.ERROR,
      lastHealthyAt: null,
      lastErrorAt: new Date('2026-03-31T00:00:00.000Z'),
      lastErrorMessage: 'catalog down',
    });
    stashdbTestConnection.mockResolvedValue(undefined);
    updateMany.mockResolvedValue({ count: 0 });
    upsert.mockResolvedValue({
      type: IntegrationType.STASHDB,
      status: IntegrationStatus.CONFIGURED,
      baseUrl: 'http://stashdb.local/graphql',
    });
    transaction.mockImplementation(async (operations: Promise<unknown>[]) =>
      Promise.all(operations),
    );

    await expect(
      service.testIntegration(IntegrationType.STASHDB, {}),
    ).resolves.toMatchObject({
      type: IntegrationType.STASHDB,
      status: IntegrationStatus.CONFIGURED,
    });

    expect(recordManualRecovery).toHaveBeenCalledWith(
      RuntimeHealthServiceKey.CATALOG,
    );
  });

  it('allows testing an additional catalog provider without overriding primary CATALOG runtime health', async () => {
    findMany.mockResolvedValue([
      {
        type: IntegrationType.FANSDB,
        enabled: true,
        status: IntegrationStatus.CONFIGURED,
        baseUrl: 'http://fansdb.local/graphql',
        config: buildCatalogProviderSelectionConfig(),
      },
    ]);
    findUnique.mockResolvedValue({
      type: IntegrationType.STASHDB,
      enabled: true,
      baseUrl: 'http://stashdb.local/graphql',
      apiKey: null,
      status: IntegrationStatus.NOT_CONFIGURED,
    });
    stashdbTestConnection.mockResolvedValue(undefined);
    upsert.mockResolvedValue({
      type: IntegrationType.STASHDB,
      status: IntegrationStatus.CONFIGURED,
      baseUrl: 'http://stashdb.local/graphql',
    });

    await expect(
      service.testIntegration(IntegrationType.STASHDB, {
        baseUrl: 'http://stashdb.local/graphql',
      }),
    ).resolves.toMatchObject({
      type: IntegrationType.STASHDB,
      status: IntegrationStatus.CONFIGURED,
    });

    expect(stashdbTestConnection).toHaveBeenCalledTimes(1);
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { type: IntegrationType.STASHDB },
        update: expect.objectContaining({
          config: { additionalCatalogProvider: true },
        }),
      }),
    );
    expect(recordManualRecovery).not.toHaveBeenCalled();
  });

  it('stores error metadata when integration test fails', async () => {
    findUnique.mockResolvedValue({
      type: IntegrationType.WHISPARR,
      enabled: true,
      baseUrl: 'http://whisparr.old',
      apiKey: 'old-token',
    });
    whisparrTestConnection.mockRejectedValue(new Error('bad credentials'));
    upsert.mockResolvedValue({
      type: IntegrationType.WHISPARR,
      status: IntegrationStatus.ERROR,
      lastErrorMessage: 'bad credentials',
    });

    await expect(
      service.testIntegration(IntegrationType.WHISPARR, {
        baseUrl: 'http://whisparr.local',
        apiKey: 'token',
      }),
    ).resolves.toMatchObject({
      type: IntegrationType.WHISPARR,
      status: IntegrationStatus.ERROR,
      lastErrorMessage: 'bad credentials',
    });

    const whisparrUpsertCall = upsert.mock.calls[0]?.[0] as {
      where: { type: IntegrationType };
      update: {
        baseUrl: string | null;
        apiKey: string | null;
        status: IntegrationStatus;
        lastHealthyAt: Date | null;
        lastErrorAt: Date | null;
        lastErrorMessage: string | null;
      };
    };
    expect(whisparrUpsertCall.where.type).toBe(IntegrationType.WHISPARR);
    expect(whisparrUpsertCall.update.baseUrl).toBe('http://whisparr.local');
    expect(whisparrUpsertCall.update.apiKey).toBe('token');
    expect(whisparrUpsertCall.update.status).toBe(IntegrationStatus.ERROR);
    expect(whisparrUpsertCall.update.lastHealthyAt).toBeNull();
    expect(whisparrUpsertCall.update.lastErrorAt).toBeInstanceOf(Date);
    expect(whisparrUpsertCall.update.lastErrorMessage).toBe('bad credentials');
    expect(clearRuntimeHealth).toHaveBeenCalledWith(
      RuntimeHealthServiceKey.WHISPARR,
    );
    expect(recordManualRecovery).not.toHaveBeenCalled();
  });

  it('actively probes configured runtime integrations and returns the refreshed summary', async () => {
    findMany.mockResolvedValue([
      {
        type: IntegrationType.STASH,
        enabled: true,
        status: IntegrationStatus.CONFIGURED,
        baseUrl: 'http://stash.local',
        apiKey: 'stash-token',
        lastHealthyAt: new Date('2026-04-01T00:00:00.000Z'),
      },
      {
        type: IntegrationType.STASHDB,
        enabled: true,
        status: IntegrationStatus.CONFIGURED,
        baseUrl: 'http://stashdb.local/graphql',
        apiKey: null,
        browserUrl: null,
        defaultRootFolderPath: null,
        defaultQualityProfileId: null,
        lastHealthyAt: new Date('2026-04-01T00:00:00.000Z'),
        config: buildCatalogProviderSelectionConfig(),
      },
      {
        type: IntegrationType.FANSDB,
        enabled: true,
        status: IntegrationStatus.CONFIGURED,
        baseUrl: 'http://fansdb.local/graphql',
        apiKey: null,
        browserUrl: null,
        defaultRootFolderPath: null,
        defaultQualityProfileId: null,
        lastHealthyAt: new Date('2026-04-01T00:00:00.000Z'),
        config: null,
      },
      {
        type: IntegrationType.WHISPARR,
        enabled: true,
        status: IntegrationStatus.CONFIGURED,
        baseUrl: 'http://whisparr.local',
        apiKey: 'whisparr-token',
        lastHealthyAt: new Date('2026-04-01T00:00:00.000Z'),
      },
    ]);
    stashProbeConnection.mockResolvedValue(undefined);
    stashdbProbeConnection.mockResolvedValue(undefined);
    whisparrProbeConnection.mockRejectedValue(new Error('Whisparr offline'));
    getRuntimeHealthSummary.mockResolvedValue({
      degraded: true,
      failureThreshold: 2,
      services: {
        catalog: {
          service: RuntimeHealthServiceKey.CATALOG,
          status: 'HEALTHY',
          degraded: false,
          consecutiveFailures: 0,
          lastHealthyAt: null,
          lastFailureAt: null,
          lastErrorMessage: null,
          degradedAt: null,
        },
        stash: {
          service: RuntimeHealthServiceKey.STASH,
          status: 'HEALTHY',
          degraded: false,
          consecutiveFailures: 0,
          lastHealthyAt: null,
          lastFailureAt: null,
          lastErrorMessage: null,
          degradedAt: null,
        },
        whisparr: {
          service: RuntimeHealthServiceKey.WHISPARR,
          status: 'DEGRADED',
          degraded: true,
          consecutiveFailures: 2,
          lastHealthyAt: null,
          lastFailureAt: '2026-04-02T00:00:00.000Z',
          lastErrorMessage: 'Whisparr offline',
          degradedAt: '2026-04-02T00:00:00.000Z',
        },
      },
    });

    await expect(service.refreshRuntimeHealth()).resolves.toMatchObject({
      degraded: true,
      services: {
        whisparr: {
          degraded: true,
          lastErrorMessage: 'Whisparr offline',
        },
      },
    });

    expect(stashProbeConnection).toHaveBeenCalledWith({
      baseUrl: 'http://stash.local',
      apiKey: 'stash-token',
    });
    expect(stashdbProbeConnection).toHaveBeenCalledWith({
      baseUrl: 'http://stashdb.local/graphql',
      apiKey: null,
    });
    expect(whisparrProbeConnection).toHaveBeenCalledWith({
      baseUrl: 'http://whisparr.local',
      apiKey: 'whisparr-token',
    });
    expect(getRuntimeHealthSummary).toHaveBeenCalledTimes(1);
  });

  it('configures and toggles additional catalog providers without replacing the primary catalog or clearing catalog runtime health', async () => {
    findUnique.mockResolvedValue(null);
    findMany.mockResolvedValue([
      {
        type: IntegrationType.STASHDB,
        enabled: true,
        status: IntegrationStatus.CONFIGURED,
        baseUrl: 'https://stashdb.org/graphql',
        config: buildCatalogProviderSelectionConfig(),
      },
    ]);
    upsert.mockResolvedValue({
      type: IntegrationType.TPDB,
      enabled: true,
      status: IntegrationStatus.NOT_CONFIGURED,
      baseUrl: 'https://api.theporndb.net',
    });

    await service.upsert(IntegrationType.TPDB, {
      enabled: true,
      baseUrl: 'https://api.theporndb.net',
      apiKey: 'tpdb-key',
    });

    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { type: IntegrationType.TPDB },
        create: expect.objectContaining({
          enabled: true,
          baseUrl: 'https://api.theporndb.net',
          apiKey: 'tpdb-key',
          config: { additionalCatalogProvider: true },
        }),
      }),
    );
    expect(clearRuntimeHealth).not.toHaveBeenCalled();

    findUnique.mockResolvedValue({
      type: IntegrationType.TPDB,
      enabled: true,
      name: 'ThePornDB',
      baseUrl: 'https://api.theporndb.net',
      apiKey: 'tpdb-key',
      status: IntegrationStatus.CONFIGURED,
      lastHealthyAt: new Date('2026-04-01T00:00:00.000Z'),
      lastErrorAt: null,
      lastErrorMessage: null,
    });
    await service.upsert(IntegrationType.TPDB, { enabled: false });

    expect(upsert).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { type: IntegrationType.TPDB },
        update: expect.objectContaining({
          enabled: false,
          status: IntegrationStatus.CONFIGURED,
          config: { additionalCatalogProvider: true },
        }),
      }),
    );
    expect(clearRuntimeHealth).not.toHaveBeenCalled();
  });
});
