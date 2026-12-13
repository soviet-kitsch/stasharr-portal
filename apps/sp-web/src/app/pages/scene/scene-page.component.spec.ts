import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { ActivatedRoute, ParamMap, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject, EMPTY, Observable, Subject, of } from 'rxjs';
import { DiscoverService } from '../../core/api/discover.service';
import { AppNotificationsService } from '../../core/notifications/app-notifications.service';
import { SceneDetails, SceneStashCheckState } from '../../core/api/discover.types';
import { FeedStateCache } from '../../core/navigation/feed-state-memory';
import { ScenePageComponent } from './scene-page.component';

function buildScene(overrides: Partial<SceneDetails> = {}): SceneDetails {
  return {
    id: 'scene-1',
    title: 'Scene Title',
    description: 'Scene description',
    imageUrl: 'http://cdn.local/image.jpg',
    images: [],
    studioId: 'studio-1',
    studioIsFavorite: false,
    studioIsNetworkFavorite: false,
    studioCanFavoriteNetwork: false,
    studio: 'Studio',
    studioImageUrl: 'http://cdn.local/studio.jpg',
    studioUrl: 'http://studio.local',
    releaseDate: '2026-03-01',
    duration: 600,
    tags: [],
    performers: [],
    sourceUrls: [],
    source: 'STASHDB',
    status: { state: 'NOT_REQUESTED' },
    stash: null,
    whisparr: null,
    ...overrides,
  };
}

