import { readyDiscoveryData } from '../performers/discovery-test-data';
import { Subject, throwError, type Observable } from 'rxjs';
import { Location } from '@angular/common';
import { Component, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { of } from 'rxjs';
import { DiscoverService } from '../../core/api/discover.service';
import { SceneExplorerItem, ScenesFeedResponse } from '../../core/api/discover.types';
import { HomeService } from '../../core/api/home.service';
import { HomeRailConfig, HomeRailContentResponse, HomeRailItem } from '../../core/api/home.types';
import { RuntimeHealthService } from '../../core/api/runtime-health.service';
import { RuntimeHealthResponse } from '../../core/api/runtime-health.types';
import { SetupStatusStore } from '../../core/api/setup-status.store';
import { SetupStatusResponse } from '../../core/api/setup.types';
import { AppNotificationsService } from '../../core/notifications/app-notifications.service';
import { HomePageComponent } from './home-page.component';

function buildDiscoveryItem(overrides: Partial<SceneExplorerItem> = {}): SceneExplorerItem {
  return {
    id: 'stashdb-scene-1',
    title: 'Discovery Scene',
    description: 'Discovered in StashDB.',
    imageUrl: 'http://cdn.local/discovery.jpg',
    cardImageUrl: 'http://cdn.local/discovery-card.jpg',
    studioId: 'studio-1',
    studio: 'Studio One',
    studioImageUrl: 'http://cdn.local/studio-1.jpg',
    releaseDate: '2026-03-28',
    duration: 1800,
    type: 'SCENE',
    source: 'STASHDB',
    status: { state: 'NOT_REQUESTED' },
    requestable: true,
    ...overrides,
  };
}

function buildDiscoverFeed(
  items: SceneExplorerItem[] = [buildDiscoveryItem()],
): ScenesFeedResponse {
  return {
    total: items.length,
    page: 1,
    perPage: 16,
    hasMore: false,
    items,
  };
}

function buildRailItem(overrides: Partial<HomeRailItem> = {}): HomeRailItem {
  return {
    id: 'local-scene-1',
    title: 'Library Scene',
    description: 'Already in the local library.',
    imageUrl: '/api/media/stash/scenes/local-scene-1/screenshot',
    cardImageUrl: '/api/media/stash/scenes/local-scene-1/screenshot',
    studioId: 'studio-2',
    studio: 'Archive',
    studioImageUrl: '/api/media/stash/studios/studio-2/logo',
    releaseDate: '2026-03-27',
    duration: 1500,
    type: 'SCENE',
    source: 'STASH',
    status: { state: 'AVAILABLE' },
    requestable: false,
    viewUrl: 'http://stash.local/scenes/local-scene-1',
    ...overrides,
  };
}

@Component({
  standalone: true,
  template: '<p>Scene route</p>',
})
class SceneRouteStubComponent {}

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

describe('HomePageComponent', () => {
  afterEach(() => {
    TestBed.resetTestingModule();
    window.history.replaceState({}, '');
  });

  function buildTestRails(): HomeRailConfig[] {
    return [
      {
        id: 'rail-stashdb',
        key: null,
        kind: 'CUSTOM',
        source: 'STASHDB',
        contentType: 'SCENES',
        title: 'Discovery Rail',
        subtitle: 'StashDB discovery',
        enabled: true,
        sortOrder: 0,
        editable: true,
        deletable: true,
        config: {
          sort: 'DATE',
          direction: 'DESC',
          favorites: 'ALL',
          tagIds: ['tag-1'],
          tagNames: ['Tag One'],
          tagMode: 'AND',
          studioIds: ['studio-1'],
          studioNames: ['Studio One'],
          limit: 16,
        },
      },
      {
        id: 'rail-stash',
        key: null,
        kind: 'CUSTOM',
        source: 'STASH',
        contentType: 'SCENES',
        title: 'Library Rail',
        subtitle: 'Local Stash browsing',
        enabled: true,
        sortOrder: 1,
        editable: true,
        deletable: true,
        config: {
          sort: 'CREATED_AT',
          direction: 'DESC',
          titleQuery: 'archive',
          tagIds: ['tag-2'],
          tagNames: ['Tag Two'],
          tagMode: 'OR',
          studioIds: ['studio-2'],
          studioNames: ['Archive'],
          favoritePerformersOnly: true,
          favoriteStudiosOnly: true,
          favoriteTagsOnly: true,
          limit: 16,
        },
      },
    ];
  }

  function buildTestServices(options?: {
    discoverFeed?: ScenesFeedResponse;
    catalogFeed?: () => Observable<ScenesFeedResponse>;
    rails?: HomeRailConfig[];
    homeRailItemsById?: Record<string, HomeRailContentResponse>;
    runtimeHealth?: RuntimeHealthResponse;
    setupStatus?: SetupStatusResponse;
  }) {
    const rails = options?.rails ?? buildTestRails();
    const homeRailItemsById: Record<string, HomeRailContentResponse> =
      options?.homeRailItemsById ?? {
        'rail-stash': {
          items: [buildRailItem()],
          message: null,
        },
      };
    const discoverService = {
      getScenesFeed: vi
        .fn()
        .mockImplementation(
          options?.catalogFeed ?? (() => of(options?.discoverFeed ?? buildDiscoverFeed())),
        ),
      searchSceneTags: vi.fn().mockReturnValue(of([])),
      searchPerformerStudios: vi.fn().mockReturnValue(of([])),
      getSceneRequestOptions: vi.fn().mockReturnValue(of(null)),
      submitSceneRequest: vi.fn().mockReturnValue(of(null)),
    };
    const homeService = {
      getRails: vi.fn().mockReturnValue(of(rails)),
      getRailItems: vi.fn().mockImplementation((id: string) => of(homeRailItemsById[id])),
      searchStashTags: vi.fn().mockReturnValue(of([])),
      searchStashStudios: vi.fn().mockReturnValue(of([])),
      updateRails: vi.fn(),
      createRail: vi.fn(),
      updateRail: vi.fn(),
      deleteRail: vi.fn(),
    };
    const runtimeHealthService = {
      ensureStarted: vi.fn(),
      status: signal(options?.runtimeHealth ?? HEALTHY_RUNTIME_HEALTH).asReadonly(),
    };
    const setupStatusStore = {
      status: signal(options?.setupStatus ?? buildSetupStatus()),
      sync: vi.fn(),
    };

    return {
      discoverService,
      homeService,
      runtimeHealthService,
      setupStatusStore,
      providers: [
        {
          provide: DiscoverService,
          useValue: discoverService,
        },
        {
          provide: HomeService,
          useValue: homeService,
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
          provide: AppNotificationsService,
          useValue: {
            success: vi.fn(),
            error: vi.fn(),
            info: vi.fn(),
          },
        },
      ],
    };
  }

  async function flushHomeTimers(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  async function renderPage(options?: {
    discoverFeed?: ScenesFeedResponse;
    catalogFeed?: () => Observable<ScenesFeedResponse>;
    rails?: HomeRailConfig[];
    homeRailItemsById?: Record<string, HomeRailContentResponse>;
    runtimeHealth?: RuntimeHealthResponse;
    setupStatus?: SetupStatusResponse;
    initialQueryParams?: Record<string, string>;
    data?: object;
  }) {
    TestBed.resetTestingModule();
    window.history.replaceState({}, '');
    const services = buildTestServices(options);

    await TestBed.configureTestingModule({
      imports: [HomePageComponent],
      providers: [
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: {
              data: options?.data,
              paramMap: convertToParamMap({}),
              queryParamMap: convertToParamMap(options?.initialQueryParams ?? {}),
            },
          },
        },
        ...services.providers,
      ],
    }).compileComponents();

    const fixture = TestBed.createComponent(HomePageComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    return {
      fixture,
      discoverService: services.discoverService,
      homeService: services.homeService,
      runtimeHealthService: services.runtimeHealthService,
    };
  }

  async function renderHomeAtUrl(
    url: string,
    options?: {
      discoverFeed?: ScenesFeedResponse;
      catalogFeed?: () => Observable<ScenesFeedResponse>;
      rails?: HomeRailConfig[];
      homeRailItemsById?: Record<string, HomeRailContentResponse>;
      runtimeHealth?: RuntimeHealthResponse;
      setupStatus?: SetupStatusResponse;
    },
  ) {
    TestBed.resetTestingModule();
    window.history.replaceState({}, '');
    const services = buildTestServices(options);

    await TestBed.configureTestingModule({
      providers: [
        provideRouter([
          { path: 'home', component: HomePageComponent },
          { path: 'scene/:stashId', component: SceneRouteStubComponent },
        ]),
        ...services.providers,
      ],
    }).compileComponents();

    const harness = await RouterTestingHarness.create();
    const replaceState = vi.spyOn(TestBed.inject(Location), 'replaceState');
    const component = (await harness.navigateByUrl(url, HomePageComponent)) as any;
    await harness.fixture.whenStable();

    return { harness, component, replaceState, ...services };
  }

  function railSectionIn(root: HTMLElement, title: string): HTMLElement {
    const sections = Array.from(root.querySelectorAll('.rail-section') as NodeListOf<HTMLElement>);
    const section = sections.find(
      (candidate) =>
        candidate.querySelector('h2')?.textContent?.replace(/\s+/g, ' ').trim() === title,
    );

    expect(section).toBeTruthy();
    return section as HTMLElement;
  }

  function railTitlesIn(root: HTMLElement): string[] {
    return Array.from(root.querySelectorAll('.rail-section h2')).map(
      (heading) => heading.textContent?.replace(/\s+/g, ' ').trim() ?? '',
    );
  }

  function railSectionByTitle(
    fixture: ComponentFixture<HomePageComponent>,
    title: string,
  ): HTMLElement {
    return railSectionIn(fixture.nativeElement as HTMLElement, title);
  }

  function domRect(left: number, right: number, top: number, bottom: number): DOMRect {
    return {
      x: left,
      y: top,
      left,
      right,
      top,
      bottom,
      width: right - left,
      height: bottom - top,
      toJSON: () => ({}),
    } as DOMRect;
  }

  function restoreOwnProperty(target: object, key: string, descriptor?: PropertyDescriptor): void {
    if (descriptor) {
      Object.defineProperty(target, key, descriptor);
    } else {
      Reflect.deleteProperty(target, key);
    }
  }

  interface RailGeometryOptions {
    viewportLeft: number;
    viewportWidth: number;
    cardLeftInContent: number;
    cardWidth: number;
    cardTop: number;
    cardHeight: number;
    maxScroll: number;
    initialScrollLeft: number;
    initialScrollY?: number;
    scrollY?: () => number;
  }

  /**
   * Installs a realistic rail layout so the restore path runs against a card that
   * can genuinely be clipped instead of jsdom's all-zero geometry.
   */
  function installRailGeometry(root: HTMLElement, title: string, options: RailGeometryOptions) {
    const viewport = railSectionIn(root, title).querySelector('.rail-viewport') as HTMLElement;
    const card = viewport.querySelector('[data-home-rail-card]') as HTMLElement;
    expect(viewport).toBeTruthy();
    expect(card).toBeTruthy();

    const baseScrollY = options.initialScrollY ?? 0;
    const readScrollY = options.scrollY ?? (() => baseScrollY);
    let scrollLeft = options.initialScrollLeft;
    const viewportRect = (): DOMRect =>
      domRect(options.viewportLeft, options.viewportLeft + options.viewportWidth, 100, 300);
    const cardRect = (): DOMRect => {
      const left = options.viewportLeft + options.cardLeftInContent - scrollLeft;
      // The card moves with the document, so its viewport rect follows window scroll.
      const top = options.cardTop - (readScrollY() - baseScrollY);
      return domRect(left, left + options.cardWidth, top, top + options.cardHeight);
    };

    const originalViewportRect = viewport.getBoundingClientRect;
    const originalCardRect = card.getBoundingClientRect;
    const clientWidth = Object.getOwnPropertyDescriptor(viewport, 'clientWidth');
    const scrollWidth = Object.getOwnPropertyDescriptor(viewport, 'scrollWidth');
    const scrollLeftDescriptor = Object.getOwnPropertyDescriptor(viewport, 'scrollLeft');

    Object.defineProperty(viewport, 'clientWidth', {
      configurable: true,
      get: () => options.viewportWidth,
    });
    Object.defineProperty(viewport, 'scrollWidth', {
      configurable: true,
      get: () => options.maxScroll + options.viewportWidth,
    });
    Object.defineProperty(viewport, 'scrollLeft', {
      configurable: true,
      get: () => scrollLeft,
      set: (value: number) => {
        scrollLeft = Math.min(Math.max(0, value), options.maxScroll);
      },
    });
    viewport.getBoundingClientRect = viewportRect;
    card.getBoundingClientRect = cardRect;

    return {
      viewport,
      card,
      scrollLeft: () => scrollLeft,
      isCardFullyVisible: () => {
        const rail = viewportRect();
        const target = cardRect();
        return target.left >= rail.left && target.right <= rail.right;
      },
      restore: () => {
        viewport.getBoundingClientRect = originalViewportRect;
        card.getBoundingClientRect = originalCardRect;
        restoreOwnProperty(viewport, 'clientWidth', clientWidth);
        restoreOwnProperty(viewport, 'scrollWidth', scrollWidth);
        restoreOwnProperty(viewport, 'scrollLeft', scrollLeftDescriptor);
      },
    };
  }

  interface ViewportMetrics {
    scrollY: () => number;
    scrollCalls: () => Array<{ top: number | undefined; behavior: string | undefined }>;
    restore: () => void;
  }

  /** Stubs the document scroller and viewport height used by the visibility band. */
  function installViewportMetrics(
    options: { viewportHeight?: number; initialScrollY?: number; scrollHeight?: number } = {},
  ): ViewportMetrics {
    const viewportHeight = options.viewportHeight ?? 900;
    const scrollHeight = options.scrollHeight ?? 2400;
    let scrollY = options.initialScrollY ?? 0;
    const scrollCalls: Array<{ top: number | undefined; behavior: string | undefined }> = [];

    const innerHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight');
    const scrollYDescriptor = Object.getOwnPropertyDescriptor(window, 'scrollY');
    const scrollTo = Object.getOwnPropertyDescriptor(window, 'scrollTo');
    const documentScrollHeight = Object.getOwnPropertyDescriptor(
      document.documentElement,
      'scrollHeight',
    );

    Object.defineProperty(window, 'innerHeight', { configurable: true, get: () => viewportHeight });
    Object.defineProperty(window, 'scrollY', { configurable: true, get: () => scrollY });
    Object.defineProperty(document.documentElement, 'scrollHeight', {
      configurable: true,
      get: () => scrollHeight,
    });
    Object.defineProperty(window, 'scrollTo', {
      configurable: true,
      writable: true,
      value: (first: ScrollToOptions | number, second?: number) => {
        if (typeof first === 'object' && first !== null) {
          scrollCalls.push({ top: first.top, behavior: first.behavior });
          if (typeof first.top === 'number') {
            scrollY = first.top;
          }
          return;
        }
        scrollCalls.push({ top: second, behavior: 'auto' });
        if (typeof second === 'number') {
          scrollY = second;
        }
      },
    });

    return {
      scrollY: () => scrollY,
      scrollCalls: () => [...scrollCalls],
      restore: () => {
        restoreOwnProperty(window, 'innerHeight', innerHeight);
        restoreOwnProperty(window, 'scrollY', scrollYDescriptor);
        restoreOwnProperty(window, 'scrollTo', scrollTo);
        restoreOwnProperty(document.documentElement, 'scrollHeight', documentScrollHeight);
      },
    };
  }

  /** Makes the phone-only fixed bottom navigation observable to hit testing. */
  function installFixedBottomNavigation(options: { viewportHeight: number; navTop: number }) {
    const nav = document.createElement('nav');
    nav.style.position = 'fixed';
    nav.getBoundingClientRect = () => domRect(0, 390, options.navTop, options.viewportHeight);
    document.body.appendChild(nav);

    const elementsFromPoint = Object.getOwnPropertyDescriptor(document, 'elementsFromPoint');
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      writable: true,
      value: (_x: number, y: number) => (y > options.navTop ? [nav] : []),
    });

    return {
      nav,
      restore: () => {
        nav.remove();
        restoreOwnProperty(document, 'elementsFromPoint', elementsFromPoint);
      },
    };
  }

  /**
   * Writes the internal one-shot browser-Back marker Home reads on a return, then
   * hands back the two controlled rail feeds so a test can release the held rail
   * after the reader acts.
   */
  async function renderPendingReturnFixture() {
    const catalog = buildTestRails()[0]!;
    const targetFeed = new Subject<ScenesFeedResponse>();
    const laterFeed = new Subject<ScenesFeedResponse>();
    const cardId = 'tpdb-target';
    let requested = 0;
    const { fixture, discoverService } = await renderPage({
      data: readyDiscoveryData,
      rails: [
        { ...catalog, id: 'rail-target', title: 'Target Rail', sortOrder: 0 },
        { ...catalog, id: 'rail-later', title: 'Later Rail', sortOrder: 1 },
      ],
      catalogFeed: () => (requested++ === 0 ? targetFeed : laterFeed),
    });
    const component = fixture.componentInstance as any;
    writeReturnMarker({ railId: 'rail-target', cardId, scrollLeft: 0, scrollTop: 0 });
    component.consumeHomeReturnState();

    return {
      fixture,
      component,
      discoverService,
      targetFeed,
      laterFeed,
      returnFeed: () => buildDiscoverFeed([buildDiscoveryItem({ id: cardId, source: 'TPDB' })]),
    };
  }

  function writeReturnMarker(target: {
    railId: string;
    cardId: string;
    scrollLeft: number;
    scrollTop: number;
  }): void {
    window.history.replaceState({ 'stasharr.homeRailReturn': target }, '');
  }

  it('routes STASHDB rails to /scenes and STASH rails to /library', async () => {
    const { fixture, discoverService, runtimeHealthService } = await renderPage();

    expect(discoverService.getScenesFeed).toHaveBeenCalledWith(
      1,
      16,
      'DATE',
      'DESC',
      ['tag-1'],
      'AND',
      'ALL',
      ['studio-1'],
    );

    const discoveryLink = railSectionByTitle(fixture, 'Discovery Rail').querySelector(
      '.see-all-link',
    ) as HTMLAnchorElement | null;
    const libraryLink = railSectionByTitle(fixture, 'Library Rail').querySelector(
      '.see-all-link',
    ) as HTMLAnchorElement | null;

    expect(discoveryLink?.getAttribute('href')).toContain('/scenes');
    expect(discoveryLink?.getAttribute('href')).toContain('fav=ALL');
    expect(discoveryLink?.getAttribute('href')).toContain('tags=tag-1');
    expect(discoveryLink?.getAttribute('href')).toContain('studios=studio-1');

    expect(libraryLink?.getAttribute('href')).toContain('/library');
    expect(libraryLink?.getAttribute('href')).toContain('sort=CREATED_AT');
    expect(libraryLink?.getAttribute('href')).toContain('dir=DESC');
    expect(libraryLink?.getAttribute('href')).toContain('query=archive');
    expect(libraryLink?.getAttribute('href')).toContain('favoritePerformersOnly=1');
    expect(libraryLink?.getAttribute('href')).toContain('favoriteStudiosOnly=1');
    expect(libraryLink?.getAttribute('href')).toContain('favoriteTagsOnly=1');
    expect(libraryLink?.getAttribute('href')).toContain('tags=tag-2');
    expect(libraryLink?.getAttribute('href')).toContain('studios=studio-2');
    expect(runtimeHealthService.ensureStarted).toHaveBeenCalledTimes(1);
  });

  it('renders Home rails through the shared scene card and preserves request routing', async () => {
    const { fixture } = await renderPage();
    const component = fixture.componentInstance as any;
    const cards = fixture.nativeElement.querySelectorAll('app-scene-card');
    expect(fixture.nativeElement.querySelector('.hero-shell')).toBeNull();
    const shortcuts = fixture.nativeElement.querySelector('nav[aria-label="Home shortcuts"]');
    expect(shortcuts?.textContent).toContain('Browse scenes');
    expect(shortcuts?.textContent).not.toContain('Search scenes');
    expect(shortcuts?.textContent).toContain('Requests needing attention');
    expect(shortcuts?.textContent).toContain('Customize Home');
    const discoverySection = railSectionByTitle(fixture, 'Discovery Rail');
    const librarySection = railSectionByTitle(fixture, 'Library Rail');
    const requestButton = discoverySection.querySelector(
      '.request-cta',
    ) as HTMLButtonElement | null;
    const libraryLink = librarySection.querySelector(
      '.media-link-stretch',
    ) as HTMLAnchorElement | null;

    expect(cards).toHaveLength(2);
    expect(libraryLink?.getAttribute('href')).toBe('http://stash.local/scenes/local-scene-1');
    expect(component.requestModalOpen()).toBe(false);

    requestButton?.click();

    expect(component.requestModalOpen()).toBe(true);
    expect(component.requestContext()).toEqual({
      id: 'stashdb-scene-1',
      title: 'Discovery Scene',
      imageUrl: 'http://cdn.local/discovery.jpg',
    });
  });

  it('limits custom rail creation to Catalog and Stash and removes hybrid-only controls', async () => {
    const { fixture } = await renderPage();
    const component = fixture.componentInstance as any;

    component.openEditor();
    component.openCreateRailForm();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(component.sourceOptions.map((option: { value: string }) => option.value)).toEqual([
      'STASHDB',
      'STASH',
    ]);
    expect(fixture.nativeElement.textContent).not.toContain('Hybrid');
    expect(fixture.nativeElement.querySelector('#home-rail-hybrid-favorites')).toBeNull();
    expect(fixture.nativeElement.querySelector('#home-rail-library-availability')).toBeNull();

    component.updateRailSource('STASH');
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('#home-rail-hybrid-favorites')).toBeNull();
    expect(fixture.nativeElement.querySelector('#home-rail-library-availability')).toBeNull();
  });

  it('guides first-run users when Home rails have no data yet', async () => {
    const { fixture } = await renderPage({
      discoverFeed: buildDiscoverFeed([]),
      homeRailItemsById: {
        'rail-stash': {
          items: [],
          message: null,
        },
      },
    });

    const text = fixture.nativeElement.textContent ?? '';

    expect(text).toContain('Home is waiting for useful scene data');
    expect(text).toContain('Run the initial indexing sync');
    expect(text).toContain('Open Indexing');
    expect(text).toContain('Browse scenes');
  });

  it('links TPDB catalog cards through a qualified internal scene route without request or external tab', async () => {
    const { fixture, discoverService } = await renderPage({
      discoverFeed: buildDiscoverFeed([
        buildDiscoveryItem({
          id: 'stashdb-scene-1',
          title: 'StashDB Scene',
          source: 'STASHDB',
        }),
        buildDiscoveryItem({
          id: 'fansdb:scene-2',
          title: 'FansDB Scene',
          source: 'FANSDB',
        }),
        buildDiscoveryItem({
          id: '98765',
          title: 'Unqualified TPDB Scene',
          source: 'TPDB',
          requestable: true,
        }),
        buildDiscoveryItem({
          id: 'tpdb:9001',
          title: 'Qualified TPDB Scene',
          source: 'TPDB',
          requestable: true,
        }),
      ]),
    });

    const section = railSectionByTitle(fixture, 'Discovery Rail');
    const cardById = (id: string): HTMLElement => {
      const card = Array.from(section.querySelectorAll<HTMLElement>('app-scene-card')).find(
        (candidate) => candidate.dataset['homeRailCard'] === id,
      );
      expect(card).toBeTruthy();
      return card as HTMLElement;
    };
    const pathOf = (card: HTMLElement): string => {
      const link = card.querySelector('.media-link-stretch') as HTMLAnchorElement | null;
      expect(link).toBeTruthy();
      return decodeURIComponent(
        new URL(link?.getAttribute('href') ?? '', 'http://home.test').pathname,
      );
    };

    expect(pathOf(cardById('stashdb-scene-1'))).toBe('/scene/stashdb-scene-1');
    expect(pathOf(cardById('fansdb:scene-2'))).toBe('/scene/fansdb:scene-2');

    const unqualifiedTpdb = cardById('98765');
    const qualifiedTpdb = cardById('tpdb:9001');
    expect(pathOf(unqualifiedTpdb)).toBe('/scene/tpdb:98765');
    expect(pathOf(qualifiedTpdb)).toBe('/scene/tpdb:9001');

    const tpdbLink = qualifiedTpdb.querySelector('.media-link-stretch') as HTMLAnchorElement | null;
    expect(tpdbLink?.tagName).toBe('A');
    expect(tpdbLink?.getAttribute('target')).toBeNull();
    expect(tpdbLink?.getAttribute('rel')).toBeNull();
    expect(tpdbLink?.tabIndex).toBe(0);
    expect(qualifiedTpdb.querySelector('.request-cta')).toBeNull();
    expect(unqualifiedTpdb.querySelector('.request-cta')).toBeNull();
    expect(section.querySelector('a[target="_blank"]')).toBeNull();

    const returnTo = new URL(
      tpdbLink?.getAttribute('href') ?? '',
      'http://home.test',
    ).searchParams.get('returnTo');
    expect(returnTo?.startsWith('/home?')).toBe(true);
    expect(returnTo).not.toContain('//');
    const returnParams = new URLSearchParams(returnTo?.split('?')[1] ?? '');
    expect(returnParams.get('rail')).toBe('rail-stashdb');
    expect(returnParams.get('card')).toBe('tpdb:9001');

    expect(discoverService.getSceneRequestOptions).not.toHaveBeenCalled();
    expect(discoverService.submitSceneRequest).not.toHaveBeenCalled();
  });

  it('ignores return state for a rail or card that is missing from Home', async () => {
    const { fixture } = await renderPage({
      initialQueryParams: {
        rail: 'rail-missing',
        card: 'missing-card',
        scroll: '180',
      },
    });
    const component = fixture.componentInstance as any;

    await flushHomeTimers();
    fixture.detectChanges();

    expect(component.pendingRailReturn).toBeNull();
    expect(fixture.nativeElement.querySelector('[data-home-rail-card="missing-card"]')).toBeNull();
    expect(document.activeElement).not.toBe(
      fixture.nativeElement.querySelector('.media-link-stretch'),
    );
  });

  it('keeps local Stash cards external only when the Stash URL is usable', async () => {
    const { fixture } = await renderPage({
      homeRailItemsById: {
        'rail-stash': {
          items: [
            buildRailItem(),
            buildRailItem({
              id: 'local-scene-2',
              title: 'No URL Scene',
              viewUrl: null,
            }),
          ],
          message: null,
        },
      },
    });

    const section = railSectionByTitle(fixture, 'Library Rail');
    const cards = Array.from(section.querySelectorAll<HTMLElement>('app-scene-card'));
    const withUrl = cards.find(
      (card) => card.dataset['homeRailCard'] === 'local-scene-1',
    ) as HTMLElement;
    const withoutUrl = cards.find(
      (card) => card.dataset['homeRailCard'] === 'local-scene-2',
    ) as HTMLElement;

    const withUrlLink = withUrl.querySelector('.media-link-stretch') as HTMLAnchorElement | null;
    const withoutUrlLink = withoutUrl.querySelector(
      '.media-link-stretch',
    ) as HTMLAnchorElement | null;

    expect(withUrlLink?.getAttribute('href')).toBe('http://stash.local/scenes/local-scene-1');
    expect(withUrlLink?.getAttribute('target')).toBe('_blank');
    expect(withoutUrlLink).toBeTruthy();
    expect(withoutUrlLink?.getAttribute('href')).toBeNull();
  });

  it('restores the originating rail, card scroll and focus once, then stays clean on a new Home visit', async () => {
    const { harness, component, replaceState } = await renderHomeAtUrl(
      '/home?rail=rail-stash&card=local-scene-1&scroll=240',
    );

    await flushHomeTimers();
    harness.fixture.detectChanges();

    const root = harness.routeDebugElement?.nativeElement as HTMLElement;
    const viewport = railSectionIn(root, 'Library Rail').querySelector(
      '.rail-viewport',
    ) as HTMLElement;
    const restoredCard = Array.from(
      viewport.querySelectorAll<HTMLElement>('[data-home-rail-card]'),
    ).find((candidate) => candidate.dataset['homeRailCard'] === 'local-scene-1');
    const restoredLink = restoredCard?.querySelector(
      '.media-link-stretch',
    ) as HTMLAnchorElement | null;

    expect(viewport.scrollLeft).toBe(240);
    expect(document.activeElement).toBe(restoredLink);
    expect(component.pendingRailReturn).toBeNull();
    expect(replaceState).toHaveBeenCalled();
    expect(replaceState.mock.calls[replaceState.mock.calls.length - 1]?.[0]).toBe('/home');

    await harness.navigateByUrl('/scene/tpdb:9001');
    await harness.navigateByUrl('/home');
    await harness.fixture.whenStable();
    await flushHomeTimers();
    harness.fixture.detectChanges();

    const freshRoot = harness.routeDebugElement?.nativeElement as HTMLElement;
    const freshViewport = railSectionIn(freshRoot, 'Library Rail').querySelector(
      '.rail-viewport',
    ) as HTMLElement;
    const freshLink = freshViewport.querySelector(
      '.media-link-stretch',
    ) as HTMLAnchorElement | null;

    expect(freshViewport.scrollLeft).toBe(0);
    expect(document.activeElement).not.toBe(freshLink);
  });

  it('records a one-shot departure marker when a rail card is activated from the keyboard', async () => {
    const { fixture } = await renderPage();
    const component = fixture.componentInstance as any;
    const section = railSectionByTitle(fixture, 'Discovery Rail');
    const link = section.querySelector('.media-link-stretch') as HTMLAnchorElement | null;

    expect(link?.tagName).toBe('A');
    expect(link?.tabIndex).toBe(0);
    expect(link?.getAttribute('target')).toBeNull();
    link?.focus();
    expect(document.activeElement).toBe(link);

    component.rememberRailCardActivation(
      'rail-stashdb',
      { id: 'stashdb-scene-1', source: 'STASHDB' },
      {
        button: 0,
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        target: link,
      } as unknown as MouseEvent,
    );

    const state = window.history.state as Record<string, unknown> | null;
    expect(state?.['stasharr.homeRailReturn']).toEqual({
      railId: 'rail-stashdb',
      cardId: 'stashdb-scene-1',
      scrollLeft: 0,
      scrollTop: 0,
    });
  });

  it('writes the departure marker from the rendered link before navigation takes over', async () => {
    const { harness } = await renderHomeAtUrl('/home');
    await flushHomeTimers();
    harness.fixture.detectChanges();

    const root = harness.routeDebugElement?.nativeElement as HTMLElement;
    const link = railSectionIn(root, 'Discovery Rail').querySelector(
      '.media-link-stretch',
    ) as HTMLAnchorElement;
    const order: string[] = [];
    const originalReplaceState = window.history.replaceState.bind(window.history);
    const replaceState = vi
      .spyOn(window.history, 'replaceState')
      .mockImplementation((state, title, url) => {
        order.push('marker');
        originalReplaceState(state, title, url);
      });

    // RouterLink runs on the anchor itself. A same-document navigation can complete
    // there, so anything listening later in the bubble path never runs.
    link.addEventListener('click', () => order.push('link'));

    try {
      link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));

      expect(replaceState).toHaveBeenCalled();
      expect(order[0]).toBe('marker');
      expect(order).toContain('link');
      const state = window.history.state as Record<string, unknown> | null;
      expect(state?.['stasharr.homeRailReturn']).toEqual({
        railId: 'rail-stashdb',
        cardId: 'stashdb-scene-1',
        scrollLeft: 0,
        scrollTop: 0,
      });
    } finally {
      replaceState.mockRestore();
    }
  });

  it('records the departure marker even when navigation destroys Home inside the link handler', async () => {
    const { harness } = await renderHomeAtUrl('/home');
    await flushHomeTimers();
    harness.fixture.detectChanges();

    const root = harness.routeDebugElement?.nativeElement as HTMLElement;
    const link = railSectionIn(root, 'Discovery Rail').querySelector(
      '.media-link-stretch',
    ) as HTMLAnchorElement;
    let destroyedDuringActivation = false;
    link.addEventListener('click', () => {
      // Stands in for the router tearing the departing page down synchronously.
      harness.fixture.destroy();
      destroyedDuringActivation = true;
    });

    link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));

    expect(destroyedDuringActivation).toBe(true);
    const state = window.history.state as Record<string, unknown> | null;
    expect(state?.['stasharr.homeRailReturn']).toEqual({
      railId: 'rail-stashdb',
      cardId: 'stashdb-scene-1',
      scrollLeft: 0,
      scrollTop: 0,
    });
  });

  it('ignores request and modified activations when writing the departure marker', async () => {
    const { harness, component } = await renderHomeAtUrl('/home');
    await flushHomeTimers();
    harness.fixture.detectChanges();

    const root = harness.routeDebugElement?.nativeElement as HTMLElement;
    const discovery = railSectionIn(root, 'Discovery Rail');
    const link = discovery.querySelector('.media-link-stretch') as HTMLAnchorElement;
    const requestButton = discovery.querySelector('.request-cta') as HTMLButtonElement | null;

    try {
      requestButton?.click();
      expect(
        (window.history.state as Record<string, unknown> | null)?.['stasharr.homeRailReturn'],
      ).toBeUndefined();

      link.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ctrlKey: true }),
      );
      expect(
        (window.history.state as Record<string, unknown> | null)?.['stasharr.homeRailReturn'],
      ).toBeUndefined();

      link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 1 }));
      expect(
        (window.history.state as Record<string, unknown> | null)?.['stasharr.homeRailReturn'],
      ).toBeUndefined();
    } finally {
      component.onRequestModalClosed();
    }
  });

  it('keeps the saved rail offset when the restored card is already fully visible', async () => {
    const { harness } = await renderHomeAtUrl(
      '/home?rail=rail-stash&card=local-scene-1&scroll=240',
    );
    const root = harness.routeDebugElement?.nativeElement as HTMLElement;
    const geometry = installRailGeometry(root, 'Library Rail', {
      viewportLeft: 13,
      viewportWidth: 360,
      cardLeftInContent: 253,
      cardWidth: 304,
      cardTop: 420,
      cardHeight: 190,
      maxScroll: 2400,
      initialScrollLeft: 240,
    });

    await flushHomeTimers();
    harness.fixture.detectChanges();

    expect(geometry.scrollLeft()).toBe(240);
    expect(geometry.isCardFullyVisible()).toBe(true);
    geometry.restore();
  });

  it('centres a partly visible restored card and lifts it above the bottom navigation', async () => {
    const { harness } = await renderHomeAtUrl(
      '/home?rail=rail-stash&card=local-scene-1&scroll=2219',
    );
    const root = harness.routeDebugElement?.nativeElement as HTMLElement;
    const viewport = installViewportMetrics({ viewportHeight: 844, initialScrollY: 223 });
    const geometry = installRailGeometry(root, 'Library Rail', {
      viewportLeft: 13,
      viewportWidth: 360,
      cardLeftInContent: 2400,
      cardWidth: 304,
      cardTop: 653,
      cardHeight: 190,
      maxScroll: 2600,
      initialScrollLeft: 2219,
      initialScrollY: 223,
      scrollY: viewport.scrollY,
    });
    const nav = installFixedBottomNavigation({ viewportHeight: 844, navTop: 745 });

    try {
      await flushHomeTimers();
      await flushHomeTimers();
      harness.fixture.detectChanges();

      expect(geometry.isCardFullyVisible()).toBe(true);
      expect(geometry.scrollLeft()).toBe(2372);
      const cardRect = geometry.card.getBoundingClientRect();
      expect(cardRect.bottom).toBeLessThanOrEqual(745);
      expect(cardRect.top).toBeGreaterThanOrEqual(0);
      expect(viewport.scrollCalls()).toEqual([{ top: 321, behavior: 'instant' }]);
      const link = geometry.card.querySelector('.media-link-stretch');
      expect(document.activeElement).toBe(link);

      // A later flush must not scroll or focus again.
      await flushHomeTimers();
      expect(viewport.scrollCalls()).toHaveLength(1);
    } finally {
      nav.restore();
      geometry.restore();
      viewport.restore();
    }
  });

  it('fully reveals a clipped card when its primary link receives keyboard focus', async () => {
    const { harness } = await renderHomeAtUrl('/home');
    await flushHomeTimers();
    harness.fixture.detectChanges();

    const root = harness.routeDebugElement?.nativeElement as HTMLElement;
    const viewport = installViewportMetrics({ viewportHeight: 844, initialScrollY: 223 });
    const geometry = installRailGeometry(root, 'Discovery Rail', {
      viewportLeft: 13,
      viewportWidth: 360,
      cardLeftInContent: 2400,
      cardWidth: 304,
      cardTop: 653,
      cardHeight: 190,
      maxScroll: 2600,
      initialScrollLeft: 2219,
      initialScrollY: 223,
      scrollY: viewport.scrollY,
    });
    const nav = installFixedBottomNavigation({ viewportHeight: 844, navTop: 745 });

    try {
      const link = geometry.card.querySelector('.media-link-stretch') as HTMLAnchorElement;
      link.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));

      expect(geometry.isCardFullyVisible()).toBe(true);
      expect(geometry.scrollLeft()).toBe(2372);
      expect(viewport.scrollCalls()).toEqual([{ top: 321, behavior: 'instant' }]);
    } finally {
      nav.restore();
      geometry.restore();
      viewport.restore();
    }
  });

  it('uses the configured TPDB catalog explicitly for both rail requests and fallback links', async () => {
    const catalog = buildTestRails()[0]!;
    if (catalog.source !== 'STASHDB') throw new Error('Expected catalog rail');
    const { fixture, discoverService } = await renderPage({
      data: readyDiscoveryData,
      rails: [{ ...catalog, config: { ...catalog.config, sort: 'POPULARITY' } }],
      discoverFeed: { ...buildDiscoverFeed(), limited: true, totalKind: 'UNKNOWN' },
    });
    expect(discoverService.getScenesFeed).toHaveBeenCalledExactlyOnceWith(
      1,
      16,
      'DATE',
      'DESC',
      ['tag-1'],
      'AND',
      'ALL',
      ['studio-1'],
      undefined,
      undefined,
      'TPDB',
    );

    const rail = railSectionIn(fixture.nativeElement, 'Discovery Rail');
    const link = rail.querySelector('.see-all-link') as HTMLAnchorElement;
    const url = new URL(link.href);
    expect(url.pathname).toBe('/scenes');
    expect(url.searchParams.get('source')).toBe('TPDB');
    expect(url.searchParams.get('sort')).toBe('DATE');
    expect(rail.textContent).toContain('Stored catalog rails use Release Date.');
    expect(rail.textContent).toContain('Partial results.');
    expect(rail.textContent).toContain('Total scenes: unknown.');
  });

  it('limits concurrent Home loads to three and starts the next rail after a failure', async () => {
    const catalog = buildTestRails()[0]!;
    const responses = Array.from({ length: 5 }, () => new Subject<ScenesFeedResponse>());
    let requested = 0;
    const { fixture, discoverService } = await renderPage({
      data: readyDiscoveryData,
      rails: responses.map((_, index) => ({
        ...catalog,
        id: `rail-${index}`,
        title: `Rail ${index}`,
        sortOrder: index,
      })),
      catalogFeed: () => responses[requested++]!,
    });
    expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(3);

    responses[0]!.error(new Error('Provider failed'));
    expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(4);
    responses[1]!.next(buildDiscoverFeed());
    responses[1]!.complete();
    expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(5);

    for (const response of responses.slice(2)) {
      response.next(buildDiscoverFeed());
      response.complete();
    }

    fixture.detectChanges();
    expect(railSectionIn(fixture.nativeElement, 'Rail 0').textContent).toContain(
      'Unable to load rail 0 right now.',
    );
    expect(
      railSectionIn(fixture.nativeElement, 'Rail 4').querySelector('app-scene-card'),
    ).toBeTruthy();
  });

  it('keeps a saved rail with excessive TPDB filters blocked and labels the unfiltered recovery link', async () => {
    const catalog = buildTestRails()[0]!;
    if (catalog.source !== 'STASHDB') throw new Error('Expected catalog rail');
    const { fixture, discoverService } = await renderPage({
      data: readyDiscoveryData,
      rails: [{ ...catalog, config: { ...catalog.config, tagIds: ['tpdb:first', 'tpdb:second'] } }],
    });
    expect(discoverService.getScenesFeed).not.toHaveBeenCalled();
    const rail = railSectionIn(fixture.nativeElement, 'Discovery Rail');
    expect(rail.textContent).toContain('Choose at most 1 tag filter.');
    const link = rail.querySelector('.see-all-link') as HTMLAnchorElement;
    expect(link.textContent).toContain('Browse with filters cleared');
    const url = new URL(link.href);
    expect(url.searchParams.get('source')).toBe('TPDB');
    expect(url.searchParams.has('tags')).toBe(false);
  });

  it('populates healthy rails in configured order while a slower sibling is still loading', async () => {
    const catalog = buildTestRails()[0]!;
    if (catalog.source !== 'STASHDB') throw new Error('Expected catalog rail');
    const fast = new Subject<ScenesFeedResponse>();
    const slow = new Subject<ScenesFeedResponse>();
    let requested = 0;
    const { fixture } = await renderPage({
      data: readyDiscoveryData,
      rails: [
        { ...catalog, id: 'rail-fast', title: 'Fast Rail', sortOrder: 0 },
        { ...catalog, id: 'rail-slow', title: 'Slow Rail', sortOrder: 1 },
      ],
      catalogFeed: () => (requested++ === 0 ? fast : slow),
    });
    const root = fixture.nativeElement as HTMLElement;

    expect(railTitlesIn(root)).toEqual(['Fast Rail', 'Slow Rail']);
    expect(railSectionIn(root, 'Fast Rail').textContent).toContain('Loading scenes...');
    expect(railSectionIn(root, 'Slow Rail').textContent).toContain('Loading scenes...');
    expect(fixture.nativeElement.textContent).not.toContain('No scenes matched this rail.');

    fast.next(buildDiscoverFeed([buildDiscoveryItem({ id: 'fast-scene', title: 'Fast Scene' })]));
    fast.complete();
    fixture.detectChanges();

    expect(railSectionIn(root, 'Fast Rail').querySelector('app-scene-card')?.textContent).toContain(
      'Fast Scene',
    );
    expect(railSectionIn(root, 'Fast Rail').textContent).not.toContain('Loading scenes...');
    expect(railSectionIn(root, 'Slow Rail').textContent).toContain('Loading scenes...');

    slow.next(buildDiscoverFeed([buildDiscoveryItem({ id: 'slow-scene', title: 'Slow Scene' })]));
    slow.complete();
    await flushHomeTimers();
    fixture.detectChanges();

    expect(railTitlesIn(root)).toEqual(['Fast Rail', 'Slow Rail']);
    expect(railSectionIn(root, 'Slow Rail').querySelector('app-scene-card')?.textContent).toContain(
      'Slow Scene',
    );
    expect(fixture.nativeElement.textContent).not.toContain('Loading scenes...');
  });

  it('keeps a failed rail local while a healthy sibling still populates', async () => {
    const catalog = buildTestRails()[0]!;
    const broken = new Subject<ScenesFeedResponse>();
    const healthy = new Subject<ScenesFeedResponse>();
    let requested = 0;
    const { fixture } = await renderPage({
      data: readyDiscoveryData,
      rails: [
        { ...catalog, id: 'rail-broken', title: 'Broken Rail', sortOrder: 0 },
        { ...catalog, id: 'rail-healthy', title: 'Healthy Rail', sortOrder: 1 },
      ],
      catalogFeed: () => (requested++ === 0 ? broken : healthy),
    });
    const root = fixture.nativeElement as HTMLElement;

    broken.error(new Error('Catalog provider failed'));
    healthy.next(
      buildDiscoverFeed([buildDiscoveryItem({ id: 'healthy-scene', title: 'Healthy Scene' })]),
    );
    healthy.complete();
    fixture.detectChanges();

    expect(railSectionIn(root, 'Broken Rail').textContent).toContain(
      'Unable to load broken rail right now.',
    );
    expect(
      railSectionIn(root, 'Healthy Rail').querySelector('app-scene-card')?.textContent,
    ).toContain('Healthy Scene');
    expect(railSectionIn(root, 'Healthy Rail').textContent).not.toContain('Unable to load');
    expect(railTitlesIn(root)).toEqual(['Broken Rail', 'Healthy Rail']);
  });

  it('recovers a failed rail on refresh and clears the previous error and loading state', async () => {
    const catalog = buildTestRails()[0]!;
    const firstAttempt = new Subject<ScenesFeedResponse>();
    let requested = 0;
    const { fixture } = await renderPage({
      data: readyDiscoveryData,
      rails: [{ ...catalog, id: 'rail-retry', title: 'Retry Rail', sortOrder: 0 }],
      catalogFeed: () =>
        requested++ === 0
          ? firstAttempt
          : of(buildDiscoverFeed([buildDiscoveryItem({ id: 'recovered', title: 'Recovered' })])),
    });
    const component = fixture.componentInstance as any;
    const root = fixture.nativeElement as HTMLElement;

    firstAttempt.error(new Error('Temporary provider failure'));
    fixture.detectChanges();
    expect(railSectionIn(root, 'Retry Rail').textContent).toContain(
      'Unable to load retry rail right now.',
    );
    expect(component.railLoadingById()).toEqual({});

    component.loadHome();
    fixture.detectChanges();
    await flushHomeTimers();
    fixture.detectChanges();

    expect(railSectionIn(root, 'Retry Rail').textContent).not.toContain('Unable to load');
    expect(
      railSectionIn(root, 'Retry Rail').querySelector('app-scene-card')?.textContent,
    ).toContain('Recovered');
    expect(component.railErrorsById()).toEqual({});
    expect(component.railLoadingById()).toEqual({});
  });

  it('cancels in-flight rail requests on refresh and ignores late results', async () => {
    const catalog = buildTestRails()[0]!;
    const stale = new Subject<ScenesFeedResponse>();
    let requested = 0;
    const { fixture, discoverService } = await renderPage({
      data: readyDiscoveryData,
      rails: [{ ...catalog, id: 'rail-refresh', title: 'Refresh Rail', sortOrder: 0 }],
      catalogFeed: () =>
        requested++ === 0
          ? stale
          : of(buildDiscoverFeed([buildDiscoveryItem({ id: 'fresh', title: 'Fresh Scene' })])),
    });
    const component = fixture.componentInstance as any;
    const root = fixture.nativeElement as HTMLElement;

    component.loadHome();
    await flushHomeTimers();
    fixture.detectChanges();

    expect(stale.observed).toBe(false);
    expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(2);

    stale.next(buildDiscoverFeed([buildDiscoveryItem({ id: 'stale', title: 'Stale Scene' })]));
    stale.complete();
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelectorAll('app-scene-card')).toHaveLength(1);
    expect(root.textContent).toContain('Fresh Scene');
    expect(root.textContent).not.toContain('Stale Scene');
    expect(component.railLoadingById()).toEqual({});
  });

  it('terminates cleanly when no rails are enabled', async () => {
    const rails = buildTestRails().map((rail) => ({ ...rail, enabled: false }));
    const { fixture, discoverService, homeService } = await renderPage({ rails });
    const component = fixture.componentInstance as any;

    expect(component.loading()).toBe(false);
    expect(component.railLoadingById()).toEqual({});
    expect(discoverService.getScenesFeed).not.toHaveBeenCalled();
    expect(homeService.getRailItems).not.toHaveBeenCalled();
    expect(fixture.nativeElement.textContent).toContain('No Home rails are enabled');
    expect(fixture.nativeElement.textContent).not.toContain('Loading scenes...');
  });

  it('replaces prior rail content and clears removed rails after a save', async () => {
    const catalog = buildTestRails()[0]!;
    const kept = { ...catalog, id: 'rail-kept', title: 'Kept Rail', sortOrder: 0 };
    const removed = { ...catalog, id: 'rail-removed', title: 'Removed Rail', sortOrder: 1 };
    const { fixture, homeService } = await renderPage({
      data: readyDiscoveryData,
      rails: [kept, removed],
      catalogFeed: () => of(buildDiscoverFeed([buildDiscoveryItem()])),
    });
    const component = fixture.componentInstance as any;
    const root = fixture.nativeElement as HTMLElement;

    expect(component.railItemsById()['rail-removed']).toBeDefined();
    homeService.updateRails.mockReturnValue(of([kept]));

    component.setDraftRailEnabled('rail-removed', false);
    component.saveRails();
    fixture.detectChanges();
    await flushHomeTimers();
    fixture.detectChanges();

    expect(component.savingRails()).toBe(false);
    expect(component.railItemsById()['rail-removed']).toBeUndefined();
    expect(root.textContent).not.toContain('Removed Rail');
    expect(railSectionByTitle(fixture, 'Kept Rail').querySelector('app-scene-card')).toBeTruthy();
  });

  it('keeps rails visible with a recovery message when a rail save is rejected', async () => {
    const catalog = buildTestRails()[0]!;
    const pending = [new Subject<ScenesFeedResponse>(), new Subject<ScenesFeedResponse>()];
    let requested = 0;
    const rails = [
      { ...catalog, id: 'rail-pending-a', title: 'Pending A', sortOrder: 0 },
      { ...catalog, id: 'rail-pending-b', title: 'Pending B', sortOrder: 1 },
    ];
    const { fixture, homeService, discoverService } = await renderPage({
      data: readyDiscoveryData,
      rails,
      catalogFeed: () => pending[requested++]!,
    });
    const component = fixture.componentInstance as any;
    const root = fixture.nativeElement as HTMLElement;
    expect(component.railLoadingById()).toEqual({
      'rail-pending-a': true,
      'rail-pending-b': true,
    });

    component.openEditor();
    fixture.detectChanges();
    homeService.updateRails.mockReturnValue(throwError(() => new Error('Fixture save failed')));
    component.setDraftRailEnabled('rail-pending-b', false);
    component.saveRails();
    await flushHomeTimers();
    fixture.detectChanges();

    expect(component.savingRails()).toBe(false);
    expect(component.railLoadingById()).toEqual({});
    expect(component.saveError()).toBe('Unable to save Home rails right now.');
    expect(railTitlesIn(root)).toEqual(['Pending A', 'Pending B']);
    expect(root.textContent).not.toContain('No scenes matched this rail.');
    expect(root.textContent).toContain('Rail content paused by the failed save.');
    expect(root.querySelector('.editor-error')?.textContent).toContain(
      'Unable to save Home rails right now.',
    );
    expect(pending[0]!.observed).toBe(false);
    expect(pending[1]!.observed).toBe(false);

    // A fresh Home load is the recovery path; it clears the pause message and paints cards.
    discoverService.getScenesFeed.mockReturnValue(
      of(buildDiscoverFeed([buildDiscoveryItem({ id: 'recovered-scene', title: 'Recovered' })])),
    );
    component.loadHome();
    await flushHomeTimers();
    fixture.detectChanges();
    await flushHomeTimers();
    fixture.detectChanges();

    expect(component.railErrorsById()).toEqual({});
    expect(component.railLoadingById()).toEqual({});
    expect(root.textContent).not.toContain('Rail content paused by the failed save.');
    expect(root.querySelectorAll('app-scene-card').length).toBe(2);
  });

  it('restores a pending return once when the reader leaves it untouched', async () => {
    const { fixture, component, targetFeed, laterFeed, returnFeed } =
      await renderPendingReturnFixture();
    const root = fixture.nativeElement as HTMLElement;

    targetFeed.next(returnFeed());
    targetFeed.complete();
    fixture.detectChanges();

    laterFeed.complete();
    await flushHomeTimers();
    fixture.detectChanges();

    const link = railSectionIn(root, 'Target Rail').querySelector(
      '.media-link-stretch',
    ) as HTMLAnchorElement;
    expect(document.activeElement).toBe(link);
    expect(component.pendingRailReturn).toBeNull();
  });

  it('does not steal the reader later focus when a held rail completes the pending return', async () => {
    const { fixture, component, targetFeed, laterFeed, returnFeed } =
      await renderPendingReturnFixture();
    const root = fixture.nativeElement as HTMLElement;
    const browse = root.querySelector(
      'nav[aria-label="Home shortcuts"] a[href="/scenes"]',
    ) as HTMLAnchorElement;
    expect(browse).toBeTruthy();

    targetFeed.next(returnFeed());
    targetFeed.complete();
    fixture.detectChanges();
    expect(component.pendingRailReturn).not.toBeNull();

    // Explicit keyboard navigation away from the still-pending return.
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    browse.focus();
    expect(document.activeElement).toBe(browse);
    expect(component.pendingRailReturn).toBeNull();

    laterFeed.complete();
    await flushHomeTimers();
    fixture.detectChanges();

    expect(document.activeElement).toBe(browse);
  });

  it('does not scroll or focus Home when the reader scrolls before a held rail completes', async () => {
    const { fixture, component, targetFeed, laterFeed, returnFeed } =
      await renderPendingReturnFixture();
    const root = fixture.nativeElement as HTMLElement;
    const metrics = installViewportMetrics({ viewportHeight: 900 });

    try {
      component.railReturnRestoreDeadlineMs = 15;
      targetFeed.next(returnFeed());
      targetFeed.complete();
      fixture.detectChanges();

      root.dispatchEvent(new WheelEvent('wheel', { deltaY: 240, bubbles: true }));
      expect(component.pendingRailReturn).toBeNull();

      // Neither the bounded deadline nor the late failure may revive the restore.
      await new Promise((resolve) => setTimeout(resolve, 60));
      laterFeed.error(new Error('Fixture rail failed'));
      await flushHomeTimers();
      fixture.detectChanges();

      expect(metrics.scrollCalls()).toEqual([]);
      expect(document.activeElement?.closest('[data-home-rail-card]') ?? null).toBeNull();
    } finally {
      metrics.restore();
    }
  });

  it('cancels the queued restore correction when the reader scrolls right after the restore', async () => {
    const { fixture } = await renderPage({
      data: readyDiscoveryData,
      rails: [{ ...buildTestRails()[0]!, id: 'rail-one', title: 'One Rail', sortOrder: 0 }],
      catalogFeed: () =>
        of(buildDiscoverFeed([buildDiscoveryItem({ id: 'tpdb-one', source: 'TPDB' })])),
    });
    const component = fixture.componentInstance as any;
    const root = fixture.nativeElement as HTMLElement;
    const metrics = installViewportMetrics({ viewportHeight: 844, scrollHeight: 4000 });
    const geometry = installRailGeometry(root, 'One Rail', {
      viewportLeft: 13,
      viewportWidth: 360,
      cardLeftInContent: 0,
      cardWidth: 304,
      cardTop: 300,
      cardHeight: 190,
      maxScroll: 2600,
      initialScrollLeft: 0,
    });

    try {
      writeReturnMarker({ railId: 'rail-one', cardId: 'tpdb-one', scrollLeft: 0, scrollTop: 0 });
      component.consumeHomeReturnState();
      component.restoreRailReturn();
      expect(component.pendingRailReturn).toBeNull();
      expect(metrics.scrollCalls()).toEqual([]);

      // Reader scrolls, then a late layout pass tries to clip the restored card.
      expect(component.railReturnVerificationTimer).not.toBeNull();
      document.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true }));
      expect(component.railReturnVerificationTimer).toBeNull();
      expect(component.railReturnIntentTracking).toBe(false);
      geometry.card.getBoundingClientRect = () => domRect(13, 317, -240, -50);
      await flushHomeTimers();
      fixture.detectChanges();

      expect(metrics.scrollCalls()).toEqual([]);
    } finally {
      geometry.restore();
      metrics.restore();
    }
  });

  it('restores the exact departure document scroll recorded on the one-shot marker', async () => {
    const { fixture } = await renderPage({
      data: readyDiscoveryData,
      rails: [{ ...buildTestRails()[0]!, id: 'rail-return', title: 'Return Rail', sortOrder: 0 }],
      catalogFeed: () =>
        of(buildDiscoverFeed([buildDiscoveryItem({ id: 'tpdb-return', source: 'TPDB' })])),
    });
    const component = fixture.componentInstance as any;
    const root = fixture.nativeElement as HTMLElement;
    const metrics = installViewportMetrics({ viewportHeight: 844, scrollHeight: 4000 });
    const geometry = installRailGeometry(root, 'Return Rail', {
      viewportLeft: 13,
      viewportWidth: 360,
      cardLeftInContent: 2400,
      cardWidth: 304,
      cardTop: 991,
      cardHeight: 190,
      maxScroll: 2600,
      initialScrollLeft: 2372,
      initialScrollY: 0,
      scrollY: metrics.scrollY,
    });

    try {
      writeReturnMarker({
        railId: 'rail-return',
        cardId: 'tpdb-return',
        scrollLeft: 2372,
        scrollTop: 565,
      });
      component.consumeHomeReturnState();
      component.restoreRailReturn();

      expect(metrics.scrollCalls()).toEqual([{ top: 565, behavior: 'instant' }]);
      expect(geometry.isCardFullyVisible()).toBe(true);
      expect(document.activeElement).toBe(geometry.card.querySelector('.media-link-stretch'));
      expect(component.pendingRailReturn).toBeNull();
    } finally {
      geometry.restore();
      metrics.restore();
    }
  });

  it('keeps a pending return across a reload and restores it when the card comes back', async () => {
    const { fixture, component, discoverService, targetFeed, laterFeed, returnFeed } =
      await renderPendingReturnFixture();
    const root = fixture.nativeElement as HTMLElement;
    component.railReturnRestoreDeadlineMs = 20;

    targetFeed.next(returnFeed());
    targetFeed.complete();
    fixture.detectChanges();
    expect(component.pendingRailReturn).not.toBeNull();

    // A reload (for example after a rail-form save) clears rail content mid-return.
    const reloadFeeds = [new Subject<ScenesFeedResponse>(), new Subject<ScenesFeedResponse>()];
    let reloadRequested = 0;
    discoverService.getScenesFeed.mockImplementation(() => reloadFeeds[reloadRequested++]!);
    component.loadHome();
    await new Promise((resolve) => setTimeout(resolve, 60));
    fixture.detectChanges();
    expect(component.pendingRailReturn).not.toBeNull();

    reloadFeeds[0]!.next(returnFeed());
    reloadFeeds[0]!.complete();
    await new Promise((resolve) => setTimeout(resolve, 60));
    fixture.detectChanges();

    const link = railSectionIn(root, 'Target Rail').querySelector(
      '.media-link-stretch',
    ) as HTMLAnchorElement;
    expect(component.pendingRailReturn).toBeNull();
    expect(document.activeElement).toBe(link);
    void laterFeed;
  });

  it('bounds a pending return when an unrelated rail never settles', async () => {
    const { fixture, component, targetFeed, laterFeed, returnFeed } =
      await renderPendingReturnFixture();
    const root = fixture.nativeElement as HTMLElement;
    component.railReturnRestoreDeadlineMs = 15;

    targetFeed.next(returnFeed());
    targetFeed.complete();
    fixture.detectChanges();

    await new Promise((resolve) => setTimeout(resolve, 60));
    fixture.detectChanges();

    const link = railSectionIn(root, 'Target Rail').querySelector(
      '.media-link-stretch',
    ) as HTMLAnchorElement;
    expect(component.pendingRailReturn).toBeNull();
    expect(document.activeElement).toBe(link);

    laterFeed.complete();
    await flushHomeTimers();
    fixture.detectChanges();
    expect(document.activeElement).toBe(link);
  });

  it('drops a pending return when Home is destroyed before the held rail settles', async () => {
    const { fixture, component, targetFeed, laterFeed, returnFeed } =
      await renderPendingReturnFixture();

    targetFeed.next(returnFeed());
    targetFeed.complete();
    fixture.detectChanges();
    expect(component.pendingRailReturn).not.toBeNull();

    fixture.destroy();
    expect(component.pendingRailReturn).toBeNull();

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    laterFeed.complete();
    await flushHomeTimers();

    expect(document.activeElement?.closest('[data-home-rail-card]') ?? null).toBeNull();
  });
});
