import { TestBed } from '@angular/core/testing';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideHttpClient } from '@angular/common/http';
import { NgModel } from '@angular/forms';
import { By } from '@angular/platform-browser';
import { ActivatedRoute, convertToParamMap, provideRouter, Router } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppNotificationsService } from '../../core/notifications/app-notifications.service';
import { AcquisitionTableComponent } from './acquisition-table.component';

function row(id: string) {
  return {
    id,
    title: 'Example ' + id,
    studio: 'Example Studio',
    studioId: null,
    status: { state: 'REQUESTED' },
    performers: [],
    diagnostics: {
      code: 'ALL_REJECTED',
      label: 'All candidates rejected',
      detail: 'Diagnostic search: 6 candidates. Size limit.',
    },
    requestedAt: '2026-10-01',
    activityAt: '2026-10-29',
    checkedAt: null,
  };
}
function response(
  items: any[],
  more = false,
  page = 1,
  total = items.length,
  selectionVersion = 'stable',
) {
  return {
    items,
    total,
    trackedCount: total,
    page,
    perPage: 24,
    hasMore: more,
    countsByLifecycle: { REQUESTED: total, DOWNLOADING: 0, IMPORT_PENDING: 0, FAILED: 0 },
    blockerCounts: { ALL_REJECTED: total },
    hydraConfigured: true,
    selectionVersion,
  };
}
const diagnosticsBody = {
  summary: {
    code: 'ALL_REJECTED',
    label: 'All candidates rejected',
    detail: 'Size limit.',
    checkedAt: '2026-10-30',
  },
  events: [],
  attempts: [],
  limitations: ['Native history starts 30 days before observation.'],
  hasMoreEvents: false,
  hasMoreAttempts: false,
  sync: null,
  whisparrUrl: 'http://user.example/whisparr/movie/7',
};
const historyBody = { dismissed: true, activeActionId: 'pending', actions: [] };

function buttonByText(root: ParentNode, label: string): HTMLButtonElement | null {
  return (
    Array.from(root.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === label,
    ) ?? null
  );
}

/** Open the accessible Select affordance that reveals the bulk-selection chrome. */
function enterSelection(fixture: any): void {
  const toggle = buttonByText(fixture.nativeElement, 'Select requests');
  expect(toggle).toBeTruthy();
  toggle!.click();
  fixture.detectChanges();
}

