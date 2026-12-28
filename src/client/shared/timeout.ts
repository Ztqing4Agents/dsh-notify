/**
 * One-shot request timeout guard.
 *
 * A Long-Poll request is bounded by a per-request timer (35 s by default): when it
 * fires, the linked AbortController aborts the fetch, which frees a half-open TCP
 * connection after laptop sleep. The timer is cleared as soon as the request settles.
 * There is no interval and no background timer left behind.
 */
import type { TimerApi } from './types.ts';

/** The default real timer set. */
export const REAL_TIMERS: TimerApi = {
  setTimeout(fn: () => void, ms: number): unknown {
    return globalThis.setTimeout(fn, ms);
  },
  clearTimeout(handle: unknown): void {
    globalThis.clearTimeout(handle as number);
  },
};

/** A request guard: its signal plus the reason it fired and a dispose method. */
export interface RequestGuard {
  readonly signal: AbortSignal;
  readonly didTimeout: () => boolean;
  readonly wasAborted: () => boolean;
  dispose(): void;
}

/**
 * Build an AbortSignal that follows an optional external signal and aborts on timeout.
 *
 * @param timeoutMs - budget in milliseconds; 0 or negative disables the timer.
 * @param external - optional external signal (dispose / stop).
 * @param timers - timer implementation (injectable for deterministic tests).
 * @returns the guard; always call `dispose()` once the request settled.
 */
export function guardRequest(timeoutMs: number, external: AbortSignal | undefined, timers: TimerApi = REAL_TIMERS): RequestGuard {
  const controller = new AbortController();
  let timedOut = false;
  let aborted = false;
  const onExternal = (): void => {
    aborted = true;
    controller.abort();
  };
  if (external !== undefined) {
    if (external.aborted) {
      onExternal();
    } else {
      external.addEventListener('abort', onExternal, { once: true });
    }
  }
  let handle: unknown = null;
  if (timeoutMs > 0 && controller.signal.aborted === false) {
    handle = timers.setTimeout(() => {
      handle = null;
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  }
  let disposed = false;
  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    wasAborted: () => aborted,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      if (handle !== null) {
        timers.clearTimeout(handle);
        handle = null;
      }
      if (external !== undefined) external.removeEventListener('abort', onExternal);
    },
  };
}

/**
 * A single abortable sleep (used for reconnect backoff). The timer is cleared when the
 * signal aborts, so a stopped loop leaves nothing pending.
 *
 * @param ms - delay in milliseconds.
 * @param signal - cancellation signal.
 * @param timers - timer implementation.
 * @returns resolves when the delay elapsed or the signal aborted.
 */
export function sleep(ms: number, signal: AbortSignal | undefined, timers: TimerApi = REAL_TIMERS): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted === true) {
      resolve();
      return;
    }
    let handle: unknown = null;
    const finish = (): void => {
      if (handle !== null) {
        timers.clearTimeout(handle);
        handle = null;
      }
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    handle = timers.setTimeout(finish, ms);
    signal?.addEventListener('abort', finish, { once: true });
  });
}
