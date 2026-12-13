import { ViewportScroller } from '@angular/common';
import { readyDiscoveryData } from '../performers/discovery-test-data';
import type { FactoryProvider } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import {
  ActivatedRoute,
  convertToParamMap,
  provideRouter,
  Router,
  Scroll,
  withInMemoryScrolling,
} from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { MultiSelect } from 'primeng/multiselect';
import { BehaviorSubject, filter, firstValueFrom, of, Subject } from 'rxjs';
import { DiscoverService } from '../../core/api/discover.service';
import { DiscoverItem, PerformerDetails } from '../../core/api/discover.types';
import { AppNotificationsService } from '../../core/notifications/app-notifications.service';
import { PerformerPageComponent } from './performer-page.component';

function buildPerformer(overrides: Partial<PerformerDetails> = {}): PerformerDetails {
  return {
    id: 'performer-1',
    name: 'Performer One',
    disambiguation: null,
    aliases: [],
    gender: 'FEMALE',
    birthDate: null,
    deathDate: null,
    age: 28,
    ethnicity: null,
    country: 'US',
    eyeColor: null,
    hairColor: null,
    height: null,
    cupSize: null,
    bandSize: null,
    waistSize: null,
    hipSize: null,
    breastType: null,
    careerStartYear: null,
    careerEndYear: null,
    deleted: false,
    mergedIds: [],
    mergedIntoId: null,
    isFavorite: false,
    createdAt: '2026-01-01',
    updatedAt: '2026-03-01',
    imageUrl: 'http://cdn.local/performer.jpg',
    images: [],
    ...overrides,
  };
}

function buildScene(overrides: Partial<DiscoverItem> = {}): DiscoverItem {
  return {
    id: 'scene-1',
    title: 'Performer Scene',
    description: 'Scene description',
    imageUrl: 'http://cdn.local/scene.jpg',
    cardImageUrl: 'http://cdn.local/scene-card.jpg',
    studioId: 'studio-1',
    studio: 'Studio One',
    studioImageUrl: 'http://cdn.local/studio.jpg',
    releaseDate: '2026-03-20',
    duration: 1800,
    type: 'SCENE',
    source: 'STASHDB',
    status: { state: 'NOT_REQUESTED' },
    ...overrides,
  };
}

function buildDiscoverService() {
  return {
    getPerformerDetails: vi.fn().mockReturnValue(of(buildPerformer())),
    getPerformerScenesFeed: vi.fn().mockReturnValue(
      of({
        total: 1,
        page: 1,
        perPage: 24,
        hasMore: false,
        items: [buildScene()],
      }),
    ),
    searchPerformerStudios: vi.fn().mockReturnValue(of([])),
    searchSceneTags: vi.fn().mockReturnValue(of([])),
  };
}

