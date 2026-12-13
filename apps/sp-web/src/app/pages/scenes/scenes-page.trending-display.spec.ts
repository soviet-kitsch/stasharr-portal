import { HttpErrorResponse } from '@angular/common/http';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject, Subject, of, throwError } from 'rxjs';
import { DiscoverService } from '../../core/api/discover.service';
import {
  SceneExplorerItem,
  ScenesFeedResponse,
  ScenesFeedTrendingStatus,
  SceneTrendingEvidence,
} from '../../core/api/discover.types';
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
  catalogProvider: 'TPDB',
  catalogProviders: ['STASHDB', 'TPDB'],
};

function buildTrendingStatus(
  overrides: Partial<ScenesFeedTrendingStatus> = {},
): ScenesFeedTrendingStatus {
  return {
    provider: 'TPDB',
    state: 'READY',
    trackedCount: 250,
    rankedCount: 64,
    growthCount: 12,
    lastUpdatedAt: '2026-12-07T10:00:00.000Z',
    lastUpdatedAgeSeconds: 3 * 24 * 60 * 60,
    lastAttemptFailed: false,
    missedRun: false,
    lastError: null,
    ...overrides,
  };
}

function buildScene(
  id: string,
  evidence?: SceneTrendingEvidence,
  overrides: Partial<SceneExplorerItem> = {},
): SceneExplorerItem {
  return {
    id,
    title: `Scene ${id}`,
    description: null,
    imageUrl: 'http://cdn.local/image.jpg',
    cardImageUrl: 'http://cdn.local/card.jpg',
    studioId: 'studio-1',
    studio: 'Studio Name',
    studioImageUrl: null,
    releaseDate: '2026-12-01',
    duration: 900,
    type: 'SCENE',
    source: 'TPDB',
    sources: ['TPDB'],
    status: { state: 'NOT_REQUESTED' },
    requestable: false,
    ...(evidence ? { trendingEvidence: evidence } : {}),
    ...overrides,
  };
}

function buildFeed(
  items: SceneExplorerItem[] = [],
  trendingStatus?: ScenesFeedTrendingStatus,
): ScenesFeedResponse {
  return {
    total: items.length,
    page: 1,
    perPage: 24,
    hasMore: false,
    items,
    ...(trendingStatus ? { trendingStatus } : {}),
  };
}

const EARLY_SIX: SceneTrendingEvidence = {
  baselineDate: '2026-12-01',
  latestObservationDate: '2026-12-07',
  observedDays: 6,
  growth: 0,
  confidence: 'EARLY',
};

const EARLY_ONE: SceneTrendingEvidence = {
  baselineDate: '2026-12-06',
  latestObservationDate: '2026-12-07',
  observedDays: 1,
  growth: 5,
  confidence: 'EARLY',
};

