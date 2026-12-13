import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { ActivatedRoute, Router, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject, Observable, of, Subject } from 'rxjs';
import { MultiSelect } from 'primeng/multiselect';
import { DiscoverService } from '../../core/api/discover.service';
import { SceneExplorerItem, ScenesFeedResponse } from '../../core/api/discover.types';
import { RuntimeHealthService } from '../../core/api/runtime-health.service';
import { RuntimeHealthResponse } from '../../core/api/runtime-health.types';
import { SetupStatusStore } from '../../core/api/setup-status.store';
import { SetupStatusResponse } from '../../core/api/setup.types';
import {
  parseDiscoveryCapabilities,
  type DiscoveryCapabilitiesParseResult,
} from '../../core/discovery/discovery-capabilities.parser';
import {
  DISCOVERY_CAPABILITIES_ROUTE_DATA_KEY,
  discoveryCapabilitiesFailure,
} from '../../core/discovery/discovery-capabilities.route-state';
import type {
  DiscoveryCapabilities,
  DiscoveryCapabilityFavorite,
  DiscoveryCapabilityFilters,
  DiscoveryCapabilityMatchMode,
  DiscoveryCapabilitySort,
  DiscoveryCapabilitySource,
  DiscoveryCapabilitySurface,
} from '../../core/discovery/discovery-capabilities.types';
import { DiscoveryCapabilitiesService } from '../../core/discovery/discovery-capabilities.service';
import { AppNotificationsService } from '../../core/notifications/app-notifications.service';
import { ScenesPageComponent } from './scenes-page.component';

/**
 * Wire-shaped capability payload. The SCENES matrix, fallbacks and filter
 * bounds mirror `apps/sp-api/src/discover/discovery-capabilities.ts`; the
 * remaining surfaces are the same shape the server emits so the real parser
 * accepts the fixture.
 */
const SURFACES: readonly DiscoveryCapabilitySurface[] = [
  'SCENES',
  'PERFORMERS',
  'STUDIOS',
  'PERFORMER_SCENES',
  'STUDIO_SCENES',
  'HOME',
];

