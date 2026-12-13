import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { DiscoverService } from '../../core/api/discover.service';
import { SetupStatusStore } from '../../core/api/setup-status.store';
import { readyDiscoveryData } from '../performers/discovery-test-data';
import { StudiosPageComponent } from './studios-page.component';

describe('StudiosPageComponent discovery choices', () => {
  afterEach(() => {
    TestBed.resetTestingModule();
    vi.unstubAllGlobals();
  });

  it('resolves a combined Created At link to Name before making the first request', async () => {
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        observe = vi.fn();
        unobserve = vi.fn();
        disconnect = vi.fn();
      },
    );
    const queryParamMap = convertToParamMap({ sort: 'CREATED_AT' });
    const getStudiosFeed = vi.fn().mockReturnValue(
      of({
        total: 0,
        totalKind: 'UNKNOWN',
        limited: true,
        page: 1,
        perPage: 24,
        hasMore: false,
        items: [],
      }),
    );

    await TestBed.configureTestingModule({
      imports: [StudiosPageComponent],
      providers: [
        provideRouter([]),
        { provide: DiscoverService, useValue: { getStudiosFeed } },
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: { queryParamMap, data: readyDiscoveryData },
            queryParamMap: of(queryParamMap),
          },
        },
        { provide: SetupStatusStore, useValue: { status: signal(null) } },
      ],
    }).compileComponents();
    const fixture = TestBed.createComponent(StudiosPageComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(getStudiosFeed).toHaveBeenCalledExactlyOnceWith(
      1,
      24,
      expect.objectContaining({ source: 'ALL', sort: 'NAME' }),
    );
    expect(fixture.nativeElement.textContent).toContain('Combined studio lists use Name.');
    expect(fixture.nativeElement.textContent).toContain('Total studios: unknown');
    expect(fixture.nativeElement.textContent).toContain('Partial list');
  });
});