describe('ScenesPageComponent ThePornDB trending display', () => {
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
    vi.unstubAllGlobals();
    TestBed.resetTestingModule();
  });

  async function renderPage(options: {
    query?: Record<string, string>;
    feedResponse?: ScenesFeedResponse;
    feed?: Subject<ScenesFeedResponse>;
    error?: HttpErrorResponse;
  }) {
    const queryParamMap = convertToParamMap(options.query ?? { source: 'TPDB', sort: 'TRENDING' });
    const queryParamMap$ = new BehaviorSubject(queryParamMap);
    const discoverService = {
      getScenesFeed: vi
        .fn()
        .mockReturnValue(
          options.error
            ? throwError(() => options.error)
            : options.feed
              ? options.feed.asObservable()
              : of(options.feedResponse ?? buildFeed()),
        ),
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

    const router = TestBed.inject(Router);
    const navigateSpy = vi.spyOn(router, 'navigate').mockResolvedValue(true);

    const fixture = TestBed.createComponent(ScenesPageComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    return { fixture, discoverService, navigateSpy, queryParamMap$ };
  }

  function text(element: Element | null | undefined): string {
    return (element?.textContent ?? '').replace(/\s+/g, ' ').trim();
  }

  function panel(fixture: { nativeElement: HTMLElement }, state: string): HTMLElement | null {
    return fixture.nativeElement.querySelector<HTMLElement>(
      `[data-testid="tpdb-trending-panel-${state}"]`,
    );
  }

  function rowEvidence(
    fixture: { nativeElement: HTMLElement },
    sceneId: string,
  ): HTMLElement | null {
    return fixture.nativeElement.querySelector<HTMLElement>(
      `[data-testid="scene-trending-evidence-${sceneId}"]`,
    );
  }

  it('shows scoped ranked, tracked, pre-filter growth, publication age and early per-row samples', async () => {
    const { fixture } = await renderPage({
      feedResponse: buildFeed([buildScene('tpdb:1', EARLY_SIX), buildScene('tpdb:2', EARLY_ONE)], {
        ...buildTrendingStatus(),
      }),
    });

    const readyPanel = panel(fixture, 'ready');
    const panelText = text(readyPanel);
    expect(panelText).toContain('ThePornDB ranking is ready');
    expect(panelText).toContain('64 ranked of 250 tracked in the 90-day pool');
    expect(panelText).toContain('12 with positive PHASH growth before filters');
    expect(panelText).toContain('Last publication 2026-12-07 10:00 UTC');
    expect(panelText).toContain('3 days ago');
    expect(panelText).toContain('seven days as the target window');
    expect(panelText).not.toContain('ECONNREFUSED');

    const controlsNote = text(fixture.nativeElement.querySelector('.controls-note'));
    expect(controlsNote).toContain('90-day release pool');
    expect(controlsNote).toContain('seven days as the target window');
    expect(controlsNote).not.toContain('7-day PHASH fingerprint growth');

    const sixDays = text(rowEvidence(fixture, 'tpdb:1'));
    expect(sixDays).toContain('Baseline 2026-12-01 UTC');
    expect(sixDays).toContain('Latest 2026-12-07 UTC');
    expect(sixDays).toContain('6 days observed');
    expect(sixDays).toContain('PHASH growth +0');
    expect(sixDays).toContain('early window');
    expect(sixDays).not.toContain('exactly 7 days');

    const oneDay = text(rowEvidence(fixture, 'tpdb:2'));
    expect(oneDay).toContain('1 day observed');
    expect(oneDay).toContain('PHASH growth +5');
    expect(oneDay).not.toContain('exactly 7 days');

    expect(fixture.nativeElement.querySelectorAll('app-scene-card')).toHaveLength(2);
    const mediaLink = fixture.nativeElement.querySelector(
      '.media-link-stretch',
    ) as HTMLAnchorElement | null;
    expect(mediaLink?.getAttribute('href')).toContain('/scene/tpdb:1');
    expect(rowEvidence(fixture, 'tpdb:1')?.hasAttribute('tabindex')).toBe(false);
  });

  it('reserves the exactly-seven-days label for a seven-day sample and marks longer windows as a gap', async () => {
    const sevenDay: SceneTrendingEvidence = {
      baselineDate: '2026-11-30',
      latestObservationDate: '2026-12-07',
      observedDays: 7,
      growth: 9,
      confidence: 'SEVEN_DAY',
    };
    const gap: SceneTrendingEvidence = {
      baselineDate: '2026-11-25',
      latestObservationDate: '2026-12-07',
      observedDays: 12,
      growth: 4,
      confidence: 'GAP',
    };

    const { fixture } = await renderPage({
      feedResponse: buildFeed(
        [buildScene('tpdb:7', sevenDay), buildScene('tpdb:12', gap)],
        buildTrendingStatus(),
      ),
    });

    const sevenText = text(rowEvidence(fixture, 'tpdb:7'));
    expect(sevenText).toContain('7 days observed');
    expect(sevenText).toContain('exactly 7 days');
    expect(sevenText).toContain('PHASH growth +9');

    const gapText = text(rowEvidence(fixture, 'tpdb:12'));
    expect(gapText).toContain('12 days observed');
    expect(gapText).toContain('longer sample gap');
    expect(gapText).not.toContain('exactly 7 days');
    expect(gapText).not.toContain('7 days observed');
  });

  it('explains a building zero-state in the empty branch without claiming a seven-day result', async () => {
    const { fixture } = await renderPage({
      feedResponse: buildFeed(
        [],
        buildTrendingStatus({
          state: 'BUILDING',
          trackedCount: 0,
          rankedCount: 0,
          growthCount: 0,
          lastUpdatedAt: null,
          lastUpdatedAgeSeconds: null,
        }),
      ),
    });

    const buildingPanel = text(panel(fixture, 'building'));
    expect(buildingPanel).toContain('Building the trending ranking');
    expect(buildingPanel).toContain('0 ranked of 0 tracked in the 90-day pool');
    expect(buildingPanel).toContain('0 with positive PHASH growth before filters');
    expect(buildingPanel).toContain('at least two daily PHASH samples');
    expect(buildingPanel).toContain('No successful publication yet.');
    expect(buildingPanel).not.toContain('7-day PHASH fingerprint growth');

    const emptyState = text(
      fixture.nativeElement.querySelector('[data-testid="scenes-empty-state"]'),
    );
    expect(emptyState).toContain('Building the trending feed');
    expect(emptyState).toContain('Seven days is the target window');
    expect(emptyState).toContain('Switch to Release Date');
    expect(fixture.nativeElement.querySelectorAll('app-scene-card')).toHaveLength(0);
  });

  it('distinguishes a first publication failure and hides raw internal errors', async () => {
    const { fixture } = await renderPage({
      feedResponse: buildFeed(
        [],
        buildTrendingStatus({
          state: 'FAILED',
          trackedCount: 0,
          rankedCount: 0,
          growthCount: 0,
          lastUpdatedAt: null,
          lastUpdatedAgeSeconds: null,
          lastAttemptFailed: true,
          missedRun: false,
          lastError: 'ECONNREFUSED 10.0.0.5:5432 internal-secret',
        }),
      ),
    });

    const failedPanel = text(panel(fixture, 'failed'));
    expect(failedPanel).toContain('ThePornDB ranking could not be published');
    expect(failedPanel).toContain('first publication failed');
    expect(failedPanel).toContain('No successful publication yet.');
    const pageText = text(fixture.nativeElement);
    expect(pageText).toContain('Trending ranking could not be published');
    expect(pageText).toContain('The first ThePornDB ranking failed');
    expect(pageText).not.toContain('ECONNREFUSED');
    expect(pageText).not.toContain('internal-secret');
    expect(
      fixture.nativeElement.querySelector('[data-testid="tpdb-trending-stale-notice"]'),
    ).toBeNull();
  });

  it('keeps prior results visible after a failed refresh and after a missed refresh', async () => {
    const staleRender = await renderPage({
      feedResponse: buildFeed(
        [buildScene('tpdb:stale', EARLY_SIX)],
        buildTrendingStatus({
          state: 'STALE',
          lastAttemptFailed: true,
          missedRun: false,
          lastUpdatedAgeSeconds: 36 * 60 * 60,
          lastError: 'ThePornDB HTTP 503',
        }),
      ),
    });

    const stalePanel = text(panel(staleRender.fixture, 'stale'));
    expect(stalePanel).toContain('Latest refresh failed; showing the last good ranking');
    expect(stalePanel).toContain('64 ranked of 250 tracked in the 90-day pool');
    expect(stalePanel).toContain('Last publication 2026-12-07 10:00 UTC');
    expect(stalePanel).toContain('36 hours ago');
    expect(stalePanel).toContain('last successful publication is kept');
    expect(
      staleRender.fixture.nativeElement.querySelector('[data-testid="tpdb-trending-stale-notice"]'),
    ).toBeNull();
    expect(rowEvidence(staleRender.fixture, 'tpdb:stale')).toBeTruthy();
    expect(staleRender.fixture.nativeElement.textContent).not.toContain('ThePornDB HTTP 503');

    TestBed.resetTestingModule();

    const missedRender = await renderPage({
      feedResponse: buildFeed(
        [buildScene('tpdb:missed', EARLY_SIX)],
        buildTrendingStatus({
          state: 'STALE',
          lastAttemptFailed: false,
          missedRun: true,
          lastUpdatedAgeSeconds: 5 * 24 * 60 * 60,
        }),
      ),
    });

    const missedPanel = text(panel(missedRender.fixture, 'missed'));
    expect(missedPanel).toContain('ThePornDB ranking has not refreshed');
    expect(missedPanel).toContain('A scheduled refresh was missed');
    expect(missedPanel).toContain('5 days ago');
    expect(rowEvidence(missedRender.fixture, 'tpdb:missed')).toBeTruthy();
  });

  it('keeps last-good publication evidence in empty stale branches', async () => {
    const staleEmpty = await renderPage({
      feedResponse: buildFeed(
        [],
        buildTrendingStatus({
          state: 'STALE',
          trackedCount: 250,
          rankedCount: 64,
          growthCount: 12,
          lastAttemptFailed: true,
          missedRun: false,
        }),
      ),
    });

    const stalePanel = text(panel(staleEmpty.fixture, 'stale'));
    expect(stalePanel).toContain('showing the last good ranking');
    expect(stalePanel).toContain('Last publication 2026-12-07 10:00 UTC');
    expect(stalePanel).toContain('3 days ago');
    expect(
      staleEmpty.fixture.nativeElement.querySelector('[data-testid="scenes-empty-state"]'),
    ).toBeTruthy();

    TestBed.resetTestingModule();

    const missedEmpty = await renderPage({
      feedResponse: buildFeed(
        [],
        buildTrendingStatus({
          state: 'STALE',
          trackedCount: 250,
          rankedCount: 64,
          growthCount: 12,
          lastAttemptFailed: false,
          missedRun: true,
        }),
      ),
    });

    const missedPanel = text(panel(missedEmpty.fixture, 'missed'));
    expect(missedPanel).toContain('ThePornDB ranking has not refreshed');
    expect(missedPanel).toContain('Last publication 2026-12-07 10:00 UTC');
    expect(
      missedEmpty.fixture.nativeElement.querySelector('[data-testid="scenes-empty-state"]'),
    ).toBeTruthy();
  });

  it('keeps the legacy note and omits invented evidence for legacy status responses', async () => {
    const { fixture } = await renderPage({
      feedResponse: buildFeed([buildScene('tpdb:legacy')], {
        provider: 'TPDB',
        state: 'READY',
        trackedCount: 250,
        rankedCount: 64,
        lastUpdatedAt: '2026-12-07T10:00:00.000Z',
        lastError: null,
      }),
    });

    expect(fixture.nativeElement.querySelector('[data-testid^="tpdb-trending-panel-"]')).toBeNull();
    const controlsNote = text(fixture.nativeElement.querySelector('.controls-note'));
    expect(controlsNote).toContain('7-day PHASH fingerprint growth');
    expect(controlsNote).toContain('64 ranked from 250 tracked');
    expect(fixture.nativeElement.querySelectorAll('.trending-row-evidence')).toHaveLength(0);
  });

  it('removes status and per-row evidence when the scope changes away from Trending', async () => {
    const { fixture, discoverService } = await renderPage({
      feedResponse: buildFeed([buildScene('tpdb:1', EARLY_SIX)], buildTrendingStatus()),
    });

    expect(panel(fixture, 'ready')).toBeTruthy();
    expect(rowEvidence(fixture, 'tpdb:1')).toBeTruthy();

    // A stale payload may still carry evidence; the Release Date scope drops it.
    discoverService.getScenesFeed.mockReturnValue(of(buildFeed([buildScene('tpdb:1', EARLY_SIX)])));
    (fixture.componentInstance as any).onSortChanged('DATE');
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('[data-testid^="tpdb-trending-panel-"]')).toBeNull();
    expect(fixture.nativeElement.querySelectorAll('.trending-row-evidence')).toHaveLength(0);
    expect(fixture.nativeElement.querySelectorAll('app-scene-card')).toHaveLength(1);
  });

  it('recovers from a first failure to a ready publication after leaving and returning to the scope', async () => {
    const { fixture, discoverService } = await renderPage({
      feedResponse: buildFeed(
        [],
        buildTrendingStatus({
          state: 'FAILED',
          trackedCount: 0,
          rankedCount: 0,
          growthCount: 0,
          lastUpdatedAt: null,
          lastUpdatedAgeSeconds: null,
          lastAttemptFailed: true,
          lastError: 'ThePornDB ranking could not be published.',
        }),
      ),
    });

    expect(panel(fixture, 'failed')).toBeTruthy();
    expect(fixture.nativeElement.querySelectorAll('app-scene-card')).toHaveLength(0);

    discoverService.getScenesFeed
      .mockReturnValueOnce(of(buildFeed([])))
      .mockReturnValueOnce(of(buildFeed([buildScene('tpdb:1', EARLY_SIX)], buildTrendingStatus())));

    (fixture.componentInstance as any).onSourceChanged('STASHDB');
    fixture.detectChanges();
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('[data-testid^="tpdb-trending-panel-"]')).toBeNull();

    (fixture.componentInstance as any).onSourceChanged('TPDB');
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(panel(fixture, 'failed')).toBeNull();
    expect(text(panel(fixture, 'ready'))).toContain('64 ranked of 250 tracked');
    expect(text(fixture.nativeElement)).not.toContain('first publication failed');
    expect(rowEvidence(fixture, 'tpdb:1')).toBeTruthy();
  });

  it('shows ready zero counts without inventing rows and keeps the empty state', async () => {
    const { fixture } = await renderPage({
      feedResponse: buildFeed(
        [],
        buildTrendingStatus({
          trackedCount: 0,
          rankedCount: 0,
          growthCount: 0,
        }),
      ),
    });

    expect(text(panel(fixture, 'ready'))).toContain('0 ranked of 0 tracked in the 90-day pool');
    expect(text(panel(fixture, 'ready'))).toContain('0 with positive PHASH growth before filters');
    expect(
      text(fixture.nativeElement.querySelector('[data-testid="scenes-empty-state"]')),
    ).toContain('No scenes match the current filters');
    expect(fixture.nativeElement.querySelectorAll('.trending-row-evidence')).toHaveLength(0);
  });

  it('shows only the loading state while the feed is pending', async () => {
    const feed = new Subject<ScenesFeedResponse>();
    const { fixture } = await renderPage({ feed });

    expect(fixture.nativeElement.querySelector('.app-blocking-loader')).toBeTruthy();
    expect(fixture.nativeElement.querySelector('[data-testid^="tpdb-trending-panel-"]')).toBeNull();
    expect(fixture.nativeElement.querySelectorAll('.trending-row-evidence')).toHaveLength(0);
  });

  it('shows the existing error state without a status panel or stale evidence', async () => {
    const { fixture } = await renderPage({
      error: new HttpErrorResponse({ status: 500, statusText: 'Server Error' }),
    });

    const pageText = text(fixture.nativeElement);
    expect(pageText).toContain('Failed to load scenes feed from the API.');
    expect(pageText).not.toContain('ECONNREFUSED');
    expect(fixture.nativeElement.querySelector('[data-testid^="tpdb-trending-panel-"]')).toBeNull();
    expect(fixture.nativeElement.querySelectorAll('.trending-row-evidence')).toHaveLength(0);
  });
});
