import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideRouter } from '@angular/router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RequestDiagnosticsComponent } from './request-diagnostics.component';
import { HydraSearchComponent } from './hydra-search.component';
import { HydraSettingsComponent } from './hydra-settings.component';

describe('request diagnostics controls', () => {
  let http: HttpTestingController;
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [RequestDiagnosticsComponent, HydraSearchComponent, HydraSettingsComponent],
      providers: [provideRouter([]), provideHttpClient(), provideHttpClientTesting()],
    }).compileComponents();
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => {
    http.verify();
    TestBed.resetTestingModule();
  });
  const history = { dismissed: false, activeActionId: null, actions: [] };
  const details = {
    summary: null,
    request: null,
    events: [],
    attempts: [],
    limitations: [],
    hasMoreEvents: false,
    hasMoreAttempts: false,
    whisparrUrl: null,
    sync: null,
  };
  const recordedAt = '2026-10-30T10:00:00Z';
  const automatic = {
    id: 'automatic',
    movieId: 7,
    mode: 'AUTOMATIC',
    state: 'completed',
    createdAt: recordedAt,
    candidateCount: null,
    rejectedCount: null,
    currentIntegration: true,
    candidates: null,
  };

  function openInspection() {
    const fixture = TestBed.createComponent(RequestDiagnosticsComponent);
    fixture.componentRef.setInput('sceneId', 'example');
    fixture.componentRef.setInput('sceneTitle', 'Recorded scene');
    fixture.componentRef.setInput('inspectionOnly', true);
    fixture.detectChanges();
    const trigger = fixture.nativeElement.querySelector('button') as HTMLButtonElement;
    trigger.click();
    fixture.detectChanges();
    const dialog = document.querySelector<HTMLElement>('.app-review-dialog')!;
    const diagnostics = http.expectOne({ method: 'GET', url: '/api/requests/example/diagnostics' });
    const actions = http.expectOne({ method: 'GET', url: '/api/requests/example/history' });
    return { fixture, trigger, dialog, diagnostics, actions };
  }

  function expandSearch(
    fixture: ComponentFixture<RequestDiagnosticsComponent>,
    dialog: HTMLElement,
  ) {
    const search = dialog.querySelector<HTMLDetailsElement>('details.detail-section')!;
    expect(search.open).toBe(false);
    search.open = true;
    search.dispatchEvent(new Event('toggle'));
    fixture.detectChanges();
    return search;
  }

  it('renders independent automatic and diagnostic states and displays each candidate reason once', () => {
    const { fixture, dialog, diagnostics, actions } = openInspection();
    const reason = 'Release title did not match';
    const otherReason = 'Required quality was missing';
    diagnostics.flush({
      ...details,
      whisparrUrl: 'https://whisparr.test/movie/7',
      attempts: [
        automatic,
        {
          ...automatic,
          id: 'diagnostic',
          createdAt: '2026-10-30T09:00:00Z',
          mode: 'DIAGNOSTIC',
          state: 'COMPLETED',
          candidateCount: 2,
          rejectedCount: 2,
          candidates: [1, 2].map((rank) => ({
            rank,
            title: 'Release ' + rank,
            indexer: 'Mock indexer',
            quality: 'Mock quality',
            size: null,
            seeders: null,
            mappedMovieId: 7,
            approved: false,
            rejections: [reason, reason, otherReason, otherReason],
          })),
        },
      ],
    });
    actions.flush({ ...history, activeActionId: 'pending', dismissed: true });
    fixture.detectChanges();
    const search = expandSearch(fixture, dialog);
    const [automaticRow, diagnosticRow] = search.querySelectorAll<HTMLDetailsElement>('.attempt');
    expect(automaticRow.textContent).toContain('Automatic Whisparr');
    expect(automaticRow.textContent).toContain('Search completed · result count unavailable');
    expect(automaticRow.textContent).not.toContain(reason);
    expect(automaticRow.querySelector('time')?.dateTime).toBe(recordedAt);
    expect(diagnosticRow.textContent).toContain('Diagnostic search · 2 evaluated · 2 rejected');
    expect(diagnosticRow.textContent).toContain('Search completed');
    diagnosticRow.open = true;
    const candidates = diagnosticRow.querySelectorAll<HTMLDetailsElement>('.candidate');
    expect(candidates).toHaveLength(2);
    for (const candidate of candidates) {
      candidate.open = true;
      expect(candidate.textContent?.split(reason)).toHaveLength(2);
      expect(candidate.textContent?.split(otherReason)).toHaveLength(2);
    }
    expect(dialog.querySelector('app-hydra-search, a[href], .app-action-row')).toBeNull();
    expect(dialog.textContent).not.toMatch(
      /Run diagnostic search|Refresh status|Check outcome|Restore request/,
    );
    http.expectNone(() => true);
  });

  it('explains an unmapped candidate once whether or not its saved reasons include the note', () => {
    const { fixture, dialog, diagnostics, actions } = openInspection();
    const note = 'Scene identity not confirmed by Whisparr.';
    diagnostics.flush({
      ...details,
      attempts: [
        {
          ...automatic,
          mode: 'DIAGNOSTIC',
          candidateCount: 2,
          rejectedCount: 2,
          candidates: [1, 2].map((rank) => ({
            rank,
            title: 'Release ' + rank,
            mappedMovieId: null,
            approved: false,
            size: null,
            rejections: rank === 1 ? ['Quality mismatch', note] : ['Quality mismatch'],
          })),
        },
      ],
    });
    actions.flush(history);
    fixture.detectChanges();
    const candidates = expandSearch(fixture, dialog).querySelectorAll('.candidate');
    expect(candidates).toHaveLength(2);
    for (const candidate of candidates) {
      expect(candidate.textContent?.split(note)).toHaveLength(2);
      expect(candidate.textContent).toContain('Quality mismatch');
    }
  });

  it('distinguishes confirmed zero from failed, running and unknown attempts without deriving counts', () => {
    const { fixture, dialog, diagnostics, actions } = openInspection();
    diagnostics.flush({
      ...details,
      attempts: [
        { ...automatic, id: 'zero', mode: 'DIAGNOSTIC', candidateCount: 0, rejectedCount: 0 },
        { ...automatic, id: 'running', state: 'started' },
        { ...automatic, id: 'failed', state: 'failed' },
        { ...automatic, id: 'unknown', state: 'unexpected', candidates: [] },
      ],
    });
    actions.flush(history);
    fixture.detectChanges();
    const text = expandSearch(fixture, dialog).textContent;
    expect(text).toContain('Search completed · 0 results');
    expect(text).toContain('Running · result count unavailable');
    expect(text).toContain('Failed · result count unavailable');
    expect(text).toContain('Unknown · result count unavailable');
    expect(text).not.toContain('No recorded history');
    http.expectNone((request) => request.method !== 'GET');
  });

  it('shows loading and HTTP failure separately from an empty saved history', () => {
    const { fixture, dialog, diagnostics, actions, trigger } = openInspection();
    expect(dialog.textContent).toContain('Loading request details');
    expect(dialog.textContent).not.toContain('No recorded history');
    diagnostics.flush({}, { status: 503, statusText: 'Unavailable' });
    actions.flush(history);
    fixture.detectChanges();
    expect(dialog.textContent).toContain('Diagnostics could not be loaded');
    expect(dialog.textContent).not.toContain('No recorded history');
    Array.from(dialog.querySelectorAll('button'))
      .find((button) => button.textContent?.trim() === 'Close history')!
      .click();
    fixture.detectChanges();
    trigger.click();
    fixture.detectChanges();
    http.expectOne({ method: 'GET', url: '/api/requests/example/diagnostics' }).flush(details);
    http.expectOne({ method: 'GET', url: '/api/requests/example/history' }).flush(history);
    fixture.detectChanges();
    const reopened = document.querySelector<HTMLElement>('.app-review-dialog')!;
    expect(expandSearch(fixture, reopened).textContent).toContain('No recorded history');
    expect(reopened.textContent).not.toMatch(/0 results|could not be loaded/);
    http.expectNone((request) => request.method !== 'GET');
  });

  it('retains stale history through a failed older page and uses its cursor again on retry', () => {
    const { fixture, dialog, diagnostics, actions } = openInspection();
    const limits = 'Earlier native events may be unavailable.';
    const retryAt = '2026-10-30T10:30:00Z';
    diagnostics.flush({
      ...details,
      attempts: [automatic],
      hasMoreAttempts: true,
      nextAttemptCursor: 'saved-cursor',
      limitations: [limits],
      sync: {
        checkedAt: recordedAt,
        error: 'History backfill incomplete',
        incomplete: true,
        retryAt,
      },
    });
    actions.flush(history);
    fixture.detectChanges();
    const search = expandSearch(fixture, dialog);
    expect(search.textContent).toContain('Saved history may be stale');
    expect(search.querySelector(`time[datetime="${retryAt}"]`)).not.toBeNull();
    expect(dialog.textContent).toContain(limits);
    expect(dialog.textContent).toContain('Native history checked');
    const older = search.querySelector('button')!;
    expect(older.textContent).toContain('Older search attempts');
    const page = () =>
      http.expectOne({
        method: 'GET',
        url: '/api/requests/example/diagnostics?attemptBefore=saved-cursor',
      });
    older.click();
    page().flush({}, { status: 503, statusText: 'Unavailable' });
    fixture.detectChanges();
    expect(dialog.textContent).toContain('Your current history is retained');
    expect(search.textContent).toContain('Showing part of the recorded search history');
    expect(search.querySelectorAll('.attempt')).toHaveLength(1);
    older.click();
    page().flush({
      ...details,
      attempts: [
        {
          ...automatic,
          id: 'older',
          mode: 'DIAGNOSTIC',
          candidateCount: 201,
          rejectedCount: 0,
          currentIntegration: false,
          candidates: Array.from({ length: 200 }, (_, index) => ({
            rank: index + 1,
            title: 'Saved candidate ' + (index + 1),
            indexer: 'Mock indexer',
            quality: 'Mock quality',
            size: null,
            seeders: null,
            mappedMovieId: 7,
            approved: true,
            rejections: [],
          })),
        },
      ],
    });
    fixture.detectChanges();
    expect(search.querySelectorAll('.attempt')).toHaveLength(2);
    expect(search.textContent).toContain('Previous integration');
    expect(search.textContent).toContain('Showing 200 of 201 evaluated candidate decisions');
    expect(search.textContent).toContain('Saved history may be stale');
    expect(search.textContent).not.toContain('Older search attempts');
    expect(dialog.textContent).not.toContain('Older history could not be loaded');
    http.expectNone(() => true);
  });

  it('focuses the heading at the top and restores the clicked trigger on Escape', async () => {
    const { fixture, trigger, dialog, diagnostics, actions } = openInspection();
    const content = dialog.querySelector<HTMLElement>('.p-dialog-content')!;
    const heading = dialog.querySelector('h3')!;
    diagnostics.flush(details);
    actions.flush(history);
    fixture.detectChanges();
    await fixture.whenStable();
    await vi.waitFor(() => expect(document.activeElement).toBe(heading));
    expect(content.scrollTop).toBe(0);
    heading.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    fixture.detectChanges();
    await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
    http.expectNone(() => true);
  });
  it('does not fetch native details or start searches until explicitly opened', () => {
    const fixture = TestBed.createComponent(RequestDiagnosticsComponent);
    fixture.componentRef.setInput('sceneId', 'example');
    fixture.detectChanges();
    http.expectNone(() => true);
    (fixture.componentInstance as any).show();
    http.expectOne('/api/requests/example/diagnostics').flush(details);
    http.expectOne('/api/requests/example/history').flush(history);
    http.expectNone((r) => r.method !== 'GET');
    fixture.destroy();
  });
  it('records an explicit search with a UUID and reloads persisted outcomes', () => {
    const fixture = TestBed.createComponent(RequestDiagnosticsComponent);
    fixture.componentRef.setInput('sceneId', 'example');
    const component = fixture.componentInstance as any;
    component.show();
    http.expectOne('/api/requests/example/diagnostics').flush(details);
    http.expectOne('/api/requests/example/history').flush(history);
    component.runSearch();
    const request = http.expectOne('/api/requests/example/diagnostic-searches');
    expect(request.request.body.operationKey).toMatch(/^[a-f0-9-]{36}$/);
    request.flush({ id: 'attempt' });
    http.expectOne('/api/requests/example/diagnostics').flush(details);
    http.expectOne('/api/requests/example/history').flush(history);
    fixture.destroy();
  });
  it('retains history while loading an independent event cursor', () => {
    const fixture = TestBed.createComponent(RequestDiagnosticsComponent);
    fixture.componentRef.setInput('sceneId', 'example');
    const component = fixture.componentInstance as any;
    component.show();
    http.expectOne('/api/requests/example/history').flush(history);
    http.expectOne('/api/requests/example/diagnostics').flush({
      ...details,
      events: [{ id: 'new' }],
      nextEventCursor: 'cursor',
      hasMoreEvents: true,
    });
    component.more('events');
    const request = http.expectOne(
      (r) => r.url.endsWith('/diagnostics') && r.params.get('eventBefore') === 'cursor',
    );
    request.flush({ ...details, events: [{ id: 'old' }] });
    expect(component.data().events.map((r: any) => r.id)).toEqual(['new', 'old']);
    fixture.destroy();
  });
  it('combines structured action outcomes with events without duplicating the same final action', () => {
    const fixture = TestBed.createComponent(RequestDiagnosticsComponent);
    fixture.componentRef.setInput('sceneId', 'example');
    const component = fixture.componentInstance as any;
    const at = '2026-10-30T10:00:00.000Z';
    component.show();
    http.expectOne('/api/requests/example/history').flush({
      ...history,
      actions: [
        {
          id: 'a',
          kind: 'RE_REQUEST',
          state: 'SUCCEEDED',
          createdAt: at,
          updatedAt: at,
          result: { message: 'Existing download reused.' },
        },
      ],
    });
    http.expectOne('/api/requests/example/diagnostics').flush({
      ...details,
      events: [
        {
          id: 'e',
          source: 'PORTAL',
          label: 'RE REQUEST: succeeded',
          occurredAt: at,
          observedAt: at,
        },
      ],
    });
    fixture.detectChanges();
    expect(component.activity()).toHaveLength(1);
    expect(component.activity()[0].detail).toBe('Existing download reused.');
    expect(document.querySelectorAll('.p-dialog')).toHaveLength(1);
    expect(document.querySelector('.request-activity')?.textContent).toContain(
      'Existing download reused.',
    );
    expect(document.querySelector('.diagnostics-body .candidate')).toBeNull();
    fixture.destroy();
  });
  it('shows only five recent items by default and keeps technical/search details collapsed', () => {
    const fixture = TestBed.createComponent(RequestDiagnosticsComponent);
    fixture.componentRef.setInput('sceneId', 'example');
    const component = fixture.componentInstance as any;
    component.show();
    http.expectOne('/api/requests/example/history').flush(history);
    http.expectOne('/api/requests/example/diagnostics').flush({
      ...details,
      events: Array.from({ length: 9 }, (_, i) => ({
        id: String(i),
        source: 'native',
        label: 'Event ' + i,
        occurredAt: '2026-10-30T10:00:00.000Z',
      })),
    });
    fixture.detectChanges();
    expect(document.querySelectorAll('.request-activity li')).toHaveLength(5);
    expect(
      Array.from(document.querySelectorAll<HTMLDetailsElement>('.detail-section')).every(
        (e) => !e.open,
      ),
    ).toBe(true);
    component.allActivity.set(true);
    fixture.detectChanges();
    expect(document.querySelectorAll('.request-activity li')).toHaveLength(9);
    fixture.destroy();
  });
  it('retains actionable request recovery when diagnostics are unavailable and does not replay searches', () => {
    const fixture = TestBed.createComponent(RequestDiagnosticsComponent);
    fixture.componentRef.setInput('sceneId', 'example');
    const component = fixture.componentInstance as any;
    component.show();
    http
      .expectOne('/api/requests/example/history')
      .flush({ ...history, dismissed: true, activeActionId: 'pending' });
    http
      .expectOne('/api/requests/example/diagnostics')
      .flush({}, { status: 503, statusText: 'Unavailable' });
    fixture.detectChanges();
    expect(document.querySelector('[aria-label="Unconfirmed request action"]')).not.toBeNull();
    expect(document.querySelector('[aria-label="Removed request"]')).not.toBeNull();
    http.expectNone((r) => r.method === 'POST');
    component.recoverRequest('outcome');
    component.recoverRequest('outcome');
    const request = http.expectOne('/api/requests/example/outcome');
    expect(request.request.body.operationKey).toBeTruthy();
    request.flush({ outcome: 'NO_PENDING_ACTION' });
    http.expectOne('/api/requests/example/history').flush(history);
    http.expectOne('/api/requests/example/diagnostics').flush(details);
    expect(component.message()).toContain('No action is awaiting an outcome');
    fixture.destroy();
  });
  it('keeps diagnostic results visible if the independent action-history request fails', () => {
    const fixture = TestBed.createComponent(RequestDiagnosticsComponent);
    fixture.componentRef.setInput('sceneId', 'example');
    const component = fixture.componentInstance as any;
    component.show();
    http
      .expectOne('/api/requests/example/history')
      .flush({}, { status: 503, statusText: 'Unavailable' });
    http.expectOne('/api/requests/example/diagnostics').flush({
      ...details,
      summary: {
        code: 'ALL_REJECTED',
        label: 'All candidates rejected',
        detail: 'Size limit.',
        checkedAt: '2026-10-30',
      },
    });
    fixture.detectChanges();
    expect(document.querySelector('.request-summary')?.textContent).toContain(
      'All candidates rejected',
    );
    expect(component.historyError()).toBeTruthy();
    fixture.destroy();
  });
  it('keeps an edited Hydra query while changing checkboxes until regenerated', () => {
    const fixture = TestBed.createComponent(HydraSearchComponent);
    fixture.componentRef.setInput('sceneId', 'example');
    const component = fixture.componentInstance as any;
    component.show();
    http.expectOne('/api/settings/hydra-search').flush({
      browserUrl: 'https://media.test/hydra',
      studio: true,
      performers: true,
      title: false,
    });
    http
      .expectOne('/api/requests/example/hydra-terms')
      .flush({ studio: 'Studio', performers: ['Performer'], title: 'Scene' });
    expect(component.query).toBe('Studio Performer');
    component.query = 'Custom query';
    component.edited = true;
    component.choosePerformers(false);
    expect(component.query).toBe('Custom query');
    component.regenerate();
    expect(component.query).toBe('Studio');
    expect(new URL(component.link()).searchParams.get('category')).toBe('XXX');
    fixture.destroy();
  });
  it('saves only supported settings fields, preserving API whitelist validation', () => {
    const fixture = TestBed.createComponent(HydraSettingsComponent);
    fixture.detectChanges();
    http.expectOne('/api/settings/hydra-search').flush({
      id: 'default',
      browserUrl: 'https://hydra.test',
      studio: true,
      performers: true,
      title: false,
    });
    (fixture.componentInstance as any).save();
    const request = http.expectOne('/api/settings/hydra-search');
    expect(request.request.body).not.toHaveProperty('id');
    request.flush(request.request.body);
    fixture.destroy();
  });
});
