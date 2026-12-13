import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject, of } from 'rxjs';
import { DiscoverService } from '../../core/api/discover.service';
import {
  CatalogMatchReason,
  PerformerFeedItem,
  PerformerFeedResponse,
} from '../../core/api/discover.types';
import { SetupStatusStore } from '../../core/api/setup-status.store';
import { SetupStatusResponse } from '../../core/api/setup.types';
import { AppNotificationsService } from '../../core/notifications/app-notifications.service';
import { PerformersPageComponent } from './performers-page.component';

const SETUP_STATUS: SetupStatusResponse = {
  setupComplete: true,
  required: { stash: true, catalog: true, whisparr: true },
  catalogProvider: 'STASHDB',
  catalogProviders: ['STASHDB'],
};

function buildPerformer(id: string, overrides: Partial<PerformerFeedItem> = {}): PerformerFeedItem {
  return {
    id,
    name: `Performer ${id}`,
    gender: 'FEMALE',
    sceneCount: 12,
    isFavorite: false,
    imageUrl: 'http://cdn.local/performer.jpg',
    cardImageUrl: 'http://cdn.local/performer-card.jpg',
    source: 'STASHDB',
    ...overrides,
  };
}

function feed(items: PerformerFeedItem[]): PerformerFeedResponse {
  return {
    total: items.length,
    page: 1,
    perPage: 24,
    hasMore: false,
    items,
  };
}

describe('PerformersPageComponent match provenance', () => {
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

  async function renderPage(items: PerformerFeedItem[]) {
    const queryParamMap$ = new BehaviorSubject(convertToParamMap({}));
    const route = {
      queryParamMap: queryParamMap$.asObservable(),
      snapshot: { queryParamMap: convertToParamMap({}) },
    };
    const api = {
      getPerformersFeed: vi.fn().mockReturnValue(of(feed(items))),
      searchPerformerStudios: vi.fn().mockReturnValue(of([])),
    };
    const setupStatusStore = {
      status: signal(SETUP_STATUS),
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

    vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);

    const fixture = TestBed.createComponent(PerformersPageComponent);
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
    performerId: string,
  ): HTMLElement | null {
    return fixture.nativeElement.querySelector<HTMLElement>(
      `[data-testid="performer-match-provenance-${performerId}"]`,
    );
  }

  it('shows every supported reason once beside the performer metadata, explicit link first', async () => {
    const { fixture } = await renderPage([
      buildPerformer('performer-1', {
        sources: ['FANSDB', 'STASHDB'],
        matchReasons: ['PERFORMER_METADATA', 'CROSS_REFERENCE', 'PERFORMER_METADATA', 'SOURCE_URL'],
      }),
    ]);

    const line = provenance(fixture, 'performer-1');
    expect(text(line)).toBe(
      'Grouped by library links · matching scene URLs · similar performer profiles',
    );
    expect(line?.closest('.performer-stats')).not.toBeNull();

    const cardLink = fixture.nativeElement.querySelector(
      '.performer-link-stretch',
    ) as HTMLAnchorElement | null;
    expect(cardLink?.getAttribute('href')).toContain('/performer/performer-1');
    expect(text(fixture.nativeElement)).not.toContain('PERFORMER_METADATA');
    expect(fixture.nativeElement.querySelectorAll('.performer-source-badge')).toHaveLength(1);
  });

  it('drops unsupported and malformed reasons rather than exposing raw codes', async () => {
    const { fixture } = await renderPage([
      buildPerformer('performer-2', {
        matchReasons: ['NOT_A_REASON', '', 7, undefined] as unknown as CatalogMatchReason[],
      }),
    ]);

    expect(provenance(fixture, 'performer-2')).toBeNull();
    expect(fixture.nativeElement.querySelectorAll('.performer-card')).toHaveLength(1);
    expect(text(fixture.nativeElement)).not.toContain('NOT_A_REASON');
  });

  it('leaves single-source, legacy and empty rows unchanged', async () => {
    const { fixture } = await renderPage([
      buildPerformer('performer-single'),
      buildPerformer('performer-legacy', { source: undefined, sources: undefined }),
      buildPerformer('performer-empty', { sources: ['STASHDB'], matchReasons: [] }),
    ]);

    expect(provenance(fixture, 'performer-single')).toBeNull();
    expect(provenance(fixture, 'performer-legacy')).toBeNull();
    expect(provenance(fixture, 'performer-empty')).toBeNull();
    expect(fixture.nativeElement.querySelectorAll('.performer-card')).toHaveLength(3);
    expect(fixture.nativeElement.querySelectorAll('.performer-match')).toHaveLength(0);
  });

  it('renders an explicit-only reason without an inferred clause', async () => {
    const { fixture } = await renderPage([
      buildPerformer('performer-3', { matchReasons: ['CROSS_REFERENCE'] }),
    ]);

    expect(text(provenance(fixture, 'performer-3'))).toBe('Grouped by library links');
  });
});