describe('ScenePageComponent', () => {
  let http: HttpTestingController;

  async function renderScene(
    scene: SceneDetails,
    options: {
      loadScene?: (stashId: string) => Observable<SceneDetails>;
      paramMap?: Observable<ParamMap>;
    } = {},
  ) {
    const discoverService = {
      getSceneDetails: vi.fn((stashId: string) =>
        options.loadScene ? options.loadScene(stashId) : of(scene),
      ),
      getSceneRequestOptions: vi.fn(() => EMPTY),
    };
    const activatedRoute = {
      paramMap: options.paramMap ?? of(convertToParamMap({ stashId: scene.id })),
      queryParamMap: of(convertToParamMap({})),
      snapshot: {
        paramMap: convertToParamMap({ stashId: scene.id }),
      },
    };

    await TestBed.configureTestingModule({
      imports: [ScenePageComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        {
          provide: DiscoverService,
          useValue: discoverService,
        },
        {
          provide: AppNotificationsService,
          useValue: {
            success: vi.fn(),
            error: vi.fn(),
            info: vi.fn(),
          },
        },
        {
          provide: ActivatedRoute,
          useValue: activatedRoute,
        },
      ],
    }).compileComponents();
    http = TestBed.inject(HttpTestingController);

    const fixture = TestBed.createComponent(ScenePageComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    return { fixture, discoverService };
  }

  function renderedText(fixture: { nativeElement: HTMLElement }): string {
    return fixture.nativeElement.textContent ?? '';
  }

  function renderedTextLower(fixture: { nativeElement: HTMLElement }): string {
    return renderedText(fixture).toLowerCase();
  }

  function statusBadgeTexts(fixture: { nativeElement: HTMLElement }): string[] {
    return Array.from(
      fixture.nativeElement.querySelectorAll<HTMLElement>('app-scene-status-badge .badge'),
    ).map((badge) => (badge.textContent ?? '').trim().toLowerCase());
  }

  function heroRequestButton(fixture: { nativeElement: HTMLElement }): HTMLButtonElement | null {
    return fixture.nativeElement.querySelector<HTMLButtonElement>(
      '.hero-actions button.request-button',
    );
  }

  afterEach(() => {
    http?.verify();
    TestBed.resetTestingModule();
  });

  it('shows failed guidance, keeps the Whisparr link, and hides the request button for failed scenes', async () => {
    const scene = buildScene({
      status: { state: 'FAILED' },
      whisparr: {
        exists: true,
        viewUrl: 'http://whisparr.local/movie/scene-1',
      },
    });

    const { fixture, discoverService } = await renderScene(scene);
    const text = fixture.nativeElement.textContent;

    expect(discoverService.getSceneDetails).toHaveBeenCalledWith('scene-1');
    expect(text).toContain('Resolve or retry this download in Whisparr.');
    expect(text).not.toContain('Retry in Whisparr');
    expect(fixture.nativeElement.querySelector('.request-button')).toBeNull();
    expect(
      fixture.nativeElement.querySelector('a[href="http://whisparr.local/movie/scene-1"]')
        ?.textContent,
    ).toContain('View in Whisparr');
  });

  it('invalidates remembered lists after request, resume, delete or restore changes', async () => {
    const { fixture } = await renderScene(buildScene());
    const cache = TestBed.inject(FeedStateCache);
    cache.save('/scenes', {
      state: {
        items: [
          { id: 'scene-1', status: { state: 'NOT_REQUESTED' }, requestable: true },
          { id: 'scene-2', status: { state: 'NOT_REQUESTED' }, requestable: true },
        ],
        page: 1,
        total: 2,
        hasMore: false,
      },
      scrollPosition: [0, 500],
    });
    cache.save('/studio/studio-1', {
      state: {
        items: [{ id: 'scene-1', status: { state: 'NOT_REQUESTED' } }],
        page: 1,
        total: 1,
        hasMore: false,
      },
      scrollPosition: [0, 900],
    });
    cache.save('/acquisition', {
      state: {
        items: [{ id: 'scene-1', status: { state: 'DOWNLOADING' } }],
        page: 1,
        total: 1,
        hasMore: false,
      },
      scrollPosition: [0, 0],
    });

    (fixture.componentInstance as any).onRequestSubmitted('scene-1');

    expect(cache.get('/scenes')).toBeNull();
    expect(cache.get('/studio/studio-1')).toBeNull();
    expect(cache.get('/acquisition')).toBeNull();
  });

  it('keeps the normal request CTA for NOT_REQUESTED scenes', async () => {
    const { fixture } = await renderScene(buildScene());

    expect(fixture.nativeElement.textContent).toContain('Request in Whisparr');
  });
  it('opens the studio logo and name inside Portal even when a public studio URL exists', async () => {
    const { fixture } = await renderScene(buildScene());
    const logo = fixture.nativeElement.querySelector('a.studio-logo-overlay');
    expect(logo?.getAttribute('href')).toContain('/studio/studio-1');
    expect(logo?.getAttribute('target')).toBeNull();
    expect(fixture.nativeElement.querySelector('.meta-row a')?.getAttribute('href')).toContain(
      '/studio/studio-1',
    );
    expect(logo?.getAttribute('href')).not.toContain('studio.local');
  });

  it('renders source chip, Search Hydra, Stash link, and disabled Whisparr CTA with tooltip for non-StashDB scenes', async () => {
    const reason = 'Whisparr requests are only available for StashDB scenes.';
    const scene = buildScene({
      id: 'tpdb:901',
      source: 'TPDB',
      sources: ['TPDB'],
      whisparrRequestable: false,
      whisparrUnavailableReason: reason,
      stash: {
        exists: true,
        copies: [
          {
            id: '42',
            title: 'Local Stash Copy',
            viewUrl: 'http://stash.local/scenes/42',
          },
        ],
      },
      whisparr: null,
    });

    const { fixture } = await renderScene(scene);
    const metaText = fixture.nativeElement.querySelector('.meta-row')?.textContent ?? '';
    const tooltipHost = fixture.nativeElement.querySelector(
      '.whisparr-disabled-tooltip-host',
    ) as HTMLElement | null;
    const disabledButton = tooltipHost?.querySelector(
      'button.request-button',
    ) as HTMLButtonElement | null;
    const hydraSearch = fixture.nativeElement.querySelector('app-hydra-search');
    const stashLink = fixture.nativeElement.querySelector('a[href="http://stash.local/scenes/42"]');

    expect(metaText).toContain('ThePornDB');
    expect(hydraSearch).toBeTruthy();
    expect(stashLink).toBeTruthy();
    expect(tooltipHost?.getAttribute('title')).toBe(reason);
    expect(disabledButton?.disabled).toBe(true);
    expect(disabledButton?.textContent).toContain('Request in Whisparr');
  });

  it('renders every catalog source as its own chip without a literal separator', async () => {
    const scene = buildScene({
      source: 'STASHDB',
      sources: ['STASHDB', 'FANSDB', 'TPDB'],
    });

    const { fixture } = await renderScene(scene);
    const sceneElement: HTMLElement = fixture.nativeElement;
    const chips = Array.from(
      sceneElement.querySelectorAll<HTMLElement>('.meta-row .source-chip'),
    ).map((chip) => (chip.textContent ?? '').trim());
    const metaText = fixture.nativeElement.querySelector('.meta-row')?.textContent ?? '';

    expect(chips).toEqual(['StashDB', 'FansDB', 'ThePornDB']);
    expect(chips.every((label) => label.length > 0)).toBe(true);
    expect(metaText).not.toContain('?');
  });

  it('keeps long unbroken title and studio tokens intact in the header', async () => {
    const longTitle = `Scene${'X'.repeat(80)}`;
    const longStudio = `Studio${'Y'.repeat(64)}`;
    const scene = buildScene({ title: longTitle, studio: longStudio });

    const { fixture } = await renderScene(scene);
    const heading = fixture.nativeElement.querySelector('.title-row h1');
    const studioChip = fixture.nativeElement.querySelector('.meta-row a.meta-chip');

    expect((heading?.textContent ?? '').trim()).toBe(longTitle);
    expect((studioChip?.textContent ?? '').trim()).toBe(longStudio);
    expect(renderedText(fixture)).toContain(longTitle);
    expect(renderedText(fixture)).toContain(longStudio);
  });

  const stashCopy = {
    id: 'local-1',
    viewUrl: 'http://stash.local/scenes/local-1',
    width: 1920,
    height: 1080,
    label: '1080p',
  };

  it('uses a current Stash match even when the stored observation says no match', async () => {
    const scene = buildScene({
      status: { state: 'AVAILABLE' },
      stash: { exists: true, hasMultipleCopies: false, copies: [stashCopy] },
      stashCheck: {
        state: 'AVAILABLE',
        lastVerifiedAt: '2026-10-30T10:00:00Z',
        lastVerifiedAvailable: false,
      },
    });

    const { fixture } = await renderScene(scene);
    const text = renderedText(fixture);

    expect(text).toContain('Available in Stash');
    expect(text).toContain('In library');
    expect(text).not.toContain('Not in Stash');
    expect(text).not.toContain('Last verified');
    expect(
      fixture.nativeElement.querySelector('a[href="http://stash.local/scenes/local-1"]'),
    ).toBeTruthy();
  });

  it('keeps a complete zero as confirmed absence and allows the normal request path', async () => {
    const scene = buildScene({
      stashCheck: {
        state: 'NOT_FOUND',
        lastVerifiedAt: '2026-10-30T10:00:00Z',
        lastVerifiedAvailable: false,
      },
    });

    const { fixture } = await renderScene(scene);
    const text = renderedText(fixture);

    expect(text).toContain('Not in Stash');
    expect(text).toContain('complete Stash check found no matching');
    expect(text).toContain('Request in Whisparr');
    expect(text).not.toContain('Stash check incomplete');
    expect(text).not.toContain('Stash unavailable');
  });

  it('shows setup guidance for a disabled Stash check without claiming absence', async () => {
    const scene = buildScene({
      stashCheck: {
        state: 'NOT_CONFIGURED',
        lastVerifiedAt: null,
        lastVerifiedAvailable: null,
      },
    });

    const { fixture } = await renderScene(scene);
    const text = renderedText(fixture);

    expect(text).toContain('Stash setup needed');
    expect(text).toContain('Connect Stash in Settings');
    expect(text).not.toContain('Not in Stash');
    expect(text).not.toContain('Stash check incomplete');
    expect(text).not.toContain('Stash unavailable');
  });

  it('shows a transport failure as unknown instead of stale in-library evidence', async () => {
    const scene = buildScene({
      status: { state: 'AVAILABLE' },
      stashCheck: {
        state: 'UNAVAILABLE',
        lastVerifiedAt: '2026-10-30T10:00:00Z',
        lastVerifiedAvailable: true,
      },
    });

    const { fixture } = await renderScene(scene);
    const text = renderedText(fixture);

    expect(text).toContain('Stash unavailable');
    expect(text).toContain('Last verified present in Stash');
    expect(text).toContain('Historical observation');
    expect(text).not.toContain('Available in Stash');
    expect(text).not.toContain('In library');
    expect(text).not.toContain('Imported into Stash and available');
  });

  it('suppresses acquisition actions for an incomplete check with a stale negative observation', async () => {
    const scene = buildScene({
      stashCheck: {
        state: 'INCOMPLETE',
        lastVerifiedAt: '2026-10-30T10:00:00Z',
        lastVerifiedAvailable: false,
      },
    });

    const { fixture } = await renderScene(scene);
    const text = renderedText(fixture);

    expect(text).toContain('Stash check incomplete');
    expect(text).toContain('Last verified with no match in Stash');
    expect(text).toContain('Historical observation');
    expect(text).not.toContain('Not in Stash');
    expect(text).not.toContain('Request in Whisparr');
    expect(fixture.nativeElement.querySelector('button.stash-check-retry')).toBeTruthy();

    (fixture.componentInstance as any).openRequestPanel(scene);
    expect((fixture.componentInstance as any).requestModalOpen()).toBe(false);
    http.expectNone(() => true);
  });

  it('suppresses re-request and search for an unknown check but keeps read-only history and Stash access', async () => {
    const scene = buildScene({
      status: { state: 'REQUESTED' },
      stashCheck: {
        state: 'INCOMPLETE',
        lastVerifiedAt: null,
        lastVerifiedAvailable: null,
      },
    });

    const { fixture } = await renderScene(scene);

    expect(fixture.nativeElement.querySelector('button[aria-label="Re-request"]')).toBeNull();
    expect(fixture.nativeElement.querySelector('button[aria-label="Search again"]')).toBeNull();
    expect(fixture.nativeElement.querySelector('button[aria-label="Item History"]')).toBeTruthy();
    expect(
      fixture.nativeElement.querySelector('button[aria-label="Check Stash availability"]'),
    ).toBeTruthy();
  });

  it('does not claim presence when an unknown check contradicts populated stale Stash data', async () => {
    const scene = buildScene({
      status: { state: 'AVAILABLE' },
      stash: { exists: true, hasMultipleCopies: false, copies: [stashCopy] },
      stashCheck: {
        state: 'INCOMPLETE',
        lastVerifiedAt: '2026-10-30T10:00:00Z',
        lastVerifiedAvailable: true,
      },
    });

    const { fixture } = await renderScene(scene);
    const text = renderedText(fixture);

    expect(text).toContain('Stash check incomplete');
    expect(text).toContain('Last verified present in Stash');
    expect(text).not.toContain('Available in Stash');
    expect(text).not.toContain('In library');
    expect(
      fixture.nativeElement.querySelector('a[href="http://stash.local/scenes/local-1"]'),
    ).toBeNull();
  });

  it('treats a malformed check payload as incomplete instead of absence or presence', async () => {
    const scene = buildScene({
      stashCheck: {
        state: 'SOMETHING_ELSE',
        lastVerifiedAt: null,
        lastVerifiedAvailable: null,
      } as unknown as SceneDetails['stashCheck'],
    });

    const { fixture } = await renderScene(scene);
    const text = renderedText(fixture);

    expect(text).toContain('Stash check incomplete');
    expect(text).not.toContain('Not in Stash');
    expect(text).not.toContain('Available in Stash');
    expect(text).not.toContain('Request in Whisparr');
  });

  it('keeps legacy behavior when the additive stashCheck field is absent', async () => {
    const scene = buildScene({
      status: { state: 'AVAILABLE' },
      stash: { exists: true, hasMultipleCopies: false, copies: [stashCopy] },
    });

    const { fixture } = await renderScene(scene);
    const text = renderedText(fixture);

    expect(text).toContain('In library');
    expect(text).toContain('Imported into Stash and available');
    expect(fixture.nativeElement.querySelector('.stash-check-badge')).toBeNull();
  });

  it('recovers from an unknown check through the existing scene retry GET', async () => {
    const incomplete = buildScene({
      stashCheck: {
        state: 'INCOMPLETE',
        lastVerifiedAt: null,
        lastVerifiedAvailable: null,
      },
    });
    const available = buildScene({
      stash: { exists: true, hasMultipleCopies: false, copies: [stashCopy] },
      stashCheck: {
        state: 'AVAILABLE',
        lastVerifiedAt: '2026-12-12T10:00:00Z',
        lastVerifiedAvailable: true,
      },
    });
    let call = 0;
    const { fixture, discoverService } = await renderScene(incomplete, {
      loadScene: () => of(call++ === 0 ? incomplete : available),
    });

    expect(renderedText(fixture)).toContain('Stash check incomplete');
    (fixture.nativeElement.querySelector('button.stash-check-retry') as HTMLButtonElement).click();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(discoverService.getSceneDetails).toHaveBeenCalledTimes(2);
    expect(renderedText(fixture)).toContain('Available in Stash');
    expect(renderedText(fixture)).not.toContain('Stash check incomplete');
  });

  it('does not let a superseded scene response replace the current route eligibility', async () => {
    const params = new BehaviorSubject<ParamMap>(convertToParamMap({ stashId: 'scene-1' }));
    const first = new Subject<SceneDetails>();
    const second = new Subject<SceneDetails>();
    const firstScene = buildScene({
      id: 'scene-1',
      title: 'First scene',
      stashCheck: {
        state: 'AVAILABLE',
        lastVerifiedAt: '2026-12-12T10:00:00Z',
        lastVerifiedAvailable: true,
      },
    });
    const secondScene = buildScene({
      id: 'scene-2',
      title: 'Second scene',
      stashCheck: {
        state: 'INCOMPLETE',
        lastVerifiedAt: null,
        lastVerifiedAvailable: null,
      },
    });

    const { fixture } = await renderScene(firstScene, {
      paramMap: params,
      loadScene: (stashId) => (stashId === 'scene-1' ? first : second),
    });

    params.next(convertToParamMap({ stashId: 'scene-2' }));
    fixture.detectChanges();
    second.next(secondScene);
    second.complete();
    fixture.detectChanges();
    await fixture.whenStable();

    first.next(firstScene);
    first.complete();
    fixture.detectChanges();
    await fixture.whenStable();

    const text = renderedText(fixture);
    expect(text).toContain('Second scene');
    expect(text).not.toContain('First scene');
    expect(text).toContain('Stash check incomplete');
    expect(text).not.toContain('Available in Stash');
  });

  const checkedSceneCopy: Array<[SceneStashCheckState, string]> = [
    ['INCOMPLETE', 'stash check incomplete'],
    ['UNAVAILABLE', 'stash unavailable'],
    ['NOT_CONFIGURED', 'stash setup needed'],
    ['NOT_FOUND', 'not in stash'],
  ];

  it.each(checkedSceneCopy)(
    'never badges a checked AVAILABLE scene as In Library when Stash reports %s',
    async (state, expectedCopy) => {
      const scene = buildScene({
        status: { state: 'AVAILABLE' },
        whisparr: { exists: true, viewUrl: 'http://whisparr.local/movie/scene-1' },
        stashCheck: { state, lastVerifiedAt: null, lastVerifiedAvailable: null },
      });

      const { fixture } = await renderScene(scene);
      const text = renderedTextLower(fixture);

      expect(statusBadgeTexts(fixture)).not.toContain('in library');
      expect(text).not.toContain('in library');
      expect(text).toContain(expectedCopy);
      expect(text).not.toContain('imported into stash and available');
      expect(text).not.toContain('already handed this scene off');
      expect(text).toContain('handoff not confirmed');
    },
  );

  it('suppresses the redundant In Library badge when the live Stash match already confirms presence', async () => {
    const scene = buildScene({
      status: { state: 'AVAILABLE' },
      stash: { exists: true, hasMultipleCopies: false, copies: [stashCopy] },
      stashCheck: {
        state: 'AVAILABLE',
        lastVerifiedAt: '2026-12-12T10:00:00Z',
        lastVerifiedAvailable: true,
      },
    });

    const { fixture } = await renderScene(scene);

    expect(fixture.nativeElement.querySelector('app-scene-status-badge')).toBeNull();
    expect(renderedTextLower(fixture)).toContain('in library');
    expect(
      fixture.nativeElement.querySelector('a[href="http://stash.local/scenes/local-1"]'),
    ).toBeTruthy();
  });

  it('keeps the legacy In Library badge when stashCheck is absent', async () => {
    const scene = buildScene({
      status: { state: 'AVAILABLE' },
      stash: { exists: true, hasMultipleCopies: false, copies: [stashCopy] },
    });

    const { fixture } = await renderScene(scene);

    expect(statusBadgeTexts(fixture)).toContain('in library');
  });

  async function openMoreActions(fixture: {
    nativeElement: HTMLElement;
    detectChanges: () => void;
    whenStable: () => Promise<unknown>;
  }): Promise<HTMLElement> {
    const more = fixture.nativeElement.querySelector<HTMLElement>(
      '[aria-label="More request actions"]',
    );
    expect(more).toBeTruthy();
    more!.click();
    fixture.detectChanges();
    await fixture.whenStable();
    const menu = document.querySelector<HTMLElement>('.app-request-overflow');
    expect(menu).toBeTruthy();
    return menu!;
  }

  it('does not offer acquisition or tracked actions from a disabled Stash check', async () => {
    const scene = buildScene({
      status: { state: 'REQUESTED' },
      stashCheck: {
        state: 'NOT_CONFIGURED',
        lastVerifiedAt: null,
        lastVerifiedAvailable: null,
      },
    });

    const { fixture } = await renderScene(scene);
    const text = renderedTextLower(fixture);
    const menu = await openMoreActions(fixture);

    expect(text).toContain('stash setup needed');
    expect(heroRequestButton(fixture)).toBeNull();
    expect(menu.textContent).not.toContain('Re-request');
    expect(menu.textContent).not.toContain('Search again');
    expect(menu.textContent).toContain('Request details');
    expect(fixture.nativeElement.querySelector('button[aria-label="Item History"]')).toBeTruthy();
    expect(
      fixture.nativeElement.querySelector('button[aria-label="Check Stash availability"]'),
    ).toBeTruthy();

    (fixture.componentInstance as any).openRequestPanel(scene);
    expect((fixture.componentInstance as any).requestModalOpen()).toBe(false);
    http.expectNone((request) => request.method === 'POST');
  });

  it('does not offer the hero request CTA when Stash is not configured', async () => {
    const scene = buildScene({
      status: { state: 'NOT_REQUESTED' },
      stashCheck: {
        state: 'NOT_CONFIGURED',
        lastVerifiedAt: null,
        lastVerifiedAvailable: null,
      },
    });

    const { fixture } = await renderScene(scene);

    expect(renderedTextLower(fixture)).toContain('stash setup needed');
    expect(heroRequestButton(fixture)).toBeNull();
    (fixture.componentInstance as any).openRequestPanel(scene);
    expect((fixture.componentInstance as any).requestModalOpen()).toBe(false);
    http.expectNone((request) => request.method === 'POST');
  });

  it('does not offer a request when the live Stash match contradicts the cached status', async () => {
    const scene = buildScene({
      status: { state: 'NOT_REQUESTED' },
      stash: { exists: true, hasMultipleCopies: false, copies: [stashCopy] },
      stashCheck: {
        state: 'AVAILABLE',
        lastVerifiedAt: '2026-12-12T10:00:00Z',
        lastVerifiedAvailable: true,
      },
    });

    const { fixture } = await renderScene(scene);
    const text = renderedTextLower(fixture);

    expect(text).toContain('available in stash');
    expect(statusBadgeTexts(fixture)).toContain('not requested');
    expect(heroRequestButton(fixture)).toBeNull();
    expect(
      fixture.nativeElement.querySelector('a[href="http://stash.local/scenes/local-1"]'),
    ).toBeTruthy();

    (fixture.componentInstance as any).openRequestPanel(scene);
    expect((fixture.componentInstance as any).requestModalOpen()).toBe(false);
    http.expectNone((request) => request.method === 'POST');
  });

  it('reconciles a stale IMPORT_PENDING status with a live Stash match', async () => {
    const scene = buildScene({
      status: { state: 'IMPORT_PENDING' },
      stash: { exists: true, hasMultipleCopies: false, copies: [stashCopy] },
      whisparr: { exists: true, viewUrl: 'http://whisparr.local/movie/scene-1' },
      stashCheck: {
        state: 'AVAILABLE',
        lastVerifiedAt: '2026-12-12T10:00:00Z',
        lastVerifiedAvailable: true,
      },
    });

    const { fixture } = await renderScene(scene);
    const text = renderedTextLower(fixture);

    expect(statusBadgeTexts(fixture)).not.toContain('awaiting import');
    expect(text).not.toContain('awaiting import');
    expect(text).not.toContain('not imported it yet');
    expect(text).not.toContain('ready for import');
    expect(text).toContain('available in stash');
    expect(text).toContain('in library');
    expect(
      fixture.nativeElement.querySelector('a[href="http://stash.local/scenes/local-1"]'),
    ).toBeTruthy();
    expect(
      fixture.nativeElement.querySelector('a[href="http://whisparr.local/movie/scene-1"]'),
    ).toBeTruthy();
  });

  const pendingUnknownStates: Array<[SceneStashCheckState, string]> = [
    ['INCOMPLETE', 'stash check incomplete'],
    ['UNAVAILABLE', 'stash unavailable'],
    ['NOT_CONFIGURED', 'stash setup needed'],
  ];

  it.each(pendingUnknownStates)(
    'never claims a pending import for a live %s Stash check',
    async (state, expectedCopy) => {
      const scene = buildScene({
        status: { state: 'IMPORT_PENDING' },
        stashCheck: { state, lastVerifiedAt: null, lastVerifiedAvailable: null },
      });

      const { fixture } = await renderScene(scene);
      const text = renderedTextLower(fixture);

      expect(text).toContain(expectedCopy);
      expect(text).not.toContain('awaiting import');
      expect(text).not.toContain('not imported it yet');
      expect(text).not.toContain('ready for import');
      expect(text).not.toContain('waiting for stash');
    },
  );

  it('keeps legacy pending-import guidance when stashCheck is absent', async () => {
    const scene = buildScene({
      status: { state: 'IMPORT_PENDING' },
      stash: { exists: true, hasMultipleCopies: false, copies: [stashCopy] },
    });

    const { fixture } = await renderScene(scene);
    const text = renderedTextLower(fixture);

    expect(text).toContain('ready for import');
    expect(text).toContain('not imported it yet');
  });

  it('opens the request flow only after a complete check confirms absence', async () => {
    const scene = buildScene({
      stashCheck: {
        state: 'NOT_FOUND',
        lastVerifiedAt: '2026-12-12T10:00:00Z',
        lastVerifiedAvailable: false,
      },
    });

    const { fixture } = await renderScene(scene);
    expect(renderedTextLower(fixture)).toContain('not in stash');

    const request = heroRequestButton(fixture);
    expect(request).toBeTruthy();
    request!.click();
    fixture.detectChanges();
    await fixture.whenStable();

    expect((fixture.componentInstance as any).requestModalOpen()).toBe(true);
    http.expectNone((httpRequest) => httpRequest.method === 'POST');
  });

  it('keeps re-request and search available only when the check confirms absence', async () => {
    const scene = buildScene({
      status: { state: 'REQUESTED' },
      stashCheck: {
        state: 'NOT_FOUND',
        lastVerifiedAt: '2026-12-12T10:00:00Z',
        lastVerifiedAvailable: false,
      },
    });

    const { fixture } = await renderScene(scene);
    const menu = await openMoreActions(fixture);

    expect(menu.textContent).toContain('Re-request');
    expect(menu.textContent).toContain('Search again');
    expect(fixture.nativeElement.querySelector('button[aria-label="Item History"]')).toBeTruthy();
    expect(
      fixture.nativeElement.querySelector('button[aria-label="Check Stash availability"]'),
    ).toBeTruthy();
  });

  it('offers import-match review only after a complete check confirms absence', async () => {
    const { fixture } = await renderScene(
      buildScene({
        status: { state: 'IMPORT_PENDING' },
        stashCheck: {
          state: 'NOT_FOUND',
          lastVerifiedAt: '2026-12-12T10:00:00Z',
          lastVerifiedAvailable: false,
        },
      }),
    );

    expect(fixture.nativeElement.querySelector('app-import-match-review')).toBeTruthy();
    expect(renderedTextLower(fixture)).toContain('review stash match');
  });

  it('hides import-match review and acquisition while the check is unknown', async () => {
    const { fixture } = await renderScene(
      buildScene({
        status: { state: 'IMPORT_PENDING' },
        stashCheck: {
          state: 'INCOMPLETE',
          lastVerifiedAt: '2026-10-30T10:00:00Z',
          lastVerifiedAvailable: false,
        },
      }),
    );
    const menu = await openMoreActions(fixture);

    expect(fixture.nativeElement.querySelector('app-import-match-review')).toBeNull();
    expect(menu.textContent).not.toContain('Re-request');
    expect(menu.textContent).not.toContain('Search again');
    expect(renderedTextLower(fixture)).toContain('stash check incomplete');
    http.expectNone((request) => request.method === 'POST');
  });

  it('opens the read-only Item History inspection in a checked scene without posting', async () => {
    const scene = buildScene({
      stashCheck: {
        state: 'NOT_FOUND',
        lastVerifiedAt: '2026-12-12T10:00:00Z',
        lastVerifiedAvailable: false,
      },
    });
    const { fixture } = await renderScene(scene);

    const sceneElement: HTMLElement = fixture.nativeElement;
    const history = sceneElement.querySelector<HTMLButtonElement>(
      'button[aria-label="Item History"]',
    );
    expect(history).toBeTruthy();
    history!.click();
    fixture.detectChanges();

    http.expectOne('/api/requests/scene-1/diagnostics').flush({
      summary: null,
      events: [],
      attempts: [],
      hasMoreEvents: false,
      hasMoreAttempts: false,
      limitations: [],
      whisparrUrl: null,
      sync: null,
    });
    http.expectOne('/api/requests/scene-1/history').flush({
      dismissed: false,
      activeActionId: null,
      actions: [],
    });
    fixture.detectChanges();
    await fixture.whenStable();

    const dialog = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"]')).find(
      (element) => (element.textContent ?? '').includes('Read-only inspection'),
    );
    expect(dialog).toBeTruthy();
    expect(dialog?.textContent).toContain('Item History');
    expect(dialog?.textContent).not.toContain('Run diagnostic search');
    expect(dialog?.textContent).not.toContain('Refresh status');
    expect(dialog?.textContent).not.toContain('Check outcome');
    http.expectNone((request) => request.method === 'POST');
  });

  it('keeps request management behind the More menu in a checked scene', async () => {
    const { fixture } = await renderScene(
      buildScene({
        stashCheck: {
          state: 'NOT_FOUND',
          lastVerifiedAt: '2026-12-12T10:00:00Z',
          lastVerifiedAvailable: false,
        },
      }),
    );

    const menu = await openMoreActions(fixture);
    const manage = Array.from(menu.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
      (item) => item.textContent?.includes('Request details'),
    );
    expect(manage).toBeTruthy();
    manage!.querySelector<HTMLElement>('.p-menu-item-link')!.click();
    fixture.detectChanges();
    await fixture.whenStable();

    http.expectOne('/api/requests/scene-1/diagnostics').flush({
      summary: null,
      events: [],
      attempts: [],
      hasMoreEvents: false,
      hasMoreAttempts: false,
      limitations: [],
      whisparrUrl: null,
      sync: null,
    });
    http.expectOne('/api/requests/scene-1/history').flush({
      dismissed: false,
      activeActionId: null,
      actions: [],
    });
    fixture.detectChanges();
    await fixture.whenStable();

    const dialog = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"]')).find(
      (element) => (element.textContent ?? '').includes('Refresh status'),
    );
    expect(dialog).toBeTruthy();
    expect(dialog?.textContent).not.toContain('Read-only inspection');
    http.expectNone((request) => request.method === 'POST');
  });

  it('keeps Check Stash availability usable without posting for a checked scene', async () => {
    const { fixture } = await renderScene(
      buildScene({
        stashCheck: {
          state: 'INCOMPLETE',
          lastVerifiedAt: '2026-10-30T10:00:00Z',
          lastVerifiedAvailable: true,
        },
      }),
    );

    const sceneElement: HTMLElement = fixture.nativeElement;
    const check = sceneElement.querySelector<HTMLButtonElement>(
      'button[aria-label="Check Stash availability"]',
    );
    expect(check).toBeTruthy();
    check!.click();
    fixture.detectChanges();

    http.expectOne('/api/acquisition/scenes/scene-1/stash-availability').flush({
      state: 'NOT_FOUND',
      summary: 'No matched file.',
      checkedAt: '2026-12-12T10:00:00Z',
      libraryUrl: null,
      limitation: 'Identify imported files in Stash.',
      matches: [],
    });
    fixture.detectChanges();
    await fixture.whenStable();

    expect(document.body.textContent).toContain('No match found');
    http.expectNone((request) => request.method === 'POST');
  });
});
