import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject, of } from 'rxjs';
import { DiscoverService } from '../../core/api/discover.service';
import { DISCOVERY_CAPABILITIES_ROUTE_DATA_KEY } from '../../core/discovery/discovery-capabilities.route-state';
import { SetupStatusStore } from '../../core/api/setup-status.store';
import { readyDiscoveryData } from '../performers/discovery-test-data';
import { StudiosPageComponent } from './studios-page.component';

const studiosWithoutFavorites = (() => {
  const ready = (readyDiscoveryData as Record<string, any>)[DISCOVERY_CAPABILITIES_ROUTE_DATA_KEY];
  const capabilities = ready.capabilities;
  const baseFilters = capabilities.surfaces.STUDIOS.choices[0].filters;
  return {
    [DISCOVERY_CAPABILITIES_ROUTE_DATA_KEY]: {
      status: 'ready',
      capabilities: {
        ...capabilities,
        surfaces: {
          ...capabilities.surfaces,
          STUDIOS: {
            fallback: { source: 'ALL', sort: 'NAME' },
            choices: [
              {
                source: 'ALL',
                sort: 'NAME',
                supported: true,
                reason: null,
                fallback: null,
                filters: { ...baseFilters, favorites: [] },
              },
            ],
          },
        },
      },
    },
  };
})();

function feed() {
  return {
    total: 0,
    totalKind: 'UNKNOWN' as const,
    limited: true,
    page: 1,
    perPage: 24,
    hasMore: false,
    items: [],
  };
}

