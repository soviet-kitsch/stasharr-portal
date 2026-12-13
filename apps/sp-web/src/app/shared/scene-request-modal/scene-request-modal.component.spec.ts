import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { ActivatedRoute, provideRouter } from '@angular/router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppNotificationsService } from '../../core/notifications/app-notifications.service';
import { SceneRequestModalComponent } from './scene-request-modal.component';

describe('scene request modal confirmation', () => {
  let http: HttpTestingController;
  let routeSnapshot: object;
  let notifications: {
    success: ReturnType<typeof vi.fn>;
    info: ReturnType<typeof vi.fn>;
    error: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    routeSnapshot = {};
    notifications = { success: vi.fn(), info: vi.fn(), error: vi.fn() };
    TestBed.configureTestingModule({
      imports: [SceneRequestModalComponent],
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: AppNotificationsService, useValue: notifications },
        {
          provide: ActivatedRoute,
          useValue: {
            get snapshot() {
              return routeSnapshot;
            },
          },
        },
      ],
    });
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    try {
      http.verify();
    } finally {
      TestBed.resetTestingModule();
    }
  });

  const details = {
    summary: null,
    events: [],
    attempts: [],
    limitations: [],
    hasMoreEvents: false,
    hasMoreAttempts: false,
    whisparrUrl: null,
    sync: null,
  };
  const history = { dismissed: false, activeActionId: null, actions: [] };

  function options(sceneId: string) {
    return {
      requiresSettings: false,
      scene: { stashId: sceneId, title: 'Example', studio: 'Studio' },
      defaults: {
        monitored: true,
        searchForMovie: true,
        rootFolderPath: '/data',
        qualityProfileId: 2,
        tags: [],
      },
      rootFolders: [{ id: 1, path: '/data', accessible: true }],
      qualityProfiles: [{ id: 2, name: 'HD' }],
      tags: [],
    };
  }

  function opened(sceneId = 'scene-1') {
    const fixture = TestBed.createComponent(SceneRequestModalComponent);
    fixture.componentRef.setInput('sceneId', sceneId);
    fixture.componentRef.setInput('sceneTitle', 'Example');
    fixture.componentRef.setInput('open', true);
    fixture.detectChanges();
    http.expectOne(`/api/requests/${sceneId}/options`).flush(options(sceneId));
    fixture.detectChanges();
    return fixture;
  }

  function submit(fixture: ReturnType<typeof opened>) {
    (fixture.componentInstance as unknown as { submitRequest: () => void }).submitRequest();
  }

  function trackedResponse(overrides: Record<string, unknown> = {}) {
    return {
      accepted: true,
      alreadyExists: false,
      stashId: 'scene-1',
      whisparrMovieId: 42,
      outcome: 'REQUEST_CREATED',
      message: 'A new Whisparr entry was created using the reviewed settings.',
      ...overrides,
    };
  }

  function confirmationButton(label: string): HTMLButtonElement {
    const button = Array.from(
      document.querySelectorAll<HTMLButtonElement>('.request-confirmation button'),
    ).find((item) => item.textContent?.trim() === label);
    if (!button) throw new Error('Missing confirmation button: ' + label);
    return button;
  }

  function closeDialog(fixture: ReturnType<typeof opened>) {
    fixture.componentRef.setInput('open', false);
    fixture.detectChanges();
  }

  it('offers View request only for a verified new tracked identity and sends nothing before the click', () => {
    const fixture = opened();
    const submitted = vi.spyOn(fixture.componentInstance.submitted, 'emit');
    const closed = vi.spyOn(fixture.componentInstance.closed, 'emit');
    submit(fixture);
    const posted = http.expectOne('/api/requests/scene-1');
    expect(posted.request.method).toBe('POST');
    posted.flush(trackedResponse());
    closeDialog(fixture);

    const confirmation = document.querySelector('.request-confirmation');
    expect(confirmation?.textContent).toContain(
      'A new Whisparr entry was created using the reviewed settings.',
    );
    expect(confirmation?.textContent).toContain('Track progress on Acquisition.');
    expect(confirmation?.textContent).toContain('View request');
    expect(notifications.success).not.toHaveBeenCalled();
    expect(notifications.info).not.toHaveBeenCalled();
    expect(submitted).toHaveBeenCalledWith('scene-1');
    expect(closed).toHaveBeenCalledTimes(1);
    http.expectNone(() => true);
  });

  it('opens the existing read-only diagnostics for the submitted identity on an explicit click only', () => {
    const fixture = opened();
    submit(fixture);
    http.expectOne('/api/requests/scene-1').flush(trackedResponse());
    closeDialog(fixture);
    http.expectNone(() => true);

    confirmationButton('View request').click();
    fixture.detectChanges();

    const diagnostics = http.expectOne({
      method: 'GET',
      url: '/api/requests/scene-1/diagnostics',
    });
    const actions = http.expectOne({ method: 'GET', url: '/api/requests/scene-1/history' });
    diagnostics.flush(details);
    actions.flush(history);
    fixture.detectChanges();

    const dialog = document.querySelector<HTMLElement>('.app-review-dialog');
    expect(dialog?.textContent).toContain('Read-only inspection');
    expect(dialog?.textContent).toContain('Example');
    http.expectNone((request) => request.method !== 'GET');
  });

  it('returns focus to the View request control when the read-only view closes by keyboard', async () => {
    const fixture = opened();
    submit(fixture);
    http.expectOne('/api/requests/scene-1').flush(trackedResponse());
    closeDialog(fixture);

    const view = confirmationButton('View request');
    view.focus();
    view.click();
    fixture.detectChanges();
    const diagnostics = http.expectOne({ method: 'GET', url: '/api/requests/scene-1/diagnostics' });
    const actions = http.expectOne({ method: 'GET', url: '/api/requests/scene-1/history' });
    diagnostics.flush(details);
    actions.flush(history);
    fixture.detectChanges();
    await fixture.whenStable();

    const heading = document.querySelector<HTMLElement>('.app-review-dialog h3')!;
    await vi.waitFor(() => expect(document.activeElement).toBe(heading));
    heading.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    fixture.detectChanges();
    await vi.waitFor(() => expect(document.activeElement).toBe(view));
    http.expectNone(() => true);
  });

  it.each(['scene-other', ''])(
    'keeps an informational fallback without View request when the response identity is %s',
    (stashId) => {
      const fixture = opened();
      submit(fixture);
      http.expectOne('/api/requests/scene-1').flush(trackedResponse({ stashId }));

      expect(document.querySelector('.request-confirmation')).toBeNull();
      expect(notifications.success).toHaveBeenCalledWith(
        'A new Whisparr entry was created using the reviewed settings.',
        'Track progress on Acquisition.',
      );
      http.expectNone(() => true);
    },
  );

  it('offers the read-only history for a tracked existing entry without implying creation', () => {
    const fixture = opened();
    submit(fixture);
    http.expectOne('/api/requests/scene-1').flush(
      trackedResponse({
        alreadyExists: true,
        outcome: 'ALREADY_QUEUED',
        message: 'Existing active acquisition reused.',
      }),
    );
    fixture.detectChanges();

    const confirmation = document.querySelector('.request-confirmation');
    expect(confirmation?.textContent).toContain('Existing active acquisition reused.');
    expect(confirmation?.textContent).toContain('Track progress on Acquisition.');
    expect(confirmation?.textContent).toContain('View request');
    expect(confirmation?.textContent).not.toMatch(/created/i);
    expect(notifications.success).not.toHaveBeenCalled();
    expect(notifications.info).not.toHaveBeenCalled();
    http.expectNone(() => true);
  });

  it.each(['ALREADY_AVAILABLE', 'ENTRY_REUSED', 'ALREADY_SEARCHING', 'SEARCH_STARTED'])(
    'offers the read-only history for the API-tracked existing outcome %s',
    (outcome) => {
      const fixture = opened();
      submit(fixture);
      http.expectOne('/api/requests/scene-1').flush(
        trackedResponse({
          alreadyExists: true,
          outcome,
          message: `Existing outcome ${outcome}.`,
        }),
      );
      fixture.detectChanges();

      const confirmation = document.querySelector('.request-confirmation');
      expect(confirmation?.textContent).toContain(`Existing outcome ${outcome}.`);
      expect(confirmation?.textContent).toContain('View request');
      expect(notifications.success).not.toHaveBeenCalled();
      expect(notifications.info).not.toHaveBeenCalled();
      http.expectNone(() => true);
    },
  );

  it('keeps the established re-request feedback for an existing tracked outcome', () => {
    const fixture = TestBed.createComponent(SceneRequestModalComponent);
    fixture.componentRef.setInput('sceneId', 'scene-1');
    fixture.componentRef.setInput('rerequest', true);
    fixture.componentRef.setInput('open', true);
    fixture.detectChanges();
    http.expectOne('/api/requests/scene-1/options?scope=resume').flush(options('scene-1'));
    fixture.detectChanges();
    submit(fixture);
    http.expectOne('/api/requests/scene-1/rerequest').flush(
      trackedResponse({
        alreadyExists: true,
        outcome: 'ALREADY_QUEUED',
        message: 'Existing active acquisition reused.',
      }),
    );
    fixture.detectChanges();

    expect(document.querySelector('.request-confirmation')).toBeNull();
    expect(notifications.success).toHaveBeenCalledWith(
      'Existing active acquisition reused.',
      'Track progress on Acquisition.',
    );
    http.expectNone(() => true);
  });

  it('offers the read-only history for a tracked review outcome without a toast', () => {
    const fixture = opened();
    submit(fixture);
    http.expectOne('/api/requests/scene-1').flush(
      trackedResponse({
        alreadyExists: true,
        outcome: 'NEEDS_IDENTIFICATION',
        message: 'Whisparr already has the file.',
      }),
    );
    fixture.detectChanges();

    const confirmation = document.querySelector('.request-confirmation');
    expect(confirmation?.textContent).toContain('Whisparr already has the file.');
    expect(confirmation?.textContent).toContain(
      'Review the existing file or queue entry on Acquisition.',
    );
    expect(confirmation?.textContent).toContain('View request');
    expect(notifications.info).not.toHaveBeenCalled();
    expect(notifications.success).not.toHaveBeenCalled();
    http.expectNone(() => true);
  });

  it('keeps an untracked review outcome informational without a View request', () => {
    const fixture = opened();
    submit(fixture);
    http.expectOne('/api/requests/scene-1').flush(
      trackedResponse({
        alreadyExists: true,
        outcome: 'NEEDS_IDENTIFICATION',
        stashId: '',
        message: 'Whisparr already has the file.',
      }),
    );

    expect(document.querySelector('.request-confirmation')).toBeNull();
    expect(notifications.info).toHaveBeenCalledWith(
      'Whisparr already has the file.',
      'Review the existing file or queue entry on Acquisition.',
    );
    expect(notifications.success).not.toHaveBeenCalled();
    http.expectNone(() => true);
  });

  it('shows an error and no confirmation when submission fails', () => {
    const fixture = opened();
    submit(fixture);
    http
      .expectOne('/api/requests/scene-1')
      .flush({ message: 'Submission rejected.' }, { status: 500, statusText: 'Server Error' });
    fixture.detectChanges();

    expect(document.querySelector('.request-confirmation')).toBeNull();
    expect(fixture.nativeElement.textContent).toContain('Submission rejected.');
    expect(notifications.success).not.toHaveBeenCalled();
    http.expectNone(() => true);
  });

  it('sends only one submission when submit is triggered twice', () => {
    const fixture = opened();
    submit(fixture);
    submit(fixture);

    const posted = http.match('/api/requests/scene-1');
    expect(posted).toHaveLength(1);
    posted[0].flush(trackedResponse());
    http.expectNone(() => true);
  });

  it('does not attach a late accepted response or close a changed request context', () => {
    const fixture = opened();
    const submitted = vi.spyOn(fixture.componentInstance.submitted, 'emit');
    const closed = vi.spyOn(fixture.componentInstance.closed, 'emit');
    submit(fixture);
    const posted = http.expectOne('/api/requests/scene-1');

    fixture.componentRef.setInput('sceneId', 'scene-2');
    fixture.detectChanges();
    http.expectOne('/api/requests/scene-2/options').flush(options('scene-2'));

    posted.flush(trackedResponse());
    fixture.detectChanges();

    expect(document.querySelector('.request-confirmation')).toBeNull();
    expect(notifications.success).toHaveBeenCalledWith(
      'A new Whisparr entry was created using the reviewed settings.',
      'Track progress on Acquisition.',
    );
    expect(submitted).not.toHaveBeenCalled();
    expect(closed).not.toHaveBeenCalled();
    http.expectNone(() => true);
  });

  it('clears stale feedback when the request context changes', () => {
    const fixture = opened();
    submit(fixture);
    http.expectOne('/api/requests/scene-1').flush(trackedResponse());
    closeDialog(fixture);
    expect(document.querySelector('.request-confirmation')).not.toBeNull();

    fixture.componentRef.setInput('sceneId', 'scene-2');
    fixture.detectChanges();
    expect(document.querySelector('.request-confirmation')).toBeNull();
    http.expectNone(() => true);
  });

  it('can be dismissed without trapping focus', () => {
    const fixture = opened();
    submit(fixture);
    http.expectOne('/api/requests/scene-1').flush(trackedResponse());
    closeDialog(fixture);

    const dismiss = confirmationButton('Dismiss');
    dismiss.focus();
    dismiss.click();
    fixture.detectChanges();
    expect(document.querySelector('.request-confirmation')).toBeNull();
    expect(document.activeElement).toBe(document.body);
    http.expectNone(() => true);
  });

  function remount(sceneId = 'scene-1') {
    const fixture = TestBed.createComponent(SceneRequestModalComponent);
    fixture.componentRef.setInput('sceneId', sceneId);
    fixture.componentRef.setInput('sceneTitle', 'Example');
    fixture.componentRef.setInput('open', false);
    fixture.detectChanges();
    return fixture;
  }

  it('handles a created confirmation through a same-view remount exactly once', () => {
    const first = opened();
    submit(first);
    http.expectOne('/api/requests/scene-1').flush(trackedResponse());
    closeDialog(first);
    expect(document.querySelector('.request-confirmation')).not.toBeNull();

    first.destroy();

    const second = remount();
    const confirmation = document.querySelector('.request-confirmation');
    expect(confirmation?.textContent).toContain(
      'A new Whisparr entry was created using the reviewed settings.',
    );
    expect(confirmation?.textContent).toContain('View request');
    http.expectNone(() => true);

    (
      second.componentInstance as unknown as { dismissConfirmation: () => void }
    ).dismissConfirmation();
    second.detectChanges();
    second.destroy();

    remount().destroy();
    expect(document.querySelector('.request-confirmation')).toBeNull();
    http.expectNone(() => true);
  });

  it('does not hand a confirmation across a route change', () => {
    const first = opened();
    submit(first);
    http.expectOne('/api/requests/scene-1').flush(trackedResponse());
    closeDialog(first);
    first.destroy();

    routeSnapshot = {};
    remount().destroy();
    expect(document.querySelector('.request-confirmation')).toBeNull();
    http.expectNone(() => true);
  });

  it('lets only the regular request host consume the remount handoff', () => {
    const first = opened();
    submit(first);
    http.expectOne('/api/requests/scene-1').flush(trackedResponse());
    closeDialog(first);
    first.destroy();

    const rerequest = TestBed.createComponent(SceneRequestModalComponent);
    rerequest.componentRef.setInput('sceneId', 'scene-1');
    rerequest.componentRef.setInput('rerequest', true);
    rerequest.componentRef.setInput('open', false);
    rerequest.detectChanges();
    expect(document.querySelector('.request-confirmation')).toBeNull();
    rerequest.destroy();

    const regular = remount();
    expect(document.querySelector('.request-confirmation')).not.toBeNull();
    regular.destroy();
    http.expectNone(() => true);
  });

  it('keeps the handoff for the exact scene and discards it on a fresh request', () => {
    const first = opened();
    submit(first);
    http.expectOne('/api/requests/scene-1').flush(trackedResponse());
    closeDialog(first);
    first.destroy();

    remount('scene-2').destroy();
    expect(document.querySelector('.request-confirmation')).toBeNull();

    const fresh = TestBed.createComponent(SceneRequestModalComponent);
    fresh.componentRef.setInput('sceneId', 'scene-2');
    fresh.componentRef.setInput('open', true);
    fresh.detectChanges();
    http.expectOne('/api/requests/scene-2/options').flush(options('scene-2'));
    fresh.detectChanges();
    fresh.destroy();

    remount().destroy();
    expect(document.querySelector('.request-confirmation')).toBeNull();
    http.expectNone(() => true);
  });

  it('preserves the underlying page scroll when the read-only view opens and closes', async () => {
    const fixture = opened();
    submit(fixture);
    http.expectOne('/api/requests/scene-1').flush(trackedResponse());
    closeDialog(fixture);

    const scroller = document.scrollingElement ?? document.documentElement;
    let scrollTop = 48;
    const scrollTo = vi.fn((_x: number, y: number) => {
      scrollTop = y;
    });
    const originalScrollTo = window.scrollTo;
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
    });
    Object.defineProperty(window, 'scrollTo', { configurable: true, value: scrollTo });

    try {
      const view = confirmationButton('View request');
      view.focus();
      view.click();
      fixture.detectChanges();
      const diagnostics = http.expectOne({
        method: 'GET',
        url: '/api/requests/scene-1/diagnostics',
      });
      const actions = http.expectOne({ method: 'GET', url: '/api/requests/scene-1/history' });
      diagnostics.flush(details);
      actions.flush(history);
      fixture.detectChanges();
      await fixture.whenStable();
      expect(scrollTo).not.toHaveBeenCalled();

      scrollTop = 0;
      const heading = document.querySelector<HTMLElement>('.app-review-dialog h3')!;
      heading.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      fixture.detectChanges();
      await vi.waitFor(() => expect(scrollTop).toBe(48));
      expect(scrollTo).toHaveBeenCalledWith(0, 48);
      http.expectNone(() => true);
    } finally {
      Object.defineProperty(window, 'scrollTo', { configurable: true, value: originalScrollTo });
      delete (scroller as unknown as { scrollTop?: number }).scrollTop;
    }
  });
});
