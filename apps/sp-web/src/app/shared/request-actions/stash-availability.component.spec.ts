import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { By } from '@angular/platform-browser';
import { Dialog } from 'primeng/dialog';
import { StashAvailabilityComponent } from './stash-availability.component';
const result = {
  state: 'AVAILABLE',
  summary: 'A matching file is listed.',
  checkedAt: '2026-10-30T10:00:00Z',
  libraryUrl: 'https://media.example/stash/scenes',
  limitation: 'Records only, not filesystem readability.',
  matches: [
    {
      id: '1',
      label: 'Stash scene 1',
      viewUrl: 'https://media.example/stash/scenes/1',
      evidence: 'CATALOG_ID',
    },
  ],
};
const url = '/api/acquisition/scenes/scene-1/stash-availability';
describe('Stash availability dialog', () => {
  let http: HttpTestingController;
  const extra: HTMLElement[] = [];
  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [StashAvailabilityComponent],
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => {
    http.verify();
    TestBed.resetTestingModule();
    extra.splice(0).forEach((element) => element.remove());
  });
  function setup() {
    const fixture = TestBed.createComponent(StashAvailabilityComponent);
    fixture.componentRef.setInput('sceneId', 'scene-1');
    fixture.detectChanges();
    return { fixture, component: fixture.componentInstance as any };
  }
  function trigger(label: string) {
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute('aria-label', label);
    document.body.appendChild(button);
    extra.push(button);
    return button;
  }
  function dialog(fixture: any) {
    return fixture.debugElement.query(By.directive(Dialog)).componentInstance as Dialog;
  }
  function open(component: any, fixture: any, target: HTMLElement) {
    component.show(target);
    http.expectOne(url).flush(result);
    fixture.detectChanges();
  }
  function insideDialog() {
    return document.querySelector<HTMLElement>('.app-review-dialog .app-action-row button');
  }
  it('does no background reads and issues only one fresh GET when explicitly opened', () => {
    const { component } = setup();
    http.expectNone(() => true);
    component.show();
    component.check();
    http.expectOne(url).flush(result);
    expect(component.result().state).toBe('AVAILABLE');
    component.check();
    http.expectOne(url).flush({ ...result, state: 'NOT_FOUND', matches: [] });
    expect(component.result().state).toBe('NOT_FOUND');
    http.expectNone((r) => r.method !== 'GET');
  });
  it('renders a direct scene link and distinguishes an unavailable response from absence', async () => {
    const { fixture, component } = setup();
    component.show();
    http.expectOne(url).flush(result);
    fixture.detectChanges();
    await fixture.whenStable();
    expect(document.querySelector<HTMLAnchorElement>('.app-review-dialog a')?.href).toBe(
      result.matches[0].viewUrl,
    );
    component.check();
    http.expectOne(url).flush({ ...result, state: 'UNAVAILABLE', matches: [] });
    fixture.detectChanges();
    expect(document.querySelector('.app-review-dialog')?.textContent).toContain(
      'Stash unavailable',
    );
  });
  it('labels an incomplete payload distinctly and never reports a false no-match', async () => {
    const { fixture, component } = setup();
    component.show();
    http.expectOne(url).flush({
      ...result,
      state: 'INCOMPLETE',
      matches: [],
      summary:
        'The Stash match lookup returned incomplete or malformed data. Availability is unknown; this does not mean the scene is missing.',
    });
    fixture.detectChanges();
    await fixture.whenStable();

    const text = document.querySelector('.app-review-dialog')?.textContent ?? '';
    expect(text).toContain('Stash check incomplete');
    expect(text).toContain('does not mean the scene is missing');
    expect(text).not.toContain('No match found');
    expect(text).not.toContain('Available in Stash');
  });
  it('cancels a previous scene lookup on scene changes', () => {
    const { fixture, component } = setup();
    component.show();
    const request = http.expectOne(url);
    fixture.componentRef.setInput('sceneId', 'scene-2');
    fixture.detectChanges();
    expect(request.cancelled).toBe(true);
    expect(component.open()).toBe(false);
    expect(component.result()).toBeNull();
  });
  it('shows a retryable error without retaining an old positive result', () => {
    const { component } = setup();
    component.show();
    http.expectOne(url).flush(result);
    component.check();
    http.expectOne(url).flush({}, { status: 503, statusText: 'Offline' });
    expect(component.result()).toBeNull();
    expect(component.error()).toContain('could not be checked');
  });
  for (const kind of ['direct', 'overflow'] as const) {
    for (const dismiss of ['close', 'escape'] as const) {
      it(`returns focus to the ${kind} trigger only after the ${dismiss} hide completes`, () => {
        const { fixture, component } = setup();
        const target = trigger(kind === 'overflow' ? 'More request actions' : 'Item History');
        open(component, fixture, target);
        const inside = insideDialog();
        expect(inside).not.toBeNull();
        inside!.focus();
        if (dismiss === 'escape') {
          dialog(fixture).visibleChange.emit(false);
        } else {
          component.close();
        }
        expect(component.open()).toBe(false);
        expect(document.activeElement).toBe(inside);
        dialog(fixture).onHide.emit({});
        expect(document.activeElement).toBe(target);
      });
    }
  }
  it('does not steal focus if the reader moved before the dialog finished hiding', () => {
    const { fixture, component } = setup();
    const target = trigger('More request actions');
    const elsewhere = trigger('Next control');
    open(component, fixture, target);
    component.close();
    elsewhere.focus();
    dialog(fixture).onHide.emit({});
    expect(document.activeElement).toBe(elsewhere);
  });
  it('keeps the latest trigger when a hide arrives after a reopen', () => {
    const { fixture, component } = setup();
    const first = trigger('More request actions');
    const second = trigger('Item History');
    open(component, fixture, first);
    component.close();
    component.show(second);
    http.expectOne(url).flush(result);
    fixture.detectChanges();
    dialog(fixture).onHide.emit({});
    expect(component.open()).toBe(true);
    expect(document.activeElement).not.toBe(first);
    component.close();
    dialog(fixture).onHide.emit({});
    expect(document.activeElement).toBe(second);
  });
  it('does not throw or move focus when the trigger was disconnected', () => {
    const { fixture, component } = setup();
    const target = trigger('More request actions');
    open(component, fixture, target);
    target.remove();
    component.close();
    expect(() => dialog(fixture).onHide.emit({})).not.toThrow();
    expect(document.activeElement).not.toBe(target);
  });
  it('drops a pending focus return when destroyed during the hide', () => {
    const { fixture, component } = setup();
    const target = trigger('More request actions');
    open(component, fixture, target);
    component.close();
    component.ngOnDestroy();
    expect(() => component.dialogHidden()).not.toThrow();
    expect(document.activeElement).not.toBe(target);
  });
});
