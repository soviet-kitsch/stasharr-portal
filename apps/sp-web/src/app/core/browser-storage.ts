/**
 * Safe access to `window.localStorage` for display preferences.
 *
 * Storage is optional in the browser: server rendering has no `window`, some
 * contexts expose no storage at all, and accessing or using it can throw
 * (disabled cookies, private modes, quota errors, sandboxed frames). Display
 * preferences must never fail because of that, so every access is guarded and
 * callers fall back to their safe defaults.
 */
interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function getLocalStorage(): StorageLike | null {
  if (typeof window === 'undefined') {
    return null;
  }

  try {
    const storage = window.localStorage as StorageLike | null | undefined;
    if (
      !storage ||
      typeof storage.getItem !== 'function' ||
      typeof storage.setItem !== 'function'
    ) {
      return null;
    }
    return storage;
  } catch {
    return null;
  }
}

/**
 * Reads a stored string, or `null` when storage is unavailable, the read
 * throws, or nothing was stored.
 */
export function readStoredValue(key: string): string | null {
  const storage = getLocalStorage();
  if (!storage) {
    return null;
  }

  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

/**
 * Writes a string and reports whether it was persisted. A `false` result means
 * the caller should keep its in-memory state and carry on.
 */
export function writeStoredValue(key: string, value: string): boolean {
  const storage = getLocalStorage();
  if (!storage) {
    return false;
  }

  try {
    storage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}
