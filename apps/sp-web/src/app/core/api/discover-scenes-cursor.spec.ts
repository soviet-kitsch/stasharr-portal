import { ViewportScroller } from '@angular/common';
import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import {
  ActivatedRoute,
  Router,
  convertToParamMap,
  provideRouter,
  withInMemoryScrolling,
} from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { BehaviorSubject, Observable, Subject, of, throwError } from 'rxjs';
import { RuntimeHealthService } from '../../core/api/runtime-health.service';
import { RuntimeHealthResponse } from '../../core/api/runtime-health.types';
import { SetupStatusStore } from '../../core/api/setup-status.store';
import { SetupStatusResponse } from '../../core/api/setup.types';
import { AppNotificationsService } from '../../core/notifications/app-notifications.service';
import { RESTORE_FEED_NAVIGATION_STATE } from '../../core/navigation/feed-state-memory';
import { ScenesPageComponent } from '../../pages/scenes/scenes-page.component';
import { DiscoverService } from './discover.service';
import {
  SceneExplorerItem,
  SceneFeedCoverageEntry,
  ScenesFeedContinuation,
  ScenesFeedResponse,
} from './discover.types';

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

@Component({ template: '<p>Detail fixture</p>' })
class DetailFixture {}

let observerCallback: IntersectionObserverCallback | null = null;

function buildScene(
  id: string,
  source: SceneExplorerItem['source'] = 'STASHDB',
): SceneExplorerItem {
  return {
    id,
    title: id,
    description: null,
    imageUrl: null,
    cardImageUrl: null,
    studioId: 'studio-1',
    studio: 'Studio',
    studioImageUrl: null,
    releaseDate: null,
    duration: null,
    type: 'SCENE',
    source,
    status: { state: 'NOT_REQUESTED' },
    requestable: true,
  };
}

function buildFeed(
  page: number,
  items: SceneExplorerItem[],
  overrides: Partial<ScenesFeedResponse> = {},
): ScenesFeedResponse {
  return {
    total: items.length,
    page,
    perPage: 24,
    hasMore: false,
    items,
    ...overrides,
  };
}

function triggerSentinelIntersection(): void {
  observerCallback?.(
    [{ isIntersecting: true } as IntersectionObserverEntry],
    {} as IntersectionObserver,
  );
}

type FeedHandler = (
  page: number,
  continuation: ScenesFeedContinuation | undefined,
  source: string | undefined,
) => Observable<ScenesFeedResponse>;

describe('DiscoverService cursor transport', () => {
  afterEach(() => {
    TestBed.inject(HttpTestingController).verify();
    TestBed.resetTestingModule();
  });

  it('keeps the historic request shape when no continuation is supplied', () => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });

    TestBed.inject(DiscoverService)
      .getScenesFeed(
        2,
        24,
        'DATE',
        'DESC',
        ['tag-1'],
        'OR',
        undefined,
        ['studio-1'],
        ['p-1'],
        'OR',
        'ALL',
      )
      .subscribe();

    const request = TestBed.inject(HttpTestingController).expectOne(
      (candidate) => candidate.url === '/api/scenes',
    );
    expect(request.request.params.get('page')).toBe('2');
    expect(request.request.params.get('tagIds')).toBe('tag-1');
    expect(request.request.params.get('source')).toBe('ALL');
    expect(request.request.params.has('cursor')).toBe(false);
    expect(request.request.params.has('retryFailed')).toBe(false);
    request.flush({ items: [] });
  });

  it('sends the previous cursor without retryFailed for an ordinary next page', () => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });

    TestBed.inject(DiscoverService)
      .getScenesFeed(
        3,
        24,
        'DATE',
        'DESC',
        ['tag-1'],
        'AND',
        'ALL',
        ['studio-1'],
        ['p-1'],
        'AND',
        'TPDB',
        undefined,
        { cursor: 'cursor-2' },
      )
      .subscribe();

    const request = TestBed.inject(HttpTestingController).expectOne(
      (candidate) => candidate.url === '/api/scenes',
    );
    expect(request.request.params.get('page')).toBe('3');
    expect(request.request.params.get('cursor')).toBe('cursor-2');
    expect(request.request.params.has('retryFailed')).toBe(false);
    expect(request.request.params.get('source')).toBe('TPDB');
    expect(request.request.params.get('tagIds')).toBe('tag-1');
    request.flush({ items: [] });
  });

  it('adds retryFailed=true while keeping every filter and the cursor', () => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });

    TestBed.inject(DiscoverService)
      .getScenesFeed(
        2,
        24,
        'TRENDING',
        'DESC',
        [],
        'OR',
        undefined,
        ['studio-1'],
        ['p-1'],
        'OR',
        'FANSDB',
        undefined,
        { cursor: 'cursor-1', retryFailed: true },
      )
      .subscribe();

    const request = TestBed.inject(HttpTestingController).expectOne(
      (candidate) => candidate.url === '/api/scenes',
    );
    expect(request.request.params.get('page')).toBe('2');
    expect(request.request.params.get('cursor')).toBe('cursor-1');
    expect(request.request.params.get('retryFailed')).toBe('true');
    expect(request.request.params.get('source')).toBe('FANSDB');
    expect(request.request.params.get('studioIds')).toBe('studio-1');
    expect(request.request.params.get('performerIds')).toBe('p-1');
    request.flush({ items: [] });
  });
});

