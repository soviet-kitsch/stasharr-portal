import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject, of } from 'rxjs';
import { DiscoverService } from '../../core/api/discover.service';
import { CatalogMatchReason, DiscoverItem, PerformerDetails } from '../../core/api/discover.types';
import { AppNotificationsService } from '../../core/notifications/app-notifications.service';
import { PerformerPageComponent } from './performer-page.component';

function buildPerformer(overrides: Partial<PerformerDetails> = {}): PerformerDetails {
  return {
    id: 'performer-1',
    name: 'Performer One',
    disambiguation: null,
    aliases: [],
    gender: 'FEMALE',
    birthDate: null,
    deathDate: null,
    age: 28,
    ethnicity: null,
    country: 'US',
    eyeColor: null,
    hairColor: null,
    height: null,
    cupSize: null,
    bandSize: null,
    waistSize: null,
    hipSize: null,
    breastType: null,
    careerStartYear: null,
    careerEndYear: null,
    deleted: false,
    mergedIds: [],
    mergedIntoId: null,
    isFavorite: false,
    createdAt: '2026-01-01',
    updatedAt: '2026-03-01',
    imageUrl: 'http://cdn.local/performer.jpg',
    images: [],
    ...overrides,
  };
}

function buildScene(id: string, overrides: Partial<DiscoverItem> = {}): DiscoverItem {
  return {
    id,
    title: `Scene ${id}`,
    description: 'Scene description',
    imageUrl: 'http://cdn.local/scene.jpg',
    cardImageUrl: 'http://cdn.local/scene-card.jpg',
    studioId: 'studio-1',
    studio: 'Studio One',
    studioImageUrl: 'http://cdn.local/studio.jpg',
    releaseDate: '2026-03-20',
    duration: 1800,
    type: 'SCENE',
    source: 'STASHDB',
    sources: ['STASHDB'],
    status: { state: 'NOT_REQUESTED' },
    ...overrides,
  };
}

describe('PerformerPageComponent match provenance', () => {
  beforeEach(() => {
    vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({ matches: false }));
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
    TestBed.resetTestingModule();
    vi.unstubAllGlobals();
  });

  async function renderPage(items: DiscoverItem[]) {
    const paramMap$ = new BehaviorSubject(convertToParamMap({ performerId: 'performer-1' }));
    const queryParamMap$ = new BehaviorSubject(convertToParamMap({}));
    const discoverService = {
      getPerformerDetails: vi.fn().mockReturnValue(of(buildPerformer())),
      getPerformerScenesFeed: vi.fn().mockReturnValue(
        of({
          total: items.length,
          page: 1,
          perPage: 24,
          hasMore: false,
          items,
        }),
      ),
      searchPerformerStudios: vi.fn().mockReturnValue(of([])),
      searchSceneTags: vi.fn().mockReturnValue(of([])),
    };

    await TestBed.configureTestingModule({
      imports: [PerformerPageComponent],
      providers: [
        provideRouter([]),
        { provide: DiscoverService, useValue: discoverService },
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: {
              data: {},
              get queryParamMap() {
                return queryParamMap$.value;
              },
            },
            paramMap: paramMap$.asObservable(),
            queryParamMap: queryParamMap$.asObservable(),
          },
        },
        {
          provide: AppNotificationsService,
          useValue: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
        },
      ],
    }).compileComponents();

    const fixture = TestBed.createComponent(PerformerPageComponent);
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
      `[data-testid="performer-scene-match-provenance-${sceneId}"]`,
    );
  }

  it('shows all supported reasons once in flow below the matching scene card', async () => {
    const { fixture } = await renderPage([
      buildScene('scene-merged', {
        sources: ['FANSDB', 'STASHDB'],
        matchReasons: ['SCENE_METADATA', 'CROSS_REFERENCE', 'SOURCE_URL', 'SCENE_METADATA'],
      }),
      buildScene('scene-single'),
    ]);

    const line = provenance(fixture, 'scene-merged');
    expect(text(line)).toBe(
      'Grouped by library links · matching scene URLs · similar scene details',
    );
    expect(line?.closest('.grid-item')).not.toBeNull();
    expect(text(fixture.nativeElement).split('similar scene details')).toHaveLength(2);

    const links = fixture.nativeElement.querySelectorAll(
      '.media-link-stretch',
    ) as NodeListOf<HTMLAnchorElement>;
    expect(links).toHaveLength(2);
    expect(links[0]?.getAttribute('href')).toContain('/scene/scene-merged');
    expect(fixture.nativeElement.querySelectorAll('app-scene-card')).toHaveLength(2);
    expect(text(fixture.nativeElement)).not.toContain('CROSS_REFERENCE');
  });

  it('leaves singleton, legacy and empty rows without a provenance line', async () => {
    const { fixture } = await renderPage([
      buildScene('scene-single'),
      buildScene('scene-legacy', { sources: undefined }),
      buildScene('scene-empty', { matchReasons: [] }),
    ]);

    expect(provenance(fixture, 'scene-single')).toBeNull();
    expect(provenance(fixture, 'scene-legacy')).toBeNull();
    expect(provenance(fixture, 'scene-empty')).toBeNull();
    expect(fixture.nativeElement.querySelectorAll('.match-provenance')).toHaveLength(0);
    expect(fixture.nativeElement.querySelectorAll('app-scene-card')).toHaveLength(3);
  });

  it('ignores unsupported and malformed reasons without breaking the card', async () => {
    const { fixture } = await renderPage([
      buildScene('scene-unknown', {
        matchReasons: ['BOGUS', 'scene_metadata', 9] as unknown as CatalogMatchReason[],
      }),
    ]);

    expect(provenance(fixture, 'scene-unknown')).toBeNull();
    expect(fixture.nativeElement.querySelectorAll('app-scene-card')).toHaveLength(1);
    expect(text(fixture.nativeElement)).not.toContain('BOGUS');
  });
});
