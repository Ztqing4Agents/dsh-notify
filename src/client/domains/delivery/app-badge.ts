/**
 * Badge delivery: mirrors the pending count onto the OS app badge through the
 * Badging API (`navigator.setAppBadge` / `navigator.clearAppBadge`).
 *
 * Every call is wrapped in try/catch and every returned promise gets a `.catch`, so a
 * missing API, a permission refusal or a rejected promise never affects core delivery.
 * The navigator is resolved on each call so a test spy installed on `navigator` works.
 */
import type { NavigatorLike } from '../../shared/types.ts';

/** Injectable dependencies of the badge. */
export interface AppBadgeOptions {
  /** Resolve the navigator-like object; defaults to the ambient navigator. */
  getNavigator?: (() => NavigatorLike | undefined) | undefined;
  /** Observer for diagnostics (attempts / failures). */
  onDiagnostic?: ((message: string) => void) | undefined;
}

/** Badge handle. */
export interface AppBadge {
  /** Set the badge to a non-negative integer; 0 clears it. Returns whether the call was issued. */
  set(count: number): boolean;
  /** Clear the badge. Returns whether the call was issued. */
  clear(): boolean;
  /** Last count requested (diagnostics only). */
  readonly lastCount: number;
}

/** Resolve the ambient navigator object, or undefined. */
function ambientNavigator(): NavigatorLike | undefined {
  try {
    const nav = (globalThis as unknown as { navigator?: NavigatorLike }).navigator;
    return nav === undefined ? undefined : nav;
  } catch {
    return undefined;
  }
}

/**
 * Create the app badge.
 *
 * @param options - injectable navigator resolver.
 * @returns the badge.
 */
export function createAppBadge(options: AppBadgeOptions = {}): AppBadge {
  const navOf = options.getNavigator ?? ambientNavigator;
  let lastCount = 0;

  const quiet = (result: Promise<void> | void): void => {
    try {
      if (result !== undefined && result !== null && typeof result.then === 'function') {
        void Promise.resolve(result).catch(() => undefined);
      }
    } catch {
      // A hostile thenable must not escape either.
    }
  };

  const clear = (): boolean => {
    lastCount = 0;
    const nav = navOf();
    if (nav === undefined) return false;
    try {
      const clearFn = nav.clearAppBadge;
      if (typeof clearFn !== 'function') return false;
      quiet(clearFn.call(nav));
      return true;
    } catch {
      options.onDiagnostic?.('badge-clear-failed');
      return false;
    }
  };

  return {
    get lastCount(): number {
      return lastCount;
    },
    set(count: number): boolean {
      const safe = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
      if (safe === 0) return clear();
      lastCount = safe;
      const nav = navOf();
      if (nav === undefined) return false;
      try {
        const setFn = nav.setAppBadge;
        if (typeof setFn !== 'function') return false;
        quiet(setFn.call(nav, safe));
        return true;
      } catch {
        options.onDiagnostic?.('badge-set-failed');
        return false;
      }
    },
    clear,
  };
}