describe('Scenes feed continuation contract', () => {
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
    vi.useRealTimers();
    vi.unstubAllGlobals();
    TestBed.resetTestingModule();
  });

  async function renderPage(handler: FeedHandler, initialQueryParams: Record<string, string> = {}) {
    const queryParamMap = convertToParamMap(initialQueryParams);
    const queryParamMap$ = new BehaviorSubject(queryParamMap);
    const getScenesFeed = vi.fn(
      (
        page: number,
        _perPage: number,
        _sort: unknown,
        _direction: unknown,
        _tagIds: unknown,
        _tagMode: unknown,
        _favorites: unknown,
        _studioIds: unknown,
        _performerIds: unknown,
        _performerMode: unknown,
        source: string | undefined,
        _studioIdentity: unknown,
        continuation: ScenesFeedContinuation | undefined,
      ) => handler(page, continuation, source),
    );
    const discoverService = {
      getScenesFeed,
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
      snapshot: { queryParamMap },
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

  function lastContinuation(discoverService: { getScenesFeed: { mock: { lastCall: any } } }) {
    return discoverService.getScenesFeed.mock.lastCall?.[12] as ScenesFeedContinuation | undefined;
  }

  it('renders an honest estimated total, combined scope hint and one coverage line with retry', async () => {
    const coverage: SceneFeedCoverageEntry[] = [
      { source: 'TPDB', state: 'FAILED', reason: 'RATE_LIMITED', retryAfterMs: 0 },
      { source: 'FANSDB', state: 'EXCLUDED', reason: 'FILTER' },
    ];
    const { fixture } = await renderPage(() =>
      of(
        buildFeed(1, [buildScene('scene-1'), buildScene('scene-2')], {
          total: 50,
          totalKind: 'ESTIMATED',
          hasMore: true,
          nextCursor: 'cursor-1',
          limited: true,
          coverage,
        }),
      ),
    );

    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('About 50 scenes · estimated');
    expect(text).not.toContain('Total scenes: 0');
    // Without a server matrix the unqualified All Sources scope is DATE, so
    // the combined hint must describe supported orders, not a blended rank.
    expect(fixture.nativeElement.querySelector('.controls-note')?.textContent).toContain(
      'Combined scenes use Release Date or Title across sources',
    );

    const status = fixture.nativeElement.querySelector(
      '[data-testid="scenes-coverage-status"]',
    ) as HTMLElement | null;
    expect(status?.textContent).toContain('ThePornDB failed (rate limited)');
    expect(status?.textContent).toContain('FansDB excluded (filtered out)');
    expect(status?.textContent).toContain('capped per source');

    const retry = status?.querySelector('.coverage-retry') as HTMLButtonElement | null;
    expect(retry).not.toBeNull();
    expect(retry?.disabled).toBe(false);
    expect(retry?.textContent?.trim()).toBe('Retry unavailable sources');
  });

  it('labels an unknown total by rows shown and keeps exceptions out of the empty state', async () => {
    const { fixture } = await renderPage(() =>
      of(
        buildFeed(1, [buildScene('scene-1')], {
          total: 0,
          totalKind: 'UNKNOWN',
          coverage: [{ source: 'TPDB', state: 'DEGRADED', reason: 'INCOMPLETE' }],
        }),
      ),
    );

    expect(fixture.nativeElement.textContent).toContain('Showing 1 scene · total unknown');
    expect(fixture.nativeElement.querySelector('[data-testid="scenes-empty-state"]')).toBeNull();
    expect(fixture.nativeElement.textContent).not.toContain('Total scenes: 0');
  });

  it('does not present an incomplete combined feed as a genuine empty result', async () => {
    const { fixture, component } = await renderPage(() =>
      of(
        buildFeed(1, [], {
          total: 0,
          totalKind: 'UNKNOWN',
          coverage: [{ source: 'TPDB', state: 'FAILED', reason: 'UNAVAILABLE' }],
        }),
      ),
    );

    expect(fixture.nativeElement.querySelector('[data-testid="scenes-empty-state"]')).toBeNull();
    const partial = fixture.nativeElement.querySelector(
      '[data-testid="scenes-partial-state"]',
    ) as HTMLElement | null;
    expect(partial?.textContent).toContain('Results are incomplete');
    expect(partial?.textContent).toContain('not a confirmed empty feed');
    expect(component.items()).toEqual([]);
  });

  it('keeps a genuine empty feed empty when every source reports OK', async () => {
    const { fixture } = await renderPage(() =>
      of(
        buildFeed(1, [], {
          total: 0,
          totalKind: 'EXACT',
          coverage: [{ source: 'STASHDB', state: 'OK' }],
        }),
      ),
    );

    expect(
      fixture.nativeElement.querySelector('[data-testid="scenes-empty-state"]'),
    ).not.toBeNull();
    expect(
      fixture.nativeElement.querySelector('[data-testid="scenes-coverage-status"]'),
    ).toBeNull();
    expect(fixture.nativeElement.textContent).toContain('Total scenes: 0');
  });

  it('sends the previous nextCursor with page+1 and appends the new page once', async () => {
    const requests: Array<number | undefined> = [];
    const continuations: Array<ScenesFeedContinuation | undefined> = [];
    const { fixture, component, discoverService } = await renderPage((page, continuation) => {
      requests.push(page);
      continuations.push(continuation);
      if (page === 1) {
        return of(
          buildFeed(1, [buildScene('scene-1')], {
            total: 48,
            totalKind: 'EXACT',
            hasMore: true,
            nextCursor: 'cursor-1',
            coverage: [{ source: 'STASHDB', state: 'OK' }],
          }),
        );
      }

      return of(
        buildFeed(2, [buildScene('scene-2')], {
          total: 48,
          totalKind: 'EXACT',
          hasMore: false,
          nextCursor: 'cursor-terminal',
          coverage: [{ source: 'STASHDB', state: 'OK' }],
        }),
      );
    });

    triggerSentinelIntersection();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(requests).toEqual([1, 2]);
    expect(continuations).toEqual([undefined, { cursor: 'cursor-1' }]);
    expect(discoverService.getScenesFeed.mock.calls[0]?.length).toBe(11);
    expect(discoverService.getScenesFeed.mock.calls[1]?.length).toBe(13);
    expect(component.items().map((item: SceneExplorerItem) => item.id)).toEqual([
      'scene-1',
      'scene-2',
    ]);
    expect(component.nextCursor()).toBe('cursor-terminal');

    triggerSentinelIntersection();
    expect(requests).toEqual([1, 2]);
  });

  it('retries only failed sources, appends recovered rows once and advances the cursor', async () => {
    const retryRequest = new Subject<ScenesFeedResponse>();
    const requests: Array<number | undefined> = [];
    const continuations: Array<ScenesFeedContinuation | undefined> = [];
    const { fixture, component, discoverService } = await renderPage((page, continuation) => {
      requests.push(page);
      continuations.push(continuation);
      if (page === 1) {
        return of(
          buildFeed(1, [buildScene('scene-1')], {
            total: 2,
            totalKind: 'UNKNOWN',
            hasMore: false,
            nextCursor: 'cursor-end',
            coverage: [
              { source: 'STASHDB', state: 'OK' },
              { source: 'TPDB', state: 'FAILED', reason: 'TIMEOUT' },
            ],
          }),
        );
      }
      if (page === 2) {
        return retryRequest;
      }

      return of(
        buildFeed(3, [buildScene('scene-3')], {
          total: 3,
          totalKind: 'EXACT',
          hasMore: false,
          nextCursor: 'cursor-end-2',
        }),
      );
    });

    const retryButton = fixture.nativeElement.querySelector('.coverage-retry') as HTMLButtonElement;
    expect(retryButton).not.toBeNull();
    retryButton.click();
    fixture.detectChanges();

    expect(requests).toEqual([1, 2]);
    expect(continuations[1]).toEqual({ cursor: 'cursor-end', retryFailed: true });

    // A second activation while the retry is in flight must not fan out.
    component.retryUnavailableSources();
    expect(requests).toEqual([1, 2]);

    retryRequest.next(
      buildFeed(2, [buildScene('scene-1'), buildScene('scene-r')], {
        total: 3,
        totalKind: 'EXACT',
        hasMore: true,
        nextCursor: 'cursor-end-2',
        coverage: [
          { source: 'STASHDB', state: 'OK' },
          { source: 'TPDB', state: 'OK' },
        ],
      }),
    );
    retryRequest.complete();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(component.items().map((item: SceneExplorerItem) => item.id)).toEqual([
      'scene-1',
      'scene-r',
    ]);
    expect(component.nextCursor()).toBe('cursor-end-2');
    expect(fixture.nativeElement.querySelector('.coverage-retry')).toBeNull();

    triggerSentinelIntersection();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(requests).toEqual([1, 2, 3]);
    expect(continuations[2]).toEqual({ cursor: 'cursor-end-2' });
    expect(component.items().map((item: SceneExplorerItem) => item.id)).toEqual([
      'scene-1',
      'scene-r',
      'scene-3',
    ]);
  });

  it('holds the retry button for the source cooldown and then clears the wait', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date('2026-12-12T12:00:00.000Z'));

    const retryRequest = new Subject<ScenesFeedResponse>();
    const requests: Array<number | undefined> = [];
    const { fixture } = await renderPage((page) => {
      requests.push(page);
      if (page === 1) {
        return of(
          buildFeed(1, [buildScene('scene-1')], {
            total: 1,
            totalKind: 'EXACT',
            hasMore: false,
            nextCursor: 'cursor-1',
            coverage: [
              { source: 'TPDB', state: 'FAILED', reason: 'RATE_LIMITED', retryAfterMs: 2_000 },
            ],
          }),
        );
      }

      return retryRequest;
    });

    const button = () =>
      fixture.nativeElement.querySelector('.coverage-retry') as HTMLButtonElement | null;
    expect(button()?.disabled).toBe(true);
    expect(button()?.textContent?.trim()).toBe('Retry unavailable sources in 2s');
    expect(
      fixture.nativeElement.querySelector('[data-testid="scenes-coverage-status"]')?.textContent,
    ).toContain('retry in 2s');

    button()?.click();
    expect(requests).toEqual([1]);

    vi.advanceTimersByTime(1_000);
    fixture.detectChanges();
    expect(button()?.textContent?.trim()).toBe('Retry unavailable sources in 1s');

    vi.advanceTimersByTime(1_000);
    fixture.detectChanges();
    expect(button()?.disabled).toBe(false);
    expect(button()?.textContent?.trim()).toBe('Retry unavailable sources');

    button()?.click();
    fixture.detectChanges();
    expect(requests).toEqual([1, 2]);
    retryRequest.complete();
    fixture.destroy();
  });

  it('ignores a stale retry response after a filter reset replaces the feed context', async () => {
    const retryRequest = new Subject<ScenesFeedResponse>();
    let pageOneCalls = 0;
    const { fixture, component } = await renderPage((page) => {
      if (page === 1) {
        pageOneCalls += 1;
        return of(
          buildFeed(1, [buildScene(pageOneCalls === 1 ? 'scene-1' : 'fresh-1')], {
            total: 1,
            totalKind: 'UNKNOWN',
            hasMore: pageOneCalls === 1,
            nextCursor: pageOneCalls === 1 ? 'cursor-old' : 'cursor-new',
            coverage: [
              {
                source: 'TPDB',
                state: pageOneCalls === 1 ? 'FAILED' : 'OK',
                reason: pageOneCalls === 1 ? 'TIMEOUT' : undefined,
              },
            ],
          }),
        );
      }

      return retryRequest;
    });

    (fixture.nativeElement.querySelector('.coverage-retry') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(component.items().map((item: SceneExplorerItem) => item.id)).toEqual(['scene-1']);

    component.resetFeedAndReload();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(component.items().map((item: SceneExplorerItem) => item.id)).toEqual(['fresh-1']);
    expect(component.nextCursor()).toBe('cursor-new');

    retryRequest.next(
      buildFeed(2, [buildScene('stale-recovered')], {
        total: 2,
        totalKind: 'EXACT',
        hasMore: false,
        nextCursor: 'stale-cursor',
      }),
    );
    retryRequest.complete();
    fixture.detectChanges();

    expect(component.items().map((item: SceneExplorerItem) => item.id)).toEqual(['fresh-1']);
    expect(component.nextCursor()).toBe('cursor-new');
  });

  it('keeps rows on a 410, offers one explicit restart and never loops', async () => {
    const pageTwo = new Subject<ScenesFeedResponse>();
    let pageOneCalls = 0;
    const requests: Array<number | undefined> = [];
    const { fixture, component, discoverService } = await renderPage((page) => {
      requests.push(page);
      if (page === 1) {
        pageOneCalls += 1;
        return of(
          buildFeed(1, [buildScene(pageOneCalls === 1 ? 'scene-1' : 'scene-fresh')], {
            total: pageOneCalls === 1 ? 48 : 1,
            totalKind: 'EXACT',
            hasMore: pageOneCalls === 1,
            nextCursor: pageOneCalls === 1 ? 'cursor-1' : 'cursor-fresh',
            coverage: [{ source: 'STASHDB', state: 'OK' }],
          }),
        );
      }

      return pageTwo;
    });

    triggerSentinelIntersection();
    expect(requests).toEqual([1, 2]);

    pageTwo.error(new HttpErrorResponse({ status: 410, statusText: 'Gone' }));
    pageTwo.complete();
    fixture.detectChanges();

    expect(component.items().map((item: SceneExplorerItem) => item.id)).toEqual(['scene-1']);
    expect(component.page()).toBe(1);
    expect(component.cursorExpired()).toBe(true);
    expect(component.loadMoreError()).toBeNull();
    const expired = fixture.nativeElement.querySelector(
      '[data-testid="scenes-cursor-expired"]',
    ) as HTMLElement | null;
    expect(expired?.textContent).toContain('This result page expired');
    expect(expired?.querySelector('button')?.textContent?.trim()).toBe('Restart from first page');

    triggerSentinelIntersection();
    triggerSentinelIntersection();
    triggerSentinelIntersection();
    expect(requests).toEqual([1, 2]);
    expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(2);

    (expired?.querySelector('button') as HTMLButtonElement).click();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(requests).toEqual([1, 2, 1]);
    expect(component.cursorExpired()).toBe(false);
    expect(component.items().map((item: SceneExplorerItem) => item.id)).toEqual(['scene-fresh']);
    expect(component.nextCursor()).toBe('cursor-fresh');

    triggerSentinelIntersection();
    expect(requests).toEqual([1, 2, 1]);
  });

  it('migrates a cold legacy page/cursor link once with replaceUrl while keeping filters', async () => {
    const { fixture, discoverService, navigateSpy, queryParamMap$ } = await renderPage(
      () =>
        of(
          buildFeed(1, [buildScene('scene-1')], {
            total: 1,
            totalKind: 'EXACT',
            hasMore: false,
            nextCursor: 'cursor-1',
          }),
        ),
      { sort: 'DATE', performers: 'p-1', page: '3', cursor: 'legacy-cursor' },
    );

    expect(discoverService.getScenesFeed.mock.calls[0]?.slice(0, 3)).toEqual([1, 24, 'DATE']);
    expect(discoverService.getScenesFeed.mock.calls[0]?.[8]).toEqual(['p-1']);
    expect(discoverService.getScenesFeed.mock.calls[0]?.length).toBe(11);

    const migrationCalls = navigateSpy.mock.calls.filter(
      ([, extras]) => extras?.queryParams?.['page'] === null,
    );
    expect(migrationCalls).toHaveLength(1);
    expect(migrationCalls[0]?.[1]).toMatchObject({
      queryParams: { cursor: null, page: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });

    queryParamMap$.next(convertToParamMap({ sort: 'DATE', performers: 'p-1' }));
    fixture.detectChanges();
    await fixture.whenStable();

    expect(
      navigateSpy.mock.calls.filter(([, extras]) => extras?.queryParams?.['page'] === null),
    ).toHaveLength(1);
    expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(1);
  });

  it('surfaces a 502 with per-source coverage instead of a blank page', async () => {
    const { fixture } = await renderPage(() =>
      throwError(
        () =>
          new HttpErrorResponse({
            status: 502,
            error: {
              message: 'All catalog sources are unavailable.',
              coverage: [
                { source: 'STASHDB', state: 'FAILED', reason: 'TIMEOUT' },
                { source: 'TPDB', state: 'FAILED', reason: 'UNAVAILABLE' },
              ],
            },
          }),
      ),
    );

    expect(fixture.nativeElement.textContent).toContain('All catalog sources are unavailable.');
    const status = fixture.nativeElement.querySelector(
      '[data-testid="scenes-coverage-status"]',
    ) as HTMLElement | null;
    expect(status?.textContent).toContain('StashDB failed (timed out)');
    expect(status?.textContent).toContain('ThePornDB failed (unavailable)');
    expect(fixture.nativeElement.querySelector('[data-testid="scenes-empty-state"]')).toBeNull();
  });

  it('keeps the selected single source on ordinary and retry continuations', async () => {
    const sources: Array<string | undefined> = [];
    const continuations: Array<ScenesFeedContinuation | undefined> = [];
    const { fixture, component } = await renderPage(
      (page, continuation, source) => {
        sources.push(source);
        continuations.push(continuation);
        if (page === 1) {
          return of(
            buildFeed(1, [buildScene('tpdb:1', 'TPDB')], {
              total: 1,
              totalKind: 'EXACT',
              hasMore: true,
              nextCursor: 'cursor-tpdb',
              coverage: [{ source: 'TPDB', state: 'FAILED', reason: 'STALE' }],
            }),
          );
        }

        return of(
          buildFeed(2, [buildScene('tpdb:2', 'TPDB')], {
            total: 2,
            totalKind: 'EXACT',
            hasMore: false,
            nextCursor: 'cursor-tpdb-end',
            coverage: [{ source: 'TPDB', state: 'OK' }],
          }),
        );
      },
      { source: 'TPDB' },
    );

    expect(sources).toEqual(['TPDB']);
    expect(fixture.nativeElement.querySelector('.coverage-retry')).not.toBeNull();

    (fixture.nativeElement.querySelector('.coverage-retry') as HTMLButtonElement).click();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(sources).toEqual(['TPDB', 'TPDB']);
    expect(continuations[1]).toEqual({ cursor: 'cursor-tpdb', retryFailed: true });
    expect(component.items().map((item: SceneExplorerItem) => item.id)).toEqual([
      'tpdb:1',
      'tpdb:2',
    ]);
  });

  it('falls back to page/page+1 when a legacy response has no cursor or total kind', async () => {
    const requests: Array<number | undefined> = [];
    const { component, discoverService } = await renderPage((page) => {
      requests.push(page);
      if (page === 1) {
        return of(buildFeed(1, [buildScene('scene-1')], { total: 2, hasMore: true }));
      }

      return of(buildFeed(2, [buildScene('scene-2')], { total: 2, hasMore: false }));
    });

    expect(component.scenesTotalLabel()).toBe('Total scenes: 2');

    triggerSentinelIntersection();
    expect(requests).toEqual([1, 2]);
    expect(discoverService.getScenesFeed.mock.calls[1]?.length).toBe(11);
    expect(component.items().map((item: SceneExplorerItem) => item.id)).toEqual([
      'scene-1',
      'scene-2',
    ]);
  });

  it('rejects a wrong page without changing the saved cursor, kind, rows or coverage', async () => {
    const requests: Array<number | undefined> = [];
    const continuations: Array<ScenesFeedContinuation | undefined> = [];
    const pageRequests: Subject<ScenesFeedResponse>[] = [];
    const { fixture, component } = await renderPage((page, continuation) => {
      requests.push(page);
      continuations.push(continuation);
      if (page === 1) {
        return of(
          buildFeed(1, [buildScene('scene-1')], {
            total: 48,
            totalKind: 'EXACT',
            hasMore: true,
            nextCursor: 'cursor-1',
            coverage: [{ source: 'STASHDB', state: 'OK' }],
          }),
        );
      }

      const request = new Subject<ScenesFeedResponse>();
      pageRequests.push(request);
      return request;
    });

    triggerSentinelIntersection();
    expect(requests).toEqual([1, 2]);

    pageRequests[0].next(
      buildFeed(3, [buildScene('scene-3')], {
        total: 999,
        totalKind: 'UNKNOWN',
        hasMore: false,
        nextCursor: 'bad-cursor',
        coverage: [{ source: 'TPDB', state: 'FAILED', reason: 'TIMEOUT' }],
      }),
    );
    pageRequests[0].complete();
    fixture.detectChanges();

    expect(component.page()).toBe(1);
    expect(component.items().map((item: SceneExplorerItem) => item.id)).toEqual(['scene-1']);
    expect(component.hasMore()).toBe(true);
    expect(component.total()).toBe(48);
    expect(component.nextCursor()).toBe('cursor-1');
    expect(component.totalKind()).toBe('EXACT');
    expect(component.coverage()).toEqual([{ source: 'STASHDB', state: 'OK' }]);
    expect(component.loadMoreError()).toContain(
      'The feed returned page 3 instead of page 2. Retry to load the expected page.',
    );
    expect(
      fixture.nativeElement.querySelector('[data-testid="scenes-coverage-status"]'),
    ).toBeNull();

    const retry = fixture.nativeElement.querySelector(
      '.load-more-error .retry-button',
    ) as HTMLButtonElement | null;
    expect(retry).not.toBeNull();
    retry?.click();
    fixture.detectChanges();

    expect(requests).toEqual([1, 2, 2]);
    expect(continuations[2]).toEqual({ cursor: 'cursor-1' });

    pageRequests[1].next(
      buildFeed(2, [buildScene('scene-2')], {
        total: 48,
        totalKind: 'EXACT',
        hasMore: false,
        nextCursor: 'cursor-2',
        coverage: [{ source: 'STASHDB', state: 'OK' }],
      }),
    );
    pageRequests[1].complete();
    fixture.detectChanges();

    expect(component.items().map((item: SceneExplorerItem) => item.id)).toEqual([
      'scene-1',
      'scene-2',
    ]);
    expect(component.nextCursor()).toBe('cursor-2');
    expect(component.loadMoreError()).toBeNull();
  });

  it('rejects a wrong selective retry page and keeps the old cursor and coverage', async () => {
    const requests: Array<number | undefined> = [];
    const continuations: Array<ScenesFeedContinuation | undefined> = [];
    const pageRequests: Subject<ScenesFeedResponse>[] = [];
    const initialCoverage: SceneFeedCoverageEntry[] = [
      { source: 'STASHDB', state: 'OK' },
      { source: 'TPDB', state: 'FAILED', reason: 'TIMEOUT' },
    ];
    const { fixture, component } = await renderPage((page, continuation) => {
      requests.push(page);
      continuations.push(continuation);
      if (page === 1) {
        return of(
          buildFeed(1, [buildScene('scene-1')], {
            total: 2,
            totalKind: 'UNKNOWN',
            hasMore: false,
            nextCursor: 'cursor-1',
            coverage: initialCoverage,
          }),
        );
      }

      const request = new Subject<ScenesFeedResponse>();
      pageRequests.push(request);
      return request;
    });

    (fixture.nativeElement.querySelector('.coverage-retry') as HTMLButtonElement).click();
    fixture.detectChanges();

    expect(requests).toEqual([1, 2]);
    expect(continuations[1]).toEqual({ cursor: 'cursor-1', retryFailed: true });

    pageRequests[0].next(
      buildFeed(3, [buildScene('scene-x')], {
        total: 99,
        totalKind: 'EXACT',
        hasMore: false,
        nextCursor: 'bad-cursor',
        coverage: [{ source: 'TPDB', state: 'OK' }],
      }),
    );
    pageRequests[0].complete();
    fixture.detectChanges();

    expect(component.page()).toBe(1);
    expect(component.items().map((item: SceneExplorerItem) => item.id)).toEqual(['scene-1']);
    expect(component.nextCursor()).toBe('cursor-1');
    expect(component.totalKind()).toBe('UNKNOWN');
    expect(component.coverage()).toEqual(initialCoverage);
    expect(component.loadMoreError()).toContain(
      'The feed returned page 3 instead of page 2. Retry to load the expected page.',
    );

    const retry = fixture.nativeElement.querySelector(
      '.load-more-error .retry-button',
    ) as HTMLButtonElement | null;
    expect(retry).not.toBeNull();
    retry?.click();
    fixture.detectChanges();

    expect(requests).toEqual([1, 2, 2]);
    expect(continuations[2]).toEqual({ cursor: 'cursor-1', retryFailed: true });

    pageRequests[1].next(
      buildFeed(2, [buildScene('scene-1'), buildScene('scene-recovered')], {
        total: 2,
        totalKind: 'EXACT',
        hasMore: false,
        nextCursor: 'cursor-2',
        coverage: [{ source: 'TPDB', state: 'OK' }],
      }),
    );
    pageRequests[1].complete();
    fixture.detectChanges();

    expect(component.items().map((item: SceneExplorerItem) => item.id)).toEqual([
      'scene-1',
      'scene-recovered',
    ]);
    expect(component.loadMoreError()).toBeNull();
  });

  it('repeats a failed selective retry at the same cursor when no more pages remain', async () => {
    const requests: Array<number | undefined> = [];
    const continuations: Array<ScenesFeedContinuation | undefined> = [];
    const pageRequests: Subject<ScenesFeedResponse>[] = [];
    const { fixture, component } = await renderPage((page, continuation) => {
      requests.push(page);
      continuations.push(continuation);
      if (page === 1) {
        return of(
          buildFeed(1, [buildScene('scene-1')], {
            total: 1,
            totalKind: 'UNKNOWN',
            hasMore: false,
            nextCursor: 'cursor-1',
            coverage: [
              { source: 'STASHDB', state: 'OK' },
              { source: 'TPDB', state: 'FAILED', reason: 'UNAVAILABLE' },
            ],
          }),
        );
      }

      const request = new Subject<ScenesFeedResponse>();
      pageRequests.push(request);
      return request;
    });

    (fixture.nativeElement.querySelector('.coverage-retry') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(requests).toEqual([1, 2]);

    pageRequests[0].error(
      new HttpErrorResponse({
        status: 503,
        error: {
          message: 'Catalog is temporarily unavailable',
          coverage: [{ source: 'TPDB', state: 'FAILED', reason: 'UNAVAILABLE' }],
        },
      }),
    );
    fixture.detectChanges();

    expect(component.loadMoreError()).toBe('Catalog is temporarily unavailable');
    const retry = fixture.nativeElement.querySelector(
      '.load-more-error .retry-button',
    ) as HTMLButtonElement | null;
    expect(retry).not.toBeNull();
    retry?.click();
    fixture.detectChanges();

    expect(requests).toEqual([1, 2, 2]);
    expect(continuations[2]).toEqual({ cursor: 'cursor-1', retryFailed: true });

    pageRequests[1].next(
      buildFeed(2, [buildScene('scene-1'), buildScene('scene-r')], {
        total: 2,
        totalKind: 'EXACT',
        hasMore: false,
        nextCursor: 'cursor-2',
        coverage: [{ source: 'TPDB', state: 'OK' }],
      }),
    );
    pageRequests[1].complete();
    fixture.detectChanges();

    expect(component.items().map((item: SceneExplorerItem) => item.id)).toEqual([
      'scene-1',
      'scene-r',
    ]);
    expect(component.loadMoreError()).toBeNull();
  });

  it('keeps a failed selective retry selective when more pages remain', async () => {
    const requests: Array<number | undefined> = [];
    const continuations: Array<ScenesFeedContinuation | undefined> = [];
    const pageRequests: Subject<ScenesFeedResponse>[] = [];
    const { fixture } = await renderPage((page, continuation) => {
      requests.push(page);
      continuations.push(continuation);
      if (page === 1) {
        return of(
          buildFeed(1, [buildScene('scene-1')], {
            total: 48,
            totalKind: 'EXACT',
            hasMore: true,
            nextCursor: 'cursor-1',
            coverage: [
              { source: 'STASHDB', state: 'OK' },
              { source: 'TPDB', state: 'FAILED', reason: 'TIMEOUT' },
            ],
          }),
        );
      }

      const request = new Subject<ScenesFeedResponse>();
      pageRequests.push(request);
      return request;
    });

    (fixture.nativeElement.querySelector('.coverage-retry') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(requests).toEqual([1, 2]);

    pageRequests[0].error(new HttpErrorResponse({ status: 500, error: { message: 'Boom' } }));
    fixture.detectChanges();

    const retry = fixture.nativeElement.querySelector(
      '.load-more-error .retry-button',
    ) as HTMLButtonElement;
    retry.click();
    fixture.detectChanges();

    expect(requests).toEqual([1, 2, 2]);
    expect(continuations[2]).toEqual({ cursor: 'cursor-1', retryFailed: true });
    expect(continuations.filter((entry) => entry && !entry.retryFailed)).toHaveLength(0);
    pageRequests[1].complete();
    fixture.destroy();
  });

  it('pauses after a duplicate-only selective retry and offers one explicit Load next page', async () => {
    const requests: Array<number | undefined> = [];
    const continuations: Array<ScenesFeedContinuation | undefined> = [];
    const pageRequests: Subject<ScenesFeedResponse>[] = [];
    const { fixture, component, discoverService } = await renderPage((page, continuation) => {
      requests.push(page);
      continuations.push(continuation);
      if (page === 1) {
        return of(
          buildFeed(1, [buildScene('scene-1')], {
            total: 48,
            totalKind: 'EXACT',
            hasMore: true,
            nextCursor: 'cursor-1',
            coverage: [
              { source: 'STASHDB', state: 'OK' },
              { source: 'TPDB', state: 'FAILED', reason: 'TIMEOUT' },
            ],
          }),
        );
      }

      const request = new Subject<ScenesFeedResponse>();
      pageRequests.push(request);
      return request;
    });

    (fixture.nativeElement.querySelector('.coverage-retry') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(requests).toEqual([1, 2]);

    pageRequests[0].next(
      buildFeed(2, [buildScene('scene-1')], {
        total: 48,
        totalKind: 'EXACT',
        hasMore: true,
        nextCursor: 'cursor-2',
        coverage: [{ source: 'TPDB', state: 'OK' }],
      }),
    );
    pageRequests[0].complete();
    fixture.detectChanges();

    expect(component.page()).toBe(2);
    expect(component.loadMorePaused()).toBe(true);
    expect(component.loadMoreError()).toBeNull();
    expect(component.items().map((item: SceneExplorerItem) => item.id)).toEqual(['scene-1']);

    const continuation = fixture.nativeElement.querySelector(
      '.load-more-paused button',
    ) as HTMLButtonElement | null;
    expect(continuation?.textContent?.trim()).toBe('Load next page');

    triggerSentinelIntersection();
    triggerSentinelIntersection();
    expect(requests).toEqual([1, 2]);
    expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(2);

    continuation?.click();
    fixture.detectChanges();
    expect(requests).toEqual([1, 2, 3]);
    expect(continuations[2]).toEqual({ cursor: 'cursor-2' });

    pageRequests[1].next(
      buildFeed(3, [buildScene('scene-3')], {
        total: 48,
        totalKind: 'EXACT',
        hasMore: false,
        nextCursor: 'cursor-3',
        coverage: [{ source: 'STASHDB', state: 'OK' }],
      }),
    );
    pageRequests[1].complete();
    fixture.detectChanges();

    expect(component.items().map((item: SceneExplorerItem) => item.id)).toEqual([
      'scene-1',
      'scene-3',
    ]);
    expect(component.hasMore()).toBe(false);
  });

  it('names the failed sources and offers recovery in the partial empty state', async () => {
    const { fixture } = await renderPage(() =>
      of(
        buildFeed(1, [], {
          total: 0,
          totalKind: 'UNKNOWN',
          hasMore: false,
          nextCursor: 'cursor-1',
          coverage: [
            { source: 'STASHDB', state: 'FAILED', reason: 'TIMEOUT' },
            { source: 'TPDB', state: 'FAILED', reason: 'RATE_LIMITED', retryAfterMs: 0 },
          ],
        }),
      ),
    );

    const partial = fixture.nativeElement.querySelector(
      '[data-testid="scenes-partial-state"]',
    ) as HTMLElement | null;
    expect(partial).not.toBeNull();
    expect(partial?.textContent).toContain('Results are incomplete');
    expect(partial?.textContent).toContain('StashDB failed (timed out)');
    expect(partial?.textContent).toContain('ThePornDB failed (rate limited)');

    const retry = partial?.querySelector('button.state-link.primary') as HTMLButtonElement | null;
    expect(retry).not.toBeNull();
    expect(retry?.disabled).toBe(false);
  });

  it('treats an excluded-only empty result as a neutral empty feed, not a fault', async () => {
    const { fixture } = await renderPage(() =>
      of(
        buildFeed(1, [], {
          total: 0,
          totalKind: 'EXACT',
          hasMore: false,
          nextCursor: 'cursor-1',
          coverage: [{ source: 'FANSDB', state: 'EXCLUDED', reason: 'FILTER' }],
        }),
      ),
    );

    expect(fixture.nativeElement.querySelector('[data-testid="scenes-partial-state"]')).toBeNull();
    const empty = fixture.nativeElement.querySelector(
      '[data-testid="scenes-empty-state"]',
    ) as HTMLElement | null;
    expect(empty).not.toBeNull();
    expect(empty?.textContent).not.toContain('Results are incomplete');
    expect(empty?.textContent).not.toContain('not a confirmed empty feed');
    expect(fixture.nativeElement.textContent).toContain('FansDB excluded (filtered out)');
  });

  it('gates the initial Retry while a 502 coverage rate limit is cooling down', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date('2026-12-12T12:00:00.000Z'));

    const requests: number[] = [];
    let calls = 0;
    const { fixture } = await renderPage((page) => {
      requests.push(page);
      calls += 1;
      if (calls === 1) {
        return throwError(
          () =>
            new HttpErrorResponse({
              status: 502,
              error: {
                message: 'All catalog sources are unavailable.',
                coverage: [
                  {
                    source: 'STASHDB',
                    state: 'FAILED',
                    reason: 'RATE_LIMITED',
                    retryAfterMs: 2_000,
                  },
                  { source: 'TPDB', state: 'FAILED', reason: 'UNAVAILABLE' },
                ],
              },
            }),
        );
      }

      return of(
        buildFeed(1, [buildScene('scene-1')], {
          total: 1,
          totalKind: 'EXACT',
          hasMore: false,
          nextCursor: 'cursor-1',
          coverage: [{ source: 'STASHDB', state: 'OK' }],
        }),
      );
    });

    const retry = fixture.nativeElement.querySelector('.initial-retry') as HTMLButtonElement | null;
    expect(retry).not.toBeNull();
    expect(retry?.disabled).toBe(true);
    expect(retry?.textContent).toContain('in 2s');
    retry?.click();
    expect(requests).toEqual([1]);

    vi.advanceTimersByTime(2_000);
    fixture.detectChanges();
    expect(retry?.disabled).toBe(false);
    retry?.click();
    fixture.detectChanges();

    expect(requests).toEqual([1, 1]);
    expect(fixture.nativeElement.querySelectorAll('app-scene-card')).toHaveLength(1);
    fixture.destroy();
  });
});

describe('Scenes continuation Back state', () => {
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
    vi.useRealTimers();
    TestBed.resetTestingModule();
    vi.unstubAllGlobals();
  });

  function configureBackTest(feed: {
    getScenesFeed: (page: number, ...args: any[]) => Observable<unknown>;
  }): void {
    TestBed.configureTestingModule({
      providers: [
        provideRouter(
          [
            { path: 'scenes', component: ScenesPageComponent },
            { path: 'detail', component: DetailFixture },
          ],
          withInMemoryScrolling({ scrollPositionRestoration: 'top' }),
        ),
        { provide: DiscoverService, useValue: feed },
        {
          provide: RuntimeHealthService,
          useValue: { ensureStarted: vi.fn(), status: signal(null) },
        },
        {
          provide: SetupStatusStore,
          useValue: { status: signal(SETUP_STATUS) },
        },
        {
          provide: AppNotificationsService,
          useValue: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
        },
        {
          provide: ViewportScroller,
          useValue: {
            getScrollPosition: () => [0, 600],
            scrollToPosition: vi.fn(),
            scrollToAnchor: vi.fn(),
            setHistoryScrollRestoration: vi.fn(),
            setOffset: vi.fn(),
          },
        },
      ],
    });
  }

  it('restores rows, cursor, total kind and coverage, then continues from the saved cursor', async () => {
    const continuations: Array<ScenesFeedContinuation | undefined> = [];
    const requests: number[] = [];
    const api = {
      getScenesFeed: vi.fn((page: number, ...args: any[]) => {
        requests.push(page);
        const last = args[args.length - 1] as ScenesFeedContinuation | string | undefined;
        continuations.push(last && typeof last === 'object' ? last : undefined);
        if (page === 1) {
          return of(
            buildFeed(1, [buildScene('scene-1')], {
              total: 60,
              totalKind: 'ESTIMATED',
              hasMore: true,
              nextCursor: 'cursor-1',
              coverage: [{ source: 'TPDB', state: 'DEGRADED', reason: 'STALE' }],
            }),
          );
        }
        if (page === 2) {
          return of(
            buildFeed(2, [buildScene('scene-2')], {
              total: 60,
              totalKind: 'ESTIMATED',
              hasMore: true,
              nextCursor: 'cursor-2',
              coverage: [{ source: 'TPDB', state: 'DEGRADED', reason: 'STALE' }],
            }),
          );
        }

        return of(
          buildFeed(3, [buildScene('scene-3')], {
            total: 60,
            totalKind: 'ESTIMATED',
            hasMore: false,
            nextCursor: 'cursor-3',
            coverage: [{ source: 'STASHDB', state: 'OK' }],
          }),
        );
      }),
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
          useValue: { status: signal(SETUP_STATUS) },
        },
        {
          provide: AppNotificationsService,
          useValue: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
        },
        {
          provide: ViewportScroller,
          useValue: {
            getScrollPosition: () => [0, 600],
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
    const url = '/scenes?sort=DATE';
    const first: any = await harness.navigateByUrl(url, ScenesPageComponent);
    expect(first.nextCursor()).toBe('cursor-1');
    first.loadNextPage();
    expect(first.page()).toBe(2);
    expect(first.nextCursor()).toBe('cursor-2');
    expect(first.totalKind()).toBe('ESTIMATED');
    expect(first.coverage()).toEqual([{ source: 'TPDB', state: 'DEGRADED', reason: 'STALE' }]);

    await harness.navigateByUrl('/detail');
    await router.navigateByUrl(url, { state: RESTORE_FEED_NAVIGATION_STATE });
    await harness.fixture.whenStable();
    const restored: any = harness.routeDebugElement?.componentInstance;
    expect(restored.items().map((item: SceneExplorerItem) => item.id)).toEqual([
      'scene-1',
      'scene-2',
    ]);
    expect(restored.nextCursor()).toBe('cursor-2');
    expect(restored.totalKind()).toBe('ESTIMATED');
    expect(restored.coverage()).toEqual([{ source: 'TPDB', state: 'DEGRADED', reason: 'STALE' }]);
    expect(api.getScenesFeed).toHaveBeenCalledTimes(2);

    restored.loadNextPage();
    expect(requests).toEqual([1, 2, 3]);
    expect(continuations[2]).toEqual({ cursor: 'cursor-2' });
    expect(restored.items().map((item: SceneExplorerItem) => item.id)).toEqual([
      'scene-1',
      'scene-2',
      'scene-3',
    ]);
  });

  it('keeps the retry cooldown deadline across Back instead of restarting the full wait', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date('2026-12-12T12:00:00.000Z'));

    const api = {
      getScenesFeed: vi.fn((page: number) =>
        of(
          buildFeed(page, [buildScene(`scene-${page}`)], {
            total: 60,
            totalKind: 'EXACT',
            hasMore: true,
            nextCursor: `cursor-${page}`,
            coverage:
              page === 1
                ? [
                    {
                      source: 'TPDB',
                      state: 'FAILED',
                      reason: 'RATE_LIMITED',
                      retryAfterMs: 2_000,
                    },
                  ]
                : [{ source: 'TPDB', state: 'OK' }],
          }),
        ),
      ),
      searchSceneTags: vi.fn(() => of([])),
      searchPerformerStudios: vi.fn(() => of([])),
    };
    configureBackTest(api);

    const harness = await RouterTestingHarness.create();
    const router = TestBed.inject(Router);
    const url = '/scenes';
    const first: any = await harness.navigateByUrl(url, ScenesPageComponent);
    expect(first.retryWaitSeconds()).toBe(2);

    vi.advanceTimersByTime(1_000);
    expect(first.retryWaitSeconds()).toBe(1);

    await harness.navigateByUrl('/detail');
    await router.navigateByUrl(url, { state: RESTORE_FEED_NAVIGATION_STATE });
    await harness.fixture.whenStable();
    const restored: any = harness.routeDebugElement?.componentInstance;
    expect(restored.retryWaitSeconds()).toBe(1);

    vi.advanceTimersByTime(1_000);
    expect(restored.retryWaitSeconds()).toBe(0);
  });

  it('restores an expired continuation across Back without reusing it', async () => {
    const api = {
      getScenesFeed: vi.fn((page: number, ..._args: any[]) => {
        if (page === 1) {
          return of(
            buildFeed(1, [buildScene('scene-1')], {
              total: 48,
              totalKind: 'EXACT',
              hasMore: true,
              nextCursor: 'cursor-1',
              coverage: [{ source: 'STASHDB', state: 'OK' }],
            }),
          );
        }

        return throwError(() => new HttpErrorResponse({ status: 410, statusText: 'Gone' }));
      }),
      searchSceneTags: vi.fn(() => of([])),
      searchPerformerStudios: vi.fn(() => of([])),
    };
    configureBackTest(api);

    const harness = await RouterTestingHarness.create();
    const router = TestBed.inject(Router);
    const url = '/scenes';
    const first: any = await harness.navigateByUrl(url, ScenesPageComponent);
    first.loadNextPage();
    expect(first.cursorExpired()).toBe(true);
    expect(api.getScenesFeed).toHaveBeenCalledTimes(2);

    await harness.navigateByUrl('/detail');
    await router.navigateByUrl(url, { state: RESTORE_FEED_NAVIGATION_STATE });
    await harness.fixture.whenStable();
    const restored: any = harness.routeDebugElement?.componentInstance;
    expect(restored.cursorExpired()).toBe(true);
    expect(restored.items().map((item: SceneExplorerItem) => item.id)).toEqual(['scene-1']);
    expect(api.getScenesFeed).toHaveBeenCalledTimes(2);

    restored.continueLoadMore();
    expect(api.getScenesFeed).toHaveBeenCalledTimes(2);

    restored.restartAfterExpiredCursor();
    await harness.fixture.whenStable();
    expect(api.getScenesFeed).toHaveBeenCalledTimes(3);
    expect(api.getScenesFeed.mock.lastCall?.[0]).toBe(1);
    expect(api.getScenesFeed.mock.lastCall?.[12]).toBeUndefined();
    expect(restored.cursorExpired()).toBe(false);
    expect(restored.items().map((item: SceneExplorerItem) => item.id)).toEqual(['scene-1']);
  });
});
