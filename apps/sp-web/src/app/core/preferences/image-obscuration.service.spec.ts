import { DOCUMENT } from '@angular/common';
import { TestBed } from '@angular/core/testing';
import { ImageObscurationService } from './image-obscuration.service';

describe('ImageObscurationService storage', () => {
  const originalStorage = Object.getOwnPropertyDescriptor(window, 'localStorage');
  const storageKey = 'sp-images';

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

  function createService(): ImageObscurationService {
    TestBed.configureTestingModule({});
    return TestBed.inject(ImageObscurationService);
  }

  afterEach(() => {
    restoreStorage();
    window.localStorage.removeItem(storageKey);
    TestBed.inject(DOCUMENT).documentElement.removeAttribute('data-images');
    TestBed.resetTestingModule();
  });

  it('defaults to clear images with no obscuration attribute', () => {
    const service = createService();

    expect(service.mode()).toBe('clear');
    expect(service.isObscured()).toBe(false);
    expect(document.documentElement.hasAttribute('data-images')).toBe(false);
  });

  it('restores the obscured preference', () => {
    window.localStorage.setItem(storageKey, 'obscured');

    const service = createService();

    expect(service.isObscured()).toBe(true);
    expect(document.documentElement.getAttribute('data-images')).toBe('obscured');
  });

  it('ignores a stored value that is not a known mode', () => {
    window.localStorage.setItem(storageKey, 'blurred');

    const service = createService();

    expect(service.mode()).toBe('clear');
    expect(document.documentElement.hasAttribute('data-images')).toBe(false);
  });

  it('starts safely and stays usable in memory and the DOM when the storage getter throws', () => {
    defineStorage(() => {
      throw new Error('SecurityError: storage is disabled');
    });

    const service = createService();
    expect(service.mode()).toBe('clear');

    expect(() => service.toggle()).not.toThrow();

    expect(service.isObscured()).toBe(true);
    expect(document.documentElement.getAttribute('data-images')).toBe('obscured');
  });

  it('keeps the in-memory mode and DOM when persisting fails', () => {
    defineStorage(() => ({
      getItem: () => null,
      setItem(): void {
        throw new Error('QuotaExceededError');
      },
    }));

    const service = createService();
    expect(() => service.setMode('obscured')).not.toThrow();

    expect(service.isObscured()).toBe(true);
    expect(document.documentElement.getAttribute('data-images')).toBe('obscured');
  });

  it('resumes persisting and restores the choice after storage recovers', () => {
    defineStorage(() => {
      throw new Error('SecurityError: storage is disabled');
    });

    const service = createService();
    service.setMode('obscured');
    expect(service.isObscured()).toBe(true);

    restoreStorage();
    service.setMode('obscured');

    expect(window.localStorage.getItem(storageKey)).toBe('obscured');

    TestBed.resetTestingModule();
    const reloaded = createService();

    expect(reloaded.isObscured()).toBe(true);
    expect(document.documentElement.getAttribute('data-images')).toBe('obscured');
  });
});
