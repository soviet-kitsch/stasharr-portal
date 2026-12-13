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
});
