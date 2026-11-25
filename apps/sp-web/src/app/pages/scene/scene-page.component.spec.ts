import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { DiscoverService } from '../../core/api/discover.service';
import { AppNotificationsService } from '../../core/notifications/app-notifications.service';
import { SceneDetails } from '../../core/api/discover.types';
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
  async function renderScene(scene: SceneDetails) {
    const discoverService = {
      getSceneDetails: vi.fn().mockReturnValue(of(scene)),
    };
    const activatedRoute = {
      paramMap: of(convertToParamMap({ stashId: scene.id })),
      queryParamMap: of(convertToParamMap({})),
      snapshot: {
        paramMap: convertToParamMap({ stashId: scene.id }),
      },
    };

    await TestBed.configureTestingModule({
      imports: [ScenePageComponent],
      providers: [
        provideHttpClient(),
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

    const fixture = TestBed.createComponent(ScenePageComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    return { fixture, discoverService };
  }

  afterEach(() => {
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
});
