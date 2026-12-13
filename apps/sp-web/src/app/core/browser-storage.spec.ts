import { readStoredValue, writeStoredValue } from './browser-storage';

describe('browser storage guards', () => {
  const originalStorage = Object.getOwnPropertyDescriptor(window, 'localStorage');
  const testKey = 'sp-test-preference';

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

  afterEach(() => {
    vi.unstubAllGlobals();
    restoreStorage();
    window.localStorage.removeItem(testKey);
  });

  it('reads and writes values through working storage', () => {
    expect(writeStoredValue(testKey, 'dark')).toBe(true);
    expect(window.localStorage.getItem(testKey)).toBe('dark');
    expect(readStoredValue(testKey)).toBe('dark');
  });

  it('returns null when no value is stored', () => {
    expect(readStoredValue(testKey)).toBeNull();
  });

  it('returns a safe result when there is no window at all', () => {
    vi.stubGlobal('window', undefined);

    expect(readStoredValue(testKey)).toBeNull();
    expect(writeStoredValue(testKey, 'dark')).toBe(false);
  });

  it('returns a safe result when storage is missing', () => {
    defineStorage(() => undefined);

    expect(readStoredValue(testKey)).toBeNull();
    expect(writeStoredValue(testKey, 'dark')).toBe(false);
  });

  it('returns a safe result when the storage getter throws', () => {
    defineStorage(() => {
      throw new Error('SecurityError: storage is disabled');
    });

    expect(readStoredValue(testKey)).toBeNull();
    expect(writeStoredValue(testKey, 'dark')).toBe(false);
  });

  it('returns null when a read throws', () => {
    defineStorage(() => ({
      getItem(): string | null {
        throw new Error('read failed');
      },
      setItem(): void {},
    }));

    expect(readStoredValue(testKey)).toBeNull();
  });

  it('reports a failed write when setItem throws and keeps storage usable for reads', () => {
    defineStorage(() => ({
      getItem: () => 'light',
      setItem(): void {
        throw new Error('QuotaExceededError');
      },
    }));

    expect(writeStoredValue(testKey, 'dark')).toBe(false);
    expect(readStoredValue(testKey)).toBe('light');
  });

  it('recovers once storage is available again', () => {
    defineStorage(() => {
      throw new Error('SecurityError: storage is disabled');
    });

    expect(writeStoredValue(testKey, 'dark')).toBe(false);

    restoreStorage();

    expect(writeStoredValue(testKey, 'dark')).toBe(true);
    expect(readStoredValue(testKey)).toBe('dark');
  });
});
