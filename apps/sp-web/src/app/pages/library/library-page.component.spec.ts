import { signal } from '@angular/core';
import { HttpErrorResponse } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { ActivatedRoute, Router, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject, Observable, Subject, firstValueFrom, of, throwError } from 'rxjs';
import { MultiSelect } from 'primeng/multiselect';
import { LibraryService } from '../../core/api/library.service';
import { LibrarySceneItem, LibraryScenesFeedResponse } from '../../core/api/library.types';
import { RuntimeHealthService } from '../../core/api/runtime-health.service';
import { RuntimeHealthResponse } from '../../core/api/runtime-health.types';
import { SetupStatusStore } from '../../core/api/setup-status.store';
import { SetupStatusResponse } from '../../core/api/setup.types';
import { LibraryPageComponent } from './library-page.component';

function buildScene(overrides: Partial<LibrarySceneItem> = {}): LibrarySceneItem {
  return {
    id: '411',
    activeCatalogSceneId: 'stash-411',
    title: 'Fresh Local Scene',
    description: 'Already in the library.',
    imageUrl: '/api/media/stash/scenes/411/screenshot',
    cardImageUrl: '/api/media/stash/scenes/411/screenshot',
    studioId: 'studio-1',
    studio: 'Archive',
    studioImageUrl: '/api/media/stash/studios/studio-1/logo',
    performerNames: ['Performer One', 'Performer Two'],
    releaseDate: '2026-03-24',
    duration: 1800,
    localCreatedAt: '2026-03-23T00:00:00.000Z',
    type: 'SCENE',
    source: 'STASH',
    viewUrl: 'http://stash.local/scenes/411',
    ...overrides,
  };
}

