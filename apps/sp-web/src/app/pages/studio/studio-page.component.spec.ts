import { Location, ViewportScroller } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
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
import { BehaviorSubject, filter, firstValueFrom, of, Subject, throwError } from 'rxjs';
import { onTestFinished } from 'vitest';
import { DiscoverService } from '../../core/api/discover.service';
import { DiscoverItem, ScenesFeedResponse, StudioDetails } from '../../core/api/discover.types';
import { AppNotificationsService } from '../../core/notifications/app-notifications.service';
import { StudioPageComponent } from './studio-page.component';

function buildStudio(overrides: Partial<StudioDetails> = {}): StudioDetails {
  return {
    id: 'studio-1',
    name: 'Studio One',
    aliases: [],
    deleted: false,
    isFavorite: false,
    isNetworkFavorite: false,
    createdAt: '2026-01-01',
    updatedAt: '2026-03-01',
    imageUrl: 'http://cdn.local/studio.jpg',
    images: [],
    urls: [],
    parentStudio: null,
    childStudios: [],
    ...overrides,
  };
}

function buildScene(overrides: Partial<DiscoverItem> = {}): DiscoverItem {
  return {
    id: 'scene-1',
    title: 'Studio Scene',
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

describe('StudioPageComponent', () => {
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

  it('loads the Studio feed once per picker selection across a real router echo and Back', async () => {
    // jsdom omits this method, which PrimeNG calls when a selected option is already rendered.
    if (!Element.prototype.scrollIntoView) {
      Object.defineProperty(Element.prototype, 'scrollIntoView', {
        configurable: true,
        value: vi.fn(),
      });
      onTestFinished(() => {
        Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
      });
    }
    const makeFeed = (title: string): ScenesFeedResponse => ({
      total: 1,
      page: 1,
      perPage: 24,
      hasMore: false,
      items: [{ ...buildScene({ title }), requestable: true }],
    });
    const previousFeed = new Subject<ScenesFeedResponse>();
    const pickedFeed = new Subject<ScenesFeedResponse>();
    const casey = { id: 'stashdb:c', name: 'Casey Fixture', source: 'STASHDB' };
    const performerSearches = new Subject<string>();
    const discoverService = {
      getStudioDetails: vi.fn().mockReturnValue(of(buildStudio())),
      getPerformersFeed: vi.fn((_page: number, _pageSize: number, query: { name: string }) => {
        performerSearches.next(query.name);
        return of({ items: query.name ? [casey] : [] });
      }),
      getScenesFeed: vi
        .fn()
        .mockReturnValue(of(makeFeed('Back result')))
        .mockReturnValueOnce(previousFeed)
        .mockReturnValueOnce(pickedFeed),
    };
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
              path: 'studio/:studioId',
              component: StudioPageComponent,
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
    router.setUpLocationChangeListener();
    const from = '/studio/studio-1?source=ALL&sort=DATE&dir=ASC&returnTo=%2Fstudios';
    const initialScroll = nextScroll();
    const harness = await RouterTestingHarness.create(from);
    await initialScroll;
    expect(scroller.scrollToPosition).toHaveBeenCalledExactlyOnceWith([0, 0]);
    scroller.scrollToPosition.mockClear();
    const root = harness.routeNativeElement!;
    const picker = harness.fixture.debugElement
      .query(By.css('app-performer-picker p-multiselect'))
      .injector.get(MultiSelect);
    const trigger = root.querySelector<HTMLInputElement>('#scenes-performers')!;
    const panelShown = firstValueFrom(picker.onPanelShow);
    trigger.closest<HTMLElement>('p-multiselect')!.click();
    harness.detectChanges();
    await panelShown;
    await harness.fixture.whenStable();
    const input = document.querySelector<HTMLInputElement>(
      '[placeholder="Search performer names"]',
    )!;
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    input.focus();
    expect(document.activeElement).toBe(input);
    // Opening can outlast the initial empty search debounce under load.
    discoverService.getPerformersFeed.mockClear();
    const searched = firstValueFrom(performerSearches);
    input.value = 'Casey';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(await searched).toBe('Casey');
    expect(discoverService.getPerformersFeed).toHaveBeenCalledExactlyOnceWith(
      1,
      50,
      expect.objectContaining({ name: 'Casey', studioId: 'studio-1', source: 'ALL' }),
    );
    harness.detectChanges();
    const selectionScroll = nextScroll();
    document.querySelector<HTMLElement>('[role="option"][aria-label="Casey Fixture"]')!.click();
    const panelHidden = firstValueFrom(picker.onPanelHide);
    input.dispatchEvent(
      new KeyboardEvent('keydown', { code: 'Escape', bubbles: true, cancelable: true }),
    );
    harness.detectChanges();
    await selectionScroll;
    expect(scroller.scrollToPosition).not.toHaveBeenCalled();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);
    await panelHidden;
    await waitForPanelRemoval(input);
    await harness.fixture.whenStable();
    harness.detectChanges();
    expect(router.parseUrl(router.url).queryParams).toMatchObject({
      dir: 'ASC',
      returnTo: '/studios',
      performers: casey.id,
      performerNames: '["Casey Fixture"]',
    });
    expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(2);
    expect(discoverService.getScenesFeed.mock.lastCall?.slice(0, 11)).toEqual([
      1,
      24,
      'DATE',
      'ASC',
      [],
      undefined,
      undefined,
      ['studio-1'],
      [casey.id],
      'OR',
      'ALL',
    ]);

    previousFeed.next(makeFeed('Stale result'));
    previousFeed.complete();
    harness.detectChanges();
    expect(root.textContent).not.toContain('Stale result');
    pickedFeed.next(makeFeed('Picked result'));
    pickedFeed.complete();
    harness.detectChanges();
    expect(root.textContent).toContain('Picked result');

    const reopened = firstValueFrom(picker.onPanelShow);
    trigger.closest<HTMLElement>('p-multiselect')!.click();
    harness.detectChanges();
    await reopened;
    await harness.fixture.whenStable();
    const reopenedFilter = document.querySelector<HTMLInputElement>(
      '[placeholder="Search performer names"]',
    )!;
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(
      reopenedFilter
        .closest('.p-multiselect-overlay')
        ?.querySelector('[aria-selected="true"]')
        ?.getAttribute('aria-label'),
    ).toBe(casey.name);
    const backScroll = nextScroll();
    TestBed.inject(Location).back();
    await backScroll;
    expect(scroller.scrollToPosition).toHaveBeenCalledExactlyOnceWith([0, 0], {
      behavior: 'instant',
    });
    expect(router.url).toBe(from);
    expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(3);
    harness.detectChanges();
    expect(discoverService.getScenesFeed.mock.lastCall?.slice(7, 11)).toEqual([
      ['studio-1'],
      [],
      'OR',
      'ALL',
    ]);
    expect(root.textContent).toContain('Back result');
    harness.fixture.destroy();
    expect(reopenedFilter.isConnected).toBe(false);
  });

  async function renderPage(
    params: Record<string, string> = {},
    details = buildStudio(),
    data = {},
    firstPage?: ScenesFeedResponse,
  ) {
    const paramMap$ = new BehaviorSubject(convertToParamMap({ studioId: 'studio-1' }));
    const queryParamMap$ = new BehaviorSubject(convertToParamMap(params));
    const discoverService = {
      getStudioDetails: vi.fn().mockReturnValue(of(details)),
      favoriteStudio: vi.fn((_id: string, favorite: boolean) =>
        of({ favorited: favorite, alreadyFavorited: false }),
      ),
      setStudioNetworkFavorite: vi.fn((_id: string, favorite: boolean) =>
        of({ favorited: favorite }),
      ),
      getScenesFeed: vi.fn().mockReturnValue(
        of({
          total: 1,
          page: 1,
          perPage: 24,
          hasMore: false,
          items: [buildScene()],
        }),
      ),
      searchPerformers: vi.fn().mockReturnValue(of([])),
      searchSceneTags: vi.fn().mockReturnValue(of([])),
    };

    if (firstPage) discoverService.getScenesFeed.mockReturnValueOnce(of(firstPage));

    await TestBed.configureTestingModule({
      imports: [StudioPageComponent],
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
    const fixture = TestBed.createComponent(StudioPageComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    return { fixture, discoverService, navigateSpy, queryParamMap$, paramMap$ };
  }

  it('keeps the delayed tag label wrap-ready and restores focus on Escape after pointer selection', async () => {
    const { fixture, discoverService } = await renderPage(
      { source: 'TPDB' },
      buildStudio(),
      readyDiscoveryData,
    );
    const label = 'Archive ' + 'LongUnbrokenTagName'.repeat(12);
    const tags = [{ id: 'tpdb:archive', name: label, description: null, aliases: [] }];
    const response = new Subject<typeof tags>();
    const searchStarted = new Subject<void>();
    discoverService.searchSceneTags.mockImplementation(() => {
      searchStarted.next();
      return response;
    });
    const root = fixture.nativeElement as HTMLElement;
    const trigger = root.querySelector<HTMLInputElement>('#studio-scenes-tags')!;
    const picker = fixture.debugElement
      .query(By.css('p-multiselect:has(#studio-scenes-tags)'))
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
    chip.click();
    fixture.detectChanges();
    expect(document.activeElement?.textContent?.trim()).toBe('Scenes');
    expect(root.contains(chip)).toBe(false);
    expect(document.body.dispatchEvent(escape())).toBe(true);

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

  it('renders studio scenes with the shared scene card and keeps request handling on the page', async () => {
    const { fixture } = await renderPage();
    const component = fixture.componentInstance as any;
    const cards = fixture.nativeElement.querySelectorAll('app-scene-card');
    const requestButton = fixture.nativeElement.querySelector(
      '.request-cta',
    ) as HTMLButtonElement | null;

    expect(cards).toHaveLength(1);
    const performerLink = fixture.nativeElement.querySelector('a[href^="/performers"]');
    expect(performerLink?.getAttribute('href')).toContain('studio=studio-1');
    expect(performerLink?.getAttribute('href')).toContain('studioName=Studio%20One');
    expect(component.requestModalOpen()).toBe(false);

    requestButton?.click();

    expect(component.requestModalOpen()).toBe(true);
    expect(component.requestContext()).toEqual({
      id: 'scene-1',
      title: 'Studio Scene',
      imageUrl: 'http://cdn.local/scene.jpg',
    });
  });
  it('combines URL performers and AND mode with the fixed studio and restores Back filters', async () => {
    const { fixture, discoverService, queryParamMap$, paramMap$ } = await renderPage({
      performers: 'p-1,p-1,p-2',
      performerNames: '["Example, Alias","Duplicate","Second"]',
      performerMode: 'AND',
      mode: 'OR',
    });
    const c = fixture.componentInstance as any;
    expect(c.selectedPerformers()).toEqual([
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
      'AND',
      'ALL',
      { name: 'Studio One', parentName: undefined },
    );
    queryParamMap$.next(convertToParamMap({ performers: 'p-2', performerMode: 'OR', mode: 'AND' }));
    expect(discoverService.getScenesFeed.mock.lastCall?.slice(5)).toEqual([
      'AND',
      undefined,
      ['studio-1'],
      ['p-2'],
      'OR',
      'ALL',
      { name: 'Studio One', parentName: undefined },
    ]);
    paramMap$.next(convertToParamMap({ studioId: 'studio-2' }));
    expect(discoverService.getScenesFeed.mock.lastCall?.[7]).toEqual(['studio-2']);
  });
  it('changes matching from page one, persists labels and clears performers without losing studio scope', async () => {
    const { fixture, discoverService, navigateSpy } = await renderPage();
    const c = fixture.componentInstance as any;
    c.onPerformersChanged([
      { id: 'p-1', name: 'Example, Alias' },
      { id: 'p-2', name: 'Second' },
    ]);
    expect(navigateSpy.mock.lastCall?.[1]?.queryParams).toMatchObject({
      performers: 'p-1,p-2',
      performerNames: '["Example, Alias","Second"]',
      performerMode: null,
    });
    c.onPerformerModeChanged('AND');
    expect(discoverService.getScenesFeed.mock.lastCall?.[9]).toBe('AND');
    expect(discoverService.getScenesFeed.mock.lastCall?.[0]).toBe(1);
    c.onPerformersChanged([]);
    expect(discoverService.getScenesFeed.mock.lastCall?.[7]).toEqual(['studio-1']);
    expect(discoverService.getScenesFeed.mock.lastCall?.[8]).toEqual([]);
    expect(navigateSpy.mock.lastCall?.[1]?.queryParams.performers).toBeNull();
    c.onPerformerModeChanged('invalid');
    expect(c.selectedPerformerMode()).toBe('AND');
  });
  it('bounds URL performers and falls back safely for malformed labels and mode', async () => {
    const { fixture } = await renderPage({
      performers: Array.from({ length: 25 }, (_, i) => 'p-' + i).join(','),
      performerNames: 'invalid',
      performerMode: 'invalid',
    });
    const c = fixture.componentInstance as any;
    expect(c.selectedPerformers()).toHaveLength(20);
    expect(c.selectedPerformers()[0].name).toBe('p-0');
    expect(c.selectedPerformerMode()).toBe('OR');
  });
  it('switches between the parent and whole network while retaining performer filters and restoring URL state', async () => {
    const { fixture, discoverService, navigateSpy, queryParamMap$ } = await renderPage(
      { performers: 'p-1,p-2', performerMode: 'AND' },
      buildStudio({
        childStudios: [
          { id: 'child-1', name: 'Child Studio', imageUrl: null, aliases: [], deleted: false },
        ],
      }),
    );
    const toggle = fixture.nativeElement.querySelector(
      '.studio-network-toggle input',
    ) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    toggle.click();
    fixture.detectChanges();
    expect(discoverService.getScenesFeed).toHaveBeenLastCalledWith(
      1,
      24,
      'DATE',
      'DESC',
      [],
      'OR',
      undefined,
      ['network:studio-1'],
      ['p-1', 'p-2'],
      'AND',
      'ALL',
      { name: 'Studio One', parentName: undefined },
    );
    expect(navigateSpy.mock.lastCall?.[1]?.queryParams.includeChildStudios).toBe('true');
    queryParamMap$.next(convertToParamMap({ performers: 'p-1,p-2', performerMode: 'AND' }));
    fixture.detectChanges();
    expect(toggle.checked).toBe(false);
    expect(discoverService.getScenesFeed.mock.lastCall?.[7]).toEqual(['studio-1']);
  });

  it('offers independent studio and network favorites with distinct icons in the parent dropdown', async () => {
    const { fixture, discoverService } = await renderPage(
      {},
      buildStudio({
        isFavorite: true,
        childStudios: [
          {
            id: 'child-1',
            name: 'Child Studio',
            imageUrl: null,
            aliases: [],
            deleted: false,
          },
        ],
      }),
    );
    const trigger = fixture.nativeElement.querySelector(
      '.favorite-menu-trigger',
    ) as HTMLButtonElement;
    const choose = async (label: string) => {
      trigger.click();
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      const option = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
        (item) => item.textContent?.trim() === label,
      );
      expect(option).toBeDefined();
      option?.querySelector<HTMLElement>('.p-menu-item-link')?.click();
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
    };

    expect(trigger.querySelector('.pi-star-fill')).toBeTruthy();
    expect(trigger.querySelector('.pi-sitemap')).toBeNull();
    await choose('Favorite whole network');
    expect(discoverService.setStudioNetworkFavorite).toHaveBeenCalledWith('studio-1', true);
    expect(trigger.querySelector('.pi-star-fill')).toBeTruthy();
    expect(trigger.querySelector('.pi-sitemap')).toBeTruthy();
    await choose('Unfavorite this studio');
    expect(discoverService.favoriteStudio).toHaveBeenCalledWith('studio-1', false);
    expect(trigger.querySelector('.pi-star-fill')).toBeNull();
    expect(trigger.querySelector('.pi-sitemap')).toBeTruthy();
    await choose('Unfavorite whole network');
    expect(discoverService.setStudioNetworkFavorite).toHaveBeenLastCalledWith('studio-1', false);
    expect(trigger.querySelector('.pi-star')).toBeTruthy();
  });

  it('renders the primary TPDB ranked source through the visible Sort control without permanent links', async () => {
    const { fixture, discoverService } = await renderPage(
      { sort: 'TRENDING' },
      buildStudio(),
      readyDiscoveryData,
    );
    expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(1);
    expect(discoverService.getScenesFeed.mock.lastCall?.[2]).toBe('TRENDING');
    expect(discoverService.getScenesFeed.mock.lastCall?.[10]).toBe('TPDB');
    const root = fixture.nativeElement as HTMLElement;
    expect(root.textContent).toContain('Trending ranks are per source.');
    expect(root.textContent).toContain('Showing Trending for ThePornDB.');
    expect(root.textContent).not.toContain('ThePornDB Trending');
    expect(root.querySelector('#studio-scenes-sort')).toBeTruthy();
    expect(root.querySelector('.sort-direction-toggle')).toBeNull();
  });

  it('keeps source, order, favorites and studio context visible while folding secondary filters and returning focus on Escape', async () => {
    const { fixture, discoverService } = await renderPage(
      {
        performers: 'p-1,p-2',
        performerMode: 'AND',
        tags: 't-1,t-2',
        mode: 'AND',
        includeChildStudios: 'true',
      },
      buildStudio({
        childStudios: [
          {
            id: 'child-1',
            name: 'Child Studio',
            imageUrl: null,
            aliases: [],
            deleted: false,
            isFavorite: false,
            createdAt: '2026-01-01',
            updatedAt: '2026-03-01',
          },
        ],
      }),
    );
    const root = fixture.nativeElement as HTMLElement;
    const component = fixture.componentInstance as any;
    const panel = root.querySelector<HTMLElement>('#studio-filters-panel')!;
    const toggle = root.querySelector<HTMLButtonElement>('[data-testid="studio-filters-toggle"]')!;

    expect(panel.hidden).toBe(true);
    expect(toggle.textContent).toContain('Filters (3)');
    expect(component.activeFilterCount()).toBe(3);
    expect(root.querySelector('#studio-scenes-favorites')).toBeTruthy();
    expect(root.querySelector('.studio-context')?.textContent).toContain(
      'Scenes for Studio One and its child studios',
    );
    expect(panel.contains(root.querySelector('#studio-scenes-favorites'))).toBe(false);
    expect(panel.contains(root.querySelector('.studio-network-toggle'))).toBe(true);
    expect(panel.contains(toggle)).toBe(false);

    const callsBeforeDisclosure = discoverService.getScenesFeed.mock.calls.length;
    toggle.click();
    fixture.detectChanges();
    expect(panel.hidden).toBe(false);
    expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(callsBeforeDisclosure);

    toggle.focus();
    toggle.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    fixture.detectChanges();
    expect(panel.hidden).toBe(true);
    expect(document.activeElement).toBe(toggle);
  });

  it('clears refinements without losing the fixed studio, source and order, then resets the view defaults', async () => {
    const { fixture, discoverService } = await renderPage(
      {
        source: 'ALL',
        dir: 'ASC',
        fav: 'STUDIO',
        performers: 'p-1,p-2',
        performerMode: 'AND',
        tags: 't-1,t-2',
        mode: 'AND',
        includeChildStudios: 'true',
      },
      buildStudio({
        childStudios: [
          {
            id: 'child-1',
            name: 'Child Studio',
            imageUrl: null,
            aliases: [],
            deleted: false,
            isFavorite: false,
            createdAt: '2026-01-01',
            updatedAt: '2026-03-01',
          },
        ],
      }),
    );
    const component = fixture.componentInstance as any;
    const callsBefore = discoverService.getScenesFeed.mock.calls.length;

    component.clearRefinements();
    expect(component.selectedSource()).toBe('ALL');
    expect(component.sceneSort()).toBe('DATE');
    expect(component.sceneSortDirection()).toBe('ASC');
    expect(component.selectedFavorites()).toBe('NONE');
    expect(component.selectedPerformers()).toEqual([]);
    expect(component.selectedPerformerMode()).toBe('OR');
    expect(component.selectedTags()).toEqual([]);
    expect(component.selectedTagMode()).toBe('OR');
    expect(component.includeChildStudios()).toBe(false);
    expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(callsBefore + 1);
    expect(discoverService.getScenesFeed.mock.lastCall?.[7]).toEqual(['studio-1']);

    component.selectedSource.set('TPDB');
    component.sceneSort.set('TRENDING');
    component.sceneSortDirection.set('ASC');
    component.resetView();
    expect(component.selectedSource()).toBe('ALL');
    expect(component.sceneSort()).toBe('DATE');
    expect(component.sceneSortDirection()).toBe('DESC');
    expect(component.selectedFavorites()).toBe('NONE');
    expect(component.includeChildStudios()).toBe(false);
    expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(callsBefore + 2);
    expect(discoverService.getScenesFeed.mock.lastCall?.[7]).toEqual(['studio-1']);
  });

  it('omits unsupported and one-choice selectors from the primary row', async () => {
    const data = structuredClone(readyDiscoveryData) as any;
    const capabilities = data[Object.keys(data)[0]].capabilities;
    const tpdbDate = capabilities.surfaces.STUDIO_SCENES.choices.find(
      (choice: { source: string; sort: string }) =>
        choice.source === 'TPDB' && choice.sort === 'DATE',
    );
    tpdbDate.filters.favorites = [];
    tpdbDate.filters.tagModes = ['OR'];
    const { fixture } = await renderPage(
      { source: 'TPDB', sort: 'DATE', tags: 'tpdb:one,tpdb:two' },
      buildStudio(),
      data,
    );
    const root = fixture.nativeElement as HTMLElement;

    expect(root.querySelector('#studio-scenes-favorites')).toBeNull();
    expect(root.querySelector('#studio-scenes-tag-mode')).toBeNull();
    expect(root.querySelector('.studio-network-toggle')).toBeNull();
  });

  it('keeps over-limit studio deep links blocked until the filter scope is valid', async () => {
    const { fixture, discoverService, queryParamMap$ } = await renderPage(
      {
        source: 'TPDB',
        tags: 'tpdb:one,tpdb:two',
        performers: 'tpdb:a,tpdb:b,tpdb:c,tpdb:d,tpdb:e',
        performerMode: 'AND',
        includeChildStudios: 'true',
      },
      buildStudio(),
      readyDiscoveryData,
    );
    expect(discoverService.getScenesFeed).not.toHaveBeenCalled();
    expect(fixture.nativeElement.textContent).toContain('Choose at most 4 performer filters.');
    expect(fixture.nativeElement.textContent).toContain('Studio network expansion is unavailable.');

    queryParamMap$.next(
      convertToParamMap({
        source: 'TPDB',
        tags: 'tpdb:one',
        performers: 'tpdb:a,tpdb:b,tpdb:c,tpdb:d',
        performerMode: 'AND',
      }),
    );
    fixture.detectChanges();
    expect(discoverService.getScenesFeed).toHaveBeenCalledExactlyOnceWith(
      1,
      24,
      'DATE',
      'DESC',
      ['tpdb:one'],
      'OR',
      undefined,
      ['studio-1'],
      ['tpdb:a', 'tpdb:b', 'tpdb:c', 'tpdb:d'],
      'AND',
      'TPDB',
      { name: 'Studio One', parentName: undefined },
    );
  });

  it('blocks mixed-source AND and keeps both performers when switching to OR', async () => {
    const scope = { source: 'ALL', sort: 'DATE', performers: 'a,stashdb:b' };
    const { fixture, discoverService, queryParamMap$ } = await renderPage(
      { ...scope, performerMode: 'AND' },
      buildStudio(),
      readyDiscoveryData,
    );
    expect(discoverService.getScenesFeed).not.toHaveBeenCalled();
    expect(fixture.nativeElement.textContent).toContain(
      'performers from one source or switch to OR',
    );

    queryParamMap$.next(convertToParamMap({ ...scope, performerMode: 'OR' }));
    fixture.detectChanges();
    expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(1);
    expect(discoverService.getScenesFeed.mock.lastCall?.slice(8, 11)).toEqual([
      ['a', 'stashdb:b'],
      'OR',
      'ALL',
    ]);
  });

  it('continues a combined studio feed with the server cursor and marks degraded coverage', async () => {
    const { fixture, discoverService } = await renderPage({}, buildStudio(), readyDiscoveryData, {
      page: 1,
      perPage: 24,
      total: 0,
      totalKind: 'UNKNOWN',
      nextCursor: 'studio-combined-cursor',
      hasMore: true,
      coverage: [{ source: 'TPDB', state: 'DEGRADED' }],
      items: [{ ...buildScene(), requestable: true }],
    });

    expect(fixture.nativeElement.textContent).toContain('Total scenes: unknown.');
    expect(fixture.nativeElement.textContent).toContain('Partial results.');
    discoverService.getScenesFeed.mockReturnValueOnce(
      throwError(() => new HttpErrorResponse({ status: 410 })),
    );
    const component = fixture.componentInstance as unknown as {
      continueLoadMoreScenes(): void;
      retryLoadMoreScenes(): void;
    };
    component.continueLoadMoreScenes();
    expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(2);
    expect(discoverService.getScenesFeed.mock.lastCall?.[0]).toBe(2);
    expect(discoverService.getScenesFeed.mock.lastCall?.[10]).toBe('ALL');
    expect(discoverService.getScenesFeed.mock.lastCall?.[12]).toEqual({
      cursor: 'studio-combined-cursor',
    });
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('Reload feed');
    component.retryLoadMoreScenes();
    expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(3);
    expect(discoverService.getScenesFeed.mock.lastCall?.[0]).toBe(1);
    expect(discoverService.getScenesFeed.mock.lastCall?.[12]).toBeUndefined();
  });

  it('replaces a misleading ranked ASC URL in place with one DESC request', async () => {
    const { fixture, discoverService, navigateSpy, queryParamMap$ } = await renderPage(
      {
        sort: 'TRENDING',
        dir: 'ASC',
        source: 'TPDB',
        tags: 'tpdb:one',
        returnTo: '/studios',
      },
      buildStudio(),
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
    expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(1);
    expect(discoverService.getScenesFeed.mock.lastCall?.[2]).toBe('TRENDING');
    expect(discoverService.getScenesFeed.mock.lastCall?.[3]).toBe('DESC');

    // The replaceUrl echo no longer carries `dir`; it must not add history or a request.
    queryParamMap$.next(
      convertToParamMap({
        sort: 'TRENDING',
        source: 'TPDB',
        tags: 'tpdb:one',
        returnTo: '/studios',
      }),
    );
    fixture.detectChanges();
    expect(navigateSpy).toHaveBeenCalledTimes(1);
    expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(1);
  });

  it('preserves an ordinary ASC direction without rewriting the URL', async () => {
    const { discoverService, navigateSpy } = await renderPage(
      { sort: 'DATE', dir: 'ASC', returnTo: '/studios' },
      buildStudio(),
      readyDiscoveryData,
    );

    expect(navigateSpy).not.toHaveBeenCalled();
    expect(discoverService.getScenesFeed.mock.lastCall?.[3]).toBe('ASC');
  });
});
