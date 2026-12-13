import { readyDiscoveryData } from './discovery-test-data';
import {
  DISCOVERY_CAPABILITIES_ROUTE_DATA_KEY,
  discoveryCapabilitiesFailure,
} from '../../core/discovery/discovery-capabilities.route-state';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject, Subject, of, throwError } from 'rxjs';
import { DiscoverService } from '../../core/api/discover.service';
import { PerformerFeedResponse, PerformerStudioOption } from '../../core/api/discover.types';
import { SetupStatusStore } from '../../core/api/setup-status.store';
import { SetupStatusResponse } from '../../core/api/setup.types';
import { AppNotificationsService } from '../../core/notifications/app-notifications.service';
import { PerformersPageComponent } from './performers-page.component';

const performersWithoutSecondaryFilters = (() => {
  const ready = (readyDiscoveryData as Record<string, any>)[DISCOVERY_CAPABILITIES_ROUTE_DATA_KEY];
  const capabilities = ready.capabilities;
  const baseFilters = capabilities.surfaces.PERFORMERS.choices[0].filters;
  return {
    [DISCOVERY_CAPABILITIES_ROUTE_DATA_KEY]: {
      status: 'ready',
      capabilities: {
        ...capabilities,
        surfaces: {
          ...capabilities.surfaces,
          PERFORMERS: {
            fallback: { source: 'ALL', sort: 'NAME' },
            choices: [
              {
                source: 'ALL',
                sort: 'NAME',
                supported: true,
                reason: null,
                fallback: null,
                filters: { ...baseFilters, studio: false, gender: false },
              },
            ],
          },
        },
      },
    },
  };
})();

function feed(id = 'performer-1'): PerformerFeedResponse {
  return {
    total: 1,
    page: 1,
    perPage: 24,
    hasMore: false,
    items: [
      {
        id,
        name: 'Sample Performer',
        gender: null,
        sceneCount: 12,
        isFavorite: false,
        imageUrl: null,
        cardImageUrl: null,
      },
    ],
  };
}