function buildFeedResponse(
  items: LibrarySceneItem[] = [buildScene()],
  overrides: Partial<LibraryScenesFeedResponse> = {},
): LibraryScenesFeedResponse {
  return {
    total: items.length,
    page: 1,
    perPage: 24,
    hasMore: false,
    latestSyncAt: '2026-04-02T00:00:00.000Z',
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

function buildRuntimeHealth(
  overrides: Partial<Omit<RuntimeHealthResponse, 'services'>> & {
    services?: Partial<RuntimeHealthResponse['services']>;
  } = {},
): RuntimeHealthResponse {
  return {
    degraded: overrides.degraded ?? HEALTHY_RUNTIME_HEALTH.degraded,
    failureThreshold: overrides.failureThreshold ?? HEALTHY_RUNTIME_HEALTH.failureThreshold,
    services: {
      catalog: overrides.services?.catalog ?? HEALTHY_RUNTIME_HEALTH.services.catalog,
      stash: overrides.services?.stash ?? HEALTHY_RUNTIME_HEALTH.services.stash,
      whisparr: overrides.services?.whisparr ?? HEALTHY_RUNTIME_HEALTH.services.whisparr,
    },
  };
}

describe('LibraryPageComponent', () => {
  let observerCallback: IntersectionObserverCallback | null = null;

  beforeEach(() => {
    observerCallback = null;
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(callback: IntersectionObserverCallback) {
          observerCallback = callback;
        }
        observe = vi.fn();
        unobserve = vi.fn();
        disconnect = vi.fn();
      },
    );
  });

  afterEach(() => {
    // Destroy fixtures while any matchMedia stub is still installed so PrimeNG
    // overlay teardown can read it, then restore the globals.
    TestBed.resetTestingModule();
    vi.unstubAllGlobals();
  });

  async function renderPage(options?: {
    initialQueryParams?: Record<string, string>;
    feedResponse?: LibraryScenesFeedResponse;
    getScenesFeed?: (page: number) => Observable<LibraryScenesFeedResponse>;
    runtimeHealth?: RuntimeHealthResponse;
    setupStatus?: SetupStatusResponse;
  }) {
    const queryParamMap = convertToParamMap(options?.initialQueryParams ?? {});
    const queryParamMap$ = new BehaviorSubject(queryParamMap);
    const libraryService = {
      getScenesFeed: vi.fn(
        options?.getScenesFeed ?? (() => of(options?.feedResponse ?? buildFeedResponse())),
      ),
      searchTags: vi.fn().mockReturnValue(of([])),
      searchStudios: vi.fn().mockReturnValue(of([])),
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
      imports: [LibraryPageComponent],
      providers: [
        provideRouter([]),
        {
          provide: LibraryService,
          useValue: libraryService,
        },
        {
          provide: RuntimeHealthService,
          useValue: runtimeHealthService,
        },
        {
          provide: SetupStatusStore,
          useValue: setupStatusStore,
        },
        {
          provide: ActivatedRoute,
          useValue: activatedRoute,
        },
      ],
    }).compileComponents();

    const router = TestBed.inject(Router);
    Object.defineProperty(router, 'url', {
      configurable: true,
      get: () => '/library',
    });
    const navigateSpy = vi.spyOn(router, 'navigate').mockResolvedValue(true);

    const fixture = TestBed.createComponent(LibraryPageComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    return { fixture, libraryService, navigateSpy, runtimeHealthService };
  }

  it('loads the default local-library view from the dedicated library API', async () => {
    const { fixture, libraryService, navigateSpy, runtimeHealthService } = await renderPage();
    const resetButton = fixture.nativeElement.querySelector(
      '[data-testid="library-reset-view"]',
    ) as HTMLButtonElement | null;
    const clearButton = fixture.nativeElement.querySelector(
      '[data-testid="library-clear-refinements"]',
    ) as HTMLButtonElement | null;
    const filtersPanel = fixture.nativeElement.querySelector(
      '[data-testid="library-filters-panel"]',
    ) as HTMLElement | null;

    expect(runtimeHealthService.ensureStarted).toHaveBeenCalledTimes(1);
    expect(libraryService.getScenesFeed).toHaveBeenCalledWith(1, 24, {
      query: undefined,
      sort: 'RELEASE_DATE',
      direction: 'DESC',
      tagIds: [],
      tagMode: 'OR',
      studioIds: [],
      favoritePerformersOnly: false,
      favoriteStudiosOnly: false,
      favoriteTagsOnly: false,
    });
    expect(navigateSpy).not.toHaveBeenCalled();
    expect(resetButton?.disabled).toBe(true);
    expect(clearButton?.disabled).toBe(true);
    expect(
      fixture.nativeElement.querySelector('[data-testid="library-favorites-toggle"]')?.textContent,
    ).toContain('Any favorites');
    expect(filtersPanel?.hasAttribute('hidden')).toBe(true);
    expect(filtersPanel?.contains(fixture.nativeElement.querySelector('#library-studios'))).toBe(
      true,
    );
  });

  it('clears active local-library filters back to the default indexed library view', async () => {
    const { fixture, libraryService, navigateSpy } = await renderPage({
      initialQueryParams: {
        query: 'archive',
        sort: 'TITLE',
        dir: 'ASC',
        mode: 'AND',
        tags: 'tag-1,tag-2',
        tagNames: 'Tag One,Tag Two',
        studios: 'studio-1,studio-2',
        studioNames: 'Archive,North Block',
      },
    });
    const resetButton = fixture.nativeElement.querySelector(
      '[data-testid="library-reset-view"]',
    ) as HTMLButtonElement | null;

    expect(resetButton).toBeTruthy();
    expect(resetButton?.disabled).toBe(false);
    expect(
      fixture.nativeElement.querySelector('[data-testid="library-active-filters"]')?.textContent,
    ).toContain('Query: archive');

    resetButton?.click();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(libraryService.getScenesFeed).toHaveBeenLastCalledWith(1, 24, {
      query: undefined,
      sort: 'RELEASE_DATE',
      direction: 'DESC',
      tagIds: [],
      tagMode: 'OR',
      studioIds: [],
      favoritePerformersOnly: false,
      favoriteStudiosOnly: false,
      favoriteTagsOnly: false,
    });
    expect(navigateSpy).toHaveBeenCalledWith([], {
      relativeTo: expect.anything(),
      queryParams: {
        query: null,
        sort: null,
        dir: null,
        favoritePerformersOnly: null,
        favoriteStudiosOnly: null,
        favoriteTagsOnly: null,
        source: null,
        mode: null,
        tags: null,
        tagNames: null,
        studios: null,
        studioNames: null,
      },
      queryParamsHandling: 'merge',
      replaceUrl: false,
    });
  });

  it('clears an active query with a single first-page request', async () => {
    const { fixture, libraryService, navigateSpy } = await renderPage({
      initialQueryParams: { query: 'archive' },
    });
    const resetButton = fixture.nativeElement.querySelector(
      '[data-testid="library-reset-view"]',
    ) as HTMLButtonElement | null;

    expect(libraryService.getScenesFeed).toHaveBeenCalledTimes(1);
    resetButton?.click();
    fixture.detectChanges();
    await fixture.whenStable();
    // Wait past the query debounce so a duplicate empty-query reload would show.
    await new Promise((resolve) => setTimeout(resolve, 320));
    fixture.detectChanges();

    const calls = libraryService.getScenesFeed.mock.calls as unknown as Array<
      [number, number, { query?: string }]
    >;
    const firstPageResets = calls.filter(
      ([page, , params]) => page === 1 && params.query === undefined,
    );
    expect(firstPageResets).toHaveLength(1);
    expect(libraryService.getScenesFeed).toHaveBeenCalledTimes(2);
    expect(navigateSpy).toHaveBeenCalledTimes(1);
    expect(navigateSpy).toHaveBeenCalledWith([], {
      relativeTo: expect.anything(),
      queryParams: expect.objectContaining({ query: null, sort: null }),
      queryParamsHandling: 'merge',
      replaceUrl: false,
    });
  });

  it('loads local favorite overlay filters from the library route', async () => {
    const { libraryService } = await renderPage({
      initialQueryParams: {
        favoritePerformersOnly: '1',
        favoriteStudiosOnly: '1',
        favoriteTagsOnly: '1',
      },
    });

    expect(libraryService.getScenesFeed).toHaveBeenCalledWith(1, 24, {
      query: undefined,
      sort: 'RELEASE_DATE',
      direction: 'DESC',
      tagIds: [],
      tagMode: 'OR',
      studioIds: [],
      favoritePerformersOnly: true,
      favoriteStudiosOnly: true,
      favoriteTagsOnly: true,
    });
  });

  it('renders a library-specific degraded alert when stash runtime health is down', async () => {
    const { fixture } = await renderPage({
      runtimeHealth: buildRuntimeHealth({
        degraded: true,
        services: {
          stash: {
            service: 'STASH',
            status: 'DEGRADED',
            degraded: true,
            consecutiveFailures: 4,
            lastHealthyAt: '2026-04-01T23:50:00.000Z',
            lastFailureAt: '2026-04-02T00:01:00.000Z',
            lastErrorMessage: 'Failed to reach Stash.',
            degradedAt: '2026-04-02T00:01:00.000Z',
          },
        },
      }),
    });

    const degradedAlert = fixture.nativeElement.querySelector(
      '[data-testid="library-degraded-state"]',
    ) as HTMLElement | null;

    expect(degradedAlert?.textContent).toContain('Local library freshness is degraded');
    expect(degradedAlert?.textContent).toContain(
      'Currently showing projected library data synced through',
    );
    expect(degradedAlert?.textContent).toContain('Newly imported scenes');
    expect(
      degradedAlert?.querySelector('a[href*="/settings/integrations"]')?.textContent,
    ).toContain('Repair integrations');
    expect(degradedAlert?.querySelector('a[href*="/settings/indexing"]')?.textContent).toContain(
      'Open Indexing',
    );
  });

  it('renders an intentional empty state when the local library has no indexed scenes yet', async () => {
    const { fixture } = await renderPage({
      feedResponse: buildFeedResponse([], { latestSyncAt: null }),
    });

    expect(fixture.nativeElement.textContent).toContain('No local scenes are indexed yet');
    expect(
      fixture.nativeElement.querySelector('[data-testid="library-empty-state"]')?.textContent,
    ).toContain('Track Imports');
    expect(
      fixture.nativeElement.querySelector('[data-testid="library-empty-state"]')?.textContent,
    ).toContain('Open Indexing');
  });

  it('renders a no-match empty state when filters narrow the library to zero scenes', async () => {
    const { fixture } = await renderPage({
      initialQueryParams: {
        query: 'archive',
      },
      feedResponse: buildFeedResponse([], { latestSyncAt: '2026-04-02T00:00:00.000Z' }),
    });

    expect(fixture.nativeElement.textContent).toContain('Nothing matches the current library view');
    expect(
      fixture.nativeElement.querySelector('[data-testid="library-empty-state"]')?.textContent,
    ).toContain('Clear filters');
  });

  it('uses the compact scenes-style shell with the primary toolbar above the fold', async () => {
    const { fixture } = await renderPage({
      feedResponse: buildFeedResponse([buildScene({ description: null })]),
    });

    expect(fixture.nativeElement.querySelector('.summary-shell')).toBeNull();
    expect(fixture.nativeElement.querySelector('.results-shell')).toBeNull();
    expect(fixture.nativeElement.querySelector('.app-page-lede')).toBeNull();
    expect(fixture.nativeElement.querySelector('header .state')?.textContent).toContain(
      '1 local scene / Release newest',
    );
    expect(fixture.nativeElement.querySelector('.controls-note')?.textContent).toContain(
      'Filters apply to indexed local scenes',
    );

    const controlRow = fixture.nativeElement.querySelector('.control-row') as HTMLElement | null;
    expect(controlRow?.querySelector('#library-query')).toBeTruthy();
    expect(controlRow?.querySelector('#library-source')).toBeTruthy();
    expect(controlRow?.querySelector('#library-sort')).toBeTruthy();
    expect(controlRow?.querySelector('.sort-direction-toggle')).toBeTruthy();
    expect(controlRow?.querySelector('[data-testid="library-favorites-toggle"]')).toBeTruthy();
    expect(controlRow?.querySelector('[data-testid="library-filters-toggle"]')).toBeTruthy();
    expect(fixture.nativeElement.querySelectorAll('p-multiselect')).toHaveLength(2);
    // Source and Order only; tag match mode appears once two tags are held.
    expect(fixture.nativeElement.querySelectorAll('p-select')).toHaveLength(2);
    expect(fixture.nativeElement.querySelector('.grid')).toBeTruthy();
  });

  it('renders the shared compact scene card with minimal library-specific actions and badges', async () => {
    const { fixture } = await renderPage({
      feedResponse: buildFeedResponse([
        buildScene({ id: '411', activeCatalogSceneId: 'stash-411' }),
        buildScene({
          id: '412',
          activeCatalogSceneId: null,
          viewUrl: 'http://stash.local/scenes/412',
        }),
      ]),
    });

    expect(fixture.nativeElement.querySelectorAll('app-scene-card')).toHaveLength(2);

    const articles = Array.from(
      fixture.nativeElement.querySelectorAll('article.card'),
    ) as HTMLElement[];

    expect(articles[0]?.querySelector('.media-link-stretch')?.getAttribute('href')).toContain(
      '/scene/stash-411',
    );
    expect(articles[0]?.querySelector('.media-link-stretch')?.getAttribute('href')).toContain(
      'returnTo=%2Flibrary',
    );
    expect(articles[0]?.querySelector('.studio-badge-link')?.getAttribute('href')).toContain(
      '/library',
    );
    expect(articles[0]?.querySelector('.top-badge')?.textContent).toContain('Local');
    expect(articles[0]?.querySelector('.footer-link')?.getAttribute('href')).toBe(
      'http://stash.local/scenes/411',
    );
    expect(articles[0]?.querySelector('.card-actions')).toBeNull();
    expect(articles[0]?.querySelector('.card-links')).toBeNull();
    expect(articles[0]?.querySelector('.card-stat-pills')).toBeNull();

    expect(articles[1]?.querySelector('.media-link-stretch')?.getAttribute('href')).toBe(
      'http://stash.local/scenes/412',
    );
    expect(articles[1]?.querySelector('.footer-pill')?.textContent).toContain('Local only');
  });

  it('ignores repeated rows on a later library page and continues past the gap once', async () => {
    const requests: number[] = [];
    const pageRequests: Subject<LibraryScenesFeedResponse>[] = [];
    const { fixture, libraryService } = await renderPage({
      getScenesFeed: (page) => {
        requests.push(page);
        if (page === 1) {
          return of(buildFeedResponse([buildScene({ id: '411' })], { page: 1, hasMore: true }));
        }

        const request = new Subject<LibraryScenesFeedResponse>();
        pageRequests.push(request);
        return request;
      },
    });
    const component = fixture.componentInstance as any;

    observerCallback?.(
      [{ isIntersecting: true } as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
    expect(requests).toEqual([1, 2]);

    pageRequests[0].next(
      buildFeedResponse([buildScene({ id: '411' })], { page: 2, hasMore: true }),
    );
    pageRequests[0].complete();
    fixture.detectChanges();

    expect(requests).toEqual([1, 2]);
    expect(component.items().map((item: LibrarySceneItem) => item.id)).toEqual(['411']);
    expect(fixture.nativeElement.querySelectorAll('app-scene-card')).toHaveLength(1);
    expect(component.loadMorePaused()).toBe(true);
    expect(fixture.nativeElement.querySelector('.load-more-paused button')).not.toBeNull();

    (fixture.nativeElement.querySelector('.load-more-paused button') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(requests).toEqual([1, 2, 3]);

    pageRequests[1].next(
      buildFeedResponse([buildScene({ id: '412' })], { page: 3, hasMore: false }),
    );
    pageRequests[1].complete();
    fixture.detectChanges();

    expect(component.items().map((item: LibrarySceneItem) => item.id)).toEqual(['411', '412']);
    expect(component.page()).toBe(3);
    expect(component.hasMore()).toBe(false);
    expect(fixture.nativeElement.querySelector('.load-more-paused')).toBeNull();
  });

  it('splits explicit catalog links from unlinked local scenes without guessing links', async () => {
    const { fixture } = await renderPage({
      feedResponse: buildFeedResponse([
        buildScene({ id: '411', activeCatalogSceneId: 'stash-411', sources: ['STASH', 'STASHDB'] }),
        buildScene({
          id: '412',
          activeCatalogSceneId: null,
          sources: ['STASH'],
          viewUrl: 'http://stash.local/scenes/412',
        }),
      ]),
    });

    const linkedGroup = fixture.nativeElement.querySelector(
      '[data-testid="library-group-linked"]',
    ) as HTMLElement | null;
    const unlinkedGroup = fixture.nativeElement.querySelector(
      '[data-testid="library-group-unlinked"]',
    ) as HTMLElement | null;

    expect(linkedGroup?.querySelector('h2')?.textContent).toContain('Linked catalog');
    expect(linkedGroup?.textContent).toContain('1 scene · Linked to StashDB');
    expect(linkedGroup?.textContent).toContain('Sources: StashDB');
    expect(unlinkedGroup?.querySelector('h2')?.textContent).toContain('Unlinked');
    expect(unlinkedGroup?.textContent).toContain('No StashDB link');
    expect(unlinkedGroup?.textContent).toContain('never linked from metadata');

    expect(linkedGroup?.querySelectorAll('app-scene-card')).toHaveLength(1);
    expect(unlinkedGroup?.querySelectorAll('app-scene-card')).toHaveLength(1);
    expect(linkedGroup?.querySelector('app-scene-card')?.getAttribute('data-link-state')).toBe(
      'linked',
    );
    expect(unlinkedGroup?.querySelector('app-scene-card')?.getAttribute('data-link-state')).toBe(
      'unlinked',
    );

    expect(linkedGroup?.querySelector('.media-link-stretch')?.getAttribute('href')).toContain(
      '/scene/stash-411',
    );
    expect(unlinkedGroup?.querySelector('.media-link-stretch')?.getAttribute('href')).toBe(
      'http://stash.local/scenes/412',
    );
  });

  it('renders only the unlinked group when every loaded scene has no active catalog link', async () => {
    const { fixture } = await renderPage({
      feedResponse: buildFeedResponse([
        buildScene({
          id: '412',
          activeCatalogSceneId: null,
          viewUrl: 'http://stash.local/scenes/412',
        }),
      ]),
    });

    expect(fixture.nativeElement.querySelector('[data-testid="library-group-linked"]')).toBeNull();
    const unlinkedGroup = fixture.nativeElement.querySelector(
      '[data-testid="library-group-unlinked"]',
    ) as HTMLElement | null;
    expect(unlinkedGroup?.textContent).toContain('1 scene · No StashDB link');
    expect(unlinkedGroup?.querySelectorAll('app-scene-card')).toHaveLength(1);
  });

  it('renders only the linked group when every loaded scene has an active catalog link', async () => {
    const { fixture } = await renderPage();

    const linkedGroup = fixture.nativeElement.querySelector(
      '[data-testid="library-group-linked"]',
    ) as HTMLElement | null;
    expect(linkedGroup?.textContent).toContain('1 scene · Linked to StashDB');
    expect(
      fixture.nativeElement.querySelector('[data-testid="library-group-unlinked"]'),
    ).toBeNull();
    expect(
      (fixture.componentInstance as any)
        .sortOptionsForViewport()
        .map((option: { value: string; label: string }) => option.label),
    ).toEqual(['Release Date', 'Recently Updated', 'Recently Added', 'Title']);
  });

  it('keeps a secondary-catalog scene unlinked and attributes only its explicit source', async () => {
    const { fixture } = await renderPage({
      feedResponse: buildFeedResponse([
        buildScene({
          id: '413',
          activeCatalogSceneId: null,
          sources: ['STASH', 'TPDB'],
          viewUrl: 'http://stash.local/scenes/413',
        }),
      ]),
    });

    const unlinkedGroup = fixture.nativeElement.querySelector(
      '[data-testid="library-group-unlinked"]',
    ) as HTMLElement | null;
    expect(unlinkedGroup?.textContent).toContain('No StashDB link');
    expect(unlinkedGroup?.textContent).toContain('Sources: ThePornDB');
    expect(unlinkedGroup?.querySelector('.media-link-stretch')?.getAttribute('href')).toBe(
      'http://stash.local/scenes/413',
    );
    expect(unlinkedGroup?.innerHTML).not.toContain('/scene/413');
  });

  it('partitions newly loaded pages into their groups without duplicates and keeps per-group order', async () => {
    const requests: number[] = [];
    const pageRequests: Subject<LibraryScenesFeedResponse>[] = [];
    const { fixture, libraryService } = await renderPage({
      getScenesFeed: (page) => {
        requests.push(page);
        if (page === 1) {
          return of(
            buildFeedResponse(
              [
                buildScene({ id: '411', activeCatalogSceneId: 'stash-411' }),
                buildScene({ id: '412', activeCatalogSceneId: null }),
              ],
              { page: 1, hasMore: true },
            ),
          );
        }

        const request = new Subject<LibraryScenesFeedResponse>();
        pageRequests.push(request);
        return request;
      },
    });
    const component = fixture.componentInstance as any;

    observerCallback?.(
      [{ isIntersecting: true } as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
    expect(requests).toEqual([1, 2]);

    pageRequests[0].next(
      buildFeedResponse(
        [
          buildScene({ id: '413', activeCatalogSceneId: 'stash-413' }),
          buildScene({ id: '412', activeCatalogSceneId: null }),
          buildScene({ id: '414', activeCatalogSceneId: null }),
        ],
        { page: 2, hasMore: false },
      ),
    );
    pageRequests[0].complete();
    fixture.detectChanges();

    expect(
      component.resultGroups().map((group: { id: string; items: LibrarySceneItem[] }) => ({
        id: group.id,
        ids: group.items.map((item) => item.id),
      })),
    ).toEqual([
      { id: 'linked', ids: ['411', '413'] },
      { id: 'unlinked', ids: ['412', '414'] },
    ]);
    expect(
      fixture.nativeElement.querySelectorAll('[data-testid="library-group-linked"] app-scene-card'),
    ).toHaveLength(2);
    expect(
      fixture.nativeElement.querySelectorAll(
        '[data-testid="library-group-unlinked"] app-scene-card',
      ),
    ).toHaveLength(2);
    expect(libraryService.getScenesFeed).toHaveBeenCalledTimes(2);
  });

  it('counts hidden categories, not values, and only offers tag match mode for two or more tags', async () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({
        matches: true,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    );
    const { fixture, libraryService } = await renderPage({
      initialQueryParams: {
        query: 'archive',
        tags: 'tag-1,tag-2',
        tagNames: 'Tag One,Tag Two',
        mode: 'AND',
      },
    });

    const toggle = fixture.nativeElement.querySelector(
      '[data-testid="library-filters-toggle"]',
    ) as HTMLButtonElement | null;
    const secondary = fixture.nativeElement.querySelector(
      '[data-testid="library-filters-panel"]',
    ) as HTMLElement | null;
    const favoritesToggle = fixture.nativeElement.querySelector(
      '[data-testid="library-favorites-toggle"]',
    ) as HTMLButtonElement | null;
    const clearButton = fixture.nativeElement.querySelector(
      '[data-testid="library-clear-refinements"]',
    ) as HTMLButtonElement | null;
    const resetButton = fixture.nativeElement.querySelector(
      '[data-testid="library-reset-view"]',
    ) as HTMLButtonElement | null;

    expect(toggle).toBeTruthy();
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(toggle?.getAttribute('aria-controls')).toBe('library-secondary-filters');
    expect(toggle?.textContent).toContain('Filters (1)');
    expect(secondary?.hasAttribute('hidden')).toBe(true);
    expect(fixture.nativeElement.querySelectorAll('p-multiselect')).toHaveLength(2);
    expect(fixture.nativeElement.querySelector('#library-tag-mode')).toBeTruthy();
    expect(favoritesToggle).toBeTruthy();
    expect(secondary?.contains(favoritesToggle)).toBe(false);
    expect(clearButton?.disabled).toBe(false);
    expect(resetButton?.disabled).toBe(false);
    expect(
      fixture.nativeElement.querySelector('[data-testid="library-active-filters"]')?.textContent,
    ).toContain('Tag: Tag One');

    toggle?.click();
    fixture.detectChanges();

    expect(secondary?.hasAttribute('hidden')).toBe(false);
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    expect(
      (fixture.componentInstance as any)
        .sortOptionsForViewport()
        .map((option: { value: string; label: string }) => option.label),
    ).toEqual(['Release', 'Updated', 'Added', 'Title']);

    // Removing one of two tags keeps the single hidden tag category counted,
    // and the AND/OR mode selector disappears below two tags.
    const tagChip = Array.from(fixture.nativeElement.querySelectorAll('.filter-chip')).find(
      (chip) => (chip as HTMLElement).textContent?.includes('Tag: Tag One'),
    ) as HTMLButtonElement | undefined;
    tagChip?.focus();
    expect(document.activeElement).toBe(tagChip);
    tagChip?.click();
    fixture.detectChanges();
    await fixture.whenStable();

    expect(toggle?.textContent).toContain('Filters (1)');
    expect(fixture.nativeElement.querySelector('#library-tag-mode')).toBeNull();
    expect(libraryService.getScenesFeed).toHaveBeenLastCalledWith(
      1,
      24,
      expect.objectContaining({ tagIds: ['tag-2'], tagMode: 'AND', query: 'archive' }),
    );
    expect(document.activeElement).toBe(
      Array.from(fixture.nativeElement.querySelectorAll('.filter-chip')).find((chip) =>
        (chip as HTMLElement).textContent?.includes('Tag: Tag Two'),
      ),
    );
  });

  it('bounds the body-appended studio and tag overlays and wraps extreme option labels', async () => {
    vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({ matches: false }));
    const { fixture } = await renderPage();
    const component = fixture.componentInstance as any;
    const longStudio = `Network: ${'LongUnbrokenStudioName'.repeat(12)}`;
    component.studioSelectOptions.set([{ label: longStudio, value: 'network:studio-archive' }]);
    fixture.detectChanges();

    const studioPicker = fixture.debugElement
      .query(By.css('p-multiselect:has(#library-studios)'))
      .injector.get(MultiSelect);
    const tagPicker = fixture.debugElement
      .query(By.css('p-multiselect:has(#library-tags)'))
      .injector.get(MultiSelect);

    expect(studioPicker.panelStyle).toEqual({
      width: '22rem',
      maxWidth: 'calc(100vw - 2rem)',
    });
    expect(tagPicker.panelStyle).toEqual(studioPicker.panelStyle);
    expect(studioPicker.panelStyleClass).toContain('library-overlay-panel');
    expect(tagPicker.panelStyleClass).toContain('library-overlay-panel');

    const trigger = fixture.nativeElement.querySelector(
      '#library-studios',
    ) as HTMLInputElement | null;
    const panelShown = firstValueFrom(studioPicker.onPanelShow);
    trigger?.closest<HTMLElement>('p-multiselect')?.click();
    fixture.detectChanges();
    await panelShown;
    await fixture.whenStable();

    const panel = document.querySelector<HTMLElement>(
      '.p-multiselect-overlay.library-overlay-panel',
    );
    expect(panel).toBeTruthy();
    expect(panel?.style.width).toBe('22rem');
    expect(panel?.style.maxWidth).toBe('calc(100vw - 2rem)');
    expect(panel?.querySelector('.library-overlay-option')?.textContent?.trim()).toBe(longStudio);

    studioPicker.hide(true);
    fixture.detectChanges();
  });

  it('shows a blocking loading state until the first page resolves', async () => {
    const firstPage = new Subject<LibraryScenesFeedResponse>();
    const { fixture } = await renderPage({
      getScenesFeed: () => firstPage,
    });

    expect(
      fixture.nativeElement.querySelector('[data-testid="library-loading-state"]'),
    ).toBeTruthy();
    expect(fixture.nativeElement.querySelector('[data-testid="library-group-linked"]')).toBeNull();

    firstPage.next(buildFeedResponse());
    firstPage.complete();
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('[data-testid="library-loading-state"]')).toBeNull();
    expect(
      fixture.nativeElement.querySelector('[data-testid="library-group-linked"]'),
    ).toBeTruthy();
  });

  it('shows the error state and recovers the feed on Retry', async () => {
    let attempt = 0;
    const { fixture } = await renderPage({
      getScenesFeed: () => {
        attempt += 1;
        return attempt === 1
          ? throwError(
              () =>
                new HttpErrorResponse({
                  status: 500,
                  statusText: 'Server Error',
                  error: { message: 'Library indexing is unavailable.' },
                }),
            )
          : of(buildFeedResponse());
      },
    });

    const errorState = fixture.nativeElement.querySelector(
      '[data-testid="library-error-state"]',
    ) as HTMLElement | null;
    expect(errorState?.getAttribute('role')).toBe('alert');
    expect(errorState?.textContent).toContain('Library indexing is unavailable.');

    const retry = errorState?.querySelector('button') as HTMLButtonElement;
    expect(retry.textContent).toContain('Retry');
    retry.click();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(attempt).toBe(2);
    expect(fixture.nativeElement.querySelector('[data-testid="library-error-state"]')).toBeNull();
    expect(
      fixture.nativeElement.querySelector('[data-testid="library-group-linked"]'),
    ).toBeTruthy();
  });

  it('opens Stash favorites without selecting all or changing the feed, then toggles categories independently', async () => {
    const { fixture, libraryService, navigateSpy } = await renderPage();
    const favoritesToggle = fixture.nativeElement.querySelector(
      '[data-testid="library-favorites-toggle"]',
    ) as HTMLButtonElement;

    expect(favoritesToggle.textContent).toContain('Any favorites');
    expect(favoritesToggle.getAttribute('aria-expanded')).toBe('false');
    expect(
      fixture.nativeElement.querySelector('[data-testid="library-favorites-panel"]'),
    ).toBeNull();
    expect(libraryService.getScenesFeed).toHaveBeenCalledTimes(1);
    expect(navigateSpy).not.toHaveBeenCalled();

    favoritesToggle.click();
    fixture.detectChanges();

    const panel = fixture.nativeElement.querySelector(
      '[data-testid="library-favorites-panel"]',
    ) as HTMLElement;
    const toggles = Array.from(panel.querySelectorAll('.filter-toggle')) as HTMLButtonElement[];

    expect(panel.textContent).toContain('All selected categories must match');
    expect(panel.textContent).toContain('0 of 3 selected');
    expect(toggles).toHaveLength(3);
    expect(toggles.every((toggle) => toggle.getAttribute('aria-pressed') === 'false')).toBe(true);
    // Opening the control is inert: no implicit select-all, reload or navigation.
    expect(libraryService.getScenesFeed).toHaveBeenCalledTimes(1);
    expect(navigateSpy).not.toHaveBeenCalled();

    const calls = libraryService.getScenesFeed.mock.calls as unknown as Array<
      [number, number, Record<string, unknown>]
    >;

    toggles[0].click();
    fixture.detectChanges();

    expect(toggles[0].getAttribute('aria-pressed')).toBe('true');
    expect(favoritesToggle.textContent).toContain('1 selected');
    expect(calls.at(-1)?.[2]).toEqual(
      expect.objectContaining({
        favoritePerformersOnly: true,
        favoriteStudiosOnly: false,
        favoriteTagsOnly: false,
      }),
    );
    expect(navigateSpy).toHaveBeenCalledWith(
      [],
      expect.objectContaining({
        queryParams: expect.objectContaining({
          favoritePerformersOnly: '1',
          favoriteStudiosOnly: null,
          favoriteTagsOnly: null,
        }),
      }),
    );

    toggles[1].click();
    fixture.detectChanges();

    expect(favoritesToggle.textContent).toContain('2 selected');
    expect(calls.at(-1)?.[2]).toEqual(
      expect.objectContaining({
        favoritePerformersOnly: true,
        favoriteStudiosOnly: true,
        favoriteTagsOnly: false,
      }),
    );

    toggles[0].click();
    fixture.detectChanges();

    expect(favoritesToggle.textContent).toContain('1 selected');
    expect(calls.at(-1)?.[2]).toEqual(
      expect.objectContaining({
        favoritePerformersOnly: false,
        favoriteStudiosOnly: true,
        favoriteTagsOnly: false,
      }),
    );
    expect(libraryService.getScenesFeed).toHaveBeenCalledTimes(4);
  });

  it('clears refinements without losing the query, source and order, then Reset view restores the defaults', async () => {
    const { fixture, libraryService, navigateSpy } = await renderPage({
      initialQueryParams: {
        query: 'archive',
        source: 'STASHDB',
        sort: 'TITLE',
        dir: 'ASC',
        favoritePerformersOnly: '1',
        tags: 'tag-1',
        tagNames: 'Tag One',
        studios: 'studio-1',
        studioNames: 'Archive',
      },
    });
    const clearButton = fixture.nativeElement.querySelector(
      '[data-testid="library-clear-refinements"]',
    ) as HTMLButtonElement;
    const resetButton = fixture.nativeElement.querySelector(
      '[data-testid="library-reset-view"]',
    ) as HTMLButtonElement;

    expect(clearButton.disabled).toBe(false);
    expect(resetButton.disabled).toBe(false);

    const calls = libraryService.getScenesFeed.mock.calls as unknown as Array<
      [number, number, Record<string, unknown>]
    >;
    const callsBeforeClear = calls.length;

    clearButton.click();
    fixture.detectChanges();
    await fixture.whenStable();

    expect(calls.length).toBe(callsBeforeClear + 1);
    expect(calls.at(-1)?.[0]).toBe(1);
    expect(calls.at(-1)?.[2]).toEqual(
      expect.objectContaining({
        query: 'archive',
        source: 'STASHDB',
        sort: 'TITLE',
        direction: 'ASC',
        tagIds: [],
        studioIds: [],
        tagMode: 'OR',
        favoritePerformersOnly: false,
        favoriteStudiosOnly: false,
        favoriteTagsOnly: false,
      }),
    );
    expect(navigateSpy).toHaveBeenCalledWith(
      [],
      expect.objectContaining({
        queryParams: expect.objectContaining({
          query: 'archive',
          source: 'STASHDB',
          sort: 'TITLE',
          dir: 'ASC',
          tags: null,
          studios: null,
          favoritePerformersOnly: null,
        }),
      }),
    );
    expect(
      fixture.nativeElement.querySelector('[data-testid="library-active-filters"]')?.textContent,
    ).toContain('Query: archive');

    const callsBeforeReset = calls.length;
    resetButton.click();
    fixture.detectChanges();
    await fixture.whenStable();

    expect(calls.length).toBe(callsBeforeReset + 1);
    expect(calls.at(-1)?.[2]).toEqual({
      query: undefined,
      sort: 'RELEASE_DATE',
      direction: 'DESC',
      tagIds: [],
      tagMode: 'OR',
      studioIds: [],
      favoritePerformersOnly: false,
      favoriteStudiosOnly: false,
      favoriteTagsOnly: false,
    });
  });

  it('keeps one first-page request per change while a query debounce is pending', async () => {
    const { fixture, libraryService } = await renderPage({
      initialQueryParams: { tags: 'tag-1', tagNames: 'Tag One' },
    });
    const component = fixture.componentInstance as any;

    component.onQueryChanged('fresh');
    component.clearRefinements();
    fixture.detectChanges();
    await new Promise((resolve) => setTimeout(resolve, 320));
    fixture.detectChanges();

    const calls = libraryService.getScenesFeed.mock.calls as unknown as Array<
      [number, number, { query?: string; tagIds?: string[] }]
    >;
    const freshPageRequests = calls.filter(
      ([page, , params]) => page === 1 && params.query === 'fresh',
    );

    expect(freshPageRequests).toHaveLength(1);
    expect(calls.at(-1)?.[2]).toEqual(expect.objectContaining({ query: 'fresh', tagIds: [] }));
    expect((fixture.nativeElement.querySelector('#library-query') as HTMLInputElement).value).toBe(
      'fresh',
    );
  });

  it('closes both disclosures on Escape and returns focus to their triggers', async () => {
    const { fixture } = await renderPage({
      initialQueryParams: { tags: 'tag-1,tag-2', tagNames: 'Tag One,Tag Two' },
    });
    const favoritesToggle = fixture.nativeElement.querySelector(
      '[data-testid="library-favorites-toggle"]',
    ) as HTMLButtonElement;
    const filtersToggle = fixture.nativeElement.querySelector(
      '[data-testid="library-filters-toggle"]',
    ) as HTMLButtonElement;

    favoritesToggle.click();
    fixture.detectChanges();
    const favoriteOption = fixture.nativeElement.querySelector(
      '[data-testid="library-favorites-panel"] .filter-toggle',
    ) as HTMLButtonElement;
    favoriteOption.focus();
    favoriteOption.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    fixture.detectChanges();

    expect(
      fixture.nativeElement.querySelector('[data-testid="library-favorites-panel"]'),
    ).toBeNull();
    expect(favoritesToggle.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(favoritesToggle);

    filtersToggle.click();
    fixture.detectChanges();
    expect(
      fixture.nativeElement
        .querySelector('[data-testid="library-filters-panel"]')
        ?.hasAttribute('hidden'),
    ).toBe(false);

    filtersToggle.focus();
    filtersToggle.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    fixture.detectChanges();

    expect(
      fixture.nativeElement
        .querySelector('[data-testid="library-filters-panel"]')
        ?.hasAttribute('hidden'),
    ).toBe(true);
    expect(filtersToggle.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(filtersToggle);
  });
});