function waitForPanelRemoval(input: HTMLElement): Promise<void> {
  if (!input.isConnected) return Promise.resolve();

  return new Promise((resolve) => {
    const observer = new MutationObserver(() => {
      if (!input.isConnected) {
        observer.disconnect();
        resolve();
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
}

describe('PerformerPageComponent', () => {
  beforeEach(() => {
    vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({ matches: false }));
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
    TestBed.resetTestingModule();
    vi.unstubAllGlobals();
  });

  async function renderPage(params: Record<string, string> = {}, data = {}) {
    const paramMap$ = new BehaviorSubject(convertToParamMap({ performerId: 'performer-1' }));
    const queryParamMap$ = new BehaviorSubject(convertToParamMap(params));
    const discoverService = buildDiscoverService();

    await TestBed.configureTestingModule({
      imports: [PerformerPageComponent],
      providers: [
        provideRouter([]),
        {
          provide: DiscoverService,
          useValue: discoverService,
        },
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: {
              data,
              get queryParamMap() {
                return queryParamMap$.value;
              },
            },
            paramMap: paramMap$.asObservable(),
            queryParamMap: queryParamMap$.asObservable(),
          },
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
    }).compileComponents();

    const navigateSpy = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    const fixture = TestBed.createComponent(PerformerPageComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    return { fixture, discoverService, queryParamMap$, navigateSpy };
  }

  it('keeps the delayed tag label wrap-ready and restores focus on Escape after pointer selection', async () => {
    const discoverService = buildDiscoverService();
    const scrolling = withInMemoryScrolling({ scrollPositionRestoration: 'top' });
    const scroller = {
      getScrollPosition: vi.fn().mockReturnValue([0, 620]),
      scrollToPosition: vi.fn(),
      setHistoryScrollRestoration: vi.fn(),
    };
    await TestBed.configureTestingModule({
      providers: [
        provideRouter(
          [
            {
              path: 'performer/:performerId',
              component: PerformerPageComponent,
              data: readyDiscoveryData,
            },
          ],
          scrolling,
        ),
        { provide: ViewportScroller, useValue: scroller },
        { provide: DiscoverService, useValue: discoverService },
        { provide: AppNotificationsService, useValue: {} },
      ],
    }).compileComponents();
    // RouterTestingHarness skips the application bootstrap hook that starts RouterScroller.
    TestBed.inject<{ init(): void }>((scrolling.ɵproviders[0] as FactoryProvider).provide).init();
    const router = TestBed.inject(Router);
    const nextScroll = () =>
      firstValueFrom(router.events.pipe(filter((event) => event instanceof Scroll)));
    const initialScroll = nextScroll();
    const harness = await RouterTestingHarness.create('/performer/performer-1?source=TPDB');
    await initialScroll;
    expect(scroller.scrollToPosition).toHaveBeenCalledExactlyOnceWith([0, 0]);
    scroller.scrollToPosition.mockClear();
    const { fixture } = harness;
    const root = harness.routeNativeElement!;
    const label = 'Archive ' + 'LongUnbrokenTagName'.repeat(12);
    const tags = [{ id: 'tpdb:archive', name: label, description: null, aliases: [] }];
    const response = new Subject<typeof tags>();
    const searchStarted = new Subject<void>();
    discoverService.searchSceneTags.mockImplementation(() => {
      searchStarted.next();
      return response;
    });
    const trigger = root.querySelector<HTMLInputElement>('#performer-tags')!;
    const picker = fixture.debugElement
      .query(By.css('p-multiselect:has(#performer-tags)'))
      .injector.get(MultiSelect);
    const panelShown = firstValueFrom(picker.onPanelShow);
    trigger.closest<HTMLElement>('p-multiselect')!.click();
    fixture.detectChanges();
    await panelShown;
    await fixture.whenStable();
    const input = document.querySelector<HTMLInputElement>('[placeholder="Search scene tags"]')!;
    const overlay = input.closest<HTMLElement>('.p-multiselect-overlay')!;
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    input.focus();
    expect(document.activeElement).toBe(input);
    const widthOnOpen = overlay.style.width;
    const maxWidthOnOpen = overlay.style.maxWidth;
    const requested = firstValueFrom(searchStarted);
    input.value = 'Archive';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await requested;
    expect(discoverService.searchSceneTags).toHaveBeenCalledWith('Archive', 'TPDB');
    expect(overlay.querySelector('[role="option"][aria-label]')).toBeNull();
    response.next(tags);
    response.complete();
    fixture.detectChanges();
    const option = overlay.querySelector<HTMLElement>('[role="option"]')!;
    expect(option.getAttribute('aria-label')).toBe(label);
    const selectionScroll = nextScroll();
    const panelHidden = firstValueFrom(picker.onPanelHide);
    option.click();
    fixture.detectChanges();
    // Touch selection can leave keyboard events targeted at the document body.
    (document.activeElement as HTMLElement).blur();
    expect(document.activeElement).toBe(document.body);
    const escape = () =>
      new KeyboardEvent('keydown', {
        key: 'Escape',
        code: 'Escape',
        bubbles: true,
        cancelable: true,
      });
    expect(document.body.dispatchEvent(escape())).toBe(false);
    fixture.detectChanges();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);
    await selectionScroll;
    expect(scroller.scrollToPosition).not.toHaveBeenCalled();
    expect(router.parseUrl(router.url).queryParams['tags']).toContain('tpdb:archive');
    expect(document.activeElement).toBe(trigger);
    expect(widthOnOpen).toBe('22rem');
    expect(maxWidthOnOpen).toBe('calc(100vw - 1rem)');
    expect(overlay.style.width).toBe(widthOnOpen);
    expect(overlay.style.maxWidth).toBe(maxWidthOnOpen);
    expect(option.querySelector('.tag-option-label')?.textContent?.trim()).toBe(label);

    await panelHidden;
    await waitForPanelRemoval(input);
    fixture.detectChanges();
    const chip = [...root.querySelectorAll<HTMLButtonElement>('button[aria-label]')].find(
      (button) => button.getAttribute('aria-label')?.startsWith('Remove tag filter ' + label),
    )!;
    const removalScroll = nextScroll();
    chip.click();
    fixture.detectChanges();
    expect(document.activeElement?.textContent?.trim()).toBe('Scenes');
    expect(root.contains(chip)).toBe(false);
    expect(document.body.dispatchEvent(escape())).toBe(true);
    await removalScroll;
    expect(scroller.scrollToPosition).not.toHaveBeenCalled();

    const reopened = firstValueFrom(picker.onPanelShow);
    trigger.closest<HTMLElement>('p-multiselect')!.click();
    fixture.detectChanges();
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    await reopened;
    await fixture.whenStable();
    const reopenedFilter = document.querySelector<HTMLInputElement>(
      '[placeholder="Search scene tags"]',
    )!;
    const reopenedHidden = firstValueFrom(picker.onPanelHide);
    reopenedFilter.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      }),
    );
    fixture.detectChanges();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);

    await reopenedHidden;
    await waitForPanelRemoval(reopenedFilter);
    expect(reopenedFilter.isConnected).toBe(false);
    const keyboardOpened = firstValueFrom(picker.onPanelShow);
    trigger.dispatchEvent(new KeyboardEvent('keydown', { code: 'ArrowDown', bubbles: true }));
    fixture.detectChanges();
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    await keyboardOpened;
    const keyboardFilter = document.querySelector('[placeholder="Search scene tags"]')!;
    fixture.destroy();
    expect(keyboardFilter.isConnected).toBe(false);
    expect(document.body.dispatchEvent(escape())).toBe(true);
  });

  it('renders performer scenes with the shared scene card and keeps request handling on the page', async () => {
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
      title: 'Performer Scene',
      imageUrl: 'http://cdn.local/scene.jpg',
    });
  });

  it('renders ranked Trending through the visible Sort label without permanent source links', async () => {
    const { fixture, discoverService } = await renderPage({ sort: 'TRENDING' }, readyDiscoveryData);
    expect(discoverService.getPerformerScenesFeed).toHaveBeenCalledExactlyOnceWith(
      'performer-1',
      1,
      24,
      expect.objectContaining({ source: 'STASHDB', sort: 'TRENDING', direction: 'DESC' }),
    );
    const root = fixture.nativeElement as HTMLElement;
    expect(root.textContent).toContain('Trending ranks are per source.');
    expect(root.textContent).toContain('Showing Trending for StashDB.');
    expect(root.textContent).not.toContain('FansDB Trending');
    expect(root.textContent).not.toContain('ThePornDB Trending');
    expect(root.querySelector('.sort-static')?.textContent?.trim()).toBe('Trending');
    expect(root.querySelector('.sort-direction-toggle')).toBeNull();
    expect(root.querySelector('.discovery-scope')?.textContent).toContain('Sort: Trending');
  });

  it('keeps source, order and favorite studios visible, counts only folded categories and returns focus on Escape', async () => {
    const { fixture, discoverService } = await renderPage(
      {
        source: 'ALL',
        studios: 'stashdb:one',
        tags: 'stashdb:one,stashdb:two',
      },
      readyDiscoveryData,
    );
    const root = fixture.nativeElement as HTMLElement;
    const component = fixture.componentInstance as any;
    const panel = root.querySelector<HTMLElement>('#performer-filters-panel')!;
    const toggle = root.querySelector<HTMLButtonElement>(
      '[data-testid="performer-filters-toggle"]',
    )!;

    expect(panel.hidden).toBe(true);
    expect(toggle.textContent).toContain('Filters (2)');
    expect(component.activeFilterCount()).toBe(2);
    expect(root.querySelector('#performer-scenes-source')).toBeTruthy();
    expect(root.querySelector('.sort-static')?.textContent?.trim()).toBe('Date');
    expect(root.querySelector('.sort-direction-toggle')).toBeTruthy();
    expect(root.querySelector('#performer-favorite-studios')).toBeTruthy();
    expect(root.textContent).toContain('Favorite studios only');
    expect(root.textContent).not.toContain('Only Favorite Studios');
    expect(panel.contains(root.querySelector('#performer-studios'))).toBe(true);
    expect(panel.contains(root.querySelector('#performer-tags'))).toBe(true);
    expect(panel.contains(root.querySelector('#performer-scenes-source'))).toBe(false);
    expect(panel.contains(toggle)).toBe(false);

    const callsBeforeDisclosure = discoverService.getPerformerScenesFeed.mock.calls.length;
    toggle.click();
    fixture.detectChanges();
    expect(panel.hidden).toBe(false);
    expect(discoverService.getPerformerScenesFeed).toHaveBeenCalledTimes(callsBeforeDisclosure);

    toggle.focus();
    toggle.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    fixture.detectChanges();
    expect(panel.hidden).toBe(true);
    expect(document.activeElement).toBe(toggle);
  });

  it('clears refinements without losing source and order, then resets the whole view explicitly', async () => {
    const { fixture, discoverService } = await renderPage(
      {
        source: 'STASHDB',
        sort: 'TRENDING',
        studios: 'stashdb:one',
        tags: 'stashdb:one',
        favStudios: '1',
      },
      readyDiscoveryData,
    );
    const component = fixture.componentInstance as any;
    const callsBefore = discoverService.getPerformerScenesFeed.mock.calls.length;
    expect(component.activeFilterCount()).toBe(2);

    component.clearRefinements();
    expect(component.selectedSource()).toBe('STASHDB');
    expect(component.sceneSort()).toBe('TRENDING');
    expect(component.sceneSortDirection()).toBe('DESC');
    expect(component.onlyFavoriteStudios()).toBe(false);
    expect(component.selectedStudios()).toEqual([]);
    expect(component.selectedTags()).toEqual([]);
    expect(discoverService.getPerformerScenesFeed).toHaveBeenCalledTimes(callsBefore + 1);

    component.resetView();
    expect(component.selectedSource()).toBe('ALL');
    expect(component.sceneSort()).toBe('DATE');
    expect(component.sceneSortDirection()).toBe('DESC');
    expect(component.onlyFavoriteStudios()).toBe(false);
    expect(discoverService.getPerformerScenesFeed).toHaveBeenCalledTimes(callsBefore + 2);
    expect(discoverService.getPerformerScenesFeed.mock.lastCall?.[3]).toEqual(
      expect.objectContaining({ source: 'ALL', sort: 'DATE', direction: 'DESC' }),
    );
  });

  it('does not invent a favorite-studios control where the source does not support it', async () => {
    const { fixture } = await renderPage({ source: 'TPDB' }, readyDiscoveryData);
    const root = fixture.nativeElement as HTMLElement;

    expect(root.querySelector('#performer-favorite-studios')).toBeNull();
    expect(root.textContent).not.toContain('Favorite studios only');
    expect(root.querySelector('#performer-scenes-source')).toBeTruthy();
  });

  it('waits for removal of excess, cross-source and unavailable filters before loading TPDB', async () => {
    const { fixture, discoverService, queryParamMap$ } = await renderPage(
      {
        source: 'TPDB',
        studios: 'tpdb:studio',
        favStudios: '1',
        tags: 'tpdb:one,stashdb:two',
      },
      readyDiscoveryData,
    );
    expect(discoverService.getPerformerScenesFeed).not.toHaveBeenCalled();
    expect(fixture.nativeElement.textContent).toContain('Choose at most 1 tag filter.');
    expect(fixture.nativeElement.textContent).toContain('Remove tag filters from other sources.');
    expect(fixture.nativeElement.textContent).toContain('This favorites filter is unavailable.');

    queryParamMap$.next(
      convertToParamMap({ source: 'TPDB', studios: 'tpdb:studio', tags: 'tpdb:one' }),
    );
    fixture.detectChanges();
    expect(discoverService.getPerformerScenesFeed).toHaveBeenCalledExactlyOnceWith(
      'performer-1',
      1,
      24,
      expect.objectContaining({ source: 'TPDB', studioIds: ['tpdb:studio'], tagIds: ['tpdb:one'] }),
    );
  });

  it('replaces a misleading ranked ASC URL in place with one DESC request', async () => {
    const { fixture, discoverService, navigateSpy, queryParamMap$ } = await renderPage(
      {
        sort: 'TRENDING',
        dir: 'ASC',
        source: 'STASHDB',
        studios: 'stashdb:one',
        returnTo: '/performers',
      },
      readyDiscoveryData,
    );

    expect(navigateSpy).toHaveBeenCalledTimes(1);
    expect(navigateSpy).toHaveBeenCalledWith(
      [],
      expect.objectContaining({
        queryParams: { dir: null },
        queryParamsHandling: 'merge',
        replaceUrl: true,
      }),
    );
    expect(discoverService.getPerformerScenesFeed).toHaveBeenCalledTimes(1);
    expect(discoverService.getPerformerScenesFeed.mock.lastCall?.[3]).toEqual(
      expect.objectContaining({ sort: 'TRENDING', direction: 'DESC' }),
    );

    // The replaceUrl echo no longer carries `dir`; it must not add history or a request.
    queryParamMap$.next(
      convertToParamMap({
        sort: 'TRENDING',
        source: 'STASHDB',
        studios: 'stashdb:one',
        returnTo: '/performers',
      }),
    );
    fixture.detectChanges();
    expect(navigateSpy).toHaveBeenCalledTimes(1);
    expect(discoverService.getPerformerScenesFeed).toHaveBeenCalledTimes(1);
  });

  it('preserves an ordinary ASC direction without rewriting the URL', async () => {
    const { discoverService, navigateSpy } = await renderPage(
      { sort: 'DATE', dir: 'ASC', returnTo: '/performers' },
      readyDiscoveryData,
    );

    expect(navigateSpy).not.toHaveBeenCalled();
    expect(discoverService.getPerformerScenesFeed.mock.lastCall?.[3]).toEqual(
      expect.objectContaining({ sort: 'DATE', direction: 'ASC' }),
    );
  });
});
