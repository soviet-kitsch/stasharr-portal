import { HttpErrorResponse, HttpHeaders } from '@angular/common/http';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject, Observable, Subject, of } from 'rxjs';
import { DiscoverService } from '../../core/api/discover.service';
import { SceneExplorerItem, ScenesFeedResponse } from '../../core/api/discover.types';
import { RuntimeHealthService } from '../../core/api/runtime-health.service';
import { RuntimeHealthResponse } from '../../core/api/runtime-health.types';
import { SetupStatusStore } from '../../core/api/setup-status.store';
import { SetupStatusResponse } from '../../core/api/setup.types';
import { AppNotificationsService } from '../../core/notifications/app-notifications.service';
import { ScenesPageComponent } from './scenes-page.component';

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
};

let observerCallback: IntersectionObserverCallback | null = null;

function buildScene(id: string): SceneExplorerItem {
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
    source: 'STASHDB',
    status: { state: 'NOT_REQUESTED' },
    requestable: true,
  };
}

function buildFeed(
  page: number,
  items: SceneExplorerItem[],
  hasMore: boolean,
): ScenesFeedResponse {
  return { total: items.length, page, perPage: 24, hasMore, items };
}

function triggerSentinelIntersection(): void {
  observerCallback?.(
    [{ isIntersecting: true } as IntersectionObserverEntry],
    {} as IntersectionObserver,
  );
}