const SCENE_SORTS: readonly DiscoveryCapabilitySort[] = [
  'TRENDING',
  'POPULARITY',
  'DATE',
  'TITLE',
  'CREATED_AT',
  'UPDATED_AT',
];
const PERFORMER_SCENE_SORTS: readonly DiscoveryCapabilitySort[] = [
  'TITLE',
  'DATE',
  'TRENDING',
  'CREATED_AT',
  'UPDATED_AT',
];
const PERFORMER_SORTS: readonly DiscoveryCapabilitySort[] = [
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
const STUDIO_SORTS: readonly DiscoveryCapabilitySort[] = ['NAME', 'CREATED_AT', 'UPDATED_AT'];

const SURFACE_SORTS: Record<DiscoveryCapabilitySurface, readonly DiscoveryCapabilitySort[]> = {
  SCENES: SCENE_SORTS,
  PERFORMERS: PERFORMER_SORTS,
  STUDIOS: STUDIO_SORTS,
  PERFORMER_SCENES: PERFORMER_SCENE_SORTS,
  STUDIO_SCENES: SCENE_SORTS,
  HOME: SCENE_SORTS,
};

const SURFACE_SOURCES: Record<DiscoveryCapabilitySurface, readonly DiscoveryCapabilitySource[]> = {
  SCENES: ['ALL', 'STASHDB', 'FANSDB', 'TPDB', 'STASH'],
  PERFORMERS: ['ALL', 'STASHDB', 'FANSDB', 'TPDB', 'STASH'],
  STUDIOS: ['ALL', 'STASHDB', 'FANSDB', 'TPDB', 'STASH'],
  PERFORMER_SCENES: ['ALL', 'STASHDB', 'FANSDB', 'TPDB', 'STASH'],
  STUDIO_SCENES: ['ALL', 'STASHDB', 'FANSDB', 'TPDB', 'STASH'],
  HOME: ['STASHDB', 'FANSDB', 'TPDB', 'STASH'],
};

const SUPPORTED_SORTS: Record<
  DiscoveryCapabilitySurface,
  Partial<Record<DiscoveryCapabilitySource, readonly DiscoveryCapabilitySort[]>>
> = {
  SCENES: {
    ALL: ['DATE', 'TITLE'],
    STASHDB: SCENE_SORTS,
    FANSDB: SCENE_SORTS,
    TPDB: ['DATE', 'TITLE', 'CREATED_AT', 'UPDATED_AT', 'TRENDING'],
    STASH: ['DATE', 'TITLE', 'CREATED_AT', 'UPDATED_AT'],
  },
  PERFORMERS: {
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
    TPDB: ['NAME'],
    STASH: STUDIO_SORTS,
  },
  PERFORMER_SCENES: {
    ALL: ['DATE', 'TITLE'],
    STASHDB: PERFORMER_SCENE_SORTS,
    FANSDB: PERFORMER_SCENE_SORTS,
    TPDB: ['DATE', 'TITLE', 'CREATED_AT', 'UPDATED_AT'],
    STASH: ['DATE', 'TITLE', 'CREATED_AT', 'UPDATED_AT'],
  },
  STUDIO_SCENES: {
    ALL: ['DATE', 'TITLE'],
    STASHDB: SCENE_SORTS,
    FANSDB: SCENE_SORTS,
    TPDB: ['DATE', 'TITLE', 'CREATED_AT', 'UPDATED_AT', 'TRENDING'],
    STASH: ['DATE', 'TITLE', 'CREATED_AT', 'UPDATED_AT'],
  },
  HOME: {
    STASHDB: ['DATE', 'TITLE', 'CREATED_AT', 'UPDATED_AT', 'TRENDING'],
    FANSDB: ['DATE', 'TITLE', 'CREATED_AT', 'UPDATED_AT', 'TRENDING'],
    TPDB: ['DATE', 'TITLE', 'CREATED_AT', 'UPDATED_AT', 'TRENDING'],
    STASH: ['TITLE', 'CREATED_AT', 'UPDATED_AT'],
  },
};

const SOURCE_LABELS: Record<DiscoveryCapabilitySource, string> = {
  ALL: 'All Sources',
  STASHDB: 'StashDB',
  FANSDB: 'FansDB',
  TPDB: 'ThePornDB',
  STASH: 'Stash',
};

type Catalog = 'STASHDB' | 'FANSDB' | 'TPDB';

interface PayloadOptions {
  catalogs?: readonly Catalog[];
  stash?: boolean;
  primary?: Catalog | null;
}

function configuredSources(catalogs: readonly Catalog[], stash: boolean) {
  return {
    ALL: catalogs.length > 0,
    STASHDB: catalogs.includes('STASHDB'),
    FANSDB: catalogs.includes('FANSDB'),
    TPDB: catalogs.includes('TPDB'),
    STASH: stash,
  } satisfies Record<DiscoveryCapabilitySource, boolean>;
}

function sceneFilters(
  source: DiscoveryCapabilitySource,
  sort: DiscoveryCapabilitySort,
  tpdbConfigured: boolean,
): DiscoveryCapabilityFilters {
  const cap = 20;
  const tpdbCap = 4;
  if (source === 'ALL') {
    return {
      maxPerformers: tpdbConfigured ? tpdbCap : cap,
      maxStudios: tpdbConfigured ? 1 : cap,
      maxTags: tpdbConfigured ? 1 : cap,
      performerModes: ['OR', 'AND'],
      tagModes: ['OR', 'AND'],
      favorites: ['ALL', 'STUDIO', 'PERFORMER'],
      networkStudios: !tpdbConfigured,
      gender: false,
      studio: true,
      name: false,
    };
  }
  if (source === 'TPDB') {
    if (sort === 'TRENDING') {
      return {
        maxPerformers: cap,
        maxStudios: cap,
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
      maxPerformers: tpdbCap,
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
  return {
    maxPerformers: cap,
    maxStudios: cap,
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

/** Valid but unexercised bounds for directory surfaces. */
function genericFilters(): DiscoveryCapabilityFilters {
  return {
    maxPerformers: 0,
    maxStudios: 1,
    maxTags: 1,
    performerModes: [] as DiscoveryCapabilityMatchMode[],
    tagModes: ['OR'],
    favorites: ['ALL', 'STUDIO', 'PERFORMER'] as DiscoveryCapabilityFavorite[],
    networkStudios: true,
    gender: false,
    studio: true,
    name: false,
  };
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

function surfaceFallbackSorts(
  surface: DiscoveryCapabilitySurface,
): readonly DiscoveryCapabilitySort[] {
  return surface === 'PERFORMERS' || surface === 'STUDIOS' ? ['NAME'] : ['DATE', 'TITLE'];
}

function surfaceFallbackSources(
  surface: DiscoveryCapabilitySurface,
  catalogs: readonly Catalog[],
  primary: Catalog | null,
): readonly DiscoveryCapabilitySource[] {
  if (surface !== 'HOME') {
    return ['ALL', 'STASHDB', 'FANSDB', 'TPDB', 'STASH'];
  }
  const sources: DiscoveryCapabilitySource[] = [];
  if (primary) sources.push(primary);
  for (const catalog of catalogs) {
    if (!sources.includes(catalog)) sources.push(catalog);
  }
  if (!sources.includes('STASHDB')) sources.push('STASHDB');
  sources.push('STASH');
  return sources;
}

function capabilitiesPayload(options: PayloadOptions = {}): Record<string, unknown> {
  const catalogs = options.catalogs ?? ['STASHDB', 'FANSDB', 'TPDB'];
  const stash = options.stash ?? true;
  const primary = options.primary === undefined ? (catalogs[0] ?? null) : options.primary;
  const configured = configuredSources(catalogs, stash);
  const tpdbConfigured = configured.TPDB;

  const surfaces: Record<string, unknown> = {};
  for (const surface of SURFACES) {
    const supportedPairs: Array<{
      source: DiscoveryCapabilitySource;
      sort: DiscoveryCapabilitySort;
    }> = [];
    const choices = SURFACE_SOURCES[surface].flatMap((source) =>
      SURFACE_SORTS[surface].map((sort) => {
        const supported =
          configured[source] === true && (SUPPORTED_SORTS[surface][source] ?? []).includes(sort);
        if (supported) supportedPairs.push({ source, sort });
        return {
          source,
          sort,
          supported,
          reason: supported
            ? null
            : !configured[source]
              ? `${SOURCE_LABELS[source]} is not configured.`
              : source === 'ALL' && sort === 'TRENDING'
                ? 'Trending ranks are per source. Choose one catalog source for ranked Trending.'
                : `${SOURCE_LABELS[source]} does not support ${sort} on ${surface}.`,
          fallback: null as {
            source: DiscoveryCapabilitySource;
            sort: DiscoveryCapabilitySort;
          } | null,
          filters:
            surface === 'SCENES' ? sceneFilters(source, sort, tpdbConfigured) : genericFilters(),
        };
      }),
    );

    for (const choice of choices) {
      if (choice.supported || !configured[choice.source]) continue;
      const rankedPairs = supportedPairs.filter((pair) => pair.sort === 'TRENDING');
      const preferred =
        choice.source === 'ALL' && choice.sort === 'TRENDING'
          ? (rankedPairs.find((pair) => pair.source === primary) ?? rankedPairs[0])
          : undefined;
      choice.fallback =
        preferred ??
        supportedPairs.find(
          (pair) =>
            pair.sort === defaultFallbackSort(surface, choice.source) &&
            pair.source === choice.source,
        ) ??
        supportedPairs[0] ??
        null;
    }

    const fallbackSources = surfaceFallbackSources(surface, catalogs, primary);
    const fallbackSorts = surfaceFallbackSorts(surface);
    let surfaceFallback = supportedPairs[0] ?? {
      source: fallbackSources[0],
      sort: fallbackSorts[0],
    };
    for (const source of fallbackSources) {
      for (const sort of fallbackSorts) {
        const supported = supportedPairs.some(
          (pair) => pair.source === source && pair.sort === sort,
        );
        if (supported) {
          surfaceFallback = { source, sort };
          break;
        }
      }
      if (
        supportedPairs.some(
          (pair) => pair.source === surfaceFallback.source && pair.sort === surfaceFallback.sort,
        )
      ) {
        break;
      }
    }

    surfaces[surface] = { fallback: surfaceFallback, choices };
  }

  return {
    primarySource: primary,
    sources: (['ALL', 'STASHDB', 'FANSDB', 'TPDB', 'STASH'] as const).map((source) => ({
      source,
      label: SOURCE_LABELS[source],
      configured: configured[source],
    })),
    surfaces,
  };
}

function readyCapabilities(options: PayloadOptions = {}): DiscoveryCapabilities {
  const result = parseDiscoveryCapabilities(capabilitiesPayload(options));
  if (!result.ok) {
    throw new Error(`invalid fixture: ${result.reason}`);
  }
  return result.capabilities;
}

function buildScene(overrides: Partial<SceneExplorerItem> = {}): SceneExplorerItem {
  return {
    id: 'scene-1',
    title: 'Scene Title',
    description: null,
    imageUrl: null,
    cardImageUrl: null,
    studioId: 'studio-1',
    studio: 'Studio Name',
    studioImageUrl: null,
    releaseDate: '2026-03-01',
    duration: 640,
    type: 'SCENE',
    source: 'STASHDB',
    status: { state: 'NOT_REQUESTED' },
    requestable: true,
    ...overrides,
  };
}

function buildFeedResponse(
  items: SceneExplorerItem[] = [buildScene()],
  overrides: Partial<ScenesFeedResponse> = {},
): ScenesFeedResponse {
  return {
    total: items.length,
    page: 1,
    perPage: 24,
    hasMore: false,
    items,
    ...overrides,
  };
}

const HEALTHY_RUNTIME_HEALTH: RuntimeHealthResponse = {
  degraded: false,
  failureThreshold: 3,
  services: {
    catalog: {
      service: 'CATALOG',
      status: 'HEALTHY',
      degraded: false,
      consecutiveFailures: 0,
      lastHealthyAt: '2026-04-02T00:00:00.000Z',
      lastFailureAt: null,
      lastErrorMessage: null,
      degradedAt: null,
    },
    stash: {
      service: 'STASH',
      status: 'HEALTHY',
      degraded: false,
      consecutiveFailures: 0,
      lastHealthyAt: '2026-04-02T00:00:00.000Z',
      lastFailureAt: null,
      lastErrorMessage: null,
      degradedAt: null,
    },
    whisparr: {
      service: 'WHISPARR',
      status: 'HEALTHY',
      degraded: false,
      consecutiveFailures: 0,
      lastHealthyAt: '2026-04-02T00:00:00.000Z',
      lastFailureAt: null,
      lastErrorMessage: null,
      degradedAt: null,
    },
  },
};

const SETUP_STATUS: SetupStatusResponse = {
  setupComplete: true,
  required: { stash: true, catalog: true, whisparr: true },
  catalogProvider: 'STASHDB',
  catalogProviders: ['STASHDB', 'FANSDB', 'TPDB'],
};

interface RenderOptions {
  query?: Record<string, string>;
  routeState?:
    | { status: 'ready'; capabilities: DiscoveryCapabilities }
    | { status: 'failed'; reason: string; message: string; retryable: boolean };
  retryCapabilities?: () => Observable<DiscoveryCapabilitiesParseResult>;
  feedResponse?: ScenesFeedResponse;
}

describe('Scenes page server-owned discovery rules', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        observe = vi.fn();
        unobserve = vi.fn();
        disconnect = vi.fn();
      },
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    TestBed.resetTestingModule();
  });

  async function renderPage(options: RenderOptions = {}) {
    const queryParamMap = convertToParamMap(options.query ?? {});
    const queryParamMap$ = new BehaviorSubject(queryParamMap);
    const routeState = options.routeState ?? {
      status: 'ready' as const,
      capabilities: readyCapabilities(),
    };
    const routeData = { [DISCOVERY_CAPABILITIES_ROUTE_DATA_KEY]: routeState };
    const discoverService = {
      getScenesFeed: vi.fn().mockReturnValue(of(options.feedResponse ?? buildFeedResponse())),
      searchSceneTags: vi.fn().mockReturnValue(of([])),
      searchPerformerStudios: vi.fn().mockReturnValue(of([])),
    };
    const runtimeHealthService = {
      ensureStarted: vi.fn(),
      status: signal(HEALTHY_RUNTIME_HEALTH).asReadonly(),
    };
    const setupStatusStore = {
      status: signal(SETUP_STATUS),
      sync: vi.fn(),
    };
    const activatedRoute = {
      queryParamMap: queryParamMap$.asObservable(),
      data: of(routeData),
      snapshot: { queryParamMap, data: routeData },
    };

    await TestBed.configureTestingModule({
      imports: [ScenesPageComponent],
      providers: [
        provideRouter([]),
        { provide: DiscoverService, useValue: discoverService },
        {
          provide: AppNotificationsService,
          useValue: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
        },
        { provide: ActivatedRoute, useValue: activatedRoute },
        { provide: RuntimeHealthService, useValue: runtimeHealthService },
        { provide: SetupStatusStore, useValue: setupStatusStore },
        ...(options.retryCapabilities
          ? [
              {
                provide: DiscoveryCapabilitiesService,
                useValue: { getCapabilities: options.retryCapabilities },
              },
            ]
          : []),
      ],
    }).compileComponents();

    const navigateSpy = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);

    const fixture = TestBed.createComponent(ScenesPageComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    return {
      fixture,
      component: fixture.componentInstance as any,
      discoverService,
      navigateSpy,
      queryParamMap$,
    };
  }

  function sortValues(component: any): string[] {
    return component.sortOptions().map((option: { value: string }) => option.value);
  }

  function sourceValues(component: any): string[] {
    return component.sourceOptions().map((option: { value: string }) => option.value);
  }

  it('drives a combined ALL scope from the server: DATE/TITLE only, no global ordering', async () => {
    const { fixture, component, discoverService } = await renderPage();

    expect(component.selectedSource()).toBe('ALL');
    expect(component.selectedSort()).toBe('DATE');
    expect(sortValues(component)).toEqual(['DATE', 'TITLE']);
    expect(sortValues(component)).not.toContain('POPULARITY');
    expect(sortValues(component)).not.toContain('TRENDING');
    // One Sort entry carries the eligible ranked choices instead of a second row.
    expect(component.sortControlOptions().map((option: { value: string }) => option.value)).toEqual(
      ['DATE', 'TITLE', 'TRENDING_CHOOSER'],
    );
    expect(
      component.eligibleTrendingChoices().map((choice: { source: string }) => choice.source),
    ).toEqual(['STASHDB', 'FANSDB', 'TPDB']);
    expect(component.trendingDefaultSource()).toBe('STASHDB');
    expect(sourceValues(component)).toEqual(['ALL', 'STASHDB', 'FANSDB', 'TPDB', 'STASH']);
    expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(1);
    expect(discoverService.getScenesFeed).toHaveBeenLastCalledWith(
      1,
      24,
      'DATE',
      'DESC',
      [],
      'OR',
      undefined,
      [],
      [],
      'OR',
      'ALL',
    );

    component.onSortChanged('TITLE');
    fixture.detectChanges();
    expect(discoverService.getScenesFeed).toHaveBeenLastCalledWith(
      1,
      24,
      'TITLE',
      'DESC',
      [],
      'OR',
      undefined,
      [],
      [],
      'OR',
      'ALL',
    );

    // A source-specific sort is offered only after choosing that source.
    component.onSourceChanged('STASHDB');
    fixture.detectChanges();
    expect(sortValues(component)).toEqual([
      'TRENDING',
      'POPULARITY',
      'DATE',
      'TITLE',
      'CREATED_AT',
      'UPDATED_AT',
    ]);
    expect(discoverService.getScenesFeed).toHaveBeenLastCalledWith(
      1,
      24,
      'TITLE',
      'DESC',
      [],
      'OR',
      undefined,
      [],
      [],
      'OR',
      'STASHDB',
    );
  });

  it('dismisses the pending Trending choice on sort, source, reset and history changes', async () => {
    const { component, queryParamMap$ } = await renderPage({
      query: { source: 'ALL', sort: 'DATE' },
    });
    const open = () => {
      component.onSortChanged('TRENDING_CHOOSER');
      expect(component.trendingChooserOpen()).toBe(true);
    };
    open();
    component.onSortChanged('TITLE');
    expect(component.trendingChooserOpen()).toBe(false);
    open();
    component.onSourceChanged('STASHDB');
    component.onSourceChanged('ALL');
    expect(component.trendingChooserOpen()).toBe(false);
    open();
    component.resetFilters();
    expect(component.trendingChooserOpen()).toBe(false);
    component.onSourceChanged('ALL');
    open();
    queryParamMap$.next(convertToParamMap({ source: 'STASHDB', sort: 'DATE' }));
    expect(component.trendingChooserOpen()).toBe(false);
  });

  it('offers ranked Trending as one Sort command that chooses a source without a request or navigation', async () => {
    const { fixture, component, discoverService, navigateSpy } = await renderPage({
      query: { source: 'ALL', sort: 'DATE', tags: 'tpdb:tag-1', tagNames: 'Tag One' },
    });
    discoverService.getScenesFeed.mockClear();
    navigateSpy.mockClear();

    expect(component.trendingChoices().map((choice: { source: string }) => choice.source)).toEqual([
      'STASHDB',
      'FANSDB',
      'TPDB',
    ]);
    // The held TPDB tag makes only ThePornDB eligible; confirming keeps it.
    expect(
      component.eligibleTrendingChoices().map((choice: { source: string }) => choice.source),
    ).toEqual(['TPDB']);
    expect(component.trendingDefaultSource()).toBe('TPDB');
    expect(component.sortControlOptions()).toEqual([
      { value: 'DATE', label: 'Release Date' },
      { value: 'TITLE', label: 'Title' },
      { value: 'TRENDING_CHOOSER', label: 'Trending…' },
    ]);
    // All Sources never exposes a direct blended rank in the Sort control.
    expect(
      component
        .sortControlOptions()
        .some((option: { value: string }) => option.value === 'TRENDING'),
    ).toBe(false);
    // The former permanent row is gone; one Sort entry replaces it.
    expect(fixture.nativeElement.querySelector('.trending-row')).toBeNull();
    expect(fixture.nativeElement.querySelectorAll('.trending-link')).toHaveLength(0);
    expect(
      fixture.nativeElement.querySelector('[data-testid="scenes-trending-chooser"]'),
    ).toBeNull();

    component.onSortChanged('TRENDING_CHOOSER');
    fixture.detectChanges();

    const chooser = fixture.nativeElement.querySelector(
      '[data-testid="scenes-trending-chooser"]',
    ) as HTMLElement | null;
    expect(chooser).not.toBeNull();
    const choices = Array.from(
      chooser!.querySelectorAll<HTMLButtonElement>('[data-trending-choice]'),
    );
    expect(choices.map((choice) => choice.dataset['trendingChoice'])).toEqual(['TPDB']);
    expect(choices.some((choice) => choice.textContent?.includes('All Sources'))).toBe(false);
    expect(chooser?.textContent).toContain('Default');
    // Opening the command changes neither the value, the URL nor the feed.
    expect(component.selectedSort()).toBe('DATE');
    expect(discoverService.getScenesFeed).not.toHaveBeenCalled();
    expect(navigateSpy).not.toHaveBeenCalled();

    choices[0].focus();
    choices[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    fixture.detectChanges();

    expect(
      fixture.nativeElement.querySelector('[data-testid="scenes-trending-chooser"]'),
    ).toBeNull();
    expect(component.selectedSort()).toBe('DATE');
    expect(component.selectedSource()).toBe('ALL');
    expect(document.activeElement).toBe(fixture.nativeElement.querySelector('#scenes-sort'));
    expect(discoverService.getScenesFeed).not.toHaveBeenCalled();
    expect(navigateSpy).not.toHaveBeenCalled();

    component.onSortChanged('TRENDING_CHOOSER');
    fixture.detectChanges();
    (
      fixture.nativeElement.querySelector('[data-trending-choice="TPDB"]') as HTMLButtonElement
    ).click();
    fixture.detectChanges();

    // Confirm: one scoped navigation and one first-page request, filters kept.
    expect(component.selectedSource()).toBe('TPDB');
    expect(component.selectedSort()).toBe('TRENDING');
    expect(component.selectedDirection()).toBe('DESC');
    expect(component.selectedTagIds()).toEqual(['tpdb:tag-1']);
    expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(1);
    expect(discoverService.getScenesFeed).toHaveBeenLastCalledWith(
      1,
      24,
      'TRENDING',
      'DESC',
      ['tpdb:tag-1'],
      'OR',
      undefined,
      [],
      [],
      'OR',
      'TPDB',
    );
    expect(navigateSpy).toHaveBeenCalledTimes(1);
    expect(navigateSpy.mock.lastCall?.[1]?.queryParams).toMatchObject({
      source: 'TPDB',
      sort: 'TRENDING',
      tags: 'tpdb:tag-1',
      dir: null,
    });
  });

  it('omits the Trending command without an eligible source and keeps direct Trending on one source', async () => {
    const { fixture, component, discoverService } = await renderPage({
      query: { source: 'ALL', sort: 'DATE' },
      routeState: {
        status: 'ready',
        capabilities: readyCapabilities({ catalogs: [], stash: true, primary: null }),
      },
    });

    expect(component.trendingChoices()).toEqual([]);
    expect(component.trendingChooserAvailable()).toBe(false);
    expect(component.sortControlOptions()).toEqual([]);
    component.onSortChanged('TRENDING_CHOOSER');
    fixture.detectChanges();
    expect(
      fixture.nativeElement.querySelector('[data-testid="scenes-trending-chooser"]'),
    ).toBeNull();
    expect(discoverService.getScenesFeed).not.toHaveBeenCalled();

    TestBed.resetTestingModule();

    const direct = await renderPage({ query: { source: 'TPDB', sort: 'DATE' } });
    expect(
      direct.component.sortControlOptions().map((option: { value: string }) => option.value),
    ).toContain('TRENDING');
    expect(
      direct.component.sortControlOptions().map((option: { value: string }) => option.value),
    ).not.toContain('TRENDING_CHOOSER');
    direct.discoverService.getScenesFeed.mockClear();
    direct.component.onSortChanged('TRENDING');
    direct.fixture.detectChanges();
    expect(direct.discoverService.getScenesFeed).toHaveBeenCalledTimes(1);
    expect(direct.discoverService.getScenesFeed.mock.lastCall?.slice(0, 4)).toEqual([
      1,
      24,
      'TRENDING',
      'DESC',
    ]);
  });

  it('names an unsupported combined Trending deep link and offers one server fallback', async () => {
    const { fixture, component, discoverService } = await renderPage({
      query: { source: 'ALL', sort: 'TRENDING' },
    });

    const blocked = fixture.nativeElement.querySelector(
      '[data-testid="scenes-unsupported-state"]',
    ) as HTMLElement | null;
    expect(blocked).not.toBeNull();
    expect(blocked?.textContent).toContain('Trending ranks are per source');
    expect(blocked?.textContent).toContain('Nothing was broadened automatically');

    const fallbacks = blocked?.querySelectorAll('[data-testid="scenes-scope-fallback"]') ?? [];
    expect(fallbacks).toHaveLength(1);
    const fallback = fallbacks[0] as HTMLAnchorElement;
    expect(fallback.textContent).toContain('StashDB');
    expect(fallback.textContent).toContain('Trending');
    expect(fallback.getAttribute('href')).toContain('source=STASHDB');
    expect(fallback.getAttribute('href')).toContain('sort=TRENDING');
    expect(discoverService.getScenesFeed).not.toHaveBeenCalled();
    expect(component.blockedScopeReason()).toContain('Trending ranks are per source');
  });

  it('keeps a merged ranked shortcut highest-first with its filters and one request while stripping dir', async () => {
    const { fixture, component, discoverService, navigateSpy } = await renderPage({
      query: {
        source: 'TPDB',
        sort: 'TRENDING',
        dir: 'ASC',
        tags: 'tpdb:tag-1',
        tagNames: 'Tag One',
      },
    });

    expect(component.selectedSort()).toBe('TRENDING');
    expect(component.selectedDirection()).toBe('DESC');
    expect(fixture.nativeElement.querySelector('[data-testid="scenes-sort-direction"]')).toBeNull();
    expect(fixture.nativeElement.querySelector('[data-testid="scene-pill-direction"]')).toBeNull();
    expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(1);
    expect(discoverService.getScenesFeed).toHaveBeenCalledWith(
      1,
      24,
      'TRENDING',
      'DESC',
      ['tpdb:tag-1'],
      'OR',
      undefined,
      [],
      [],
      'OR',
      'TPDB',
    );
    expect(navigateSpy).toHaveBeenCalledTimes(1);
    expect(navigateSpy).toHaveBeenCalledWith([], {
      relativeTo: expect.anything(),
      queryParams: expect.objectContaining({
        sort: 'TRENDING',
        source: 'TPDB',
        tags: 'tpdb:tag-1',
        dir: null,
      }),
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  });

  it('switches an earlier Title ASC scope to ranked Trending highest-first in one request', async () => {
    const { fixture, component, discoverService, navigateSpy } = await renderPage({
      query: { source: 'TPDB', sort: 'TITLE', dir: 'ASC' },
    });
    expect(component.selectedDirection()).toBe('ASC');
    discoverService.getScenesFeed.mockClear();
    navigateSpy.mockClear();

    component.onSortChanged('TRENDING');
    fixture.detectChanges();

    expect(component.selectedSort()).toBe('TRENDING');
    expect(component.selectedDirection()).toBe('DESC');
    expect(fixture.nativeElement.querySelector('[data-testid="scenes-sort-direction"]')).toBeNull();
    expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(1);
    expect(discoverService.getScenesFeed).toHaveBeenCalledWith(
      1,
      24,
      'TRENDING',
      'DESC',
      [],
      'OR',
      undefined,
      [],
      [],
      'OR',
      'TPDB',
    );
    expect(navigateSpy).toHaveBeenCalledTimes(1);
    expect(navigateSpy.mock.lastCall?.[1]?.queryParams).toMatchObject({
      sort: 'TRENDING',
      source: 'TPDB',
      dir: null,
    });
  });

  it('removing the sort override from Title ASC restores ranked Trending highest-first', async () => {
    const { fixture, component, discoverService } = await renderPage({
      query: { source: 'TPDB', sort: 'TITLE', dir: 'ASC' },
    });
    expect(component.filterPills().map((pill: { id: string }) => pill.id)).toContain('sort');
    discoverService.getScenesFeed.mockClear();

    component.removeFilterPill('sort', fixture.nativeElement);
    fixture.detectChanges();

    expect(component.selectedSort()).toBe('TRENDING');
    expect(component.selectedDirection()).toBe('DESC');
    expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(1);
    expect(discoverService.getScenesFeed).toHaveBeenCalledWith(
      1,
      24,
      'TRENDING',
      'DESC',
      [],
      'OR',
      undefined,
      [],
      [],
      'OR',
      'TPDB',
    );
  });

  it('never requests combined ALL Trending for a legacy dir=ASC deep link', async () => {
    const { fixture, component, discoverService } = await renderPage({
      query: { source: 'ALL', sort: 'TRENDING', dir: 'ASC' },
    });

    expect(discoverService.getScenesFeed).not.toHaveBeenCalled();
    expect(component.selectedDirection()).toBe('DESC');
    expect(component.blockedScopeReason()).toContain('Trending ranks are per source');
    expect(fixture.nativeElement.querySelector('[data-testid="scenes-sort-direction"]')).toBeNull();
    const fallback = fixture.nativeElement.querySelector(
      '[data-testid="scenes-scope-fallback"]',
    ) as HTMLAnchorElement | null;
    expect(fallback?.getAttribute('href')).toContain('source=STASHDB');
    expect(fallback?.getAttribute('href')).toContain('sort=TRENDING');
    expect(fallback?.getAttribute('href')).not.toContain('dir=');
  });

  it('reports an unconfigured source instead of widening it to All Sources', async () => {
    const { fixture, component, discoverService } = await renderPage({
      query: { source: 'STASH', sort: 'DATE' },
      routeState: {
        status: 'ready',
        capabilities: readyCapabilities({ catalogs: ['TPDB'], stash: false, primary: 'TPDB' }),
      },
    });

    const blocked = fixture.nativeElement.querySelector(
      '[data-testid="scenes-unsupported-state"]',
    ) as HTMLElement | null;
    expect(blocked?.textContent).toContain('Stash is not configured');
    const fallback = blocked?.querySelector(
      '[data-testid="scenes-scope-fallback"]',
    ) as HTMLAnchorElement | null;
    expect(fallback).not.toBeNull();
    expect(fallback?.textContent).toContain('All Sources');
    expect(fallback?.textContent).toContain('Release Date');
    expect(discoverService.getScenesFeed).not.toHaveBeenCalled();
    expect(component.selectedSource()).toBe('STASH');
  });

  it('keeps over-limit ThePornDB filters visible and fetches only after explicit removal', async () => {
    const { fixture, component, discoverService, queryParamMap$ } = await renderPage({
      query: {
        source: 'TPDB',
        sort: 'DATE',
        performers: 'p-1,p-2,p-3,p-4,p-5,p-6',
        performerNames: JSON.stringify(['One', 'Two', 'Three', 'Four', 'Five', 'Six']),
        studios: 'network:studio-1,studio-2',
        studioNames: 'Network,Child',
        tags: 'tag-1,tag-2',
        tagNames: 'First,Second',
      },
      routeState: {
        status: 'ready',
        capabilities: readyCapabilities({ catalogs: ['TPDB'], stash: false, primary: 'TPDB' }),
      },
    });

    expect(component.selectedPerformers().map((performer: { id: string }) => performer.id)).toEqual(
      ['p-1', 'p-2', 'p-3', 'p-4', 'p-5', 'p-6'],
    );
    expect(component.selectedStudioIds()).toEqual(['network:studio-1', 'studio-2']);
    expect(component.selectedTagIds()).toEqual(['tag-1', 'tag-2']);
    expect(discoverService.getScenesFeed).not.toHaveBeenCalled();
    expect(component.blockedScopeReason()).toContain(
      'supports up to 4 performers. 6 are selected.',
    );
    const fallback = fixture.nativeElement.querySelector(
      '[data-testid="scenes-scope-fallback"]',
    ) as HTMLAnchorElement;
    expect(fallback.textContent).toContain('Clear filters and open');
    expect(fallback.getAttribute('href')).toBe('/scenes?source=TPDB&sort=DATE');

    for (const id of ['performer:p-6', 'performer:p-5', 'tag:tag-2']) {
      (
        fixture.nativeElement.querySelector(`[data-testid="scene-pill-${id}"]`) as HTMLButtonElement
      ).click();
      fixture.detectChanges();
      expect(discoverService.getScenesFeed).not.toHaveBeenCalled();
    }
    expect(component.blockedScopeReason()).toContain('supports up to 1 studio. 2 are selected.');
    (
      fixture.nativeElement.querySelector(
        '[data-testid="scene-pill-studio:network:studio-1"]',
      ) as HTMLButtonElement
    ).click();
    fixture.detectChanges();
    expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(1);
    expect(discoverService.getScenesFeed).toHaveBeenLastCalledWith(
      1,
      24,
      'DATE',
      'DESC',
      ['tag-1'],
      'OR',
      undefined,
      ['studio-2'],
      ['p-1', 'p-2', 'p-3', 'p-4'],
      'OR',
      'TPDB',
    );

    const limit = fixture.nativeElement.querySelector(
      '[data-testid="scenes-filter-limit"]',
    ) as HTMLElement | null;
    expect(limit?.textContent).toContain('up to 4 performers, 1 studio, 1 tag');
    expect(limit?.textContent).toContain('Network-wide studio selections are not available');
    expect(component.filterLimitNote()).toContain('ThePornDB');
    // Cap and network guidance stays with the fields it constrains, inside the disclosure.
    expect(limit?.closest('[data-testid="scenes-filters-panel"]')).not.toBeNull();

    queryParamMap$.next(
      convertToParamMap({
        source: 'TPDB',
        sort: 'DATE',
        studios: 'network:studio-1',
      }),
    );
    fixture.detectChanges();
    expect(component.blockedScopeReason()).toContain(
      'does not support whole-network studio filters',
    );
    expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(1);
  });

  it('preserves long Trending filters on a switch to ordinary discovery and on Back', async () => {
    const query = {
      source: 'TPDB',
      sort: 'TRENDING',
      performers: 'tpdb:1,tpdb:2,tpdb:3,tpdb:4,tpdb:5',
      performerMode: 'AND',
      tags: 'tpdb:one,tpdb:two',
      mode: 'AND',
      studios: 'tpdb:one,tpdb:two',
      fav: 'PERFORMER',
    };
    const { component, discoverService, queryParamMap$, navigateSpy } = await renderPage({ query });
    expect(discoverService.getScenesFeed).toHaveBeenCalledExactlyOnceWith(
      1,
      24,
      'TRENDING',
      'DESC',
      ['tpdb:one', 'tpdb:two'],
      'AND',
      'PERFORMER',
      ['tpdb:one', 'tpdb:two'],
      ['tpdb:1', 'tpdb:2', 'tpdb:3', 'tpdb:4', 'tpdb:5'],
      'AND',
      'TPDB',
    );
    component.onSortChanged('DATE');
    expect(component.blockedScopeReason()).toContain('supports up to 4 performers');
    expect(navigateSpy.mock.lastCall?.[1]).toMatchObject({
      replaceUrl: false,
      queryParams: { sort: 'DATE', performers: query.performers, tags: query.tags, fav: query.fav },
    });
    expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(1);
    queryParamMap$.next(convertToParamMap(query));
    expect(component.blockedScopeReason()).toBeNull();
    expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(2);
  });

  it('keeps the single-source notice and sends the same mixed performers only after switching to OR under ALL', async () => {
    const query = {
      source: 'TPDB',
      sort: 'TRENDING',
      performers: 'tpdb:1,fansdb:2',
      performerMode: 'AND',
    };
    const { fixture, component, discoverService, queryParamMap$, navigateSpy } = await renderPage({
      query,
    });
    expect(component.blockedScopeReason()).toContain('belongs to FansDB');
    expect(discoverService.getScenesFeed).not.toHaveBeenCalled();
    queryParamMap$.next(convertToParamMap({ ...query, source: 'ALL', sort: 'DATE' }));
    fixture.detectChanges();
    expect(
      fixture.nativeElement.querySelector('[data-testid="scenes-unsupported-state"]')
        ?.textContent ?? '',
    ).toContain(
      'AND cannot match performers across sources. Use OR or choose IDs from one source.',
    );
    expect(component.selectedPerformerMode()).toBe('AND');
    expect(
      fixture.nativeElement.querySelector('[data-testid="scene-pill-performer:tpdb:1"]')
        ?.textContent,
    ).toContain('ThePornDB');
    expect(
      fixture.nativeElement.querySelector('[data-testid="scene-pill-performer:fansdb:2"]')
        ?.textContent,
    ).toContain('FansDB');
    expect(discoverService.getScenesFeed).not.toHaveBeenCalled();

    component.onPerformerModeChanged('OR');
    expect(component.blockedScopeReason()).toBeNull();
    expect(navigateSpy.mock.lastCall?.[1]?.queryParams).toMatchObject({
      performers: query.performers,
      performerMode: null,
    });
    queryParamMap$.next(
      convertToParamMap({ ...query, source: 'ALL', sort: 'DATE', performerMode: 'OR' }),
    );
    expect(discoverService.getScenesFeed).toHaveBeenCalledExactlyOnceWith(
      1,
      24,
      'DATE',
      'DESC',
      [],
      'OR',
      undefined,
      [],
      ['tpdb:1', 'fansdb:2'],
      'OR',
      'ALL',
    );
  });

  it('treats a bare tag ID as primary and resumes with the exact IDs when tags switch to OR', async () => {
    const query = { source: 'ALL', sort: 'DATE', tags: 'one,FANSDB:two', mode: 'AND' };
    const { fixture, component, discoverService, navigateSpy, queryParamMap$ } = await renderPage({
      query,
      routeState: {
        status: 'ready',
        capabilities: readyCapabilities({ catalogs: ['STASHDB', 'FANSDB'], primary: 'STASHDB' }),
      },
    });
    expect(
      fixture.nativeElement.querySelector('[data-testid="scenes-unsupported-state"]')
        ?.textContent ?? '',
    ).toContain('AND cannot match tags across sources. Use OR or choose IDs from one source.');
    expect(component.selectedTagMode()).toBe('AND');
    expect(
      fixture.nativeElement.querySelector('[data-testid="scene-pill-tag:one"]')?.textContent,
    ).toContain('StashDB');
    expect(
      fixture.nativeElement.querySelector('[data-testid="scene-pill-tag:FANSDB:two"]')?.textContent,
    ).toContain('FansDB');
    expect(discoverService.getScenesFeed).not.toHaveBeenCalled();

    component.onTagMatchModeChanged('OR');
    expect(component.blockedScopeReason()).toBeNull();
    expect(navigateSpy.mock.lastCall?.[1]?.queryParams).toMatchObject({
      tags: query.tags,
      mode: null,
    });
    queryParamMap$.next(convertToParamMap({ ...query, mode: 'OR' }));
    expect(discoverService.getScenesFeed).toHaveBeenCalledExactlyOnceWith(
      1,
      24,
      'DATE',
      'DESC',
      ['one', 'FANSDB:two'],
      'OR',
      undefined,
      [],
      [],
      'OR',
      'ALL',
    );
  });

  it('allows ready ALL AND when bare and qualified IDs belong to the same primary source', async () => {
    const { component, discoverService } = await renderPage({
      query: { source: 'ALL', sort: 'DATE', performers: 'one,STASHDB:two', performerMode: 'AND' },
    });
    expect(component.blockedScopeReason()).toBeNull();
    expect(discoverService.getScenesFeed).toHaveBeenCalledExactlyOnceWith(
      1,
      24,
      'DATE',
      'DESC',
      [],
      'OR',
      undefined,
      [],
      ['one', 'STASHDB:two'],
      'AND',
      'ALL',
    );
  });

  it('reloads a partial feed without a cursor from page 1 using the same filters once per activation', async () => {
    const partial = buildFeedResponse([], {
      coverage: [{ source: 'TPDB', state: 'FAILED', reason: 'TIMEOUT' }],
    });
    const { fixture, discoverService, navigateSpy } = await renderPage({
      query: { source: 'ALL', sort: 'TITLE', dir: 'ASC', tags: 'tag-1', performers: 'p-1' },
      feedResponse: partial,
    });
    const getReload = (): HTMLButtonElement =>
      fixture.nativeElement.querySelector('[data-testid="scenes-partial-state"] button.primary');
    expect(getReload().textContent?.trim()).toBe('Reload feed');
    expect(getReload().disabled).toBe(false);
    expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(1);
    navigateSpy.mockClear();

    const pendingReload = new Subject<ScenesFeedResponse>();
    discoverService.getScenesFeed.mockReturnValueOnce(pendingReload);
    const reload = getReload();
    reload.focus();
    expect(document.activeElement).toBe(reload);
    reload.click();
    reload.click();
    expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(2);
    expect(discoverService.getScenesFeed).toHaveBeenNthCalledWith(
      2,
      1,
      24,
      'TITLE',
      'ASC',
      ['tag-1'],
      'OR',
      undefined,
      [],
      ['p-1'],
      'OR',
      'ALL',
    );
    pendingReload.next(partial);
    pendingReload.complete();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(2);
    expect(getReload().textContent?.trim()).toBe('Reload feed');
    expect(navigateSpy).not.toHaveBeenCalled();

    discoverService.getScenesFeed.mockReturnValueOnce(of(buildFeedResponse()));
    getReload().click();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(3);
    expect(discoverService.getScenesFeed.mock.calls[2]).toEqual(
      discoverService.getScenesFeed.mock.calls[1],
    );
    expect(getReload()).toBeNull();
    expect(fixture.nativeElement.textContent).toContain(buildScene().title);
    expect(navigateSpy).not.toHaveBeenCalled();
  });

  it('renders labelled removable filter pills that keep the URL and feed in step', async () => {
    const { fixture, component, discoverService, navigateSpy } = await renderPage({
      query: {
        source: 'STASHDB',
        tags: 'tag-1,tag-2',
        tagNames: 'One,Two',
        studios: 'studio-1',
        studioNames: 'Studio One',
        fav: 'ALL',
        performers: 'p-1',
        performerNames: JSON.stringify(['Performer One']),
      },
    });

    const pills = fixture.nativeElement.querySelector(
      '[data-testid="scenes-filter-pills"]',
    ) as HTMLElement | null;
    expect(pills).not.toBeNull();
    expect(pills?.querySelectorAll('button.filter-pill')).toHaveLength(6);
    for (const button of Array.from(pills?.querySelectorAll('button') ?? [])) {
      expect((button as HTMLButtonElement).getAttribute('aria-label')).toMatch(/^Remove /);
    }
    expect(pills?.textContent).toContain('Performer One');
    expect(pills?.textContent).toContain('Studio One');

    const removeTag = pills?.querySelector(
      '[data-testid="scene-pill-tag:tag-1"]',
    ) as HTMLButtonElement;
    expect(removeTag.getAttribute('aria-label')).toContain('StashDB');
    removeTag.focus();
    removeTag.click();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(component.selectedTagIds()).toEqual(['tag-2']);
    expect(discoverService.getScenesFeed).toHaveBeenLastCalledWith(
      1,
      24,
      'TRENDING',
      'DESC',
      ['tag-2'],
      'OR',
      'ALL',
      ['studio-1'],
      ['p-1'],
      'OR',
      'STASHDB',
    );
    expect(navigateSpy.mock.lastCall?.[1]?.queryParams).toMatchObject({
      tags: 'tag-2',
      tagNames: 'Two',
    });
    expect(fixture.nativeElement.querySelector('[data-testid="scene-pill-tag:tag-1"]')).toBeNull();
    expect(document.activeElement).toBe(
      fixture.nativeElement.querySelector('[data-testid="scene-pill-tag:tag-2"]'),
    );
  });

  it('keeps the complete name and provider on a long removable performer pill', async () => {
    const name = 'Long Performer ' + 'UnbrokenPerformerName'.repeat(5);
    const { fixture, component } = await renderPage({
      query: {
        source: 'ALL',
        performers: 'tpdb:long,fansdb:other',
        performerNames: JSON.stringify([name, 'Other Performer']),
        performerMode: 'AND',
      },
    });
    const pill: HTMLButtonElement = fixture.nativeElement.querySelector(
      '[data-testid="scene-pill-performer:tpdb:long"]',
    );
    expect(pill.getAttribute('aria-label')).toBe(`Remove Performer: ${name} · ThePornDB`);
    expect(pill.querySelector('.filter-pill-value')?.textContent).toBe(`${name} · ThePornDB`);
    expect(pill.querySelector('.filter-pill-close')?.textContent).toBe('×');
    pill.focus();
    expect(document.activeElement).toBe(pill);
    pill.click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(component.selectedPerformers()).toEqual([
      { id: 'fansdb:other', name: 'Other Performer' },
    ]);
  });

  it.each(['http', 'timeout'] as const)(
    'keeps legacy controls after %s and recovers with one Retry',
    async (reason) => {
      const retryCapabilities = vi.fn(() =>
        of({ ok: true, capabilities: readyCapabilities() } as DiscoveryCapabilitiesParseResult),
      );
      const { fixture, component, discoverService } = await renderPage({
        routeState: discoveryCapabilitiesFailure(reason),
        retryCapabilities,
      });

      expect(
        fixture.nativeElement.querySelector('[data-testid="scenes-discovery-error"]'),
      ).not.toBeNull();
      expect(fixture.nativeElement.textContent).toContain(
        discoveryCapabilitiesFailure(reason).message,
      );
      // Discovery options are down: All Sources must use the supported DATE
      // default instead of a guessed blended rank, and exactly once.
      expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(1);
      expect(discoverService.getScenesFeed).toHaveBeenLastCalledWith(
        1,
        24,
        'DATE',
        'DESC',
        [],
        'OR',
        undefined,
        [],
        [],
        'OR',
        'ALL',
      );
      expect(
        discoverService.getScenesFeed.mock.calls.filter(
          (call) => call[2] === 'TRENDING' && call[10] === 'ALL',
        ),
      ).toEqual([]);

      const retry = fixture.nativeElement.querySelector(
        '[data-testid="scenes-discovery-error"] .state-link.primary',
      ) as HTMLButtonElement | null;
      expect(retry?.textContent?.trim()).toBe('Retry discovery options');
      retry?.click();
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();

      expect(
        fixture.nativeElement.querySelector('[data-testid="scenes-discovery-error"]'),
      ).toBeNull();
      expect(retryCapabilities).toHaveBeenCalledTimes(1);
      expect(component.selectedSource()).toBe('ALL');
      expect(component.selectedSort()).toBe('DATE');
      // Exactly one reload on rules arrival; no duplicated scope request.
      expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(2);
      expect(discoverService.getScenesFeed).toHaveBeenLastCalledWith(
        1,
        24,
        'DATE',
        'DESC',
        [],
        'OR',
        undefined,
        [],
        [],
        'OR',
        'ALL',
      );
      expect(
        discoverService.getScenesFeed.mock.calls.filter(
          (call) => call[2] === 'TRENDING' && call[10] === 'ALL',
        ),
      ).toEqual([]);
    },
  );

  it('names an explicitly requested All Sources Trending scope during an outage and offers Release Date', async () => {
    const { fixture, component, discoverService, navigateSpy } = await renderPage({
      query: { source: 'ALL', sort: 'TRENDING', dir: 'ASC' },
      routeState: discoveryCapabilitiesFailure('http'),
    });

    // The failed rules window must never guess a blended rank.
    expect(discoverService.getScenesFeed).not.toHaveBeenCalled();
    expect(component.selectedSort()).toBe('TRENDING');
    expect(component.selectedDirection()).toBe('DESC');
    expect(component.blockedScopeReason()).toContain('Trending ranks are per source');
    expect(component.blockedScopeReason()).toContain('discovery options are unavailable');
    expect(fixture.nativeElement.querySelector('[data-testid="scenes-sort-direction"]')).toBeNull();

    const blocked = fixture.nativeElement.querySelector(
      '[data-testid="scenes-unsupported-state"]',
    ) as HTMLElement | null;
    expect(blocked).not.toBeNull();
    expect(blocked?.textContent).toContain('Nothing was broadened automatically');
    const fallback = blocked?.querySelector(
      '[data-testid="scenes-scope-fallback"]',
    ) as HTMLAnchorElement | null;
    expect(fallback).not.toBeNull();
    expect(fallback?.textContent).toContain('All Sources');
    expect(fallback?.textContent).toContain('Release Date');
    expect(fallback?.getAttribute('href')).toContain('source=ALL');
    expect(fallback?.getAttribute('href')).toContain('sort=DATE');
    expect(fallback?.getAttribute('href')).not.toContain('dir=');

    // The meaningless direction is removed in one replace navigation while the
    // explicit sort constraint stays visible in the URL.
    expect(navigateSpy).toHaveBeenCalledTimes(1);
    expect(navigateSpy).toHaveBeenCalledWith(
      [],
      expect.objectContaining({
        queryParams: expect.objectContaining({ sort: 'TRENDING', dir: null }),
        queryParamsHandling: 'merge',
        replaceUrl: true,
      }),
    );
  });

  it('keeps the server blocker after an outage retry for an explicitly requested All Sources Trending scope', async () => {
    const retryCapabilities = vi.fn(() =>
      of({ ok: true, capabilities: readyCapabilities() } as DiscoveryCapabilitiesParseResult),
    );
    const { fixture, component, discoverService } = await renderPage({
      query: { source: 'ALL', sort: 'TRENDING' },
      routeState: discoveryCapabilitiesFailure('timeout'),
      retryCapabilities,
    });

    expect(discoverService.getScenesFeed).not.toHaveBeenCalled();

    const retry = fixture.nativeElement.querySelector(
      '[data-testid="scenes-discovery-error"] .state-link.primary',
    ) as HTMLButtonElement | null;
    retry?.click();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(retryCapabilities).toHaveBeenCalledTimes(1);
    expect(discoverService.getScenesFeed).not.toHaveBeenCalled();
    expect(component.selectedSort()).toBe('TRENDING');
    expect(component.blockedScopeReason()).toContain('Trending ranks are per source');
    const fallback = fixture.nativeElement.querySelector(
      '[data-testid="scenes-scope-fallback"]',
    ) as HTMLAnchorElement | null;
    expect(fallback?.getAttribute('href')).toContain('source=STASHDB');
    expect(fallback?.getAttribute('href')).toContain('sort=TRENDING');
  });

  it('switches a legacy ranked source to All Sources with Release Date instead of a blended rank', async () => {
    const { component, discoverService } = await renderPage({
      query: { source: 'TPDB', sort: 'TRENDING' },
      routeState: discoveryCapabilitiesFailure('http'),
    });
    expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(1);
    expect(discoverService.getScenesFeed.mock.lastCall?.slice(0, 4)).toEqual([
      1,
      24,
      'TRENDING',
      'DESC',
    ]);

    component.onSourceChanged('ALL');

    expect(component.selectedSource()).toBe('ALL');
    expect(component.selectedSort()).toBe('DATE');
    expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(2);
    expect(discoverService.getScenesFeed.mock.lastCall?.slice(0, 4)).toEqual([
      1,
      24,
      'DATE',
      'DESC',
    ]);
    expect(discoverService.getScenesFeed.mock.lastCall?.[10]).toBe('ALL');
    expect(
      discoverService.getScenesFeed.mock.calls.filter(
        (call) => call[2] === 'TRENDING' && call[10] === 'ALL',
      ),
    ).toEqual([]);
  });

  it('blocks selecting Trending for All Sources during an outage and recovers to Release Date', async () => {
    const { fixture, component, discoverService } = await renderPage({
      query: { source: 'ALL', sort: 'DATE' },
      routeState: discoveryCapabilitiesFailure('http'),
    });
    expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(1);
    expect(discoverService.getScenesFeed.mock.lastCall?.slice(0, 3)).toEqual([1, 24, 'DATE']);

    component.onSortChanged('TRENDING');
    fixture.detectChanges();

    expect(component.selectedSort()).toBe('TRENDING');
    expect(component.selectedDirection()).toBe('DESC');
    expect(component.blockedScopeReason()).toContain('Trending ranks are per source');
    expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(1);

    component.onSortChanged('DATE');
    fixture.detectChanges();

    expect(component.blockedScopeReason()).toBeNull();
    expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(2);
    expect(discoverService.getScenesFeed.mock.lastCall?.slice(0, 3)).toEqual([1, 24, 'DATE']);
  });

  it('resets a blocked legacy All Sources Trending scope to Release Date with one request', async () => {
    const { component, discoverService } = await renderPage({
      query: { source: 'ALL', sort: 'TRENDING' },
      routeState: discoveryCapabilitiesFailure('http'),
    });
    expect(discoverService.getScenesFeed).not.toHaveBeenCalled();

    component.resetFilters();

    expect(component.selectedSort()).toBe('DATE');
    expect(component.selectedDirection()).toBe('DESC');
    expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(1);
    expect(discoverService.getScenesFeed.mock.lastCall?.slice(0, 4)).toEqual([
      1,
      24,
      'DATE',
      'DESC',
    ]);
  });

  it('continues the legacy controls on a 404 without offering a retry', async () => {
    const { fixture } = await renderPage({
      routeState: discoveryCapabilitiesFailure('not-found'),
    });

    const notice = fixture.nativeElement.querySelector(
      '[data-testid="scenes-discovery-notice"]',
    ) as HTMLElement | null;
    expect(notice?.textContent).toContain('not available on this server');
    expect(
      fixture.nativeElement.querySelector('[data-testid="scenes-discovery-error"]'),
    ).toBeNull();
    expect(fixture.nativeElement.querySelectorAll('.trending-link')).toHaveLength(0);
  });

  it('labels an unknown total and a capped range honestly on a ready scope', async () => {
    const { fixture } = await renderPage({
      feedResponse: buildFeedResponse([buildScene()], {
        total: 0,
        totalKind: 'UNKNOWN',
        limited: true,
        coverage: [{ source: 'TPDB', state: 'EXCLUDED', reason: 'LIMIT' }],
      }),
    });

    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('Showing 1 scene · total unknown');
    expect(text).not.toContain('Total scenes: 0');
    expect(
      fixture.nativeElement.querySelector('[data-testid="scenes-coverage-status"]')?.textContent,
    ).toContain('capped per source');
  });

  it('folds secondary filters into a counted disclosure while Favorites stays visible', async () => {
    const { fixture } = await renderPage({
      query: {
        source: 'STASHDB',
        tags: 'tag-1,tag-2',
        tagNames: 'One,Two',
        studios: 'studio-1',
        studioNames: 'Studio One',
        fav: 'ALL',
        performers: 'p-1',
        performerNames: JSON.stringify(['Performer One']),
      },
    });

    const toggle = fixture.nativeElement.querySelector(
      '[data-testid="scenes-filters-toggle"]',
    ) as HTMLButtonElement;
    const panel = fixture.nativeElement.querySelector(
      '[data-testid="scenes-filters-panel"]',
    ) as HTMLElement;
    const pills = fixture.nativeElement.querySelector(
      '[data-testid="scenes-filter-pills"]',
    ) as HTMLElement | null;
    const favorites = fixture.nativeElement.querySelector(
      '#scenes-favorites',
    ) as HTMLElement | null;

    // Two tags count once alongside the studio and performer categories.
    expect(toggle.textContent).toContain('Filters (3)');
    // Catalog Favorites is a visible control, not a folded category.
    expect(favorites).not.toBeNull();
    expect(panel.contains(favorites)).toBe(false);
    expect(toggle.getAttribute('aria-controls')).toBe('scenes-filters-panel');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(panel.hidden).toBe(true);
    // Chips stay visible with real labels while the secondary controls are folded.
    expect(pills).not.toBeNull();
    expect(pills?.textContent).toContain('Performer One');
    expect(pills?.textContent).toContain('Studio One');
    expect(pills?.textContent).toContain('StashDB');
    expect(pills?.textContent).toContain('All Favorites');

    toggle.click();
    fixture.detectChanges();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(panel.hidden).toBe(false);

    // Refinements and the full view reset are distinct actions in the disclosure.
    const clear = panel.querySelector('.clear-refinements-button') as HTMLButtonElement;
    const reset = panel.querySelector('.reset-filters-button') as HTMLButtonElement;
    expect(clear.textContent).toContain('Clear refinements');
    expect(clear.disabled).toBe(false);
    expect(reset.textContent).toContain('Reset view');
    expect(reset.disabled).toBe(false);

    // Scope prose is disclosed with the secondary controls instead of crowding the feed.
    const guidance = panel.querySelector('.controls-note');
    expect(guidance).not.toBeNull();
    expect(guidance?.textContent?.trim().length).toBeGreaterThan(0);

    reset.focus();
    reset.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    fixture.detectChanges();

    expect(panel.hidden).toBe(true);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(toggle);
  });

  it('clears refinements without losing the source and order, then Reset view restores the defaults', async () => {
    const { fixture, component, discoverService, navigateSpy } = await renderPage({
      query: {
        source: 'STASHDB',
        sort: 'TITLE',
        dir: 'ASC',
        fav: 'ALL',
        mode: 'AND',
        tags: 'tag-1',
        tagNames: 'One',
        studios: 'studio-1',
        studioNames: 'Studio One',
        performers: 'p-1',
        performerNames: JSON.stringify(['Performer One']),
        performerMode: 'AND',
      },
    });
    discoverService.getScenesFeed.mockClear();
    navigateSpy.mockClear();

    const toggle = fixture.nativeElement.querySelector(
      '[data-testid="scenes-filters-toggle"]',
    ) as HTMLButtonElement;
    toggle.click();
    fixture.detectChanges();

    const clear = fixture.nativeElement.querySelector(
      '.clear-refinements-button',
    ) as HTMLButtonElement;
    expect(clear.disabled).toBe(false);
    clear.click();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(component.selectedSource()).toBe('STASHDB');
    expect(component.selectedSort()).toBe('TITLE');
    expect(component.selectedDirection()).toBe('ASC');
    expect(component.selectedFavorites()).toBe('NONE');
    expect(component.selectedPerformers()).toEqual([]);
    expect(component.selectedStudios()).toEqual([]);
    expect(component.selectedTags()).toEqual([]);
    expect(component.selectedPerformerMode()).toBe('OR');
    expect(component.selectedTagMode()).toBe('OR');
    expect(component.hasActiveRefinements()).toBe(false);
    expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(1);
    expect(discoverService.getScenesFeed).toHaveBeenLastCalledWith(
      1,
      24,
      'TITLE',
      'ASC',
      [],
      'OR',
      undefined,
      [],
      [],
      'OR',
      'STASHDB',
    );
    expect(navigateSpy).toHaveBeenCalledTimes(1);

    const reset = fixture.nativeElement.querySelector('.reset-filters-button') as HTMLButtonElement;
    expect(reset.disabled).toBe(false);
    reset.click();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(component.selectedSource()).toBe('ALL');
    expect(component.selectedSort()).toBe('DATE');
    expect(component.selectedDirection()).toBe('DESC');
    expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(2);
    expect(discoverService.getScenesFeed.mock.lastCall?.slice(0, 4)).toEqual([
      1,
      24,
      'DATE',
      'DESC',
    ]);
  });

  it('shows match-mode controls only when the scope offers more than one supported value', async () => {
    const wide = await renderPage({ query: { source: 'STASHDB', sort: 'DATE' } });
    (
      wide.fixture.nativeElement.querySelector(
        '[data-testid="scenes-filters-toggle"]',
      ) as HTMLButtonElement
    ).click();
    wide.fixture.detectChanges();
    expect(wide.fixture.nativeElement.querySelector('#scenes-performer-mode')).not.toBeNull();
    expect(wide.fixture.nativeElement.querySelector('#scenes-tag-mode')).not.toBeNull();

    TestBed.resetTestingModule();

    const capabilities = readyCapabilities();
    const choice = capabilities.surfaces.SCENES.choices.find(
      (entry) => entry.source === 'STASHDB' && entry.sort === 'DATE' && entry.supported,
    );
    expect(choice).toBeDefined();
    choice!.filters.performerModes = ['OR'];
    choice!.filters.tagModes = ['OR'];

    const narrow = await renderPage({
      query: { source: 'STASHDB', sort: 'DATE' },
      routeState: { status: 'ready', capabilities },
    });
    (
      narrow.fixture.nativeElement.querySelector(
        '[data-testid="scenes-filters-toggle"]',
      ) as HTMLButtonElement
    ).click();
    narrow.fixture.detectChanges();

    // One supported value needs no chooser; the constrained arrays stay intact.
    expect(narrow.fixture.nativeElement.querySelector('#scenes-performer-mode')).toBeNull();
    expect(narrow.fixture.nativeElement.querySelector('#scenes-tag-mode')).toBeNull();
    expect(choice!.filters.performerModes).toEqual(['OR']);
    expect(choice!.filters.tagModes).toEqual(['OR']);
  });

  it('bounds the body-appended studio and tag overlays so an extreme option cannot widen the layout', async () => {
    const { fixture } = await renderPage();

    const toggle = fixture.nativeElement.querySelector(
      '[data-testid="scenes-filters-toggle"]',
    ) as HTMLButtonElement;
    toggle.click();
    fixture.detectChanges();

    const panel = fixture.nativeElement.querySelector(
      '[data-testid="scenes-filters-panel"]',
    ) as HTMLElement;
    expect(panel.querySelector('#scenes-studios')).not.toBeNull();
    expect(panel.querySelector('#scenes-tags')).not.toBeNull();

    // PrimeNG moves these option lists to <body>, so the page must bound them
    // and wrap their labels; an unbounded list widens a 320px viewport.
    const overlays = fixture.debugElement
      .queryAll(By.directive(MultiSelect))
      .map((debugElement) => debugElement.componentInstance as MultiSelect)
      .filter(
        (overlay) => overlay.inputId === 'scenes-studios' || overlay.inputId === 'scenes-tags',
      );

    expect(overlays.map((overlay) => overlay.inputId).sort()).toEqual([
      'scenes-studios',
      'scenes-tags',
    ]);
    for (const overlay of overlays) {
      expect(overlay.panelStyle).toEqual({ width: '22rem', maxWidth: 'calc(100vw - 3rem)' });
      expect(overlay.panelStyleClass).toContain('scenes-overlay-panel');
    }
  });

  it('recovers from a no-result filter state by clearing filters without silent broadening', async () => {
    const { fixture, component, discoverService } = await renderPage({
      query: { source: 'STASHDB', sort: 'DATE', tags: 'tag-1', tagNames: 'One' },
      feedResponse: buildFeedResponse([], { total: 0, hasMore: false }),
    });

    const empty = fixture.nativeElement.querySelector(
      '[data-testid="scenes-empty-state"]',
    ) as HTMLElement | null;
    expect(empty).not.toBeNull();
    expect(empty?.textContent).toContain('No scenes match the current filters');

    const clear = Array.from(empty?.querySelectorAll('button') ?? []).find((button) =>
      button.textContent?.includes('Clear filters'),
    ) as HTMLButtonElement | undefined;
    expect(clear).toBeDefined();
    expect(discoverService.getScenesFeed).not.toHaveBeenCalledWith(
      1,
      24,
      'DATE',
      'DESC',
      [],
      'OR',
      undefined,
      [],
      [],
      'OR',
      'ALL',
    );

    clear?.click();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(component.selectedTagIds()).toEqual([]);
    expect(component.selectedSource()).toBe('ALL');
    expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(2);
    expect(discoverService.getScenesFeed).toHaveBeenLastCalledWith(
      1,
      24,
      'DATE',
      'DESC',
      [],
      'OR',
      undefined,
      [],
      [],
      'OR',
      'ALL',
    );
  });
});
