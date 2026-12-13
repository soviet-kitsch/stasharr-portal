import { DOCUMENT } from '@angular/common';
import { TestBed } from '@angular/core/testing';
import { ThemeService } from './theme.service';

describe('ThemeService storage', () => {
  const originalStorage = Object.getOwnPropertyDescriptor(window, 'localStorage');
  const storageKey = 'sp-theme';

  function restoreStorage(): void {
    if (originalStorage) {
      Object.defineProperty(window, 'localStorage', originalStorage);
    } else {
      delete (window as unknown as { localStorage?: Storage }).localStorage;
    }
  }

  function defineStorage(get: () => unknown): void {
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      enumerable: true,
      get,
    });
  }

  function createService(): ThemeService {
    TestBed.configureTestingModule({});
    return TestBed.inject(ThemeService);
  }

  afterEach(() => {
    restoreStorage();
    window.localStorage.removeItem(storageKey);
    const root = TestBed.inject(DOCUMENT).documentElement;
    root.removeAttribute('data-theme');
    root.style.colorScheme = '';
    TestBed.resetTestingModule();
  });

  it('defaults to light and applies it when nothing is stored', () => {
    const service = createService();

    expect(service.theme()).toBe('light');
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    expect(document.documentElement.style.colorScheme).toBe('light');
  });

  it('restores a stored theme', () => {
    window.localStorage.setItem(storageKey, 'dark');

    const service = createService();

    expect(service.theme()).toBe('dark');
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
  });

  it('ignores a stored value that is not a known theme', () => {
    window.localStorage.setItem(storageKey, 'sepia');

    const service = createService();

    expect(service.theme()).toBe('light');
    expect(window.localStorage.getItem(storageKey)).toBe('sepia');
  });

  it('starts safely and stays usable in memory and the DOM when the storage getter throws', () => {
    defineStorage(() => {
      throw new Error('SecurityError: storage is disabled');
    });

    const service = createService();
    expect(service.theme()).toBe('light');

    expect(() => service.toggleTheme()).not.toThrow();

    expect(service.theme()).toBe('dark');
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
  });

  it('keeps the in-memory theme and DOM when persisting fails', () => {
    defineStorage(() => ({
      getItem: () => null,
      setItem(): void {
        throw new Error('QuotaExceededError');
      },
    }));

    const service = createService();
    expect(() => service.setTheme('dark')).not.toThrow();

    expect(service.theme()).toBe('dark');
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
  });

  it('resumes persisting and restores the choice after storage recovers', () => {
    defineStorage(() => {
      throw new Error('SecurityError: storage is disabled');
    });

    const service = createService();
    service.setTheme('dark');
    expect(service.theme()).toBe('dark');

    restoreStorage();
    service.setTheme('dark');

    expect(window.localStorage.getItem(storageKey)).toBe('dark');

    TestBed.resetTestingModule();
    const reloaded = createService();

    expect(reloaded.theme()).toBe('dark');
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
  });
});