describe('ScenesPageComponent pagination resilience', () => {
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

  async function renderPage(
    getScenesFeed: (page: number) => Observable<ScenesFeedResponse>,
  ) {
    const queryParamMap = convertToParamMap({});
    const queryParamMap$ = new BehaviorSubject(queryParamMap);
    const discoverService = {
      getScenesFeed: vi.fn(getScenesFeed),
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

    vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);

    const fixture = TestBed.createComponent(ScenesPageComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    return { fixture, component: fixture.componentInstance as any, discoverService };
  }

  function retryButton(fixture: { nativeElement: HTMLElement }): HTMLButtonElement {
    const button = fixture.nativeElement.querySelector('.load-more-error .retry-button');
    expect(button).not.toBeNull();
    return button as HTMLButtonElement;
  }

  function continueButton(fixture: { nativeElement: HTMLElement }): HTMLButtonElement | null {
    return fixture.nativeElement.querySelector(
      '.load-more-paused button',
    ) as HTMLButtonElement | null;
  }

  it('stops after one failed load-more attempt while the sentinel stays visible, then recovers on Retry', async () => {
    const requests: number[] = [];
    const pageRequests: Subject<ScenesFeedResponse>[] = [];
    const { fixture, component, discoverService } = await renderPage((page) => {
      requests.push(page);
      if (page === 1) {
        return of(buildFeed(1, [buildScene('scene-1')], true));
      }

      const request = new Subject<ScenesFeedResponse>();
      pageRequests.push(request);
      return request;
    });

    expect(requests).toEqual([1]);

    triggerSentinelIntersection();
    expect(requests).toEqual([1, 2]);

    const failure = new HttpErrorResponse({
      status: 503,
      statusText: 'Service Unavailable',
      error: { message: 'Catalog is temporarily unavailable' },
    });
    pageRequests[0].error(failure);
    fixture.detectChanges();

    expect(requests).toEqual([1, 2]);
    expect(component.page()).toBe(1);
    expect(component.items().map((item: SceneExplorerItem) => item.id)).toEqual(['scene-1']);
    expect(component.loadMoreError()).toBe('Catalog is temporarily unavailable');

    // The sentinel stays visible (and re-enters) for over a second.
    triggerSentinelIntersection();
    triggerSentinelIntersection();
    triggerSentinelIntersection();
    expect(requests).toEqual([1, 2]);
    expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(2);

    retryButton(fixture).click();
    expect(requests).toEqual([1, 2, 2]);
    expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(3);

    pageRequests[1].next(buildFeed(2, [buildScene('scene-2')], false));
    fixture.detectChanges();

    expect(requests).toEqual([1, 2, 2]);
    expect(component.items().map((item: SceneExplorerItem) => item.id)).toEqual([
      'scene-1',
      'scene-2',
    ]);
    expect(component.page()).toBe(2);
    expect(component.hasMore()).toBe(false);
    expect(component.loadMoreError()).toBeNull();
    expect(fixture.nativeElement.querySelector('.retry-button')).toBeNull();
  });

  it('does not auto-load past an empty page that still claims more results', async () => {
    const requests: number[] = [];
    const pageRequests: Subject<ScenesFeedResponse>[] = [];
    const { fixture, component } = await renderPage((page) => {
      requests.push(page);
      if (page === 1) {
        return of(buildFeed(1, [buildScene('scene-1')], true));
      }

      const request = new Subject<ScenesFeedResponse>();
      pageRequests.push(request);
      return request;
    });

    triggerSentinelIntersection();
    expect(requests).toEqual([1, 2]);

    pageRequests[0].next(buildFeed(2, [], true));
    pageRequests[0].complete();
    fixture.detectChanges();

    expect(requests).toEqual([1, 2]);
    expect(component.page()).toBe(2);
    expect(component.items().map((item: SceneExplorerItem) => item.id)).toEqual(['scene-1']);
    expect(component.loadMoreError()).toBeNull();
    expect(component.loadMorePaused()).toBe(true);
    expect(continueButton(fixture)).not.toBeNull();

    // The sentinel stays visible after finalize; it still must not auto-request.
    triggerSentinelIntersection();
    triggerSentinelIntersection();
    expect(requests).toEqual([1, 2]);
  });

  it('shows an explicit continuation when the first page is empty but claims more', async () => {
    const requests: number[] = [];
    const { fixture, component } = await renderPage((page) => {
      requests.push(page);
      if (page === 1) {
        return of(buildFeed(1, [], true));
      }

      return of(buildFeed(2, [buildScene('scene-2')], false));
    });

    expect(requests).toEqual([1]);
    expect(component.items()).toEqual([]);
    expect(component.page()).toBe(1);
    expect(component.hasMore()).toBe(true);
    expect(component.loadMoreError()).toBeNull();
    expect(fixture.nativeElement.querySelector('[data-testid="scenes-empty-state"]')).toBeNull();
    const continuation = continueButton(fixture);
    expect(continuation).not.toBeNull();

    triggerSentinelIntersection();
    triggerSentinelIntersection();
    expect(requests).toEqual([1]);

    continuation?.click();
    fixture.detectChanges();

    expect(requests).toEqual([1, 2]);
    expect(component.items().map((item: SceneExplorerItem) => item.id)).toEqual(['scene-2']);
    expect(component.page()).toBe(2);
    expect(component.hasMore()).toBe(false);
    expect(continueButton(fixture)).toBeNull();
  });

  it('ignores repeated ids on an advanced page and continues past the gap exactly once', async () => {
    const requests: number[] = [];
    const pageRequests: Subject<ScenesFeedResponse>[] = [];
    const { fixture, component } = await renderPage((page) => {
      requests.push(page);
      if (page === 1) {
        return of(buildFeed(1, [buildScene('scene-1')], true));
      }

      const request = new Subject<ScenesFeedResponse>();
      pageRequests.push(request);
      return request;
    });

    triggerSentinelIntersection();
    expect(requests).toEqual([1, 2]);

    pageRequests[0].next(
      buildFeed(2, [buildScene('scene-1'), buildScene('scene-1')], true),
    );
    pageRequests[0].complete();
    fixture.detectChanges();

    expect(requests).toEqual([1, 2]);
    expect(component.page()).toBe(2);
    expect(component.items().map((item: SceneExplorerItem) => item.id)).toEqual(['scene-1']);
    expect(fixture.nativeElement.querySelectorAll('app-scene-card').length).toBe(1);
    expect(component.loadMorePaused()).toBe(true);
    expect(component.loadMoreError()).toBeNull();
    expect(continueButton(fixture)).not.toBeNull();

    triggerSentinelIntersection();
    triggerSentinelIntersection();
    expect(requests).toEqual([1, 2]);

    continueButton(fixture)?.click();
    fixture.detectChanges();
    expect(requests).toEqual([1, 2, 3]);

    pageRequests[1].next(buildFeed(3, [buildScene('scene-3')], false));
    pageRequests[1].complete();
    fixture.detectChanges();

    expect(component.items().map((item: SceneExplorerItem) => item.id)).toEqual([
      'scene-1',
      'scene-3',
    ]);
    expect(component.page()).toBe(3);
    expect(component.hasMore()).toBe(false);
    expect(continueButton(fixture)).toBeNull();
  });

  it('rejects a page that reports the wrong number without corrupting rows, then recovers on Retry', async () => {
    const requests: number[] = [];
    const pageRequests: Subject<ScenesFeedResponse>[] = [];
    const { fixture, component } = await renderPage((page) => {
      requests.push(page);
      if (page === 1) {
        return of(buildFeed(1, [buildScene('scene-1')], true));
      }

      const request = new Subject<ScenesFeedResponse>();
      pageRequests.push(request);
      return request;
    });

    triggerSentinelIntersection();
    expect(requests).toEqual([1, 2]);

    pageRequests[0].next(
      buildFeed(1, [buildScene('scene-1'), buildScene('scene-9')], true),
    );
    pageRequests[0].complete();
    fixture.detectChanges();

    expect(component.page()).toBe(1);
    expect(component.items().map((item: SceneExplorerItem) => item.id)).toEqual(['scene-1']);
    expect(component.hasMore()).toBe(true);
    expect(component.loadMoreError()).toContain(
      'The feed returned page 1 instead of page 2. Retry to load the expected page.',
    );
    expect(continueButton(fixture)).toBeNull();

    triggerSentinelIntersection();
    expect(requests).toEqual([1, 2]);

    retryButton(fixture).click();
    fixture.detectChanges();
    expect(requests).toEqual([1, 2, 2]);

    pageRequests[1].next(buildFeed(2, [buildScene('scene-2')], false));
    pageRequests[1].complete();
    fixture.detectChanges();

    expect(component.items().map((item: SceneExplorerItem) => item.id)).toEqual([
      'scene-1',
      'scene-2',
    ]);
    expect(component.page()).toBe(2);
    expect(component.hasMore()).toBe(false);
    expect(component.loadMoreError()).toBeNull();
    expect(fixture.nativeElement.querySelector('.load-more-error')).toBeNull();
  });

  it('keeps a timeout on the explicit Retry path and recovers on success', async () => {
    const requests: number[] = [];
    const pageRequests: Subject<ScenesFeedResponse>[] = [];
    const { fixture, component } = await renderPage((page) => {
      requests.push(page);
      if (page === 1) {
        return of(buildFeed(1, [buildScene('scene-1')], true));
      }

      const request = new Subject<ScenesFeedResponse>();
      pageRequests.push(request);
      return request;
    });

    triggerSentinelIntersection();
    pageRequests[0].error({ name: 'TimeoutError' });
    fixture.detectChanges();

    expect(component.loadMoreError()).toBe(
      'Failed to load more scenes. The request timed out.',
    );

    triggerSentinelIntersection();
    triggerSentinelIntersection();
    expect(requests).toEqual([1, 2]);

    retryButton(fixture).click();
    fixture.detectChanges();
    expect(requests).toEqual([1, 2, 2]);

    pageRequests[1].next(buildFeed(2, [buildScene('scene-2')], false));
    pageRequests[1].complete();
    fixture.detectChanges();

    expect(component.items().map((item: SceneExplorerItem) => item.id)).toEqual([
      'scene-1',
      'scene-2',
    ]);
    expect(component.page()).toBe(2);
    expect(component.loadMoreError()).toBeNull();
  });

  it('does not spin when a page completes without emitting and offers an explicit Retry', async () => {
    const requests: number[] = [];
    const pageRequests: Subject<ScenesFeedResponse>[] = [];
    const { fixture, component } = await renderPage((page) => {
      requests.push(page);
      if (page === 1) {
        return of(buildFeed(1, [buildScene('scene-1')], true));
      }

      const request = new Subject<ScenesFeedResponse>();
      pageRequests.push(request);
      return request;
    });

    triggerSentinelIntersection();
    expect(requests).toEqual([1, 2]);

    // The sentinel stays intersecting while the request completes with no page.
    pageRequests[0].complete();
    fixture.detectChanges();

    expect(requests).toEqual([1, 2]);
    expect(component.page()).toBe(1);
    expect(component.loadMoreError()).toBe('The feed finished without returning a page.');

    triggerSentinelIntersection();
    triggerSentinelIntersection();
    expect(requests).toEqual([1, 2]);

    retryButton(fixture).click();
    fixture.detectChanges();
    expect(requests).toEqual([1, 2, 2]);
  });

  it('honours a 429 Retry-After window before allowing the Retry button to request again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-12T12:00:00.000Z'));

    const requests: number[] = [];
    const pageRequests: Subject<ScenesFeedResponse>[] = [];
    const { fixture, component } = await renderPage((page) => {
      requests.push(page);
      if (page === 1) {
        return of(buildFeed(1, [buildScene('scene-1')], true));
      }

      const request = new Subject<ScenesFeedResponse>();
      pageRequests.push(request);
      return request;
    });

    triggerSentinelIntersection();
    pageRequests[0].error(
      new HttpErrorResponse({
        status: 429,
        error: { message: 'Rate limited' },
        headers: new HttpHeaders({ 'Retry-After': '2' }),
      }),
    );
    fixture.detectChanges();

    expect(component.loadMoreError()).toBe('Rate limited Try again in 2s.');

    retryButton(fixture).click();
    expect(requests).toEqual([1, 2]);

    vi.setSystemTime(new Date('2026-12-12T12:00:01.999Z'));
    retryButton(fixture).click();
    expect(requests).toEqual([1, 2]);

    vi.setSystemTime(new Date('2026-12-12T12:00:02.000Z'));
    retryButton(fixture).click();
    expect(requests).toEqual([1, 2, 2]);

    pageRequests[1].next(buildFeed(2, [buildScene('scene-2')], false));
    fixture.detectChanges();

    expect(component.items().map((item: SceneExplorerItem) => item.id)).toEqual([
      'scene-1',
      'scene-2',
    ]);
    expect(component.loadMoreError()).toBeNull();
  });

  it('cancels the stale request and ignores its result when the feed is reset', async () => {
    const requests: number[] = [];
    const pageTwoRequests: Subject<ScenesFeedResponse>[] = [];
    let pageOneCalls = 0;
    const { fixture, component, discoverService } = await renderPage((page) => {
      requests.push(page);
      if (page === 1) {
        pageOneCalls += 1;
        return of(buildFeed(1, [buildScene(pageOneCalls === 1 ? 'scene-1' : 'fresh-1')], true));
      }

      const request = new Subject<ScenesFeedResponse>();
      pageTwoRequests.push(request);
      return request;
    });

    triggerSentinelIntersection();
    expect(requests).toEqual([1, 2]);
    const stalePageTwoRequest = pageTwoRequests[0];
    expect(stalePageTwoRequest.observed).toBe(true);

    component.resetFeedAndReload();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(stalePageTwoRequest.observed).toBe(false);
    expect(requests).toEqual([1, 2, 1, 2]);
    expect(discoverService.getScenesFeed).toHaveBeenCalledTimes(4);
    expect(component.items().map((item: SceneExplorerItem) => item.id)).toEqual(['fresh-1']);

    stalePageTwoRequest.next(buildFeed(2, [buildScene('stale-2')], false));
    fixture.detectChanges();

    expect(component.items().map((item: SceneExplorerItem) => item.id)).toEqual(['fresh-1']);
    expect(component.page()).toBe(1);
    expect(component.loadMoreError()).toBeNull();
  });

  it('cancels the in-flight request on destroy without finalizing into new work', async () => {
    const requests: number[] = [];
    const pageTwoRequests: Subject<ScenesFeedResponse>[] = [];
    const { fixture, component } = await renderPage((page) => {
      requests.push(page);
      if (page === 1) {
        return of(buildFeed(1, [buildScene('scene-1')], true));
      }

      const request = new Subject<ScenesFeedResponse>();
      pageTwoRequests.push(request);
      return request;
    });

    triggerSentinelIntersection();
    const pageTwoRequest = pageTwoRequests[0];
    expect(pageTwoRequest.observed).toBe(true);

    fixture.destroy();

    expect(pageTwoRequest.observed).toBe(false);
    expect(requests).toEqual([1, 2]);

    pageTwoRequest.next(buildFeed(2, [buildScene('scene-2')], false));
    triggerSentinelIntersection();

    expect(requests).toEqual([1, 2]);
    expect(component.items().map((item: SceneExplorerItem) => item.id)).toEqual(['scene-1']);
  });
});