describe('StudiosPageComponent discovery choices', () => {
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
    TestBed.resetTestingModule();
    vi.unstubAllGlobals();
  });

  async function renderPage(params: Record<string, string> = {}, options?: { data?: object }) {
    const queryParamMap$ = new BehaviorSubject(convertToParamMap(params));
    const route = {
      queryParamMap: queryParamMap$.asObservable(),
      snapshot: { queryParamMap: convertToParamMap(params), data: options?.data },
    };
    const getStudiosFeed = vi.fn().mockReturnValue(of(feed()));

    await TestBed.configureTestingModule({
      imports: [StudiosPageComponent],
      providers: [
        provideRouter([]),
        { provide: DiscoverService, useValue: { getStudiosFeed } },
        { provide: ActivatedRoute, useValue: route },
        { provide: SetupStatusStore, useValue: { status: signal(null) } },
      ],
    }).compileComponents();

    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    const fixture = TestBed.createComponent(StudiosPageComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    return {
      fixture,
      component: fixture.componentInstance as any,
      getStudiosFeed,
      navigate,
      queryParamMap$,
    };
  }

  it('resolves a combined Created At link to Name before making the first request', async () => {
    const { fixture, getStudiosFeed } = await renderPage(
      { sort: 'CREATED_AT' },
      { data: readyDiscoveryData },
    );

    expect(getStudiosFeed).toHaveBeenCalledExactlyOnceWith(
      1,
      24,
      expect.objectContaining({ source: 'ALL', sort: 'NAME' }),
    );
    expect(fixture.nativeElement.textContent).toContain('Combined studio lists use Name.');
    expect(fixture.nativeElement.textContent).toContain('Total studios: unknown');
    expect(fixture.nativeElement.textContent).toContain('Partial list');
  });

  it('renders a static Name order with direction, one labelled favourites switch and no secondary drawer', async () => {
    const { fixture, getStudiosFeed } = await renderPage({}, { data: readyDiscoveryData });
    const root = fixture.nativeElement as HTMLElement;

    expect(root.querySelector('#studios-source')).toBeTruthy();
    expect(root.querySelector('#studios-query')).toBeTruthy();
    expect(root.querySelector('.controls-shell.app-control-shell')).toBeTruthy();
    expect(root.querySelector('#studios-sort')).toBeNull();
    expect(root.querySelector('.sort-static')?.textContent?.trim()).toBe('Name');
    expect(root.querySelector('[data-testid="studios-sort-direction"]')).toBeTruthy();
    expect(root.querySelector('#studios-favorites-only')).toBeTruthy();

    const favoriteLabels = root.querySelectorAll('label[for="studios-favorites-only"]');
    expect(favoriteLabels).toHaveLength(1);
    expect(favoriteLabels[0]?.textContent?.trim()).toBe('Favorites only');

    // No secondary drawer on Studios.
    expect(root.querySelector('[data-testid="studios-filters-toggle"]')).toBeNull();
    expect(root.querySelector('[data-testid="studios-filters-panel"]')).toBeNull();
    expect(root.querySelector('.filters-panel')).toBeNull();

    const clearButton = root.querySelector(
      '[data-testid="studios-clear-refinements"]',
    ) as HTMLButtonElement;
    const resetButton = root.querySelector(
      '[data-testid="studios-reset-view"]',
    ) as HTMLButtonElement;
    expect(clearButton.disabled).toBe(true);
    expect(resetButton.disabled).toBe(true);

    (root.querySelector('[data-testid="studios-sort-direction"]') as HTMLButtonElement).click();
    expect(getStudiosFeed.mock.lastCall?.[2]).toMatchObject({ sort: 'NAME', direction: 'DESC' });
  });

  it('clears the favourites refinement without losing the name, source and order, then Reset view restores defaults', async () => {
    const { fixture, getStudiosFeed } = await renderPage(
      { q: 'Ann', source: 'TPDB', sort: 'NAME', dir: 'DESC', fav: '1' },
      { data: readyDiscoveryData },
    );
    const root = fixture.nativeElement as HTMLElement;

    expect(root.querySelector('[data-testid="studios-active-filters"]')?.textContent).toContain(
      'Favorites only',
    );

    const beforeClear = getStudiosFeed.mock.calls.length;
    (root.querySelector('[data-testid="studios-clear-refinements"]') as HTMLButtonElement).click();
    expect(getStudiosFeed.mock.calls.length).toBe(beforeClear + 1);
    expect(getStudiosFeed.mock.lastCall?.[2]).toMatchObject({
      name: 'Ann',
      source: 'TPDB',
      sort: 'NAME',
      direction: 'DESC',
      favoritesOnly: false,
    });

    const beforeReset = getStudiosFeed.mock.calls.length;
    (root.querySelector('[data-testid="studios-reset-view"]') as HTMLButtonElement).click();
    expect(getStudiosFeed.mock.calls.length).toBe(beforeReset + 1);
    expect(getStudiosFeed.mock.lastCall?.[2]).toEqual({
      name: undefined,
      sort: 'NAME',
      direction: 'ASC',
      favoritesOnly: false,
      source: 'ALL',
    });
  });

  it('blocks a favourites selection a source cannot filter and never silently broadens it', async () => {
    const { fixture, getStudiosFeed, queryParamMap$ } = await renderPage(
      { source: 'ALL', fav: '1' },
      { data: studiosWithoutFavorites },
    );

    expect(getStudiosFeed).not.toHaveBeenCalled();
    expect(fixture.nativeElement.textContent).toContain('no favourites filter');
    expect(fixture.nativeElement.textContent).toContain('Turn off favourites only');

    queryParamMap$.next(convertToParamMap({ source: 'ALL' }));
    fixture.detectChanges();

    expect(getStudiosFeed).toHaveBeenCalledExactlyOnceWith(
      1,
      24,
      expect.objectContaining({ source: 'ALL', sort: 'NAME', favoritesOnly: false }),
    );
  });

  it('keeps one first-page request per reset while a name debounce is pending', async () => {
    const { fixture, component, getStudiosFeed } = await renderPage(
      {},
      { data: readyDiscoveryData },
    );
    const initialCalls = getStudiosFeed.mock.calls.length;
    vi.useFakeTimers();

    component.onNameFilterChanged('Ann');
    fixture.detectChanges();
    (
      fixture.nativeElement.querySelector('[data-testid="studios-reset-view"]') as HTMLButtonElement
    ).click();
    await vi.advanceTimersByTimeAsync(400);

    expect(getStudiosFeed.mock.calls.length).toBe(initialCalls + 1);
    expect(getStudiosFeed.mock.lastCall?.[2]).toMatchObject({ name: undefined });
  });

  it('refilters an identical name after Reset view while suppressing an unchanged repeat', async () => {
    const { fixture, component, getStudiosFeed, navigate } = await renderPage(
      {},
      { data: readyDiscoveryData },
    );
    const root = fixture.nativeElement as HTMLElement;
    const callCount = () => getStudiosFeed.mock.calls.length;
    vi.useFakeTimers();

    component.onNameFilterChanged('archive');
    await vi.advanceTimersByTimeAsync(400);
    expect(getStudiosFeed.mock.lastCall?.[2]).toMatchObject({ name: 'archive' });
    const afterArchive = callCount();

    component.onNameFilterChanged('archive');
    await vi.advanceTimersByTimeAsync(400);
    expect(callCount()).toBe(afterArchive);

    component.onFavoritesOnlyChanged(true);
    expect(getStudiosFeed.mock.lastCall?.[2]).toMatchObject({
      name: 'archive',
      favoritesOnly: true,
    });
    component.clearRefinements();
    expect(getStudiosFeed.mock.lastCall?.[2]).toMatchObject({
      name: 'archive',
      favoritesOnly: false,
    });
    const afterClear = callCount();
    component.onNameFilterChanged('archive');
    await vi.advanceTimersByTimeAsync(400);
    expect(callCount()).toBe(afterClear);

    (root.querySelector('[data-testid="studios-reset-view"]') as HTMLButtonElement).click();
    expect(getStudiosFeed.mock.lastCall?.[2]).toMatchObject({ name: undefined });

    const afterReset = callCount();
    component.onNameFilterChanged('archive');
    await vi.advanceTimersByTimeAsync(400);

    expect(callCount()).toBe(afterReset + 1);
    expect(getStudiosFeed.mock.lastCall?.[2]).toMatchObject({ name: 'archive' });
    expect(navigate.mock.lastCall?.[1]?.queryParams).toMatchObject({ q: 'archive' });
  });

  it('refilters an identical name after Back restores the unfiltered directory', async () => {
    const { fixture, component, getStudiosFeed, queryParamMap$ } = await renderPage(
      {},
      { data: readyDiscoveryData },
    );
    const callCount = () => getStudiosFeed.mock.calls.length;
    vi.useFakeTimers();

    component.onNameFilterChanged('archive');
    await vi.advanceTimersByTimeAsync(400);
    expect(getStudiosFeed.mock.lastCall?.[2]).toMatchObject({ name: 'archive' });

    queryParamMap$.next(convertToParamMap({}));
    fixture.detectChanges();
    expect(getStudiosFeed.mock.lastCall?.[2]).toMatchObject({ name: undefined });

    const afterBack = callCount();
    component.onNameFilterChanged('archive');
    await vi.advanceTimersByTimeAsync(400);

    expect(callCount()).toBe(afterBack + 1);
    expect(getStudiosFeed.mock.lastCall?.[2]).toMatchObject({ name: 'archive' });
  });
});