describe('acquisition table', () => {
  let http: HttpTestingController;
  let params: BehaviorSubject<ReturnType<typeof convertToParamMap>>;
  beforeEach(async () => {
    params = new BehaviorSubject(convertToParamMap({}));
    await TestBed.configureTestingModule({
      imports: [AcquisitionTableComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        { provide: ActivatedRoute, useValue: { queryParamMap: params } },
        { provide: AppNotificationsService, useValue: { success() {}, error() {}, info() {} } },
      ],
    }).compileComponents();
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => {
    try {
      http.verify();
    } finally {
      vi.useRealTimers();
      TestBed.resetTestingModule();
    }
  });
  function setup() {
    const fixture = TestBed.createComponent(AcquisitionTableComponent);
    fixture.detectChanges();
    http.expectOne((r) => r.url === '/api/acquisition/table').flush(response([row('one')]));
    fixture.detectChanges();
    return { fixture, component: fixture.componentInstance as any };
  }
  async function openMenu(fixture: any) {
    fixture.nativeElement.querySelector('[aria-label="More request actions"]').click();
    fixture.detectChanges();
    await fixture.whenStable();
    return Array.from(
      document.querySelectorAll<HTMLAnchorElement>('.app-request-overflow a.p-menu-item-link'),
    ).map((item) => ({
      label: item.textContent?.trim() ?? '',
      icon: item.querySelector('.p-menu-item-icon')?.getAttribute('class') ?? '',
      href: item.getAttribute('href'),
      target: item.getAttribute('target'),
      rel: item.getAttribute('rel'),
    }));
  }
  async function openAction(fixture: any, label: string) {
    const direct = fixture.nativeElement.querySelector(
      `[aria-label="${label}"]`,
    ) as HTMLElement | null;
    if (direct) {
      direct.click();
      fixture.detectChanges();
      await fixture.whenStable();
      return;
    }
    fixture.nativeElement.querySelector('[aria-label="More request actions"]').click();
    fixture.detectChanges();
    await fixture.whenStable();
    const link = Array.from(
      document.querySelectorAll<HTMLElement>('.app-request-overflow a.p-menu-item-link'),
    ).find((item) => item.textContent?.trim() === label);
    if (!link) throw new Error('Missing menu action: ' + label);
    link.click();
    fixture.detectChanges();
    await fixture.whenStable();
  }
  it('shows a compact short status without fetching each scene or native history', () => {
    const { fixture } = setup();
    expect(fixture.nativeElement.querySelector('table')).not.toBeNull();
    expect(fixture.nativeElement.textContent).toContain('All candidates rejected');
    expect(fixture.nativeElement.querySelectorAll('.acquisition-card')).toHaveLength(0);
    http.expectNone((r) => r.url.includes('/diagnostics'));
    fixture.destroy();
  });
  it('shows lazy thumbnails and replaces missing or broken artwork with a neutral fallback', () => {
    const { fixture, component } = setup();
    component.data.set(
      response([
        { ...row('pictured'), imageUrl: '/full.jpg', cardImageUrl: '/thumb.jpg' },
        row('missing'),
      ]),
    );
    fixture.detectChanges();
    const image = fixture.nativeElement.querySelector('.scene-thumbnail img');
    expect(image.getAttribute('src')).toBe('/thumb.jpg');
    expect(image.getAttribute('loading')).toBe('lazy');
    expect(fixture.nativeElement.querySelectorAll('.scene-thumbnail .pi-image')).toHaveLength(1);
    image.dispatchEvent(new Event('error'));
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelectorAll('.scene-thumbnail img')).toHaveLength(0);
    expect(fixture.nativeElement.querySelectorAll('.scene-thumbnail .pi-image')).toHaveLength(2);
    fixture.destroy();
  });
  it('shows stage, cause and honest last-check freshness in the status cell', () => {
    vi.useFakeTimers({ now: new Date('2026-12-12T12:00:00.000Z') });
    const { fixture, component } = setup();
    component.data.set(
      response([
        { ...row('stale'), checkedAt: '2026-12-12T10:00:00.000Z' },
        { ...row('fresh'), checkedAt: '2026-12-12T11:59:35.000Z' },
        row('missing'),
        { ...row('broken'), checkedAt: 'not-a-date' },
        { ...row('ahead'), checkedAt: '2026-12-13T12:00:00.000Z' },
        { ...row('days'), checkedAt: '2026-12-09T12:00:00.000Z' },
      ]),
    );
    fixture.detectChanges();
    const statuses = Array.from(
      fixture.nativeElement.querySelectorAll('td.status'),
    ) as HTMLElement[];
    expect(statuses[0].querySelector('.stage-chip')?.textContent?.trim()).toBe('Requested');
    expect(statuses[0].querySelector('.cause-label')?.textContent?.trim()).toBe(
      'All candidates rejected',
    );
    expect(statuses[0].querySelector('.cause')?.textContent?.trim()).toBe(
      'Diagnostic search: 6 candidates. Size limit.',
    );
    expect(statuses[0].querySelector('.freshness time')?.textContent?.trim()).toBe(
      'Last checked 2 h ago',
    );
    expect(statuses[0].querySelector('.freshness time')?.getAttribute('datetime')).toBe(
      '2026-12-12T10:00:00.000Z',
    );
    expect(statuses[1].querySelector('.freshness time')?.textContent?.trim()).toBe(
      'Last checked just now',
    );
    expect(statuses[2].querySelector('.freshness.is-missing')?.textContent?.trim()).toBe(
      'No check recorded yet',
    );
    expect(statuses[3].querySelector('.freshness.is-missing')?.textContent?.trim()).toBe(
      'No check recorded yet',
    );
    expect(statuses[4].querySelector('.freshness time')?.textContent?.trim()).toBe(
      'No valid check time',
    );
    expect(statuses[5].querySelector('.freshness time')?.textContent?.trim()).toBe(
      'Last checked 3 days ago',
    );
    fixture.destroy();
    vi.useRealTimers();
  });
  it('renders long titles, studios and causes without dropping text', () => {
    const { fixture, component } = setup();
    const longTitle = 'Midnight Archive: A Three-Part Studio Feature '.repeat(6).trim();
    const longStudio = 'Northline Studio International '.repeat(5).trim();
    const longDetail = (
      'Whisparr reports: ' + 'candidate rejected by the size limit; '.repeat(6)
    ).trim();
    component.data.set(
      response([
        {
          ...row('long'),
          title: longTitle,
          studio: longStudio,
          diagnostics: { ...row('long').diagnostics, detail: longDetail },
        },
      ]),
    );
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.scene-title').textContent.trim()).toBe(longTitle);
    expect(fixture.nativeElement.querySelector('td.status .cause').textContent.trim()).toBe(
      longDetail,
    );
    fixture.destroy();
  });
  it('keeps the status select as a draft until Apply commits it once', () => {
    const { fixture, component } = setup();
    const router = TestBed.inject(Router);
    const navigate = vi.spyOn(router, 'navigate').mockResolvedValue(true);
    fixture.debugElement
      .query(By.css('select[name="blocker"]'))
      .injector.get(NgModel)
      .viewToModelUpdate('NO_CANDIDATES');
    fixture.detectChanges();
    expect(navigate).not.toHaveBeenCalled();
    http.expectNone((r) => r.url === '/api/acquisition/table');
    component.apply();
    expect(navigate).toHaveBeenCalledTimes(1);
    const applied = http.expectOne(
      (r) => r.params.get('blocker') === 'NO_CANDIDATES' && r.params.get('page') === '1',
    );
    expect(applied.request.method).toBe('GET');
    http.expectNone((r) => r.method !== 'GET');
    applied.flush(response([]));
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('select[name="blocker"]')).not.toBeNull();
    expect(fixture.nativeElement.textContent).toContain('No requests match these filters.');
    fixture.destroy();
  });
  it('wraps every selection checkbox in a touch target label', () => {
    const { fixture } = setup();
    enterSelection(fixture);
    const targets = Array.from(
      fixture.nativeElement.querySelectorAll('label.checkbox-target'),
    ) as HTMLLabelElement[];
    expect(targets).toHaveLength(2);
    for (const target of targets) {
      expect(target.querySelector('input[type="checkbox"]')).not.toBeNull();
    }
    expect(targets[0].querySelector('input')?.getAttribute('aria-label')).toBe('Select this page');
    expect(targets[1].querySelector('input')?.getAttribute('aria-label')).toBe(
      'Select Example one',
    );
    fixture.destroy();
  });
  it('pins only Item History when no next inspection is supported and keeps every other action in More', async () => {
    const { fixture } = setup();
    const tableElement: HTMLElement = fixture.nativeElement;
    const inline = () =>
      Array.from(
        tableElement.querySelectorAll<HTMLButtonElement>(
          '.request-actions .responsive-actions > button',
        ),
      ).map((button) => button.getAttribute('aria-label'));
    expect(inline()).toEqual(['Item History', 'More request actions']);
    const labelled = Array.from(
      tableElement.querySelectorAll<HTMLButtonElement>(
        '.responsive-actions > button.app-baseline-button:not(.app-icon-button)',
      ),
    ).map((button) => button.textContent?.trim());
    expect(labelled).toEqual(['Item History']);
    expect(
      fixture.nativeElement.querySelector('[aria-label="Item History"] .pi-history'),
    ).not.toBeNull();
    expect(fixture.nativeElement.querySelector('.row-actions details')).toBeNull();
    const menu = await openMenu(fixture);
    expect(menu.map((item) => item.label)).toEqual([
      'Check Stash availability',
      'Re-request',
      'Search again',
      'Search Hydra',
      'Request details',
      'Delete request',
    ]);
    expect(menu[0].icon).toContain('pi-check-circle');
    expect(menu[1].icon).toContain('pi-cloud-download');
    expect(menu[1].icon).not.toContain('pi-replay');
    expect(menu[2].icon).toContain('pi-search');
    expect(menu[3].icon).toContain('pi-globe');
    expect(menu[4].icon).toContain('pi-cog');
    expect(menu[5].icon).toContain('pi-trash');
    http.expectNone((r) => r.method === 'POST');
    fixture.destroy();
  });
  it('promotes Review Stash match for a corroborated confirmed file and keeps demoted actions in More', async () => {
    const { fixture, component } = setup();
    component.data.set(
      response([
        {
          ...row('match'),
          status: { state: 'IMPORT_PENDING' },
          reconciliation: {
            condition: 'WAITING_FOR_STASH_MATCH',
            label: 'Waiting for Stash match',
            message: 'Whisparr reports an imported file, but Stash has no matching catalog link.',
            needsAttention: true,
            checkedAt: '2026-12-12T11:00:00.000Z',
          },
          diagnostics: {
            code: 'WAITING_FOR_STASH_MATCH',
            label: 'Waiting for Stash match',
            detail: 'Whisparr reports an imported file, but Stash has no matching catalog link.',
          },
          checkedAt: '2026-12-12T11:00:00.000Z',
          whisparrViewUrl: 'http://user.example/whisparr/movie/7',
        },
      ]),
    );
    fixture.detectChanges();
    const inline = Array.from(
      (fixture.nativeElement as HTMLElement).querySelectorAll<HTMLButtonElement>(
        '.request-actions .responsive-actions > button',
      ),
    ).map((item) => item.getAttribute('aria-label'));
    expect(inline).toEqual(['Item History', 'Review Stash match', 'More request actions']);
    const labelled = Array.from(
      (fixture.nativeElement as HTMLElement).querySelectorAll<HTMLButtonElement>(
        '.responsive-actions > button.app-baseline-button:not(.app-icon-button)',
      ),
    ).map((item) => item.textContent?.trim());
    expect(labelled).toEqual(['Item History', 'Review Stash match']);
    expect(buttonByText(fixture.nativeElement, 'Search again')).toBeNull();
    const menu = await openMenu(fixture);
    expect(menu.map((item) => item.label)).toEqual([
      'Check Stash availability',
      'Re-request',
      'Search Hydra',
      'Open in Whisparr',
      'Request details',
      'Delete request',
    ]);
    expect(menu[0].icon).toContain('pi-check-circle');
    const whisparr = menu.find((item) => item.label === 'Open in Whisparr')!;
    expect(whisparr.href).toBe('http://user.example/whisparr/movie/7');
    expect(whisparr.target).toBe('_blank');
    expect(whisparr.rel).toContain('noopener');
    http.expectNone((r) => r.method === 'POST');
    fixture.destroy();
  });
  it('pins Open in Whisparr for a current active download without promoting search or review', async () => {
    const { fixture, component } = setup();
    component.data.set(
      response([
        {
          ...row('downloading'),
          status: { state: 'DOWNLOADING' },
          reconciliation: {
            condition: 'DOWNLOADING',
            label: 'Downloading',
            message: 'Whisparr reports an active download.',
            needsAttention: false,
            checkedAt: '2026-12-12T11:00:00.000Z',
          },
          diagnostics: {
            code: 'DOWNLOADING',
            label: 'Downloading',
            detail: 'Whisparr reports an active download.',
          },
          checkedAt: '2026-12-12T11:00:00.000Z',
          whisparrViewUrl: 'http://user.example/whisparr/movie/9',
        },
      ]),
    );
    fixture.detectChanges();
    const inlineButtons = Array.from(
      (fixture.nativeElement as HTMLElement).querySelectorAll<HTMLButtonElement>(
        '.request-actions .responsive-actions > button',
      ),
    ).map((item) => item.getAttribute('aria-label'));
    expect(inlineButtons).toEqual(['Item History', 'More request actions']);
    const link = fixture.nativeElement.querySelector(
      '.responsive-actions > a[aria-label="Open in Whisparr"]',
    ) as HTMLAnchorElement;
    expect(link).not.toBeNull();
    expect(link.textContent?.trim()).toBe('Open in Whisparr');
    expect(link.getAttribute('href')).toBe('http://user.example/whisparr/movie/9');
    expect(link.getAttribute('target')).toBe('_blank');
    const menu = await openMenu(fixture);
    expect(menu.map((item) => item.label)).toEqual([
      'Check Stash availability',
      'Re-request',
      'Search Hydra',
      'Request details',
      'Delete request',
    ]);
    expect(menu.map((item) => item.label)).not.toContain('Open in Whisparr');
    http.expectNone((r) => r.method === 'POST');
    fixture.destroy();
  });
  it('keeps History only when an actionable import has no Whisparr link', async () => {
    const { fixture, component } = setup();
    component.data.set(
      response([
        {
          ...row('no-link'),
          status: { state: 'IMPORT_PENDING' },
          reconciliation: {
            condition: 'WHISPARR_IMPORT_PENDING',
            label: 'Whisparr import pending',
            message: 'The download is awaiting import in Whisparr.',
            needsAttention: false,
            checkedAt: '2026-12-12T11:00:00.000Z',
          },
          diagnostics: {
            code: 'WHISPARR_IMPORT_PENDING',
            label: 'Awaiting import',
            detail: 'The download is awaiting import in Whisparr.',
          },
          checkedAt: '2026-12-12T11:00:00.000Z',
          whisparrViewUrl: null,
        },
      ]),
    );
    fixture.detectChanges();
    const inline = Array.from(
      (fixture.nativeElement as HTMLElement).querySelectorAll<HTMLButtonElement>(
        '.request-actions .responsive-actions > button',
      ),
    ).map((item) => item.getAttribute('aria-label'));
    expect(inline).toEqual(['Item History', 'More request actions']);
    expect(fixture.nativeElement.querySelector('a[aria-label="Open in Whisparr"]')).toBeNull();
    const menu = await openMenu(fixture);
    expect(menu.map((item) => item.label)).toEqual([
      'Check Stash availability',
      'Re-request',
      'Review Stash match',
      'Search Hydra',
      'Request details',
      'Delete request',
    ]);
    http.expectNone((r) => r.method === 'POST');
    fixture.destroy();
  });
  it('keeps History only for stale evidence even when the condition and link look actionable', async () => {
    const { fixture, component } = setup();
    component.data.set(
      response([
        {
          ...row('stale'),
          status: { state: 'DOWNLOADING' },
          reconciliation: {
            condition: 'DOWNLOADING',
            label: 'Downloading',
            message: 'Whisparr reports an active download.',
            needsAttention: false,
            checkedAt: '2026-12-12T11:00:00.000Z',
          },
          diagnostics: {
            code: 'STATUS_UNAVAILABLE',
            label: 'Downloading · history stale',
            detail: 'Whisparr reports an active download.',
          },
          checkedAt: '2026-12-12T11:00:00.000Z',
          whisparrViewUrl: 'http://user.example/whisparr/movie/9',
        },
      ]),
    );
    fixture.detectChanges();
    const inline = Array.from(
      (fixture.nativeElement as HTMLElement).querySelectorAll<HTMLButtonElement>(
        '.request-actions .responsive-actions > button',
      ),
    ).map((item) => item.getAttribute('aria-label'));
    expect(inline).toEqual(['Item History', 'More request actions']);
    expect(fixture.nativeElement.querySelector('a[aria-label="Open in Whisparr"]')).toBeNull();
    const menu = await openMenu(fixture);
    expect(menu.map((item) => item.label)).toEqual([
      'Check Stash availability',
      'Re-request',
      'Search Hydra',
      'Open in Whisparr',
      'Request details',
      'Delete request',
    ]);
    http.expectNone((r) => r.method === 'POST');
    fixture.destroy();
  });
  it('keeps History only for current rejected results and conflicting import evidence', async () => {
    const { fixture, component } = setup();
    const rejected = {
      ...row('rejected'),
      status: { state: 'REQUESTED' },
      reconciliation: {
        condition: 'WAITING_FOR_RELEASE',
        label: 'Waiting for release',
        message: 'Whisparr has the entry, with no active download or imported file.',
        needsAttention: false,
        checkedAt: '2026-12-12T11:00:00.000Z',
      },
      diagnostics: {
        code: 'ALL_REJECTED',
        label: 'All candidates rejected',
        detail: 'Diagnostic search: 6 candidates. Size limit.',
      },
      checkedAt: '2026-12-12T11:00:00.000Z',
      whisparrViewUrl: 'http://user.example/whisparr/movie/11',
    };
    component.data.set(response([rejected]));
    fixture.detectChanges();
    let inline = Array.from(
      (fixture.nativeElement as HTMLElement).querySelectorAll<HTMLButtonElement>(
        '.request-actions .responsive-actions > button',
      ),
    ).map((item) => item.getAttribute('aria-label'));
    expect(inline).toEqual(['Item History', 'More request actions']);
    let menu = await openMenu(fixture);
    expect(menu.map((item) => item.label)).toEqual([
      'Check Stash availability',
      'Re-request',
      'Search again',
      'Search Hydra',
      'Open in Whisparr',
      'Request details',
      'Delete request',
    ]);
    fixture.nativeElement.querySelector('[aria-label="More request actions"]').click();
    fixture.detectChanges();
    await fixture.whenStable();
    component.data.set(
      response([
        {
          ...rejected,
          status: { state: 'REQUESTED' },
          reconciliation: {
            ...rejected.reconciliation,
            condition: 'WAITING_FOR_STASH_MATCH',
            label: 'Waiting for Stash match',
          },
          diagnostics: {
            code: 'WAITING_FOR_STASH_MATCH',
            label: 'Waiting for Stash match',
            detail: 'Whisparr reports an imported file, but Stash has no matching catalog link.',
          },
        },
      ]),
    );
    fixture.detectChanges();
    inline = Array.from(
      (fixture.nativeElement as HTMLElement).querySelectorAll<HTMLButtonElement>(
        '.request-actions .responsive-actions > button',
      ),
    ).map((item) => item.getAttribute('aria-label'));
    expect(inline).toEqual(['Item History', 'More request actions']);
    menu = await openMenu(fixture);
    expect(menu.map((item) => item.label)).toEqual([
      'Check Stash availability',
      'Re-request',
      'Search Hydra',
      'Open in Whisparr',
      'Request details',
      'Delete request',
    ]);
    http.expectNone((r) => r.method === 'POST');
    fixture.destroy();
  });
  it('keeps the draft query out of polls and paging, refuses selection while dirty, and selects with the committed query after Apply', async () => {
    vi.useFakeTimers();
    const { fixture, component } = setup();
    const router = TestBed.inject(Router);
    const navigate = vi.spyOn(router, 'navigate').mockResolvedValue(true);
    const input = fixture.nativeElement.querySelector('input[name="q"]') as HTMLInputElement;
    fixture.debugElement
      .query(By.css('input[name="q"]'))
      .injector.get(NgModel)
      .viewToModelUpdate('neon');
    fixture.detectChanges();
    expect(fixture.debugElement.query(By.css('input[name="q"]')).injector.get(NgModel).model).toBe(
      'neon',
    );
    await vi.advanceTimersByTimeAsync(15_000);
    http
      .expectOne((r) => r.url === '/api/acquisition/table' && r.params.get('q') === '')
      .flush(response([row('one')]));
    fixture.detectChanges();
    await vi.advanceTimersByTimeAsync(15_000);
    http
      .expectOne((r) => r.url === '/api/acquisition/table' && r.params.get('q') === '')
      .flush(response([row('one')]));
    fixture.detectChanges();
    expect(navigate).not.toHaveBeenCalled();
    expect(component.draftQ).toBe('neon');
    expect(input).not.toBeNull();
    component.navigate(2);
    const secondPage = http.expectOne((r) => r.params.get('page') === '2');
    expect(secondPage.request.params.get('q')).toBe('');
    secondPage.flush(response([row('two')], false, 2, 2));
    await component.selectAll();
    http.expectNone((r) => r.params.get('perPage') === '50');
    expect(component.selected()).toEqual([]);
    component.apply();
    const applied = http.expectOne(
      (r) => r.params.get('q') === 'neon' && r.params.get('page') === '1',
    );
    applied.flush(response([row('neon')]));
    fixture.detectChanges();
    expect(component.selected()).toEqual([]);
    expect(component.page).toBe(1);
    expect(component.draftQ).toBe('neon');
    const selecting = component.selectAll();
    const all = http.expectOne((r) => r.params.get('perPage') === '50');
    expect(all.request.params.get('q')).toBe('neon');
    all.flush(response([row('neon')]));
    await selecting;
    expect(component.selected().map((item: any) => item.id)).toEqual(['neon']);
    fixture.destroy();
    vi.useRealTimers();
  });
  it('ignores late responses from superseded scopes and keeps the controls on the committed scope', () => {
    const { fixture, component } = setup();
    params.next(convertToParamMap({ lifecycle: 'FAILED' }));
    const failed = http.expectOne((r) => r.params.get('lifecycle') === 'FAILED');
    params.next(convertToParamMap({ lifecycle: 'DOWNLOADING', q: 'kept' }));
    const downloading = http.expectOne(
      (r) => r.params.get('lifecycle') === 'DOWNLOADING' && r.params.get('q') === 'kept',
    );
    downloading.flush(
      response([{ ...row('fresh'), status: { state: 'DOWNLOADING' } }], false, 1, 1),
    );
    fixture.detectChanges();
    failed.flush(response([row('stale')]));
    fixture.detectChanges();
    expect(component.data()!.items.map((item: any) => item.id)).toEqual(['fresh']);
    expect(component.draftStage).toBe('DOWNLOADING');
    expect(component.draftQ).toBe('kept');
    expect(
      fixture.debugElement.query(By.css('select[name="stage"]')).injector.get(NgModel).model,
    ).toBe('DOWNLOADING');
    expect(component.loading()).toBe(false);
    fixture.destroy();
  });
  it('filters and sorts only through Apply instead of committing a draft implicitly', async () => {
    const { fixture, component } = setup();
    const router = TestBed.inject(Router);
    const navigate = vi.spyOn(router, 'navigate').mockResolvedValue(true);
    fixture.debugElement
      .query(By.css('select[name="sort"]'))
      .injector.get(NgModel)
      .viewToModelUpdate('OLDEST');
    fixture.debugElement
      .query(By.css('select[name="stage"]'))
      .injector.get(NgModel)
      .viewToModelUpdate('FAILED');
    fixture.detectChanges();
    expect(navigate).not.toHaveBeenCalled();
    http.expectNone((r) => r.url === '/api/acquisition/table');
    component.apply();
    const applied = http.expectOne(
      (r) => r.params.get('sort') === 'OLDEST' && r.params.get('lifecycle') === 'FAILED',
    );
    applied.flush(response([]));
    expect(navigate).toHaveBeenCalledTimes(1);
    fixture.destroy();
  });
  it('selects all filtered rows across API-sized pages and preserves exact identities', async () => {
    const { fixture, component } = setup();
    const pending = component.selectAll();
    const rows = Array.from({ length: 120 }, (_, i) => row(String(i)));
    for (let page = 1; page <= 3; page++) {
      const request = http.expectOne(
        (r) =>
          r.url === '/api/acquisition/table' &&
          r.params.get('page') === String(page) &&
          r.params.get('perPage') === '50',
      );
      request.flush(response(rows.slice((page - 1) * 50, page * 50), page < 3, page, 120));
      await Promise.resolve();
    }
    await pending;
    expect(component.selected().map((r: any) => r.id)).toEqual(rows.map((r) => r.id));
    fixture.destroy();
  });
  it('leaves previous selection unchanged when the queue snapshot changes', async () => {
    const { fixture, component } = setup();
    component.toggle(row('previous'));
    const pending = component.selectAll();
    http
      .expectOne((r) => r.params.get('perPage') === '50')
      .flush(response([row('one')], true, 1, 2));
    await Promise.resolve();
    http
      .expectOne((r) => r.params.get('page') === '2')
      .flush({ ...response([row('two')], false, 2, 2), selectionVersion: 'changed' });
    await pending;
    expect(component.selected().map((r: any) => r.id)).toEqual(['previous']);
    expect(component.message()).toContain('unchanged');
    fixture.destroy();
  });
  it('keeps selection across pages, discloses off-page rows and flags a changed snapshot without dropping it', async () => {
    vi.useFakeTimers();
    const { fixture, component } = setup();
    enterSelection(fixture);
    component.toggle(row('one'));
    fixture.detectChanges();
    params.next(convertToParamMap({ page: '2' }));
    http.expectOne((r) => r.params.get('page') === '2').flush(response([row('two')], false, 2, 2));
    fixture.detectChanges();
    expect(component.selectedRow('one')).toBe(true);
    expect(fixture.nativeElement.textContent).toContain('1 on another page');
    await vi.advanceTimersByTimeAsync(15_000);
    http.expectOne((r) => r.params.get('page') === '2').flush(response([row('two')], false, 2, 2));
    fixture.detectChanges();
    expect(component.selectedRow('one')).toBe(true);
    expect(component.selectionChanged()).toBe(false);
    await vi.advanceTimersByTimeAsync(15_000);
    http
      .expectOne((r) => r.params.get('page') === '2')
      .flush({ ...response([row('two')], false, 2, 2), selectionVersion: 'changed' });
    fixture.detectChanges();
    expect(component.selectedRow('one')).toBe(true);
    expect(component.selectionChanged()).toBe(true);
    expect(fixture.nativeElement.textContent).toContain(
      'The acquisition queue changed since these requests were selected',
    );
    fixture.destroy();
    vi.useRealTimers();
  });
  it('preserves selection across paging and clears it on a committed scope change', () => {
    const { fixture, component } = setup();
    component.toggle(row('one'));
    params.next(convertToParamMap({ page: '2' }));
    http.expectOne((r) => r.params.get('page') === '2').flush(response([row('two')], false, 2));
    expect(component.selectedRow('one')).toBe(true);
    params.next(convertToParamMap({ lifecycle: 'IMPORT_PENDING' }));
    http.expectOne((r) => r.params.get('lifecycle') === 'IMPORT_PENDING').flush(response([]));
    expect(component.selected()).toEqual([]);
    fixture.destroy();
  });
  it('rechecks exact identities before preview and fails closed when the preview snapshot moved', async () => {
    const { fixture, component } = setup();
    component.toggle(row('one'));
    const verifying = component.verifySelection(['one'], 'preview');
    const scan = http.expectOne((r) => r.params.get('perPage') === '50');
    expect(scan.request.params.get('q')).toBe('');
    scan.flush(response([row('one')]));
    expect(await verifying).toEqual({ ok: true });
    const confirming = component.verifySelection(['one'], 'confirm');
    http
      .expectOne((r) => r.params.get('page') === '1' && r.params.get('perPage') === '24')
      .flush({ ...response([row('one')]), selectionVersion: 'changed' });
    const blocked = await confirming;
    expect(blocked.ok).toBe(false);
    expect(blocked.message).toContain('changed after this preview');
    const missing = component.verifySelection(['gone'], 'preview');
    http.expectOne((r) => r.params.get('perPage') === '50').flush(response([row('one')]));
    const missingResult = await missing;
    expect(missingResult.ok).toBe(false);
    expect(missingResult.message).toContain('no longer in this scope');
    fixture.destroy();
  });
  it('sends no batch action when a confirmed deletion selection changed after preview', async () => {
    const { fixture } = setup();
    const component = fixture.componentInstance as any;
    enterSelection(fixture);
    component.toggle(row('one'));
    fixture.detectChanges();
    await fixture.whenStable();
    buttonByText(fixture.nativeElement, 'Delete selected')!.click();
    fixture.detectChanges();
    await fixture.whenStable();
    http.expectOne((r) => r.params.get('perPage') === '50').flush(response([row('one')]));
    await Promise.resolve();
    await Promise.resolve();
    const preview = http.expectOne('/api/requests/batch/preview');
    preview.flush({
      results: [{ id: 'one', eligible: true, message: 'Remove from Portal only.' }],
    });
    fixture.detectChanges();
    await fixture.whenStable();
    buttonByText(document, 'Confirm 1 deletions from Portal')!.click();
    fixture.detectChanges();
    await fixture.whenStable();
    http
      .expectOne((r) => r.params.get('page') === '1' && r.params.get('perPage') === '24')
      .flush({ ...response([row('one')]), selectionVersion: 'changed' });
    await Promise.resolve();
    await Promise.resolve();
    fixture.detectChanges();
    http.expectNone('/api/requests/batch/execute');
    expect(document.querySelector('.app-review-dialog')?.textContent).toContain(
      'changed after this preview',
    );
    fixture.destroy();
  });
  it('opens read-only Item History and Check Stash inspections without any action request', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { fixture } = setup();
    const history = fixture.nativeElement.querySelector(
      '[aria-label="Item History"]',
    ) as HTMLButtonElement;
    history.click();
    fixture.detectChanges();
    await vi.advanceTimersByTimeAsync(0);
    http.expectOne('/api/requests/one/diagnostics').flush(diagnosticsBody);
    http.expectOne('/api/requests/one/history').flush(historyBody);
    fixture.detectChanges();
    await fixture.whenStable();
    const dialog = document.querySelector('.app-review-dialog')!;
    expect(dialog.textContent).toContain('10 per hour');
    expect(dialog.textContent).toContain('60 seconds');
    expect(dialog.textContent).toContain('indexer quota');
    expect(dialog.textContent).toContain('This view runs nothing.');
    expect(buttonByText(dialog, 'Refresh status')).toBeNull();
    expect(buttonByText(dialog, 'Check outcome')).toBeNull();
    expect(buttonByText(dialog, 'Restore request')).toBeNull();
    expect(buttonByText(dialog, 'Close interrupted diagnostic')).toBeNull();
    const search = Array.from(dialog.querySelectorAll('details')).find((item) =>
      item.querySelector('summary')?.textContent?.includes('Search decisions'),
    )!;
    search.open = true;
    search.dispatchEvent(new Event('toggle'));
    fixture.detectChanges();
    await fixture.whenStable();
    expect(buttonByText(dialog, 'Run diagnostic search')).toBeNull();
    expect(dialog.querySelector('a[href*="whisparr"]')).toBeNull();
    http.expectNone((request) => request.method !== 'GET');
    expect(document.activeElement).toBe(dialog.querySelector('h3'));
    buttonByText(dialog, 'Close history')!.click();
    fixture.detectChanges();
    await vi.advanceTimersByTimeAsync(0);
    expect(document.activeElement).toBe(history);
    const more = fixture.nativeElement.querySelector(
      '[aria-label="More request actions"]',
    ) as HTMLButtonElement;
    await openAction(fixture, 'Check Stash availability');
    http.expectOne('/api/acquisition/scenes/one/stash-availability').flush({
      state: 'NOT_FOUND',
      summary: 'No matched file.',
      checkedAt: '2026-10-30T10:00:00Z',
      matches: [],
      libraryUrl: null,
      limitation: 'Identify imported files in Stash.',
    });
    fixture.detectChanges();
    await fixture.whenStable();
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    http.expectNone((request) => request.method !== 'GET');
    buttonByText(document, 'Close')!.click();
    fixture.detectChanges();
    await vi.advanceTimersByTimeAsync(0);
    expect(document.activeElement).toBe(more);
    fixture.destroy();
    vi.useRealTimers();
  });
  it('keeps the full actionable diagnostics dialog reachable from the More menu', async () => {
    const { fixture } = setup();
    const menu = await openMenu(fixture);
    expect(menu.map((item) => item.label)).toContain('Request details');
    const details = Array.from(
      document.querySelectorAll<HTMLElement>('.app-request-overflow a.p-menu-item-link'),
    ).find((item) => item.textContent?.trim() === 'Request details')!;
    details.click();
    fixture.detectChanges();
    await fixture.whenStable();
    http.expectOne('/api/requests/one/diagnostics').flush(diagnosticsBody);
    http.expectOne('/api/requests/one/history').flush({
      dismissed: false,
      activeActionId: null,
      actions: [],
    });
    fixture.detectChanges();
    await fixture.whenStable();
    const dialog = document.querySelector('.app-review-dialog')!;
    expect(buttonByText(dialog, 'Refresh status')).not.toBeNull();
    const search = Array.from(dialog.querySelectorAll('details')).find((item) =>
      item.querySelector('summary')?.textContent?.includes('Search decisions'),
    )!;
    search.open = true;
    search.dispatchEvent(new Event('toggle'));
    fixture.detectChanges();
    await fixture.whenStable();
    expect(buttonByText(dialog, 'Run diagnostic search')).not.toBeNull();
    expect(dialog.querySelector('a[href*="whisparr"]')).not.toBeNull();
    http.expectNone((request) => request.method === 'POST');
    fixture.destroy();
  });
  it('ignores a selection response from an obsolete filter', async () => {
    const { fixture, component } = setup();
    const pending = component.selectAll();
    const obsolete = http.expectOne((r) => r.params.get('perPage') === '50');
    params.next(convertToParamMap({ lifecycle: 'FAILED' }));
    http.expectOne((r) => r.params.get('lifecycle') === 'FAILED').flush(response([]));
    obsolete.flush(response([row('old')]));
    await pending;
    expect(component.selected()).toEqual([]);
    fixture.destroy();
  });
  it('accepts one applied load when the router echoes the committed scope before it resolves', () => {
    const { fixture, component } = setup();
    const router = TestBed.inject(Router);
    const navigate = vi.spyOn(router, 'navigate').mockResolvedValue(true);
    fixture.debugElement
      .query(By.css('input[name="q"]'))
      .injector.get(NgModel)
      .viewToModelUpdate('neon');
    fixture.detectChanges();
    component.apply();
    expect(navigate).toHaveBeenCalledTimes(1);
    const applied = http.expectOne(
      (r) => r.params.get('q') === 'neon' && r.params.get('page') === '1',
    );
    params.next(convertToParamMap({ q: 'neon', page: '1' }));
    fixture.detectChanges();
    expect(component.loading()).toBe(true);
    expect(fixture.nativeElement.textContent).not.toContain('Example one');
    applied.flush(response([row('neon')]));
    fixture.detectChanges();
    expect(component.loading()).toBe(false);
    expect(component.data()!.items.map((item: any) => item.id)).toEqual(['neon']);
    expect(component.draftQ).toBe('neon');
    http.expectNone((r) => r.url === '/api/acquisition/table');
    fixture.destroy();
  });
  it('ignores a stale poll reply that lands after Apply and keeps the applied rows loading', async () => {
    vi.useFakeTimers();
    const { fixture, component } = setup();
    const router = TestBed.inject(Router);
    vi.spyOn(router, 'navigate').mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(15_000);
    const poll = http.expectOne((r) => r.params.get('q') === '' && r.params.get('page') === '1');
    fixture.debugElement
      .query(By.css('input[name="q"]'))
      .injector.get(NgModel)
      .viewToModelUpdate('neon');
    fixture.detectChanges();
    component.apply();
    const applied = http.expectOne(
      (r) => r.params.get('q') === 'neon' && r.params.get('page') === '1',
    );
    params.next(convertToParamMap({ q: 'neon', page: '1' }));
    poll.flush(response([row('old')]));
    fixture.detectChanges();
    expect(component.loading()).toBe(true);
    expect(component.data()).toBeNull();
    applied.flush(response([row('neon')]));
    fixture.detectChanges();
    expect(component.loading()).toBe(false);
    expect(component.data()!.items.map((item: any) => item.id)).toEqual(['neon']);
    fixture.destroy();
    vi.useRealTimers();
  });
  it('accepts one page load when the router echoes Next before the page resolves', () => {
    const { fixture, component } = setup();
    const router = TestBed.inject(Router);
    const navigate = vi.spyOn(router, 'navigate').mockResolvedValue(true);
    component.navigate(2);
    expect(navigate).toHaveBeenCalledTimes(1);
    const second = http.expectOne((r) => r.params.get('page') === '2');
    params.next(convertToParamMap({ page: '2' }));
    fixture.detectChanges();
    expect(component.loading()).toBe(true);
    expect(fixture.nativeElement.textContent).not.toContain('Example one');
    second.flush(response([row('two')], false, 2, 2));
    fixture.detectChanges();
    expect(component.loading()).toBe(false);
    expect(component.data()!.items.map((item: any) => item.id)).toEqual(['two']);
    expect(component.page).toBe(2);
    http.expectNone((r) => r.url === '/api/acquisition/table');
    fixture.destroy();
  });
  it('hides old rows, reports the load failure instead of a false empty result, and retries the same target', () => {
    const { fixture, component } = setup();
    const router = TestBed.inject(Router);
    const navigate = vi.spyOn(router, 'navigate').mockResolvedValue(true);
    params.next(convertToParamMap({ lifecycle: 'FAILED' }));
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).not.toContain('Example one');
    http
      .expectOne((r) => r.params.get('lifecycle') === 'FAILED')
      .flush('offline', { status: 503, statusText: 'Offline' });
    fixture.detectChanges();
    expect(component.loading()).toBe(false);
    expect(fixture.nativeElement.textContent).not.toContain('Example one');
    expect(fixture.nativeElement.textContent).not.toContain('No requests match these filters.');
    expect(fixture.nativeElement.textContent).toContain('could not be loaded');
    expect(fixture.nativeElement.textContent).not.toContain('0 matching');
    expect(fixture.nativeElement.textContent).not.toContain('Select all matching (0)');

    const retry = buttonByText(fixture.nativeElement, 'Retry');
    expect(retry).toBeTruthy();
    expect(retry!.tagName).toBe('BUTTON');
    retry!.click();
    fixture.detectChanges();
    expect(navigate).not.toHaveBeenCalled();
    const retried = http.expectOne(
      (r) => r.params.get('lifecycle') === 'FAILED' && r.params.get('page') === '1',
    );
    expect(retried.request.method).toBe('GET');
    http.expectNone((r) => r.method === 'POST');
    retried.flush(response([row('again')]));
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('Example again');
    expect(fixture.nativeElement.textContent).not.toContain('could not be loaded');
    expect(fixture.nativeElement.textContent).not.toContain('No requests match these filters.');

    params.next(convertToParamMap({}));
    http
      .expectOne((r) => r.params.get('lifecycle') === 'ANY' && r.params.get('page') === '1')
      .flush(response([row('again')]));
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).not.toContain('could not be loaded');
    expect(component.loading()).toBe(false);
    fixture.destroy();
  });
  it('shows the empty message only after a confirmed empty result', () => {
    const { fixture } = setup();
    params.next(convertToParamMap({ lifecycle: 'FAILED' }));
    http.expectOne((r) => r.params.get('lifecycle') === 'FAILED').flush(response([]));
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('No requests match these filters.');
    expect(fixture.nativeElement.textContent).toContain('0 matching');
    expect(fixture.nativeElement.textContent).not.toContain('could not be loaded');
    fixture.destroy();
  });
  it('retains the current rows when a same-scope poll fails', async () => {
    vi.useFakeTimers();
    const { fixture, component } = setup();
    await vi.advanceTimersByTimeAsync(15_000);
    http
      .expectOne((r) => r.url === '/api/acquisition/table')
      .flush('offline', { status: 503, statusText: 'Offline' });
    fixture.detectChanges();
    expect(component.loading()).toBe(false);
    expect(component.data()!.items.map((item: any) => item.id)).toEqual(['one']);
    expect(fixture.nativeElement.textContent).toContain('Example one');
    expect(fixture.nativeElement.textContent).toContain('Previous observations are retained');
    expect(fixture.nativeElement.textContent).not.toContain('No requests match these filters.');
    fixture.destroy();
    vi.useRealTimers();
  });
  it('demotes every promoted inspection while retained rows are stale and restores the latest evidence after a confirmed retry', async () => {
    vi.useFakeTimers();
    const { fixture, component } = setup();
    const promoted = {
      ...row('promoted'),
      status: { state: 'DOWNLOADING' },
      reconciliation: {
        condition: 'DOWNLOADING',
        label: 'Downloading',
        message: 'Whisparr reports an active download.',
        needsAttention: false,
        checkedAt: '2026-12-12T11:00:00.000Z',
      },
      diagnostics: {
        code: 'DOWNLOADING',
        label: 'Downloading',
        detail: 'Whisparr reports an active download.',
      },
      checkedAt: '2026-12-12T11:00:00.000Z',
      whisparrViewUrl: 'http://user.example/whisparr/movie/9',
    };
    component.data.set(response([promoted]));
    fixture.detectChanges();
    const inline = () =>
      Array.from(
        (fixture.nativeElement as HTMLElement).querySelectorAll<HTMLElement>(
          '.request-actions .responsive-actions > button, .request-actions .responsive-actions > a',
        ),
      ).map((item) => item.getAttribute('aria-label'));
    expect(inline()).toEqual(['Item History', 'Open in Whisparr', 'More request actions']);

    await vi.advanceTimersByTimeAsync(15_000);
    http
      .expectOne((r) => r.url === '/api/acquisition/table')
      .flush('offline', { status: 503, statusText: 'Offline' });
    fixture.detectChanges();
    expect(component.data()!.items.map((item: any) => item.id)).toEqual(['promoted']);
    expect(fixture.nativeElement.textContent).toContain('Previous observations are retained');
    expect(inline()).toEqual(['Item History', 'More request actions']);
    expect(fixture.nativeElement.querySelector('a[aria-label="Open in Whisparr"]')).toBeNull();
    const menu = await openMenu(fixture);
    expect(menu.map((item) => item.label)).toEqual([
      'Check Stash availability',
      'Re-request',
      'Search Hydra',
      'Open in Whisparr',
      'Request details',
      'Delete request',
    ]);
    expect(menu.filter((item) => item.label === 'Open in Whisparr')).toHaveLength(1);

    buttonByText(fixture.nativeElement, 'Retry')!.click();
    fixture.detectChanges();
    const pending = http.expectOne((r) => r.url === '/api/acquisition/table');
    expect((buttonByText(fixture.nativeElement, 'Retry') as HTMLButtonElement).disabled).toBe(true);
    expect(fixture.nativeElement.textContent).toContain('Previous observations are retained');
    expect(inline()).toEqual(['Item History', 'More request actions']);
    pending.flush('offline', { status: 503, statusText: 'Offline' });
    fixture.detectChanges();
    expect(inline()).toEqual(['Item History', 'More request actions']);

    buttonByText(fixture.nativeElement, 'Retry')!.click();
    fixture.detectChanges();
    http
      .expectOne((r) => r.url === '/api/acquisition/table')
      .flush(
        response([
          {
            ...promoted,
            status: { state: 'IMPORT_PENDING' },
            reconciliation: {
              condition: 'WAITING_FOR_STASH_MATCH',
              label: 'Waiting for Stash match',
              message: 'Whisparr reports an imported file, but Stash has no matching catalog link.',
              needsAttention: true,
              checkedAt: '2026-12-12T11:30:00.000Z',
            },
            diagnostics: {
              code: 'WAITING_FOR_STASH_MATCH',
              label: 'Waiting for Stash match',
              detail: 'Whisparr reports an imported file, but Stash has no matching catalog link.',
            },
            checkedAt: '2026-12-12T11:30:00.000Z',
            whisparrViewUrl: null,
          },
        ]),
      );
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).not.toContain('Previous observations are retained');
    expect(inline()).toEqual(['Item History', 'Review Stash match', 'More request actions']);
    http.expectNone((r) => r.method !== 'GET');
    fixture.destroy();
    vi.useRealTimers();
  });
  it('moves the pinned Review Stash match into More exactly once while retained rows are stale', async () => {
    vi.useFakeTimers();
    const { fixture, component } = setup();
    component.data.set(
      response([
        {
          ...row('match'),
          status: { state: 'IMPORT_PENDING' },
          reconciliation: {
            condition: 'WAITING_FOR_STASH_MATCH',
            label: 'Waiting for Stash match',
            message: 'Whisparr reports an imported file, but Stash has no matching catalog link.',
            needsAttention: true,
            checkedAt: '2026-12-12T11:00:00.000Z',
          },
          diagnostics: {
            code: 'WAITING_FOR_STASH_MATCH',
            label: 'Waiting for Stash match',
            detail: 'Whisparr reports an imported file, but Stash has no matching catalog link.',
          },
          checkedAt: '2026-12-12T11:00:00.000Z',
          whisparrViewUrl: null,
        },
      ]),
    );
    fixture.detectChanges();
    const inline = () =>
      Array.from(
        (fixture.nativeElement as HTMLElement).querySelectorAll<HTMLElement>(
          '.request-actions .responsive-actions > button, .request-actions .responsive-actions > a',
        ),
      ).map((item) => item.getAttribute('aria-label'));
    expect(inline()).toEqual(['Item History', 'Review Stash match', 'More request actions']);

    await vi.advanceTimersByTimeAsync(15_000);
    http
      .expectOne((r) => r.url === '/api/acquisition/table')
      .flush('offline', { status: 503, statusText: 'Offline' });
    fixture.detectChanges();
    expect(inline()).toEqual(['Item History', 'More request actions']);
    const menu = await openMenu(fixture);
    expect(menu.map((item) => item.label)).toEqual([
      'Check Stash availability',
      'Re-request',
      'Review Stash match',
      'Search Hydra',
      'Request details',
      'Delete request',
    ]);
    expect(menu.filter((item) => item.label === 'Review Stash match')).toHaveLength(1);
    http.expectNone((r) => r.method !== 'GET');
    fixture.destroy();
    vi.useRealTimers();
  });
  it('refuses to confirm ids that are not the exact unique current selection', async () => {
    const { fixture, component } = setup();
    component.toggle(row('one'));
    const preview = component.verifySelection(['one'], 'preview');
    http.expectOne((r) => r.params.get('perPage') === '50').flush(response([row('one')]));
    expect(await preview).toEqual({ ok: true });
    const mismatched = await component.verifySelection(['one', 'two'], 'confirm');
    expect(mismatched.ok).toBe(false);
    const duplicate = await component.verifySelection(['one', 'one'], 'confirm');
    expect(duplicate.ok).toBe(false);
    const empty = await component.verifySelection([], 'confirm');
    expect(empty.ok).toBe(false);
    http.expectNone((r) => r.params.get('page') === '1' && r.params.get('perPage') === '24');
    fixture.destroy();
  });
  it('rejects previews without a usable selection version or with an incomplete scan', async () => {
    const { fixture, component } = setup();
    component.toggle(row('one'));
    const unversioned = component.verifySelection(['one'], 'preview');
    http
      .expectOne((r) => r.params.get('perPage') === '50')
      .flush(response([row('one')], false, 1, 1, ''));
    expect((await unversioned).ok).toBe(false);
    const duplicate = component.verifySelection(['one'], 'preview');
    http
      .expectOne((r) => r.params.get('page') === '1' && r.params.get('perPage') === '50')
      .flush(response([row('one')], true, 1, 2));
    await Promise.resolve();
    http
      .expectOne((r) => r.params.get('page') === '2' && r.params.get('perPage') === '50')
      .flush(response([row('one')], false, 2, 2));
    expect((await duplicate).ok).toBe(false);
    const totals = component.verifySelection(['one'], 'preview');
    http
      .expectOne((r) => r.params.get('page') === '1' && r.params.get('perPage') === '50')
      .flush(response([row('one')], true, 1, 2));
    await Promise.resolve();
    http
      .expectOne((r) => r.params.get('page') === '2' && r.params.get('perPage') === '50')
      .flush(response([row('two')], false, 2, 3));
    expect((await totals).ok).toBe(false);
    fixture.destroy();
  });
  it('aborts a pending confirmation when the selection or scope changes', async () => {
    const { fixture, component } = setup();
    component.toggle(row('one'));
    const preview = component.verifySelection(['one'], 'preview');
    http.expectOne((r) => r.params.get('perPage') === '50').flush(response([row('one')]));
    expect(await preview).toEqual({ ok: true });
    const race = component.verifySelection(['one'], 'confirm');
    const raceRequest = http.expectOne(
      (r) => r.params.get('page') === '1' && r.params.get('perPage') === '24',
    );
    component.toggle(row('two'));
    raceRequest.flush(response([row('one')]));
    expect((await race).ok).toBe(false);
    component.clear();
    component.toggle(row('one'));
    const previewAgain = component.verifySelection(['one'], 'preview');
    http.expectOne((r) => r.params.get('perPage') === '50').flush(response([row('one')]));
    expect(await previewAgain).toEqual({ ok: true });
    const scoped = component.verifySelection(['one'], 'confirm');
    const scopedRequest = http.expectOne(
      (r) => r.params.get('page') === '1' && r.params.get('perPage') === '24',
    );
    params.next(convertToParamMap({ lifecycle: 'FAILED' }));
    http.expectOne((r) => r.params.get('lifecycle') === 'FAILED').flush(response([]));
    scopedRequest.flush(response([row('one')]));
    expect((await scoped).ok).toBe(false);
    fixture.destroy();
  });
  it('marks unapplied draft edits, pauses selection while polls keep the committed scope, and discards without requests', async () => {
    vi.useFakeTimers();
    const { fixture, component } = setup();
    const router = TestBed.inject(Router);
    const navigate = vi.spyOn(router, 'navigate').mockResolvedValue(true);
    enterSelection(fixture);
    component.toggle(row('one'));
    fixture.detectChanges();
    expect(component.selected()).toHaveLength(1);

    fixture.debugElement
      .query(By.css('select[name="blocker"]'))
      .injector.get(NgModel)
      .viewToModelUpdate('NO_CANDIDATES');
    fixture.detectChanges();
    expect(component.isDirty()).toBe(true);
    const status: HTMLElement = fixture.nativeElement.querySelector('[data-testid="draft-status"]');
    expect(status.textContent).toContain('Unapplied changes');
    expect(status.textContent).toContain('All tracked');
    expect(status.textContent).toContain('Discard changes');
    expect(fixture.nativeElement.querySelector('.batch-actions')).toBeNull();
    expect(
      (fixture.nativeElement.querySelector('thead input[type="checkbox"]') as HTMLInputElement)
        .disabled,
    ).toBe(true);
    expect(
      (fixture.nativeElement.querySelector('tbody input[type="checkbox"]') as HTMLInputElement)
        .disabled,
    ).toBe(true);
    expect(buttonByText(fixture.nativeElement, 'Select all matching (1)')?.disabled).toBe(true);
    component.toggle(row('two'));
    component.togglePage();
    expect(component.selected().map((item: any) => item.id)).toEqual(['one']);
    expect(navigate).not.toHaveBeenCalled();
    http.expectNone((r) => r.url === '/api/acquisition/table');

    await vi.advanceTimersByTimeAsync(15_000);
    http
      .expectOne(
        (r) =>
          r.url === '/api/acquisition/table' &&
          r.params.get('q') === '' &&
          r.params.get('blocker') === null,
      )
      .flush(response([row('one')]));
    fixture.detectChanges();
    expect(component.draftBlocker).toBe('NO_CANDIDATES');
    expect(component.isDirty()).toBe(true);
    expect(component.selected().map((item: any) => item.id)).toEqual(['one']);

    buttonByText(fixture.nativeElement, 'Discard changes')!.click();
    fixture.detectChanges();
    expect(component.isDirty()).toBe(false);
    expect(component.draftBlocker).toBe('');
    expect(component.selected().map((item: any) => item.id)).toEqual(['one']);
    expect(fixture.nativeElement.querySelector('[data-testid="draft-status"]')).toBeNull();
    expect(
      (fixture.nativeElement.querySelector('tbody input[type="checkbox"]') as HTMLInputElement)
        .disabled,
    ).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
    http.expectNone((r) => r.url === '/api/acquisition/table');
    fixture.destroy();
    vi.useRealTimers();
  });
  it('drops a late select-all response when the draft changes mid-selection and allows a clean retry', async () => {
    const { fixture, component } = setup();
    component.toggle(row('previous'));

    const pending = component.selectAll();
    const late = http.expectOne((r) => r.params.get('perPage') === '50');
    fixture.debugElement
      .query(By.css('select[name="blocker"]'))
      .injector.get(NgModel)
      .viewToModelUpdate('NO_CANDIDATES');
    fixture.detectChanges();
    expect(component.isDirty()).toBe(true);
    await component.selectAll();
    http.expectNone((r) => r.params.get('perPage') === '50');

    late.flush(response([row('late')]));
    await pending;
    expect(component.selected().map((item: any) => item.id)).toEqual(['previous']);
    expect(component.message()).toBe('');

    component.discardDraft();
    const retry = component.selectAll();
    const clean = http.expectOne((r) => r.params.get('perPage') === '50');
    expect(clean.request.params.get('blocker')).toBeNull();
    clean.flush(response([row('clean')]));
    await retry;
    expect(component.selected().map((item: any) => item.id)).toEqual(['clean']);
    fixture.destroy();
  });
  it('preserves the selection on an unchanged Apply and clears it only when the committed scope changes', () => {
    const { fixture, component } = setup();
    const router = TestBed.inject(Router);
    vi.spyOn(router, 'navigate').mockResolvedValue(true);
    component.toggle(row('one'));
    component.apply();
    http
      .expectOne(
        (r) =>
          r.url === '/api/acquisition/table' &&
          r.params.get('page') === '1' &&
          r.params.get('blocker') === null,
      )
      .flush(response([row('one')]));
    expect(component.selected().map((item: any) => item.id)).toEqual(['one']);

    component.setDraftBlocker('NO_CANDIDATES');
    component.apply();
    http
      .expectOne(
        (r) => r.url === '/api/acquisition/table' && r.params.get('blocker') === 'NO_CANDIDATES',
      )
      .flush(response([]));
    expect(component.selected()).toEqual([]);
    fixture.destroy();
  });
  it('keeps the header compact and puts the global Stash check behind explicit Queue tools copy', () => {
    const { fixture } = setup();
    const header = fixture.nativeElement.querySelector('header.app-page-header') as HTMLElement;
    const tools = header.querySelector('details.queue-tools') as HTMLDetailsElement;
    expect(tools).not.toBeNull();
    expect(tools.open).toBe(false);
    expect(tools.querySelector('.queue-tools-copy')?.textContent).toContain(
      'every tracked acquisition across all pages',
    );
    expect(tools.querySelector('.queue-tools-copy')?.textContent).toContain(
      'independent of the filters and selection',
    );
    expect(tools.querySelector('.queue-tools-copy.muted')?.textContent).toContain(
      'Refresh syncs the queue, then reloads the filtered list.',
    );
    expect(tools.querySelector('.queue-tools-copy.muted')?.textContent).toContain(
      'Unapplied edits stay pending',
    );
    const stashTrigger = tools.querySelector(
      'app-stash-search-all button',
    ) as HTMLButtonElement | null;
    expect(stashTrigger?.textContent?.trim()).toContain('Search Stash for all');
    expect(tools.querySelector('app-stash-search-all p-dialog')).not.toBeNull();
    expect(buttonByText(tools, 'Refresh')).not.toBeNull();
    fixture.destroy();
  });
  it('renders one Stage select and keeps secondary filters plus Apply outside the collapsed disclosure', () => {
    const { fixture } = setup();
    expect(fixture.nativeElement.querySelectorAll('select[name="stage"]')).toHaveLength(1);
    expect(fixture.nativeElement.querySelector('.stage-filters')).toBeNull();
    expect(fixture.nativeElement.querySelector('nav[aria-label="Acquisition stages"]')).toBeNull();
    const details = fixture.nativeElement.querySelector(
      'details.secondary-filters',
    ) as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(details.querySelector('select[name="blocker"]')).not.toBeNull();
    expect(details.querySelector('select[name="sort"]')).not.toBeNull();
    expect(buttonByText(fixture.nativeElement, 'Apply')?.closest('details')).toBeNull();
    expect(fixture.nativeElement.querySelector('#acquisition-search')).not.toBeNull();
    fixture.destroy();
  });
  it('toggles the visible Needs attention blocker count without requesting until Apply', () => {
    const { fixture, component } = setup();
    const router = TestBed.inject(Router);
    const navigate = vi.spyOn(router, 'navigate').mockResolvedValue(true);
    const base = component.data();
    component.data.set({
      ...base,
      blockerCounts: { ...base.blockerCounts, NEEDS_ATTENTION: 3 },
    });
    fixture.detectChanges();
    const attention = fixture.nativeElement.querySelector('.attention-filter') as HTMLButtonElement;
    expect(attention.textContent).toContain('Needs attention');
    expect(attention.textContent).toContain('3');
    expect(attention.getAttribute('aria-pressed')).toBe('false');
    attention.click();
    fixture.detectChanges();
    expect(component.draftBlocker).toBe('NEEDS_ATTENTION');
    expect(attention.getAttribute('aria-pressed')).toBe('true');
    expect(component.isDirty()).toBe(true);
    expect(fixture.nativeElement.querySelector('[data-testid="draft-status"]')).not.toBeNull();
    expect(fixture.nativeElement.textContent).toContain('Unapplied changes');
    expect(navigate).not.toHaveBeenCalled();
    http.expectNone((r) => r.url === '/api/acquisition/table');

    component.apply();
    expect(navigate).toHaveBeenCalledTimes(1);
    const applied = http.expectOne(
      (r) => r.params.get('blocker') === 'NEEDS_ATTENTION' && r.params.get('page') === '1',
    );
    applied.flush(response([row('one')]));
    fixture.detectChanges();
    expect(
      fixture.debugElement.query(By.css('select[name="sort"]')).injector.get(NgModel).model,
    ).toBe('ATTENTION');
    const tableElement: HTMLElement = fixture.nativeElement;
    const chips = Array.from(tableElement.querySelectorAll<HTMLElement>('.summary-chip')).map(
      (chip) => chip.textContent?.trim(),
    );
    expect(chips).toEqual(['All tracked', 'Needs attention']);
    fixture.destroy();
  });
  it('states incomplete status counts from the existing blocker evidence', () => {
    const { fixture, component } = setup();
    const base = component.data();
    component.data.set({
      ...base,
      blockerCounts: { ...base.blockerCounts, STATUS_UNAVAILABLE: 2 },
    });
    fixture.detectChanges();
    const note = fixture.nativeElement.querySelector('.status-gap-note') as HTMLElement;
    expect(note.textContent).toContain('2 requests have no current status');
    expect(note.textContent).toContain('may be incomplete');
    component.data.set(base);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.status-gap-note')).toBeNull();
    fixture.destroy();
  });
  it('hides bulk chrome until the accessible Select affordance and keeps page and matching selection distinct', () => {
    const { fixture, component } = setup();
    expect(fixture.nativeElement.querySelector('[aria-label="Item History"]')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('.checkbox-target')).toBeNull();
    expect(fixture.nativeElement.querySelector('.selection-bar')).toBeNull();
    expect(fixture.nativeElement.querySelector('.batch-actions')).toBeNull();
    const toggle = buttonByText(fixture.nativeElement, 'Select requests')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    toggle.click();
    fixture.detectChanges();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(fixture.nativeElement.querySelectorAll('.checkbox-target')).toHaveLength(2);
    expect(fixture.nativeElement.querySelector('.selection-bar')).not.toBeNull();
    expect(
      fixture.nativeElement
        .querySelector('thead input[type="checkbox"]')
        ?.getAttribute('aria-label'),
    ).toBe('Select this page');
    expect(
      fixture.nativeElement
        .querySelector('tbody input[type="checkbox"]')
        ?.getAttribute('aria-label'),
    ).toBe('Select Example one');
    expect(buttonByText(fixture.nativeElement, 'Select all matching (1)')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('.batch-actions')).toBeNull();
    (
      fixture.nativeElement.querySelector('tbody input[type="checkbox"]') as HTMLInputElement
    ).click();
    fixture.detectChanges();
    expect(component.selected()).toHaveLength(1);
    expect(fixture.nativeElement.querySelector('.batch-actions')).not.toBeNull();
    http.expectNone((r) => r.url === '/api/acquisition/table');
    buttonByText(fixture.nativeElement, 'Done selecting')!.click();
    fixture.detectChanges();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(fixture.nativeElement.querySelector('.selection-bar')).toBeNull();
    expect(component.selected()).toHaveLength(1);
    fixture.destroy();
  });
  it('closes Queue tools and Filters on Escape and returns focus to their summaries', () => {
    const { fixture } = setup();
    const tools = fixture.nativeElement.querySelector('details.queue-tools') as HTMLDetailsElement;
    const toolsSummary = tools.querySelector('summary') as HTMLElement;
    tools.open = true;
    fixture.detectChanges();
    toolsSummary.focus();
    tools.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    fixture.detectChanges();
    expect(tools.open).toBe(false);
    expect(document.activeElement).toBe(toolsSummary);

    const filters = fixture.nativeElement.querySelector(
      'details.secondary-filters',
    ) as HTMLDetailsElement;
    const filtersSummary = filters.querySelector('summary') as HTMLElement;
    filters.open = true;
    fixture.detectChanges();
    filtersSummary.focus();
    filters.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    fixture.detectChanges();
    expect(filters.open).toBe(false);
    expect(document.activeElement).toBe(filtersSummary);
    fixture.destroy();
  });
  it('keeps a hidden dirty state visible with Discard outside the collapsed Filters disclosure', () => {
    const { fixture, component } = setup();
    const router = TestBed.inject(Router);
    const navigate = vi.spyOn(router, 'navigate').mockResolvedValue(true);
    const filters = fixture.nativeElement.querySelector(
      'details.secondary-filters',
    ) as HTMLDetailsElement;
    filters.open = true;
    fixture.detectChanges();
    fixture.debugElement
      .query(By.css('select[name="blocker"]'))
      .injector.get(NgModel)
      .viewToModelUpdate('NO_CANDIDATES');
    fixture.detectChanges();
    filters.open = false;
    fixture.detectChanges();
    expect(component.isDirty()).toBe(true);
    expect(component.draftBlocker).toBe('NO_CANDIDATES');
    const status = fixture.nativeElement.querySelector(
      '[data-testid="draft-status"]',
    ) as HTMLElement;
    expect(status).not.toBeNull();
    expect(status.closest('details')).toBeNull();
    const discard = buttonByText(status, 'Discard changes');
    expect(discard).not.toBeNull();
    discard!.click();
    fixture.detectChanges();
    expect(component.isDirty()).toBe(false);
    expect(component.draftBlocker).toBe('');
    expect(navigate).not.toHaveBeenCalled();
    http.expectNone((r) => r.url === '/api/acquisition/table');
    fixture.destroy();
  });
  it('summarizes only applied scope across route-driven scope states', () => {
    const { fixture, component } = setup();
    const tableElement: HTMLElement = fixture.nativeElement;
    const chips = () =>
      Array.from(tableElement.querySelectorAll<HTMLElement>('.summary-chip')).map((chip) =>
        chip.textContent?.trim(),
      );
    expect(chips()).toEqual(['All tracked']);
    params.next(
      convertToParamMap({
        lifecycle: 'FAILED',
        blocker: 'ALL_REJECTED',
        q: 'neon',
        sort: 'OLDEST',
      }),
    );
    http.expectOne((r) => r.params.get('lifecycle') === 'FAILED').flush(response([row('failed')]));
    fixture.detectChanges();
    expect(chips()).toEqual(['Failed', 'Rejected', 'Search “neon”', 'Oldest request']);
    expect(component.draftBlocker).toBe('ALL_REJECTED');
    fixture.debugElement
      .query(By.css('select[name="blocker"]'))
      .injector.get(NgModel)
      .viewToModelUpdate('NO_CANDIDATES');
    fixture.detectChanges();
    expect(component.draftBlocker).toBe('NO_CANDIDATES');
    expect(chips()).toEqual(['Failed', 'Rejected', 'Search “neon”', 'Oldest request']);
    fixture.destroy();
  });
  it('clamps long mobile metadata but keeps the full values in an accessible disclosure', () => {
    const { fixture, component } = setup();
    expect(fixture.nativeElement.querySelector('.row-disclosure')).toBeNull();
    const longTitle = 'Midnight Archive: A Three-Part Studio Feature '.repeat(3).trim();
    const longStudio = 'Northline Studio International '.repeat(3).trim();
    component.data.set(
      response([
        {
          ...row('long'),
          title: longTitle,
          studio: longStudio,
          performers: ['One', 'Two', 'Three', 'Four'],
        },
      ]),
    );
    fixture.detectChanges();
    const disclosure = fixture.nativeElement.querySelector('.row-disclosure') as HTMLElement;
    expect(disclosure).not.toBeNull();
    expect(disclosure.querySelector('summary')?.textContent).toContain('More scene details');
    expect(disclosure.textContent).toContain(longTitle);
    expect(disclosure.textContent).toContain(longStudio);
    expect(disclosure.textContent).toContain('One, Two, Three, Four');
    fixture.destroy();
  });
});
