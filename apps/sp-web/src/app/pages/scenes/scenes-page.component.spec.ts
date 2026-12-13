import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject, of } from 'rxjs';
import { DiscoverService } from '../../core/api/discover.service';
import { SceneExplorerItem, ScenesFeedResponse } from '../../core/api/discover.types';
import { RuntimeHealthService } from '../../core/api/runtime-health.service';
import { RuntimeHealthResponse } from '../../core/api/runtime-health.types';
import { SetupStatusStore } from '../../core/api/setup-status.store';
import { SetupStatusResponse } from '../../core/api/setup.types';
import { AppNotificationsService } from '../../core/notifications/app-notifications.service';
import { ScenesPageComponent } from './scenes-page.component';

function buildScene(overrides: Partial<SceneExplorerItem> = {}): SceneExplorerItem {
  return {
    id: 'scene-1',
    title: 'Scene Title',
    description: 'Scene description',
    imageUrl: 'http://cdn.local/image.jpg',
    cardImageUrl: 'http://cdn.local/card.jpg',
    studioId: 'studio-1',
    studio: 'Studio Name',
    studioImageUrl: 'http://cdn.local/studio.jpg',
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

function buildSetupStatus(
  overrides: Partial<Omit<SetupStatusResponse, 'required'>> & {
    required?: Partial<SetupStatusResponse['required']>;
  } = {},
): SetupStatusResponse {
  return {
    setupComplete: overrides.setupComplete ?? true,
    required: {
      stash: true,
      catalog: true,
      whisparr: true,
      ...(overrides.required ?? {}),
    },
    catalogProvider: overrides.catalogProvider ?? 'STASHDB',
    ...(overrides.catalogProviders ? { catalogProviders: overrides.catalogProviders } : {}),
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

describe('ScenesPageComponent', () => {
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

  async function renderPage(
    initialQueryParams: Record<string, string> = {},
    options?: {
      feedResponse?: ScenesFeedResponse;
      runtimeHealth?: RuntimeHealthResponse;
      setupStatus?: SetupStatusResponse;
    },
  ) {
    const queryParamMap = convertToParamMap(initialQueryParams);
    const queryParamMap$ = new BehaviorSubject(queryParamMap);
    const discoverService = {
      getScenesFeed: vi.fn().mockReturnValue(of(options?.feedResponse ?? buildFeedResponse())),
      searchSceneTags: vi.fn().mockReturnValue(of([])),
      searchPerformerStudios: vi.fn().mockReturnValue(of([])),
    };
    const runtimeHealthService = {
      ensureStarted: vi.fn(),
      status: signal(options?.runtimeHealth ?? HEALTHY_RUNTIME_HEALTH).asReadonly(),
    };
    const setupStatusStore = {
      status: signal(options?.setupStatus ?? buildSetupStatus()),
      sync: vi.fn(),
    };
    const activatedRoute = {
      queryParamMap: queryParamMap$.asObservable(),
      snapshot: {
        queryParamMap,
      },
    };

    await TestBed.configureTestingModule({
      imports: [ScenesPageComponent],
      providers: [
        provideRouter([]),
        {
          provide: DiscoverService,
          useValue: discoverService,
        },
        {
          provide: AppNotificationsService,
          useValue: {
            success: vi.fn(),
            error: vi.fn(),
            info: vi.fn(),
          },
        },
        {
          provide: ActivatedRoute,
          useValue: activatedRoute,
        },
        {
          provide: RuntimeHealthService,
          useValue: runtimeHealthService,
        },
        {
          provide: SetupStatusStore,
          useValue: setupStatusStore,
        },
      ],
    }).compileComponents();

    const router = TestBed.inject(Router);
    const navigateSpy = vi.spyOn(router, 'navigate').mockResolvedValue(true);

    const fixture = TestBed.createComponent(ScenesPageComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    return { fixture, discoverService, navigateSpy, runtimeHealthService, queryParamMap$ };
  }

  it('initializes the canonical scenes discovery view with the supported DATE sort', async () => {
    const { fixture, discoverService, navigateSpy, runtimeHealthService } = await renderPage();
    const resetButton = fixture.nativeElement.querySelector(
      '.reset-filters-button',
    ) as HTMLButtonElement | null;
    const pageText = fixture.nativeElement.textContent ?? '';
    const component = fixture.componentInstance as any;

    // Discovery options are absent, so the legacy contract has no server-owned
    // rank for All Sources. Release Date is the only supported default.
    expect(component.selectedSort()).toBe('DATE');
    expect(discoverService.getScenesFeed).toHaveBeenCalledWith(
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
    expect(navigateSpy).not.toHaveBeenCalled();
    expect(resetButton?.disabled).toBe(true);
    expect(pageText).not.toContain('Already In Library');
    expect(pageText).not.toContain('Missing From Library');
    expect(pageText).not.toContain('Favorite Tags');
    expect(runtimeHealthService.ensureStarted).toHaveBeenCalledTimes(1);
  });

  it('enters ranked Trending highest-first from a legacy dir=ASC URL with one request and a normalized URL', async () => {
    const { fixture, discoverService, navigateSpy } = await renderPage({
      source: 'TPDB',
      sort: 'TRENDING',
      dir: 'ASC',
    });
    const component = fixture.componentInstance as any;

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
    expect(navigateSpy).toHaveBeenCalledWith([], {
      relativeTo: expect.anything(),
      // The legacy contract treats Trending as the default sort, so the URL
      // keeps only the source and drops the meaningless direction.
      queryParams: expect.objectContaining({ source: 'TPDB', sort: null, dir: null }),
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  });

  it('renders discovery results through the shared scene card and forwards request actions', async () => {
    const { fixture } = await renderPage();
    const component = fixture.componentInstance as any;
    const cards = fixture.nativeElement.querySelectorAll('app-scene-card');
    const requestButton = fixture.nativeElement.querySelector(
      '.request-cta',
    ) as HTMLButtonElement | null;

    expect(cards).toHaveLength(1);
    expect(component.requestModalOpen()).toBe(false);

    requestButton?.click();

    expect(component.requestModalOpen()).toBe(true);
    expect(component.requestContext()).toEqual({
      id: 'scene-1',
      title: 'Scene Title',
      imageUrl: 'http://cdn.local/image.jpg',
    });
  });

  it('clears active filters back to the default discovery state', async () => {
    const { fixture, discoverService, navigateSpy } = await renderPage({
      sort: 'DATE',
      dir: 'ASC',
      fav: 'ALL',
      mode: 'AND',
      tags: 'tag-1,tag-2',
      tagNames: 'Tag One,Tag Two',
      studios: 'studio-1,studio-2',
      studioNames: 'Studio One,Studio Two',
    });
    const resetButton = fixture.nativeElement.querySelector(
      '.reset-filters-button',
    ) as HTMLButtonElement | null;

    expect(resetButton).toBeTruthy();
    expect(resetButton?.disabled).toBe(false);

    resetButton?.click();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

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
    expect(navigateSpy).toHaveBeenCalledWith([], {
      relativeTo: expect.anything(),
      queryParams: {
        performerMode: null,
        sort: null,
        dir: null,
        fav: null,
        availability: null,
        lifecycle: null,
        stashFavPerformers: null,
        stashFavStudios: null,
        stashFavTags: null,
        mode: null,
        tags: null,
        tagNames: null,
        studios: null,
        studioNames: null,
        performers: null,
        performerNames: null,
        source: null,
      },
      queryParamsHandling: 'merge',
      replaceUrl: false,
    });
  });

  it('strips legacy library overlay params from the discovery route', async () => {
    const { discoverService, navigateSpy } = await renderPage({
      availability: 'IN_LIBRARY',
      stashFavPerformers: '1',
      stashFavStudios: '1',
      stashFavTags: '1',
    });

    expect(discoverService.getScenesFeed).toHaveBeenCalledWith(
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
    expect(navigateSpy).toHaveBeenCalledWith([], {
      relativeTo: expect.anything(),
      queryParams: {
        performerMode: null,
        sort: null,
        dir: null,
        fav: null,
        availability: null,
        lifecycle: null,
        stashFavPerformers: null,
        stashFavStudios: null,
        stashFavTags: null,
        mode: null,
        tags: null,
        tagNames: null,
        studios: null,
        studioNames: null,
        performers: null,
        performerNames: null,
        source: null,
      },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  });

  it('renders first-use guidance when the catalog feed is empty', async () => {
    const { fixture } = await renderPage(
      {},
      {
        feedResponse: buildFeedResponse([], { total: 0 }),
      },
    );

    const emptyState = fixture.nativeElement.querySelector(
      '[data-testid="scenes-empty-state"]',
    ) as HTMLElement | null;

    expect(emptyState?.textContent).toContain('No catalog scenes are available yet');
    expect(emptyState?.textContent).toContain('Catalog browsing does not depend on local indexing');
    expect(emptyState?.textContent).toContain('Open indexing');
  });

  it('points users to integration repair when catalog discovery is degraded', async () => {
    const { fixture } = await renderPage(
      {},
      {
        feedResponse: buildFeedResponse([], { total: 0 }),
        setupStatus: buildSetupStatus({
          setupComplete: false,
          required: {
            catalog: false,
          },
        }),
      },
    );

    const alert = fixture.nativeElement.querySelector(
      '[data-testid="scenes-readiness-alert"]',
    ) as HTMLElement | null;
    const repairLink = alert?.querySelector('a[href*="/settings/integrations"]');

    expect(alert?.textContent).toContain('Catalog discovery needs attention');
    expect(fixture.nativeElement.textContent).toContain('Repair integrations');
    expect(repairLink).toBeTruthy();
  });
  it('hydrates performer chips and combines performer criteria with the studio filter', async () => {
    const { fixture, discoverService } = await renderPage({
      performers: 'p-1,p-1,p-2',
      performerNames: JSON.stringify(['Example, Alias', 'Duplicate', 'Second']),
      studios: 'studio-1',
    });
    expect((fixture.componentInstance as any).selectedPerformers()).toEqual([
      { id: 'p-1', name: 'Example, Alias' },
      { id: 'p-2', name: 'Second' },
    ]);
    expect(discoverService.getScenesFeed).toHaveBeenLastCalledWith(
      1,
      24,
      'DATE',
      'DESC',
      [],
      'OR',
      undefined,
      ['studio-1'],
      ['p-1', 'p-2'],
      'OR',
      'ALL',
    );
    expect(
      discoverService.getScenesFeed.mock.calls.filter(
        (call) => call[2] === 'TRENDING' && call[10] === 'ALL',
      ),
    ).toEqual([]);
  });

  it('roundtrips labels with commas, clears performers, and restores a browser Back filter', async () => {
    const { fixture, discoverService, navigateSpy, queryParamMap$ } = await renderPage();
    const component = fixture.componentInstance as any;
    component.onPerformersChanged([{ id: 'p-1', name: 'Example, Alias' }]);
    expect(navigateSpy.mock.lastCall?.[1]?.queryParams).toMatchObject({
      performers: 'p-1',
      performerNames: '["Example, Alias"]',
    });
    component.resetFilters();
    expect(component.selectedPerformers()).toEqual([]);
    queryParamMap$.next(
      convertToParamMap({ performers: 'p-2', performerNames: '["Back result"]' }),
    );
    expect(component.selectedPerformers()).toEqual([{ id: 'p-2', name: 'Back result' }]);
    expect(discoverService.getScenesFeed.mock.lastCall?.[8]).toEqual(['p-2']);
  });
  it('toggles performer AND/OR, resets pagination and persists it independently from tag mode', async () => {
    const { fixture, discoverService, navigateSpy, queryParamMap$ } = await renderPage({
      performers: 'p-1,p-2',
      performerMode: 'AND',
      mode: 'OR',
    });
    const c = fixture.componentInstance as any;
    expect(c.selectedPerformerMode()).toBe('AND');
    expect(discoverService.getScenesFeed.mock.lastCall?.[9]).toBe('AND');
    c.onPerformerModeChanged('OR');
    expect(discoverService.getScenesFeed.mock.lastCall?.[0]).toBe(1);
    expect(discoverService.getScenesFeed.mock.lastCall?.[9]).toBe('OR');
    expect(navigateSpy.mock.lastCall?.[1]?.queryParams?.['performerMode']).toBeNull();
    queryParamMap$.next(convertToParamMap({ performers: 'p-1,p-2', performerMode: 'AND' }));
    expect(c.selectedPerformerMode()).toBe('AND');
    expect(discoverService.getScenesFeed.mock.lastCall?.[9]).toBe('AND');
    c.resetFilters();
    expect(c.selectedPerformerMode()).toBe('OR');
    expect(c.selectedPerformers()).toEqual([]);
    queryParamMap$.next(convertToParamMap({ performerMode: 'bad' }));
    expect(c.selectedPerformerMode()).toBe('OR');
  });

  it('shows Catalog Source selector for multi-provider setups, forwards source changes, and renders non-StashDB scene badges', async () => {
    const { fixture, discoverService, navigateSpy } = await renderPage(
      {},
      {
        setupStatus: buildSetupStatus({
          catalogProvider: 'STASHDB',
          catalogProviders: ['STASHDB', 'FANSDB', 'TPDB'],
        }),
        feedResponse: buildFeedResponse([
          buildScene({
            id: 'tpdb:777',
            source: 'TPDB',
            sources: ['TPDB'],
            requestable: false,
            status: { state: 'NOT_REQUESTED' },
          }),
        ]),
      },
    );

    const component = fixture.componentInstance as any;
    expect(fixture.nativeElement.querySelector('#scenes-source')).toBeTruthy();
    expect(fixture.nativeElement.querySelector('.top-badge')?.textContent?.trim()).toBe(
      'ThePornDB',
    );
    expect(fixture.nativeElement.querySelector('.request-cta')).toBeNull();
    expect(fixture.nativeElement.querySelector('.footer-pill')?.textContent?.trim()).toBe(
      'Hydra only',
    );

    component.onSourceChanged('TPDB');
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    // The unqualified All Sources default is DATE without a server matrix, so
    // the supported held order carries across the source change.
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
      'TPDB',
    );
    expect(navigateSpy.mock.lastCall?.[1]?.queryParams).toMatchObject({
      source: 'TPDB',
    });
  });

  it('loads a popularity link and carries the sort only between supported catalogs', async () => {
    const { fixture, discoverService, navigateSpy } = await renderPage(
      { source: 'STASHDB', sort: 'POPULARITY' },
      {
        setupStatus: buildSetupStatus({ catalogProviders: ['STASHDB', 'FANSDB', 'TPDB'] }),
      },
    );
    const component = fixture.componentInstance as any;

    expect(discoverService.getScenesFeed.mock.lastCall?.slice(0, 4)).toEqual([
      1,
      24,
      'POPULARITY',
      'DESC',
    ]);
    expect(component.sortOptions()).toContainEqual({ value: 'POPULARITY', label: 'Most popular' });

    component.onSourceChanged('FANSDB');
    expect(discoverService.getScenesFeed.mock.lastCall?.[10]).toBe('FANSDB');
    expect(discoverService.getScenesFeed.mock.lastCall?.[2]).toBe('POPULARITY');

    component.onSourceChanged('TPDB');
    expect(discoverService.getScenesFeed.mock.lastCall?.[10]).toBe('TPDB');
    expect(discoverService.getScenesFeed.mock.lastCall?.[2]).toBe('DATE');
    expect(
      component.sortOptions().some(({ value }: { value: string }) => value === 'POPULARITY'),
    ).toBe(false);
    expect(navigateSpy.mock.lastCall?.[1]?.queryParams).toMatchObject({
      source: 'TPDB',
      sort: 'DATE',
    });

    component.onSourceChanged('ALL');
    expect(
      component.sortOptions().some(({ value }: { value: string }) => value === 'POPULARITY'),
    ).toBe(false);
  });

  it('shows Building the trending feed for TPDB Trending and switches to Release Date', async () => {
    const { fixture, discoverService } = await renderPage(
      { source: 'TPDB', sort: 'TRENDING' },
      {
        setupStatus: buildSetupStatus({ catalogProviders: ['STASHDB', 'TPDB'] }),
        feedResponse: buildFeedResponse([], {
          trendingStatus: {
            provider: 'TPDB',
            state: 'BUILDING',
            trackedCount: 120,
            rankedCount: 0,
            lastUpdatedAt: '2026-12-06T03:00:00.000Z',
            lastError: null,
          },
        }),
      },
    );

    const emptyShell = fixture.nativeElement.querySelector('[data-testid="scenes-empty-state"]');
    expect(emptyShell?.textContent).toContain('Building the trending feed');
    expect(emptyShell?.textContent).toContain('120 recent scenes');

    const switchButton = Array.from(
      emptyShell.querySelectorAll('button') as NodeListOf<HTMLButtonElement>,
    ).find((button) => button.textContent?.includes('Switch to Release Date'));
    expect(switchButton).toBeTruthy();

    discoverService.getScenesFeed.mockReturnValue(
      of(buildFeedResponse([buildScene({ id: 'tpdb:1', source: 'TPDB' })])),
    );
    switchButton!.click();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(discoverService.getScenesFeed.mock.lastCall?.slice(0, 3)).toEqual([1, 24, 'DATE']);
    expect(fixture.nativeElement.querySelectorAll('app-scene-card')).toHaveLength(1);
  });

  it('shows 7-day PHASH growth note when READY and a warning banner when STALE', async () => {
    const readyRender = await renderPage(
      { source: 'TPDB', sort: 'TRENDING' },
      {
        setupStatus: buildSetupStatus({ catalogProviders: ['STASHDB', 'TPDB'] }),
        feedResponse: buildFeedResponse(
          [buildScene({ id: 'tpdb:1', source: 'TPDB', sources: ['TPDB'], requestable: false })],
          {
            trendingStatus: {
              provider: 'TPDB',
              state: 'READY',
              trackedCount: 250,
              rankedCount: 64,
              lastUpdatedAt: '2026-12-06T03:00:00.000Z',
              lastError: null,
            },
          },
        ),
      },
    );

    const readyNote =
      readyRender.fixture.nativeElement.querySelector('.controls-note')?.textContent;
    expect(readyNote).toContain('7-day PHASH fingerprint growth');
    expect(readyNote).toContain('64 ranked from 250 tracked');
    expect(readyNote).toContain('Last updated');
    expect(
      readyRender.fixture.nativeElement.querySelector('[data-testid="tpdb-trending-stale-notice"]'),
    ).toBeNull();

    TestBed.resetTestingModule();

    const staleRender = await renderPage(
      { source: 'TPDB', sort: 'TRENDING' },
      {
        setupStatus: buildSetupStatus({ catalogProviders: ['STASHDB', 'TPDB'] }),
        feedResponse: buildFeedResponse(
          [buildScene({ id: 'tpdb:2', source: 'TPDB', sources: ['TPDB'], requestable: false })],
          {
            trendingStatus: {
              provider: 'TPDB',
              state: 'STALE',
              trackedCount: 250,
              rankedCount: 64,
              lastUpdatedAt: '2026-12-05T03:00:00.000Z',
              lastError: 'ThePornDB HTTP 503',
            },
          },
        ),
      },
    );

    const staleBanner = staleRender.fixture.nativeElement.querySelector(
      '[data-testid="tpdb-trending-stale-notice"]',
    );
    expect(staleBanner?.textContent).toContain('last successful ThePornDB Trending ranking');
    expect(staleBanner?.textContent).toContain('Last updated');
    expect(staleBanner?.textContent).toContain('ThePornDB HTTP 503');
    expect(staleRender.fixture.nativeElement.querySelectorAll('app-scene-card')).toHaveLength(1);
  });

  it('orders Source, Sort, the visible Favorites chooser and the Filters disclosure ahead of the panel', async () => {
    const { fixture } = await renderPage();
    const controls = fixture.nativeElement.querySelector('.controls-shell') as HTMLElement;
    const source = controls.querySelector('#scenes-source') as HTMLElement | null;
    const sort = controls.querySelector('#scenes-sort') as HTMLElement | null;
    const favorites = controls.querySelector('#scenes-favorites') as HTMLElement | null;
    const toggle = controls.querySelector('.filters-toggle') as HTMLButtonElement | null;
    const panel = controls.querySelector('#scenes-filters-panel') as HTMLElement | null;

    expect(source).not.toBeNull();
    expect(sort).not.toBeNull();
    expect(favorites).not.toBeNull();
    expect(toggle).not.toBeNull();
    expect(panel).not.toBeNull();
    expect(source!.compareDocumentPosition(sort!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(
      sort!.compareDocumentPosition(favorites!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      favorites!.compareDocumentPosition(toggle!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(toggle!.compareDocumentPosition(panel!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Favorites stays outside the folded panel.
    expect(panel!.contains(favorites)).toBe(false);

    expect(toggle!.textContent).toContain('Filters (0)');
    expect(toggle!.getAttribute('aria-expanded')).toBe('false');
    expect(toggle!.getAttribute('aria-controls')).toBe('scenes-filters-panel');
    expect(panel!.hidden).toBe(true);

    toggle!.click();
    fixture.detectChanges();

    expect(toggle!.getAttribute('aria-expanded')).toBe('true');
    expect(panel!.hidden).toBe(false);
  });
});
