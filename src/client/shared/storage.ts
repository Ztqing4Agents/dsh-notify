/**
 * Web Storage helpers: every access is wrapped in try/catch and degrades to a
 * neutral value (null / false) instead of throwing. A sandboxed frame, a quota
 * error or a disabled storage must never disturb core notification delivery.
 */
import type { StorageLike } from './types.ts';

/** Resolve the ambient localStorage, or null when it is unavailable or throws. */
export function resolveLocalStorage(): StorageLike | null {
  try {
    const candidate = (globalThis as unknown as { localStorage?: StorageLike }).localStorage;
    if (candidate === undefined || candidate === null) return null;
    return candidate;
  } catch {
    return null;
  }
}

/** Resolve the ambient sessionStorage, or null when it is unavailable or throws. */
export function resolveSessionStorage(): StorageLike | null {
  try {
    const candidate = (globalThis as unknown as { sessionStorage?: StorageLike }).sessionStorage;
    if (candidate === undefined || candidate === null) return null;
    return candidate;
  } catch {
    return null;
  }
}

/**
 * Read one key; any storage failure reads as absent.
 *
 * @param storage - storage object, or null when unavailable.
 * @param key - storage key.
 * @returns the stored string, or null.
 */
export function safeGetItem(storage: StorageLike | null | undefined, key: string): string | null {
  if (storage === null || storage === undefined) return null;
  try {
    const value = storage.getItem(key);
    return typeof value === 'string' ? value : null;
  } catch {
    return null;
  }
}

/**
 * Write one key; any storage failure reports false without throwing.
 *
 * @param storage - storage object, or null when unavailable.
 * @param key - storage key.
 * @param value - string value.
 * @returns true when the write succeeded.
 */
export function safeSetItem(storage: StorageLike | null | undefined, key: string, value: string): boolean {
  if (storage === null || storage === undefined) return false;
  try {
    storage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Remove one key; any storage failure reports false without throwing.
 *
 * @param storage - storage object, or null when unavailable.
 * @param key - storage key.
 * @returns true when the removal succeeded.
 */
export function safeRemoveItem(storage: StorageLike | null | undefined, key: string): boolean {
  if (storage === null || storage === undefined) return false;
  try {
    storage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}
