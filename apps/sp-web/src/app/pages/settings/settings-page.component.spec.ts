import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { afterEach, describe, expect, it } from 'vitest';
import { SettingsPageComponent } from './settings-page.component';

describe('SettingsPageComponent', () => {
  afterEach(() => {
    TestBed.resetTestingModule();
  });

  it('renders explicit navigation for each settings subsection in one main landmark', async () => {
    await TestBed.configureTestingModule({
      imports: [SettingsPageComponent],
      providers: [provideRouter([{ path: 'settings', children: [] }])],
    }).compileComponents();

    const fixture = TestBed.createComponent(SettingsPageComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const navLinks = Array.from(
      fixture.nativeElement.querySelectorAll('.settings-nav-link') as NodeListOf<HTMLAnchorElement>,
    );

    expect(navLinks.map((link) => link.textContent?.trim())).toEqual([
      'Overview',
      'Integrations',
      'Acquisition',
      'Indexing',
      'Account',
      'About',
    ]);
    expect(navLinks[0]?.getAttribute('href')).toContain('/settings');
    expect(navLinks[1]?.getAttribute('href')).toContain('/settings/integrations');
    expect(navLinks[2]?.getAttribute('href')).toContain('/settings/acquisition');
    expect(navLinks[3]?.getAttribute('href')).toContain('/settings/indexing');
    expect(navLinks[4]?.getAttribute('href')).toContain('/settings/account');
    expect(navLinks[5]?.getAttribute('href')).toContain('/settings/about');

    const mainLandmarks = fixture.nativeElement.querySelectorAll('main');
    expect(mainLandmarks.length).toBe(1);
    expect((mainLandmarks[0] as HTMLElement).classList.contains('settings-shell')).toBe(true);

    const router = TestBed.inject(Router);
    await router.navigateByUrl('/settings');
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const currentLinks = navLinks.filter((link) => link.getAttribute('aria-current') === 'page');
    expect(currentLinks.map((link) => link.textContent?.trim())).toEqual(['Overview']);
    expect(navLinks[1]?.getAttribute('aria-current')).toBeNull();
  });
});
