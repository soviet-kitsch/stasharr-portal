/* eslint-disable @typescript-eslint/unbound-method -- Nest stores these handlers as route metadata; the tests never invoke them unbound. */

import { RequestMethod, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { ExecutionContext } from '@nestjs/common';
import type { Request, Response } from 'express';
import { AdminSessionGuard } from '../auth/admin-session.guard';
import type { AuthService } from '../auth/auth.service';
import type { CatalogProviderService } from '../providers/catalog/catalog-provider.service';
import type { CatalogProviderKey } from '../providers/catalog/catalog-provider.util';
import { ScenesModule } from '../scenes/scenes.module';
import {
  DISCOVERY_CAPABILITY_LIMITS,
  DISCOVERY_CAPABILITY_SOURCE_LABELS,
  DISCOVERY_CAPABILITY_SOURCES,
  DISCOVERY_CAPABILITY_SORT_LABELS,
  DISCOVERY_CAPABILITY_SURFACES,
  buildDiscoveryCapabilities,
  findDiscoveryCapabilityChoice,
  isDiscoveryCapabilitySupported,
  type DiscoveryCapabilities,
  type DiscoveryCapabilityChoice,
  type DiscoveryCapabilitySort,
  type DiscoveryCapabilitySource,
  type DiscoveryCapabilitySurface,
} from './discovery-capabilities';
import { DiscoveryCapabilitiesController } from './discovery-capabilities.controller';

const FULL_CATALOGS: readonly CatalogProviderKey[] = [
  'STASHDB',
  'FANSDB',
  'TPDB',
];

function fullCapabilities(): DiscoveryCapabilities {
  return buildDiscoveryCapabilities({
    primarySource: 'STASHDB',
    configuredCatalogSources: FULL_CATALOGS,
    stashConfigured: true,
  });
}

function choice(
  capabilities: DiscoveryCapabilities,
  surface: DiscoveryCapabilitySurface,
  source: DiscoveryCapabilitySource,
  sort: DiscoveryCapabilitySort,
): DiscoveryCapabilityChoice {
  const found = findDiscoveryCapabilityChoice(
    capabilities,
    surface,
    source,
    sort,
  );
  if (!found) {
    throw new Error(`Missing ${surface} ${source} ${sort} capability.`);
  }
  return found;
}

function supportedSorts(
  capabilities: DiscoveryCapabilities,
  surface: DiscoveryCapabilitySurface,
  source: DiscoveryCapabilitySource,
): DiscoveryCapabilitySort[] {
  return capabilities.surfaces[surface].choices
    .filter((entry) => entry.source === source && entry.supported)
    .map((entry) => entry.sort);
}

describe('buildDiscoveryCapabilities', () => {
  it('reports every source with its label and configuration', () => {
    const capabilities = fullCapabilities();

    expect(capabilities.primarySource).toBe('STASHDB');
    expect(capabilities.sources).toEqual([
      { source: 'ALL', label: 'All Sources', configured: true },
      { source: 'STASHDB', label: 'StashDB', configured: true },
      { source: 'FANSDB', label: 'FansDB', configured: true },
      { source: 'TPDB', label: 'ThePornDB', configured: true },
      { source: 'STASH', label: 'Stash', configured: true },
    ]);
  });

  it('covers every meaningful source and sort combination exactly once', () => {
    const capabilities = fullCapabilities();
    const expectedCounts: Record<DiscoveryCapabilitySurface, number> = {
      SCENES: 30,
      PERFORMERS: 50,
      STUDIOS: 15,
      PERFORMER_SCENES: 25,
      STUDIO_SCENES: 30,
      HOME: 24,
    };

    for (const surface of DISCOVERY_CAPABILITY_SURFACES) {
      const rules = capabilities.surfaces[surface];
      expect(rules.choices).toHaveLength(expectedCounts[surface]);
      const keys = rules.choices.map(
        (entry) => `${entry.source}|${entry.sort}`,
      );
      expect(new Set(keys).size).toBe(keys.length);
    }

    expect(
      capabilities.surfaces.HOME.choices.map((entry) => entry.source),
    ).toEqual(
      (['STASHDB', 'FANSDB', 'TPDB', 'STASH'] as const).flatMap((source) =>
        Array.from({ length: 6 }, () => source),
      ),
    );
  });

  it('explains every unsupported choice and leaves supported choices bare', () => {
    const capabilities = fullCapabilities();

    for (const surface of DISCOVERY_CAPABILITY_SURFACES) {
      for (const entry of capabilities.surfaces[surface].choices) {
        if (entry.supported) {
          expect(entry.reason).toBeNull();
          expect(entry.fallback).toBeNull();
          continue;
        }
        expect(entry.reason).not.toBeNull();
        expect(entry.reason?.length ?? 0).toBeGreaterThan(0);
        expect(entry.reason?.length ?? 0).toBeLessThanOrEqual(140);
        expect(entry.reason).toMatch(/\.$/);
        expect(entry.reason).toMatch(/(Use |Enable |Connect |Choose )/);
      }
    }
  });

  it('keeps fallbacks closed over supported choices for configured sources', () => {
    const capabilities = fullCapabilities();

    for (const surface of DISCOVERY_CAPABILITY_SURFACES) {
      const rules = capabilities.surfaces[surface];
      const configuredSources = new Set(
        capabilities.sources
          .filter((entry) => entry.configured)
          .map((entry) => entry.source),
      );

      const surfaceSources = new Set(
        rules.choices.map((entry) => entry.source),
      );

      for (const entry of rules.choices) {
        if (entry.supported) {
          continue;
        }
        if (configuredSources.has(entry.source)) {
          expect(entry.fallback).not.toBeNull();
        }
        if (!entry.fallback) {
          continue;
        }
        const target = choice(
          capabilities,
          surface,
          entry.fallback.source,
          entry.fallback.sort,
        );
        expect(target.supported).toBe(true);
      }

      for (const source of configuredSources) {
        if (!surfaceSources.has(source)) {
          continue;
        }
        expect(
          supportedSorts(capabilities, surface, source).length,
        ).toBeGreaterThan(0);
      }
      expect(
        isDiscoveryCapabilitySupported(
          capabilities,
          surface,
          rules.fallback.source,
          rules.fallback.sort,
        ),
      ).toBe(true);
    }
  });

  it('constrains combined scenes to release date and title', () => {
    const capabilities = fullCapabilities();

    expect(supportedSorts(capabilities, 'SCENES', 'ALL')).toEqual([
      'DATE',
      'TITLE',
    ]);
    expect(supportedSorts(capabilities, 'STUDIO_SCENES', 'ALL')).toEqual([
      'DATE',
      'TITLE',
    ]);

    const trending = choice(capabilities, 'SCENES', 'ALL', 'TRENDING');
    expect(trending.supported).toBe(false);
    expect(trending.fallback).toEqual({
      source: 'STASHDB',
      sort: 'TRENDING',
    });
    expect(trending.reason).toMatch(/per source/i);

    const popularity = choice(capabilities, 'SCENES', 'ALL', 'POPULARITY');
    expect(popularity.fallback).toEqual({
      source: 'STASHDB',
      sort: 'POPULARITY',
    });

    for (const sort of ['CREATED_AT', 'UPDATED_AT'] as const) {
      const combined = choice(capabilities, 'SCENES', 'ALL', sort);
      expect(combined.supported).toBe(false);
      expect(combined.fallback).toEqual({ source: 'ALL', sort: 'DATE' });
      expect(combined.reason).toMatch(/per source/i);
    }

    expect(supportedSorts(capabilities, 'SCENES', 'STASHDB')).toEqual([
      'TRENDING',
      'POPULARITY',
      'DATE',
      'TITLE',
      'CREATED_AT',
      'UPDATED_AT',
    ]);

    const stashTrending = choice(capabilities, 'SCENES', 'STASH', 'TRENDING');
    expect(stashTrending.supported).toBe(false);
    expect(stashTrending.fallback).toEqual({ source: 'STASH', sort: 'DATE' });
  });

  it('quantifies ThePornDB ordinary filters while Trending uses the ranked snapshot', () => {
    const capabilities = fullCapabilities();
    const ordinary = choice(capabilities, 'SCENES', 'TPDB', 'DATE');
    const trending = choice(capabilities, 'SCENES', 'TPDB', 'TRENDING');

    expect(ordinary.supported).toBe(true);
    expect(trending.supported).toBe(true);
    expect(ordinary.filters).toEqual({
      maxPerformers: 4,
      maxStudios: 1,
      maxTags: 1,
      performerModes: ['OR', 'AND'],
      tagModes: ['OR', 'AND'],
      favorites: ['ALL', 'STUDIO', 'PERFORMER'],
      networkStudios: false,
      gender: false,
      studio: true,
      name: false,
    });
    expect(trending.filters).toEqual({
      maxPerformers: 20,
      maxStudios: 20,
      maxTags: 20,
      performerModes: ['OR', 'AND'],
      tagModes: ['OR', 'AND'],
      favorites: ['ALL', 'STUDIO', 'PERFORMER'],
      networkStudios: false,
      gender: false,
      studio: true,
      name: false,
    });

    const popularity = choice(capabilities, 'SCENES', 'TPDB', 'POPULARITY');
    expect(popularity.supported).toBe(false);
    expect(popularity.fallback).toEqual({ source: 'TPDB', sort: 'DATE' });
    expect(popularity.reason).toMatch(/does not expose scene popularity/);
  });

  it('reflects the real detail paths instead of claiming a ranked order', () => {
    const capabilities = fullCapabilities();

    const tpdbPerformerTrending = choice(
      capabilities,
      'PERFORMER_SCENES',
      'TPDB',
      'TRENDING',
    );
    expect(tpdbPerformerTrending.supported).toBe(false);
    expect(tpdbPerformerTrending.fallback).toEqual({
      source: 'TPDB',
      sort: 'DATE',
    });
    expect(tpdbPerformerTrending.reason).toMatch(/release date/i);

    expect(
      choice(capabilities, 'PERFORMER_SCENES', 'TPDB', 'DATE').supported,
    ).toBe(true);
    // The studio page uses the scenes feed, where ThePornDB Trending is ranked.
    expect(
      choice(capabilities, 'STUDIO_SCENES', 'TPDB', 'TRENDING').supported,
    ).toBe(true);

    const localHomeDate = choice(capabilities, 'HOME', 'STASH', 'DATE');
    expect(localHomeDate.supported).toBe(false);
    expect(localHomeDate.fallback).toEqual({
      source: 'STASH',
      sort: 'CREATED_AT',
    });
    expect(supportedSorts(capabilities, 'HOME', 'STASH')).toEqual([
      'TITLE',
      'CREATED_AT',
      'UPDATED_AT',
    ]);
    const catalogHomePopularity = choice(
      capabilities,
      'HOME',
      'STASHDB',
      'POPULARITY',
    );
    expect(catalogHomePopularity.fallback).toEqual({
      source: 'STASHDB',
      sort: 'DATE',
    });
    expect(supportedSorts(capabilities, 'HOME', 'STASHDB')).toEqual([
      'TRENDING',
      'DATE',
      'TITLE',
      'CREATED_AT',
      'UPDATED_AT',
    ]);
  });

  it('publishes each ready catalog as a Home deep link target', () => {
    const capabilities = fullCapabilities();

    expect(supportedSorts(capabilities, 'HOME', 'FANSDB')).toEqual([
      'TRENDING',
      'DATE',
      'TITLE',
      'CREATED_AT',
      'UPDATED_AT',
    ]);
    expect(supportedSorts(capabilities, 'HOME', 'TPDB')).toEqual([
      'TRENDING',
      'DATE',
      'TITLE',
      'CREATED_AT',
      'UPDATED_AT',
    ]);
    expect(
      choice(capabilities, 'HOME', 'FANSDB', 'DATE').filters,
    ).toMatchObject({
      maxStudios: 20,
      maxTags: 20,
      networkStudios: true,
    });
    expect(choice(capabilities, 'HOME', 'TPDB', 'DATE').filters).toMatchObject({
      maxStudios: 1,
      maxTags: 1,
      networkStudios: false,
    });
    expect(
      choice(capabilities, 'HOME', 'TPDB', 'TRENDING').filters,
    ).toMatchObject({
      maxStudios: 20,
      maxTags: 20,
      networkStudios: false,
    });
    for (const source of ['STASHDB', 'FANSDB', 'TPDB'] as const) {
      expect(
        choice(capabilities, 'HOME', source, 'POPULARITY').fallback,
      ).toEqual({ source, sort: 'DATE' });
    }

    const fansdbOnly = buildDiscoveryCapabilities({
      primarySource: 'FANSDB',
      configuredCatalogSources: ['FANSDB'],
      stashConfigured: false,
    });
    expect(fansdbOnly.surfaces.HOME.fallback).toEqual({
      source: 'FANSDB',
      sort: 'DATE',
    });
    expect(choice(fansdbOnly, 'HOME', 'STASHDB', 'DATE').supported).toBe(false);
  });

  it('keeps combined directory feeds conservative with Name only', () => {
    const capabilities = fullCapabilities();

    expect(supportedSorts(capabilities, 'PERFORMERS', 'ALL')).toEqual(['NAME']);
    expect(supportedSorts(capabilities, 'STUDIOS', 'ALL')).toEqual(['NAME']);

    const sceneCount = choice(capabilities, 'PERFORMERS', 'ALL', 'SCENE_COUNT');
    expect(sceneCount.fallback).toEqual({ source: 'ALL', sort: 'NAME' });
    expect(sceneCount.reason).toMatch(/scene counts/i);

    for (const surface of ['PERFORMERS', 'STUDIOS'] as const) {
      for (const entry of capabilities.surfaces[surface].choices) {
        if (entry.supported) continue;
        expect(entry.fallback).toEqual({ source: entry.source, sort: 'NAME' });
        expect(entry.reason).toMatch(/\bName\b/);
        expect(entry.reason).not.toMatch(/release date/i);
      }
    }

    for (const sort of [
      'BIRTHDATE',
      'DEATHDATE',
      'SCENE_COUNT',
      'POPULARITY',
      'CAREER_START_YEAR',
      'DEBUT',
      'LAST_SCENE',
    ] as const) {
      const entry = choice(capabilities, 'PERFORMERS', 'TPDB', sort);
      expect(entry.supported).toBe(false);
      expect(entry.fallback).toEqual({ source: 'TPDB', sort: 'NAME' });
    }

    for (const sort of ['DEATHDATE', 'POPULARITY', 'DEBUT'] as const) {
      const entry = choice(capabilities, 'PERFORMERS', 'STASH', sort);
      expect(entry.supported).toBe(false);
      expect(entry.fallback).toEqual({ source: 'STASH', sort: 'NAME' });
    }

    for (const sort of ['CREATED_AT', 'UPDATED_AT'] as const) {
      const entry = choice(capabilities, 'STUDIOS', 'TPDB', sort);
      expect(entry.supported).toBe(false);
      expect(entry.fallback).toEqual({ source: 'TPDB', sort: 'NAME' });
    }
  });

  it('changes combined filters when ThePornDB joins but not single-source rules', () => {
    const stashdbOnly = buildDiscoveryCapabilities({
      primarySource: 'STASHDB',
      configuredCatalogSources: ['STASHDB'],
      stashConfigured: true,
    });
    const withTpdb = buildDiscoveryCapabilities({
      primarySource: 'STASHDB',
      configuredCatalogSources: ['STASHDB', 'TPDB'],
      stashConfigured: true,
    });

    expect(choice(stashdbOnly, 'SCENES', 'ALL', 'DATE').filters).toMatchObject({
      maxPerformers: 20,
      maxStudios: 20,
      maxTags: 20,
      networkStudios: true,
    });
    expect(choice(withTpdb, 'SCENES', 'ALL', 'DATE').filters).toMatchObject({
      maxPerformers: 4,
      maxStudios: 1,
      maxTags: 1,
      networkStudios: false,
    });
    expect(choice(stashdbOnly, 'SCENES', 'STASHDB', 'DATE').filters).toEqual(
      choice(withTpdb, 'SCENES', 'STASHDB', 'DATE').filters,
    );
  });

  it('invents no availability when nothing is configured', () => {
    const capabilities = buildDiscoveryCapabilities({
      primarySource: null,
      configuredCatalogSources: [],
      stashConfigured: false,
    });

    expect(capabilities.primarySource).toBeNull();
    for (const entry of capabilities.sources) {
      expect(entry.configured).toBe(false);
      expect(entry.label).toBe(
        DISCOVERY_CAPABILITY_SOURCE_LABELS[entry.source],
      );
    }
    for (const surface of DISCOVERY_CAPABILITY_SURFACES) {
      for (const entry of capabilities.surfaces[surface].choices) {
        expect(entry.supported).toBe(false);
        expect(entry.fallback).toBeNull();
      }
    }

    expect(capabilities.surfaces.SCENES.fallback).toEqual({
      source: 'ALL',
      sort: 'DATE',
    });
    expect(capabilities.surfaces.PERFORMERS.fallback).toEqual({
      source: 'ALL',
      sort: 'NAME',
    });
    expect(capabilities.surfaces.HOME.fallback).toEqual({
      source: 'STASHDB',
      sort: 'DATE',
    });
  });

  it('serves a local-only instance from Stash and never offers All Sources', () => {
    const capabilities = buildDiscoveryCapabilities({
      primarySource: null,
      configuredCatalogSources: [],
      stashConfigured: true,
    });

    expect(
      capabilities.sources.find((entry) => entry.source === 'ALL')?.configured,
    ).toBe(false);
    expect(
      capabilities.sources.find((entry) => entry.source === 'STASH')
        ?.configured,
    ).toBe(true);
    expect(capabilities.surfaces.SCENES.fallback).toEqual({
      source: 'STASH',
      sort: 'DATE',
    });
    expect(capabilities.surfaces.PERFORMERS.fallback).toEqual({
      source: 'STASH',
      sort: 'NAME',
    });
    expect(capabilities.surfaces.HOME.fallback).toEqual({
      source: 'STASH',
      sort: 'CREATED_AT',
    });
  });

  it('routes ThePornDB-only Trending and popularity fallbacks honestly', () => {
    const capabilities = buildDiscoveryCapabilities({
      primarySource: 'TPDB',
      configuredCatalogSources: ['TPDB'],
      stashConfigured: false,
    });

    expect(choice(capabilities, 'SCENES', 'ALL', 'TRENDING').fallback).toEqual({
      source: 'TPDB',
      sort: 'TRENDING',
    });
    expect(
      choice(capabilities, 'SCENES', 'ALL', 'POPULARITY').fallback,
    ).toEqual({ source: 'ALL', sort: 'DATE' });
    expect(choice(capabilities, 'SCENES', 'ALL', 'DATE').filters).toMatchObject(
      {
        maxPerformers: DISCOVERY_CAPABILITY_LIMITS.tpdbMultiPerformerCap,
        maxStudios: 1,
        maxTags: 1,
        networkStudios: false,
      },
    );
  });

  it('forces every detail surface onto the adapter tag mode and favourites', () => {
    const capabilities = fullCapabilities();

    for (const source of DISCOVERY_CAPABILITY_SOURCES) {
      if (source === 'STASH') {
        expect(
          choice(capabilities, 'PERFORMER_SCENES', source, 'DATE').filters,
        ).toMatchObject({
          tagModes: ['OR'],
          favorites: ['STUDIO'],
          maxPerformers: 0,
        });
      }
    }

    expect(
      choice(capabilities, 'PERFORMER_SCENES', 'STASHDB', 'DATE').filters,
    ).toEqual({
      maxPerformers: 0,
      maxStudios: 20,
      maxTags: 20,
      performerModes: [],
      tagModes: ['OR'],
      favorites: ['STUDIO'],
      networkStudios: true,
      gender: false,
      studio: true,
      name: false,
    });
    expect(
      choice(capabilities, 'PERFORMER_SCENES', 'TPDB', 'DATE').filters,
    ).toEqual({
      maxPerformers: 0,
      maxStudios: 1,
      maxTags: 1,
      performerModes: [],
      tagModes: ['OR'],
      favorites: [],
      networkStudios: false,
      gender: false,
      studio: true,
      name: false,
    });
  });

  it('rejects invalid filters and keeps every bound inside the shared cap', () => {
    const capabilities = fullCapabilities();
    const cap = DISCOVERY_CAPABILITY_LIMITS.selectionCap;

    for (const surface of DISCOVERY_CAPABILITY_SURFACES) {
      for (const entry of capabilities.surfaces[surface].choices) {
        const { filters } = entry;
        for (const value of [
          filters.maxPerformers,
          filters.maxStudios,
          filters.maxTags,
        ]) {
          expect(Number.isInteger(value)).toBe(true);
          expect(value).toBeGreaterThanOrEqual(0);
          expect(value).toBeLessThanOrEqual(cap);
        }
        expect(new Set(filters.performerModes).size).toBe(
          filters.performerModes.length,
        );
        expect(new Set(filters.tagModes).size).toBe(filters.tagModes.length);
        expect(new Set(filters.favorites).size).toBe(filters.favorites.length);
        for (const mode of [...filters.performerModes, ...filters.tagModes]) {
          expect(['OR', 'AND']).toContain(mode);
        }
        for (const favorite of filters.favorites) {
          expect(['ALL', 'STUDIO', 'PERFORMER']).toContain(favorite);
        }
        if (filters.maxPerformers === 0) {
          expect(filters.performerModes).toEqual([]);
        }
        if (filters.maxTags === 0) {
          expect(filters.tagModes).toEqual([]);
        }
      }
    }

    expect(
      choice(capabilities, 'PERFORMERS', 'TPDB', 'NAME').filters,
    ).toMatchObject({ studio: false, maxStudios: 0, gender: true, name: true });
    expect(
      choice(capabilities, 'PERFORMERS', 'ALL', 'NAME').filters,
    ).toMatchObject({ studio: true, gender: true, name: true });
    expect(
      choice(capabilities, 'STUDIOS', 'STASHDB', 'NAME').filters,
    ).toMatchObject({ studio: false, maxStudios: 0, maxTags: 0, name: true });
    expect(
      choice(capabilities, 'STUDIO_SCENES', 'ALL', 'DATE').filters,
    ).toMatchObject({
      maxPerformers: 4,
      maxStudios: 1,
      maxTags: 1,
      networkStudios: false,
    });
    expect(
      choice(capabilities, 'STUDIO_SCENES', 'STASHDB', 'DATE').filters,
    ).toMatchObject({ maxPerformers: 20, maxStudios: 1, maxTags: 20 });
    expect(
      choice(capabilities, 'PERFORMER_SCENES', 'ALL', 'DATE').filters,
    ).toMatchObject({
      maxPerformers: 0,
      maxStudios: 1,
      maxTags: 1,
      tagModes: ['OR'],
      favorites: ['STUDIO'],
      networkStudios: false,
    });
    expect(
      choice(capabilities, 'SCENES', 'STASH', 'DATE').filters,
    ).toMatchObject({
      maxPerformers: 20,
      maxStudios: 20,
      maxTags: 20,
      favorites: ['ALL', 'STUDIO', 'PERFORMER'],
      networkStudios: true,
    });
    expect(
      choice(capabilities, 'HOME', 'STASH', 'CREATED_AT').filters,
    ).toMatchObject({
      maxPerformers: 0,
      performerModes: [],
      favorites: ['STUDIO', 'PERFORMER'],
      name: true,
    });

    expect(
      findDiscoveryCapabilityChoice(
        capabilities,
        'SCENES',
        'STASHDB',
        'BOGUS' as DiscoveryCapabilitySort,
      ),
    ).toBeNull();
    expect(
      isDiscoveryCapabilitySupported(
        capabilities,
        'SCENES',
        'STASHDB',
        'DATE' as DiscoveryCapabilitySort,
      ),
    ).toBe(true);
  });

  it('resolves the primary to a ready catalog source', () => {
    expect(
      buildDiscoveryCapabilities({
        primarySource: 'TPDB',
        configuredCatalogSources: ['STASHDB'],
        stashConfigured: true,
      }).primarySource,
    ).toBe('STASHDB');

    expect(
      buildDiscoveryCapabilities({
        primarySource: null,
        configuredCatalogSources: ['FANSDB', 'TPDB'],
        stashConfigured: true,
      }).primarySource,
    ).toBe('FANSDB');

    expect(
      buildDiscoveryCapabilities({
        primarySource: 'TPDB',
        configuredCatalogSources: ['STASHDB', 'TPDB'],
        stashConfigured: false,
      }).primarySource,
    ).toBe('TPDB');
  });

  it('is deterministic and does not mutate its input', () => {
    const catalogs = Object.freeze(['STASHDB', 'TPDB'] as const);
    const first = buildDiscoveryCapabilities({
      primarySource: 'TPDB',
      configuredCatalogSources: catalogs,
      stashConfigured: true,
    });
    const second = buildDiscoveryCapabilities({
      primarySource: 'TPDB',
      configuredCatalogSources: catalogs,
      stashConfigured: true,
    });

    expect(first).toEqual(second);
    expect(catalogs).toEqual(['STASHDB', 'TPDB']);
  });

  it('recovers when a configuration is disabled and re-enabled', () => {
    const configured = buildDiscoveryCapabilities({
      primarySource: 'TPDB',
      configuredCatalogSources: ['TPDB'],
      stashConfigured: false,
    });
    const disabled = buildDiscoveryCapabilities({
      primarySource: null,
      configuredCatalogSources: [],
      stashConfigured: false,
    });
    const recovered = buildDiscoveryCapabilities({
      primarySource: 'TPDB',
      configuredCatalogSources: ['TPDB'],
      stashConfigured: false,
    });

    expect(choice(configured, 'SCENES', 'TPDB', 'DATE').supported).toBe(true);
    expect(choice(disabled, 'SCENES', 'TPDB', 'DATE').supported).toBe(false);
    expect(choice(disabled, 'SCENES', 'TPDB', 'DATE').reason).toMatch(
      /not configured/,
    );
    expect(choice(recovered, 'SCENES', 'TPDB', 'DATE').supported).toBe(true);
    expect(recovered).toEqual(configured);
  });
});

describe('DiscoveryCapabilitiesController', () => {
  const secretBaseUrl = 'https://stashdb.example/?api_key=super-secret-token';
  const secretApiKey = 'super-secret-token';

  function createController(
    options: {
      providers?: jest.Mock;
      stash?: jest.Mock;
    } = {},
  ) {
    const getConfiguredCatalogProviders =
      options.providers ??
      jest.fn().mockResolvedValue([
        {
          providerKey: 'STASHDB',
          isPrimary: true,
          baseUrl: secretBaseUrl,
          apiKey: secretApiKey,
        },
        {
          providerKey: 'TPDB',
          isPrimary: false,
          baseUrl: 'https://api.theporndb.net',
          apiKey: 'tpdb-secret',
        },
      ]);
    const getStashSource =
      options.stash ??
      jest.fn().mockResolvedValue({
        providerKey: 'STASH',
        baseUrl: 'http://stash.local:9999',
        apiKey: 'stash-secret',
      });

    return {
      controller: new DiscoveryCapabilitiesController({
        getConfiguredCatalogProviders,
        getStashSource,
      } as unknown as CatalogProviderService),
      getConfiguredCatalogProviders,
      getStashSource,
    };
  }

  it('returns configured keys without any provider configuration details', async () => {
    const { controller, getConfiguredCatalogProviders, getStashSource } =
      createController();

    const capabilities = await controller.getCapabilities();
    const serialized = JSON.stringify(capabilities);

    expect(Object.keys(capabilities)).toEqual([
      'primarySource',
      'sources',
      'surfaces',
    ]);
    expect(capabilities.primarySource).toBe('STASHDB');
    expect(capabilities.sources).toEqual([
      { source: 'ALL', label: 'All Sources', configured: true },
      { source: 'STASHDB', label: 'StashDB', configured: true },
      { source: 'FANSDB', label: 'FansDB', configured: false },
      { source: 'TPDB', label: 'ThePornDB', configured: true },
      { source: 'STASH', label: 'Stash', configured: true },
    ]);
    for (const entry of capabilities.sources) {
      expect(Object.keys(entry)).toEqual(['source', 'label', 'configured']);
    }
    expect(serialized).not.toContain('super-secret-token');
    expect(serialized).not.toContain('tpdb-secret');
    expect(serialized).not.toContain('stash-secret');
    expect(serialized).not.toContain('stashdb.example');
    expect(serialized).not.toContain('stash.local');
    expect(serialized).not.toContain('baseUrl');
    expect(serialized).not.toContain('apiKey');
    expect(serialized).not.toContain('"http');
    expect(getConfiguredCatalogProviders).toHaveBeenCalledTimes(1);
    expect(getStashSource).toHaveBeenCalledTimes(1);
  });

  it('rebuilds the rules on each request so recovery needs no restart', async () => {
    const getConfiguredCatalogProviders = jest
      .fn()
      .mockResolvedValueOnce([{ providerKey: 'STASHDB', isPrimary: true }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ providerKey: 'TPDB', isPrimary: true }]);
    const getStashSource = jest
      .fn()
      .mockResolvedValueOnce({ providerKey: 'STASH' })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);
    const { controller } = createController({
      providers: getConfiguredCatalogProviders,
      stash: getStashSource,
    });

    const enabled = await controller.getCapabilities();
    const disabled = await controller.getCapabilities();
    const recovered = await controller.getCapabilities();

    expect(enabled.primarySource).toBe('STASHDB');
    expect(
      enabled.sources.find((entry) => entry.source === 'STASH')?.configured,
    ).toBe(true);
    expect(disabled.primarySource).toBeNull();
    expect(disabled.sources.every((entry) => entry.configured === false)).toBe(
      true,
    );
    expect(
      findDiscoveryCapabilityChoice(disabled, 'SCENES', 'STASHDB', 'DATE')
        ?.supported,
    ).toBe(false);
    expect(recovered.primarySource).toBe('TPDB');
    expect(
      findDiscoveryCapabilityChoice(recovered, 'SCENES', 'TPDB', 'DATE')
        ?.supported,
    ).toBe(true);
    expect(getConfiguredCatalogProviders).toHaveBeenCalledTimes(3);
    expect(getStashSource).toHaveBeenCalledTimes(3);
  });

  it('is protected by the existing global admin session guard', async () => {
    const resolveRequestAuth = jest.fn().mockResolvedValue({
      bootstrapRequired: false,
      authenticated: false,
      user: null,
      sessionId: null,
    });
    const guard = new AdminSessionGuard(new Reflector(), {
      resolveRequestAuth,
    } as unknown as AuthService);
    const context = {
      getHandler: () =>
        DiscoveryCapabilitiesController.prototype.getCapabilities,
      getClass: () => DiscoveryCapabilitiesController,
      switchToHttp: () => ({
        getRequest: () => ({ headers: {} }) as Request,
        getResponse: () => ({ clearCookie: jest.fn() }) as unknown as Response,
      }),
    } as unknown as ExecutionContext;

    await expect(guard.canActivate(context)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );

    resolveRequestAuth.mockResolvedValue({
      bootstrapRequired: false,
      authenticated: true,
      user: { id: 'admin' },
      sessionId: 'session',
    });
    await expect(guard.canActivate(context)).resolves.toBe(true);
  });

  it('is registered as the documented GET route on the scenes module', () => {
    expect(Reflect.getMetadata('path', DiscoveryCapabilitiesController)).toBe(
      'api/discovery',
    );
    expect(
      Reflect.getMetadata(
        'path',
        DiscoveryCapabilitiesController.prototype.getCapabilities,
      ),
    ).toBe('capabilities');
    expect(
      Reflect.getMetadata(
        'method',
        DiscoveryCapabilitiesController.prototype.getCapabilities,
      ),
    ).toBe(RequestMethod.GET);

    const controllers = Reflect.getMetadata(
      'controllers',
      ScenesModule,
    ) as unknown[];
    expect(controllers).toContain(DiscoveryCapabilitiesController);

    const basePath = Reflect.getMetadata(
      'path',
      DiscoveryCapabilitiesController,
    ) as string;
    const routePath = Reflect.getMetadata(
      'path',
      DiscoveryCapabilitiesController.prototype.getCapabilities,
    ) as string;
    expect(`/${basePath}/${routePath}`).toBe('/api/discovery/capabilities');
  });

  it('publishes the source and sort labels consumers render', () => {
    expect(DISCOVERY_CAPABILITY_SOURCE_LABELS.ALL).toBe('All Sources');
    expect(DISCOVERY_CAPABILITY_SOURCE_LABELS.TPDB).toBe('ThePornDB');
    expect(DISCOVERY_CAPABILITY_SORT_LABELS.DATE).toBe('Release Date');
    expect(DISCOVERY_CAPABILITY_SORT_LABELS.POPULARITY).toBe('Most popular');
  });
});