describe('PerformersPageComponent discovery filters', () => {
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
    vi.useRealTimers();
    vi.unstubAllGlobals();
    TestBed.resetTestingModule();
  });

  async function renderPage(
    params: Record<string, string> = {},
    options?: {
      data?: object;
      feedResponse?: PerformerFeedResponse;
      setupStatus?: SetupStatusResponse;
    },
  ) {
    const queryParamMap$ = new BehaviorSubject(convertToParamMap(params));
    const route = {
      queryParamMap: queryParamMap$.asObservable(),
      snapshot: { queryParamMap: convertToParamMap(params), data: options?.data },
    };
    const api = {
      getPerformersFeed: vi.fn().mockReturnValue(of(options?.feedResponse ?? feed())),
      searchPerformerStudios: vi.fn().mockReturnValue(of([])),
    };
    const setupStatusStore = {
      status: signal(
        options?.setupStatus ?? {
          setupComplete: true,
          required: { stash: true, catalog: true, whisparr: true },
          catalogProvider: 'STASHDB',
          catalogProviders: ['STASHDB'],
        },
      ),
      sync: vi.fn(),
    };
    await TestBed.configureTestingModule({
      imports: [PerformersPageComponent],
      providers: [
        provideRouter([]),
        { provide: ActivatedRoute, useValue: route },
        { provide: DiscoverService, useValue: api },
        { provide: SetupStatusStore, useValue: setupStatusStore },
        {
          provide: AppNotificationsService,
          useValue: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
        },
      ],
    }).compileComponents();
    const router = TestBed.inject(Router);
    const navigate = vi.spyOn(router, 'navigate').mockResolvedValue(true);
    const fixture = TestBed.createComponent(PerformersPageComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    return {
      fixture,
      component: fixture.componentInstance as any,
      api,
      navigate,
      route,
      queryParamMap$,
    };
  }

  it('hydrates studio, name, sort and direction before the first globally filtered feed request', async () => {
    const { component, api, fixture } = await renderPage({
      studio: 'studio-1',
      studioName: 'Studio, Inc.',
      q: 'Sample',
      sort: 'SCENE_COUNT',
      dir: 'DESC',
    });
    expect(api.getPerformersFeed).toHaveBeenCalledTimes(1);
    expect(api.getPerformersFeed).toHaveBeenCalledWith(1, 24, {
      name: 'Sample',
      gender: undefined,
      sort: 'SCENE_COUNT',
      direction: 'DESC',
      favoritesOnly: false,
      studioId: 'studio-1',
      source: 'ALL',
    });
    expect(component.selectedStudio()).toEqual({ id: 'studio-1', label: 'Studio, Inc.' });
    expect(component.studioSelectOptions()[0].items[0].label).toBe('Studio, Inc.');
    expect(fixture.nativeElement.querySelector('#performers-studios')).toBeTruthy();
  });

  it('preserves a selected studio while searching and uses the exact chosen child in feed and URL', async () => {
    const { component, api, navigate } = await renderPage({
      studio: 'old',
      studioName: 'Existing Studio',
    });
    vi.useFakeTimers();
    api.searchPerformerStudios.mockReturnValue(
      of([
        { id: 'network', name: 'Network', childStudios: [{ id: 'child', name: 'Child, Studio' }] },
      ]),
    );
    component.onStudioFilterChanged('Child');
    await vi.advanceTimersByTimeAsync(260);
    expect(component.studioSelectOptions()[0].items[0]).toEqual({
      label: 'Existing Studio',
      value: 'old',
    });
    component.onStudioSelectionChanged('child');
    expect(api.getPerformersFeed.mock.lastCall?.[2].studioId).toBe('child');
    expect(navigate.mock.lastCall?.[1]?.queryParams).toMatchObject({
      studio: 'child',
      studioName: 'Child, Studio',
    });
    component.onStudioFilterChanged('');
    expect(component.studioSelectOptions()).toEqual([
      { label: 'Selected', items: [{ label: 'Child, Studio', value: 'child' }] },
    ]);
  });

  it('restores the studio selection on browser Back without an unfiltered intermediate request', async () => {
    const { component, api, route, queryParamMap$ } = await renderPage({
      studio: 'new',
      studioName: 'New Studio',
    });
    const previous = convertToParamMap({ studio: 'old', studioName: 'Old Studio' });
    route.snapshot.queryParamMap = previous;
    queryParamMap$.next(previous);
    expect(component.selectedStudioId()).toBe('old');
    expect(api.getPerformersFeed).toHaveBeenCalledTimes(2);
    expect(api.getPerformersFeed.mock.lastCall?.[2].studioId).toBe('old');
  });

  it('clears all filters and removes studio URL state', async () => {
    const { component, api, navigate, fixture } = await renderPage({
      studio: 'studio-1',
      studioName: 'Studio',
      q: 'Name',
      gender: 'FEMALE',
      sort: 'SCENE_COUNT',
      dir: 'DESC',
      fav: '1',
    });
    (fixture.nativeElement.querySelector('.reset-filters-button') as HTMLButtonElement).click();
    expect(component.hasActiveFilters()).toBe(false);
    expect(component.selectedStudio()).toBeNull();
    expect(api.getPerformersFeed.mock.lastCall?.[2]).toEqual({
      name: undefined,
      gender: undefined,
      sort: 'NAME',
      direction: 'ASC',
      favoritesOnly: false,
      studioId: undefined,
      source: 'ALL',
    });
    expect(navigate.mock.lastCall?.[1]?.queryParams).toMatchObject({
      studio: null,
      studioName: null,
      q: null,
    });
  });

  it('ignores a stale feed response after the studio changes and reloads the latest scope', async () => {
    const { component, api } = await renderPage();
    const oldFeed = new Subject<PerformerFeedResponse>();
    api.getPerformersFeed
      .mockReturnValueOnce(oldFeed)
      .mockReturnValueOnce(of(feed('new-performer')));
    component.onStudioSelectionChanged('old');
    component.onStudioSelectionChanged('new');
    expect(component.items().map((item: { id: string }) => item.id)).toEqual(['new-performer']);
    oldFeed.next(feed('stale-performer'));
    expect(component.items().map((item: { id: string }) => item.id)).toEqual(['new-performer']);
    oldFeed.complete();
    expect(api.getPerformersFeed.mock.lastCall?.[2].studioId).toBe('new');
    expect(component.items()[0].id).toBe('new-performer');
  });

  it('cancels old studio search immediately when typing a new query and retains selection after search errors', async () => {
    const { component, api } = await renderPage({
      studio: 'selected',
      studioName: 'Selected Studio',
    });
    vi.useFakeTimers();
    const oldSearch = new Subject<PerformerStudioOption[]>();
    api.searchPerformerStudios
      .mockReturnValueOnce(oldSearch)
      .mockReturnValueOnce(throwError(() => new Error('offline')));
    component.onStudioFilterChanged('old');
    await vi.advanceTimersByTimeAsync(260);
    component.onStudioFilterChanged('new');
    oldSearch.next([{ id: 'stale', name: 'Stale Studio', childStudios: [] }]);
    expect(component.studioOptions()).toEqual([]);
    await vi.advanceTimersByTimeAsync(260);
    expect(component.studioSearchError()).toContain('Failed to load');
    expect(component.selectedStudioId()).toBe('selected');
    expect(component.studioSelectOptions()[0].items[0].value).toBe('selected');
    expect(component.studioSearchLoading()).toBe(false);
  });

  it('offers actual provider popularity with its basis and defaults selection to descending', async () => {
    const { component, api, fixture } = await renderPage();
    component.onSortChanged('POPULARITY');
    fixture.detectChanges();
    expect(api.getPerformersFeed.mock.lastCall?.[2]).toMatchObject({
      sort: 'POPULARITY',
      direction: 'DESC',
    });
    expect(fixture.nativeElement.textContent).toContain(
      'Based on community fingerprint submissions.',
    );
    expect(
      component.sortOptions.find((option: { value: string }) => option.value === 'SCENE_COUNT')
        .label,
    ).toBe('Scene Count');
  });

  it('hydrates source filter, renders source badges for secondary performers, and clears source on reset', async () => {
    const { component, api, navigate, fixture } = await renderPage(
      { source: 'TPDB' },
      {
        setupStatus: {
          setupComplete: true,
          required: { stash: true, catalog: true, whisparr: true },
          catalogProvider: 'STASHDB',
          catalogProviders: ['STASHDB', 'TPDB'],
        },
        feedResponse: {
          total: 1,
          page: 1,
          perPage: 24,
          hasMore: false,
          items: [
            {
              id: 'tpdb:99',
              name: 'TPDB Performer',
              gender: 'FEMALE',
              sceneCount: 5,
              isFavorite: false,
              imageUrl: null,
              cardImageUrl: null,
              source: 'TPDB',
              sources: ['TPDB'],
            },
          ],
        },
      },
    );

    expect(component.selectedSource()).toBe('TPDB');
    expect(api.getPerformersFeed).toHaveBeenCalledWith(1, 24, {
      name: undefined,
      gender: undefined,
      sort: 'NAME',
      direction: 'ASC',
      favoritesOnly: false,
      studioId: undefined,
      source: 'TPDB',
    });
    expect(fixture.nativeElement.querySelector('#performers-source')).toBeTruthy();
    expect(
      fixture.nativeElement.querySelector('.performer-source-badge')?.textContent?.trim(),
    ).toBe('ThePornDB');

    (fixture.nativeElement.querySelector('.reset-filters-button') as HTMLButtonElement).click();
    fixture.detectChanges();

    expect(component.selectedSource()).toBe('ALL');
    expect(navigate.mock.lastCall?.[1]?.queryParams).toMatchObject({
      source: null,
    });
  });

  it('uses Name for combined lists and distinguishes unknown from zero scenes', async () => {
    const response = feed();
    response.totalKind = 'UNKNOWN';
    response.limited = true;
    response.total = 0;
    response.items[0] = { ...response.items[0]!, sceneCount: 0, sceneCountKnown: false };
    const { fixture, api, component } = await renderPage(
      { sort: 'SCENE_COUNT' },
      {
        data: readyDiscoveryData,
        feedResponse: response,
      },
    );
    expect(api.getPerformersFeed).toHaveBeenCalledExactlyOnceWith(
      1,
      24,
      expect.objectContaining({ source: 'ALL', sort: 'NAME' }),
    );
    expect(component.sourceSortOptions().map((entry: { value: string }) => entry.value)).toEqual([
      'NAME',
    ]);
    expect(fixture.nativeElement.textContent).toContain('Total performers: unknown');
    expect(fixture.nativeElement.textContent).toContain('Scenes: unknown');
    expect(fixture.nativeElement.textContent).toContain('Partial list');
    // One supported order is a static label plus a working direction, never a
    // one-option picker.
    expect(fixture.nativeElement.querySelector('#performers-sort')).toBeNull();
    expect(fixture.nativeElement.querySelector('.sort-static')?.textContent?.trim()).toBe('Name');
  });

  it('does not silently widen an unavailable TPDB studio-scoped directory', async () => {
    const { fixture, api, queryParamMap$ } = await renderPage(
      { source: 'TPDB', studio: 'tpdb:studio' },
      { data: readyDiscoveryData },
    );
    expect(api.getPerformersFeed).not.toHaveBeenCalled();
    expect(fixture.nativeElement.textContent).toContain('Clear the studio filter');
    queryParamMap$.next(convertToParamMap({ source: 'TPDB' }));
    fixture.detectChanges();
    expect(api.getPerformersFeed).toHaveBeenCalledExactlyOnceWith(
      1,
      24,
      expect.objectContaining({ source: 'TPDB', sort: 'NAME', studioId: undefined }),
    );
  });

  it.each(['timeout', 'not-found'] as const)(
    'uses the legacy list after a %s resolver result',
    async (reason) => {
      const state = discoveryCapabilitiesFailure(reason);
      const { fixture, api } = await renderPage(
        { sort: 'SCENE_COUNT' },
        {
          data: { [DISCOVERY_CAPABILITIES_ROUTE_DATA_KEY]: state },
        },
      );
      expect(api.getPerformersFeed).toHaveBeenCalledExactlyOnceWith(
        1,
        24,
        expect.objectContaining({ source: 'ALL', sort: 'SCENE_COUNT' }),
      );
      expect(fixture.nativeElement.textContent).toContain(state.message);
    },
  );

  it('keeps source, search, static Name order with direction and one labelled favourites switch above results', async () => {
    const { fixture, api } = await renderPage({}, { data: readyDiscoveryData });
    const root = fixture.nativeElement as HTMLElement;

    expect(root.querySelector('#performers-source')).toBeTruthy();
    expect(root.querySelector('#performers-query')).toBeTruthy();
    expect(root.querySelector('#performers-sort')).toBeNull();
    expect(root.querySelector('.sort-static')?.textContent?.trim()).toBe('Name');
    expect(root.querySelector('[data-testid="performers-sort-direction"]')).toBeTruthy();
    expect(root.querySelector('#performers-favorites-only')).toBeTruthy();

    const favoriteLabels = root.querySelectorAll('label[for="performers-favorites-only"]');
    expect(favoriteLabels).toHaveLength(1);
    expect(favoriteLabels[0]?.textContent?.trim()).toBe('Favorites only');

    const filtersToggle = root.querySelector(
      '[data-testid="performers-filters-toggle"]',
    ) as HTMLButtonElement;
    expect(filtersToggle.textContent).toContain('Filters (0)');
    expect(
      (root.querySelector('[data-testid="performers-filters-panel"]') as HTMLElement).hasAttribute(
        'hidden',
      ),
    ).toBe(true);

    (root.querySelector('[data-testid="performers-sort-direction"]') as HTMLButtonElement).click();
    expect(api.getPerformersFeed.mock.lastCall?.[2]).toMatchObject({
      sort: 'NAME',
      direction: 'DESC',
    });
  });

  it('folds studio and gender into Filters, counts active categories and closes on Escape with focus return', async () => {
    const { fixture, component } = await renderPage({}, { data: readyDiscoveryData });
    const root = fixture.nativeElement as HTMLElement;
    const toggle = root.querySelector(
      '[data-testid="performers-filters-toggle"]',
    ) as HTMLButtonElement;
    const panel = root.querySelector('[data-testid="performers-filters-panel"]') as HTMLElement;

    expect(toggle.textContent).toContain('Filters (0)');
    expect(panel.hasAttribute('hidden')).toBe(true);
    expect(root.querySelector('#performers-studios')).toBeTruthy();
    expect(root.querySelector('#performers-gender')).toBeTruthy();

    component.onGenderChanged('FEMALE');
    component.onStudioSelectionChanged('studio-1');
    fixture.detectChanges();
    expect(toggle.textContent).toContain('Filters (2)');

    toggle.click();
    fixture.detectChanges();
    expect(panel.hasAttribute('hidden')).toBe(false);

    toggle.focus();
    toggle.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    fixture.detectChanges();
    expect(panel.hasAttribute('hidden')).toBe(true);
    expect(document.activeElement).toBe(toggle);
  });

  it('renders no Filters disclosure when the supported source has no studio or gender filters', async () => {
    const { fixture } = await renderPage({}, { data: performersWithoutSecondaryFilters });
    const root = fixture.nativeElement as HTMLElement;

    expect(root.querySelector('[data-testid="performers-filters-toggle"]')).toBeNull();
    expect(root.querySelector('[data-testid="performers-filters-panel"]')).toBeNull();
  });

  it('clears refinements without losing the name, source and order, then Reset view restores defaults', async () => {
    const { fixture, api } = await renderPage(
      {
        source: 'STASHDB',
        q: 'Ann',
        gender: 'FEMALE',
        studio: 'studio-1',
        studioName: 'Studio One',
        fav: '1',
        dir: 'DESC',
      },
      { data: readyDiscoveryData },
    );
    const root = fixture.nativeElement as HTMLElement;

    const activeChips = root.querySelector('[data-testid="performers-active-filters"]');
    expect(activeChips?.textContent).toContain('Gender · FEMALE');
    expect(activeChips?.textContent).toContain('Studio · Studio One');
    expect(activeChips?.textContent).toContain('Favorites only');

    const beforeClear = api.getPerformersFeed.mock.calls.length;
    (
      root.querySelector('[data-testid="performers-clear-refinements"]') as HTMLButtonElement
    ).click();
    fixture.detectChanges();
    expect(api.getPerformersFeed.mock.calls.length).toBe(beforeClear + 1);
    expect(api.getPerformersFeed.mock.lastCall?.[2]).toMatchObject({
      name: 'Ann',
      source: 'STASHDB',
      sort: 'NAME',
      direction: 'DESC',
      gender: undefined,
      studioId: undefined,
      favoritesOnly: false,
    });
    expect(root.querySelector('[data-testid="performers-filters-toggle"]')?.textContent).toContain(
      'Filters (0)',
    );

    const beforeReset = api.getPerformersFeed.mock.calls.length;
    (root.querySelector('[data-testid="performers-reset-view"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(api.getPerformersFeed.mock.calls.length).toBe(beforeReset + 1);
    expect(api.getPerformersFeed.mock.lastCall?.[2]).toEqual({
      name: undefined,
      gender: undefined,
      sort: 'NAME',
      direction: 'ASC',
      favoritesOnly: false,
      studioId: undefined,
      source: 'ALL',
    });
  });

  it('keeps one first-page request per reset while a name debounce is pending', async () => {
    const { fixture, api } = await renderPage({}, { data: readyDiscoveryData });
    const component = fixture.componentInstance as any;
    const initialCalls = api.getPerformersFeed.mock.calls.length;
    vi.useFakeTimers();

    component.onNameFilterChanged('Ann');
    fixture.detectChanges();
    (
      fixture.nativeElement.querySelector(
        '[data-testid="performers-reset-view"]',
      ) as HTMLButtonElement
    ).click();
    await vi.advanceTimersByTimeAsync(400);

    expect(api.getPerformersFeed.mock.calls.length).toBe(initialCalls + 1);
    expect(api.getPerformersFeed.mock.lastCall?.[2]).toMatchObject({ name: undefined });
  });

  it('refilters an identical name after Reset view while suppressing an unchanged repeat', async () => {
    const { fixture, component, api, navigate } = await renderPage(
      {},
      { data: readyDiscoveryData },
    );
    const root = fixture.nativeElement as HTMLElement;
    const callCount = () => api.getPerformersFeed.mock.calls.length;
    vi.useFakeTimers();

    component.onNameFilterChanged('archive');
    await vi.advanceTimersByTimeAsync(400);
    expect(api.getPerformersFeed.mock.lastCall?.[2]).toMatchObject({ name: 'archive' });
    const afterArchive = callCount();

    component.onNameFilterChanged('archive');
    await vi.advanceTimersByTimeAsync(400);
    expect(callCount()).toBe(afterArchive);

    component.onFavoritesOnlyChanged(true);
    expect(api.getPerformersFeed.mock.lastCall?.[2]).toMatchObject({
      name: 'archive',
      favoritesOnly: true,
    });
    component.clearRefinements();
    expect(api.getPerformersFeed.mock.lastCall?.[2]).toMatchObject({
      name: 'archive',
      favoritesOnly: false,
    });
    const afterClear = callCount();
    component.onNameFilterChanged('archive');
    await vi.advanceTimersByTimeAsync(400);
    expect(callCount()).toBe(afterClear);

    (root.querySelector('[data-testid="performers-reset-view"]') as HTMLButtonElement).click();
    expect(api.getPerformersFeed.mock.lastCall?.[2]).toMatchObject({ name: undefined });

    const afterReset = callCount();
    component.onNameFilterChanged('archive');
    await vi.advanceTimersByTimeAsync(400);

    expect(callCount()).toBe(afterReset + 1);
    expect(api.getPerformersFeed.mock.lastCall?.[2]).toMatchObject({ name: 'archive' });
    expect(navigate.mock.lastCall?.[1]?.queryParams).toMatchObject({ q: 'archive' });
  });

  it('refilters an identical name after Back restores the unfiltered directory', async () => {
    const { fixture, component, api, queryParamMap$ } = await renderPage(
      {},
      { data: readyDiscoveryData },
    );
    const callCount = () => api.getPerformersFeed.mock.calls.length;
    vi.useFakeTimers();

    component.onNameFilterChanged('archive');
    await vi.advanceTimersByTimeAsync(400);
    expect(api.getPerformersFeed.mock.lastCall?.[2]).toMatchObject({ name: 'archive' });

    queryParamMap$.next(convertToParamMap({}));
    fixture.detectChanges();
    expect(api.getPerformersFeed.mock.lastCall?.[2]).toMatchObject({ name: undefined });

    const afterBack = callCount();
    component.onNameFilterChanged('archive');
    await vi.advanceTimersByTimeAsync(400);

    expect(callCount()).toBe(afterBack + 1);
    expect(api.getPerformersFeed.mock.lastCall?.[2]).toMatchObject({ name: 'archive' });
  });
});
