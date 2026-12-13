import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject, of } from 'rxjs';
import { DiscoverService } from '../../core/api/discover.service';
import {
  CatalogMatchReason,
  catalogMatchProvenance,
  SceneExplorerItem,
  ScenesFeedResponse,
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

function buildScene(id: string, overrides: Partial<SceneExplorerItem> = {}): SceneExplorerItem {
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
    ...overrides,
  };
}

function buildFeed(items: SceneExplorerItem[]): ScenesFeedResponse {
  return {
    total: items.length,
    page: 1,
    perPage: 24,
    hasMore: false,
    items,
  };
}

describe('ScenesPageComponent match provenance', () => {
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

  async function renderPage(items: SceneExplorerItem[]) {
    const queryParamMap = convertToParamMap({ source: 'TPDB', sort: 'DATE' });
    const queryParamMap$ = new BehaviorSubject(queryParamMap);
    const discoverService = {
      getScenesFeed: vi.fn().mockReturnValue(of(buildFeed(items))),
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
    return { fixture };
  }

  function text(element: Element | null | undefined): string {
    return (element?.textContent ?? '').replace(/\s+/g, ' ').trim();
  }

  function provenance(
    fixture: { nativeElement: HTMLElement },
    sceneId: string,
  ): HTMLElement | null {
    return fixture.nativeElement.querySelector<HTMLElement>(
      `[data-testid="scene-match-provenance-${sceneId}"]`,
    );
  }

  it('shows every supported reason once in canonical order, separating the explicit library link from inferred details', async () => {
    const { fixture } = await renderPage([
      buildScene('tpdb:merged', {
        sources: ['STASHDB', 'TPDB'],
        matchReasons: [
          'PERFORMER_METADATA',
          'SCENE_METADATA',
          'SOURCE_URL',
          'CROSS_REFERENCE',
          'SCENE_METADATA',
        ],
      }),
    ]);

    const line = provenance(fixture, 'tpdb:merged');
    expect(text(line)).toBe(
      'Grouped by library links · matching scene URLs · similar scene details · similar performer profiles',
    );
    expect(text(fixture.nativeElement)).not.toContain('CROSS_REFERENCE');
    expect(text(fixture.nativeElement)).not.toContain('SCENE_METADATA');
    expect(text(fixture.nativeElement).split('similar scene details')).toHaveLength(2);
  });

  it('keeps the primary scene link and shows an inference-only line for a shared URL match', async () => {
    const { fixture } = await renderPage([
      buildScene('tpdb:url', {
        sources: ['STASHDB', 'TPDB'],
        matchReasons: ['SOURCE_URL'],
      }),
    ]);

    expect(text(provenance(fixture, 'tpdb:url'))).toBe('Grouped by matching scene URLs');
    const mediaLink = fixture.nativeElement.querySelector(
      '.media-link-stretch',
    ) as HTMLAnchorElement | null;
    expect(mediaLink?.getAttribute('href')).toContain('/scene/tpdb:url');
  });

  it('ignores unsupported and malformed values instead of printing them', async () => {
    const { fixture } = await renderPage([
      buildScene('tpdb:unknown', {
        matchReasons: [
          'UNKNOWN_REASON',
          'scene_metadata',
          42,
          null,
        ] as unknown as CatalogMatchReason[],
      }),
    ]);

    expect(provenance(fixture, 'tpdb:unknown')).toBeNull();
    expect(fixture.nativeElement.querySelectorAll('app-scene-card')).toHaveLength(1);
    expect(text(fixture.nativeElement)).not.toContain('UNKNOWN_REASON');
    expect(text(fixture.nativeElement)).not.toContain('scene_metadata');
  });

  it('leaves single-source, legacy and empty rows exactly as they were', async () => {
    const { fixture } = await renderPage([
      buildScene('tpdb:single'),
      buildScene('stashdb:legacy', {
        source: 'STASHDB',
        sources: undefined,
        viewUrl: 'https://example.test/scene/1',
      }),
      buildScene('tpdb:empty', { sources: ['TPDB'], matchReasons: [] }),
    ]);

    expect(provenance(fixture, 'tpdb:single')).toBeNull();
    expect(provenance(fixture, 'stashdb:legacy')).toBeNull();
    expect(provenance(fixture, 'tpdb:empty')).toBeNull();
    expect(fixture.nativeElement.querySelectorAll('app-scene-card')).toHaveLength(3);
    expect(fixture.nativeElement.querySelectorAll('.match-provenance')).toHaveLength(0);
  });

  it('derives one plain-language summary and rejects unsupported lists at the shared helper', () => {
    expect(catalogMatchProvenance(null)).toBeNull();
    expect(catalogMatchProvenance(undefined)).toBeNull();
    expect(catalogMatchProvenance([])).toBeNull();
    expect(catalogMatchProvenance(['nope', 3])).toBeNull();
    expect(catalogMatchProvenance(['CROSS_REFERENCE', 'CROSS_REFERENCE'])).toEqual({
      explicit: ['library links'],
      inferred: [],
      summary: 'library links',
    });
  });
});
