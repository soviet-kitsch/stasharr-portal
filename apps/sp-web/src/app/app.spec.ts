import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { ConfirmationService, MessageService } from 'primeng/api';
import { App } from './app';

describe('App', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [App],
      providers: [provideRouter([]), MessageService, ConfirmationService],
    }).compileComponents();
  });

  it('should create the app', () => {
    const fixture = TestBed.createComponent(App);
    const app = fixture.componentInstance;
    expect(app).toBeTruthy();
  });

  it('does not force navigation on app startup', () => {
    const router = TestBed.inject(Router);
    const navigateSpy = vi.spyOn(router, 'navigateByUrl');

    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();

    expect(navigateSpy).not.toHaveBeenCalled();
  });

  it('groups the global display controls under one accessible name outside the routed content', () => {
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();

    const globalControls = fixture.nativeElement.querySelector(
      '.global-controls',
    ) as HTMLElement | null;

    expect(globalControls?.getAttribute('role')).toBe('group');
    expect(globalControls?.getAttribute('aria-label')).toBe('Display controls');
    expect(
      globalControls?.querySelectorAll(
        'app-theme-toggle, app-fullscreen-toggle, app-image-obscuration-toggle',
      ),
    ).toHaveLength(3);
    expect(globalControls?.closest('main')).toBeNull();
  });
});
