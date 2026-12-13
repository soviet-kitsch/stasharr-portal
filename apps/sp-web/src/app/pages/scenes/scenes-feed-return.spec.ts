import { Location, ViewportScroller } from '@angular/common';
import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { NavigationEnd, Router, provideRouter, withInMemoryScrolling } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { filter, firstValueFrom, of } from 'rxjs';
import { DiscoverService } from '../../core/api/discover.service';
import { RuntimeHealthService } from '../../core/api/runtime-health.service';
import { SetupStatusStore } from '../../core/api/setup-status.store';
import {
  FeedStateCache,
  RESTORE_FEED_NAVIGATION_STATE,
} from '../../core/navigation/feed-state-memory';
import { AppNotificationsService } from '../../core/notifications/app-notifications.service';
import { ScenesPageComponent } from './scenes-page.component';

@Component({ template: '<p>Detail fixture</p>' })
class DetailFixture {}

describe('Scenes feed return navigation', () => {
  beforeEach(() =>
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        observe = vi.fn();
        unobserve = vi.fn();
        disconnect = vi.fn();
      },
    ),
  );
  afterEach(() => {
    TestBed.resetTestingModule();
    vi.unstubAllGlobals();
  });

  it('restores loaded pages with performer/studio filters, while fresh and invalidated visits reload', async () => {
    const api = {
      getScenesFeed: vi.fn((page: number) =>
        of({
          total: 60,
          page,
          perPage: 24,
          hasMore: true,
          items: [
            {
              id: `scene-${page}`,
              title: `Scene ${page}`,
              description: null,
              imageUrl: null,
              cardImageUrl: null,
              studioId: 'studio-1',
              studio: 'Example studio',
              studioImageUrl: null,
              releaseDate: null,
              duration: null,
              type: 'SCENE',
              source: 'STASHDB',
              status: { state: 'NOT_REQUESTED' },
              requestable: true,
            },
          ],
        }),
      ),
      searchSceneTags: vi.fn(() => of([])),
      searchPerformerStudios: vi.fn(() => of([])),
    };
    TestBed.configureTestingModule({
      providers: [
        provideRouter(
          [
            { path: 'scenes', component: ScenesPageComponent },
            { path: 'detail', component: DetailFixture },
          ],
          withInMemoryScrolling({ scrollPositionRestoration: 'top' }),
        ),
        { provide: DiscoverService, useValue: api },
        {
          provide: RuntimeHealthService,
          useValue: { ensureStarted: vi.fn(), status: signal(null) },
        },
        {
          provide: SetupStatusStore,
          useValue: {
            status: signal({
              setupComplete: true,
              required: { stash: true, catalog: true, whisparr: true },
              catalogProvider: 'STASHDB',
            }),
          },
        },
        {
          provide: AppNotificationsService,
          useValue: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
        },
        {
          provide: ViewportScroller,
          useValue: {
            getScrollPosition: () => [0, 800],
            scrollToPosition: vi.fn(),
            scrollToAnchor: vi.fn(),
            setHistoryScrollRestoration: vi.fn(),
            setOffset: vi.fn(),
          },
        },
      ],
    });
    const harness = await RouterTestingHarness.create();
    const router = TestBed.inject(Router);
    const url = '/scenes?performers=p-1&performerNames=%5B%22Example%22%5D&studios=studio-1';
    const first: any = await harness.navigateByUrl(url, ScenesPageComponent);
    first.loadNextPage();
    expect(first.page()).toBe(2);
    expect(api.getScenesFeed).toHaveBeenCalledTimes(2);
    await harness.navigateByUrl('/detail');
    await router.navigateByUrl(url, { state: RESTORE_FEED_NAVIGATION_STATE });
    await harness.fixture.whenStable();
    const restored = harness.routeDebugElement?.componentInstance as any;
    expect(restored.page()).toBe(2);
    expect(restored.items().map((item: { id: string }) => item.id)).toEqual(['scene-1', 'scene-2']);
    expect(restored.selectedPerformers()).toEqual([{ id: 'p-1', name: 'Example' }]);
    expect(api.getScenesFeed).toHaveBeenCalledTimes(2);
    await harness.navigateByUrl('/detail');
    TestBed.inject(FeedStateCache).invalidateAll();
    await router.navigateByUrl(url, { state: RESTORE_FEED_NAVIGATION_STATE });
    await harness.fixture.whenStable();
    expect((harness.routeDebugElement?.componentInstance as any).page()).toBe(1);
    expect(api.getScenesFeed).toHaveBeenCalledTimes(3);
    await harness.navigateByUrl('/detail');
    await harness.navigateByUrl(url);
    expect(api.getScenesFeed).toHaveBeenCalledTimes(4);
  });

  it('keeps ordinary sort and direction on Back while a merged ranked shortcut stays highest-first', async () => {
    const api = {
      getScenesFeed: vi.fn(
        (
          page: number,
          _perPage: number,
          _sort?: string,
          _direction?: string,
          _tagIds?: string[],
          _tagMode?: string,
          _favorites?: string,
          _studioIds?: string[],
          _performerIds?: string[],
          _performerMode?: string,
          _source?: string,
        ) =>
          of({
            total: 60,
            page,
            perPage: 24,
            hasMore: false,
            items: [
              {
                id: `scene-${page}`,
                title: `Scene ${page}`,
                description: null,
                imageUrl: null,
                cardImageUrl: null,
                studioId: 'studio-1',
                studio: 'Example studio',
                studioImageUrl: null,
                releaseDate: null,
                duration: null,
                type: 'SCENE',
                source: 'TPDB',
                status: { state: 'NOT_REQUESTED' },
                requestable: true,
              },
            ],
          }),
      ),
      searchSceneTags: vi.fn(() => of([])),
      searchPerformerStudios: vi.fn(() => of([])),
    };
    TestBed.configureTestingModule({
      providers: [
        provideRouter(
          [
            { path: 'scenes', component: ScenesPageComponent },
            { path: 'detail', component: DetailFixture },
          ],
          withInMemoryScrolling({ scrollPositionRestoration: 'top' }),
        ),
        { provide: DiscoverService, useValue: api },
        {
          provide: RuntimeHealthService,
          useValue: { ensureStarted: vi.fn(), status: signal(null) },
        },
        {
          provide: SetupStatusStore,
          useValue: {
            status: signal({
              setupComplete: true,
              required: { stash: true, catalog: true, whisparr: true },
              catalogProvider: 'STASHDB',
            }),
          },
        },
        {
          provide: AppNotificationsService,
          useValue: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
        },
        {
          provide: ViewportScroller,
          useValue: {
            getScrollPosition: () => [0, 0],
            scrollToPosition: vi.fn(),
            scrollToAnchor: vi.fn(),
            setHistoryScrollRestoration: vi.fn(),
            setOffset: vi.fn(),
          },
        },
      ],
    });
    const router = TestBed.inject(Router);
    router.setUpLocationChangeListener();
    const harness = await RouterTestingHarness.create();
    const component = () => harness.routeDebugElement?.componentInstance as any;

    await harness.navigateByUrl('/scenes?sort=TITLE&dir=ASC', ScenesPageComponent);
    await harness.fixture.whenStable();
    expect(api.getScenesFeed).toHaveBeenCalledTimes(1);
    expect(api.getScenesFeed.mock.lastCall?.slice(2, 4)).toEqual(['TITLE', 'ASC']);

    await harness.navigateByUrl('/scenes?source=TPDB&sort=TRENDING&dir=ASC');
    await harness.fixture.whenStable();
    harness.detectChanges();

    expect(api.getScenesFeed).toHaveBeenCalledTimes(2);
    expect(api.getScenesFeed.mock.lastCall?.slice(2, 4)).toEqual(['TRENDING', 'DESC']);
    expect(api.getScenesFeed.mock.lastCall?.[10]).toBe('TPDB');
    // The legacy contract treats Trending as the default sort, so the URL
    // keeps only the source and drops the meaningless direction.
    expect(router.parseUrl(router.url).queryParams).toMatchObject({ source: 'TPDB' });
    expect(router.parseUrl(router.url).queryParams['dir']).toBeUndefined();
    expect(component().selectedDirection()).toBe('DESC');
    expect(
      harness.routeNativeElement?.querySelector('[data-testid="scenes-sort-direction"]'),
    ).toBeNull();

    const backDone = firstValueFrom(
      router.events.pipe(filter((event): event is NavigationEnd => event instanceof NavigationEnd)),
    );
    TestBed.inject(Location).back();
    await backDone;
    await harness.fixture.whenStable();
    harness.detectChanges();

    expect(router.parseUrl(router.url).queryParams).toMatchObject({
      sort: 'TITLE',
      dir: 'ASC',
    });
    expect(component().selectedSort()).toBe('TITLE');
    expect(component().selectedDirection()).toBe('ASC');
    expect(api.getScenesFeed).toHaveBeenCalledTimes(3);
    expect(api.getScenesFeed.mock.lastCall?.slice(2, 4)).toEqual(['TITLE', 'ASC']);
    expect(
      harness.routeNativeElement?.querySelector('[data-testid="scenes-sort-direction"]'),
    ).not.toBeNull();
  });
});
