/**
 * Leader-only Long-Poll loop over `GET /api/dsh-notify/events`.
 *
 * Cold-start rule (blueprint 3.2): the loop first reads `GET /health` and adopts its
 * `bootId` + `seq` as the cursor baseline. Only events with `seq` beyond that baseline
 * are ever delivered, so history buffered on the Host is never replayed as banners;
 * the baseline's `pendingCount` only syncs the badge.
 *
 * Each `events` request carries the cursor (`after`) and the boot identity (`boot`).
 * - same boot, `seq` advanced: events with `seq > cursor` are emitted in ascending order;
 * - `bootId` changed (Host restarted): the loop resets to the new baseline and emits nothing;
 * - empty `events` (request timed out server-side): continue with the next request;
 * - network failure / timeout abort: retry after the backoff step (0.5s, 1s, 2s, 5s cap)
 *   plus +/-20% jitter, clamped to MAX_BACKOFF_MS (6s):
 *   `delay = min(6000, round(step * (0.8 + 0.4 * random())))`, where `random()` is
 *   clamped to [0, 1] (injectable; defaults to Math.random). The base steps stay
 *   [500, 1000, 2000, 5000] and the last step repeats.
 * - `nudge()` interrupts a backoff wait (the `online` / `focus` window events call it):
 *   the pending retry runs immediately and the failure counter resets to 0. Outside a
 *   backoff wait (an in-flight Long-Poll request or normal polling) it is a no-op, so
 *   waking the window never aborts a healthy 25s request (no thundering herd).
 *
 * Every request is bounded by the API client's one-shot timeout (35 s). `dispose()`
 * aborts the in-flight request and any backoff wait; nothing leaks behind.
 */
import { sleep } from '../../shared/timeout.ts';
import { isRecord, normalizeHealth, normalizeStreamPayload } from '../../shared/validate.ts';
import type { ApiClient } from '../../shared/api.ts';
import type { PollPhase, StreamEvent, TimerApi } from '../../shared/types.ts';

/** Boot/cursor/pending snapshot carried by every poll response. */
export interface PollStatus {
  bootId: string;
  seq: number;
  pendingCount: number;
}

/** Injectable dependencies of the Long-Poll loop. */
export interface LongPollOptions {
  /** API subset used by the loop (health + events). */
  api: Pick<ApiClient, 'health' | 'events'>;
  /** Called once when the baseline is first adopted, and again after every bootId change. */
  onBaseline(status: PollStatus): void;
  /** Called with validated, ascending new events (never called for baseline history). */
  onEvents(events: StreamEvent[], status: PollStatus): void;
  /** Called after every successful response with the latest status (badge / diagnostics). */
  onStatus(status: PollStatus): void;
  /** Called on every transport / protocol failure before backing off. */
  onError?(error: unknown): void;
  /** Timer API for backoff waits (injectable for tests). */
  timers?: TimerApi | undefined;
  /** Backoff steps in milliseconds; the last step repeats. */
  backoffMs?: readonly number[] | undefined;
  /** Random source for backoff jitter, clamped to [0, 1] (defaults to Math.random). */
  random?: (() => number) | undefined;
  /** Called whenever the connection phase changes (diagnostics card). */
  onPhase?(phase: PollPhase): void;
  /**
   * Called when a response could not be parsed as expected (consecutive structural
   * anomalies feed the unknown-host self-check): `health` / `events` for a rejected
   * envelope, `event` with the number of dropped malformed events.
   */
  onMalformed?(kind: 'health' | 'events' | 'event', count: number): void;
}

/** Reconnect backoff steps (ms). */
export const DEFAULT_BACKOFF_MS: readonly number[] = [500, 1000, 2000, 5000];

/** Relative jitter around a backoff step (+/-20%). */
export const BACKOFF_JITTER_RATIO = 0.2;

/** Hard ceiling of one backoff wait in milliseconds (the 5s step + 20% jitter). */
export const MAX_BACKOFF_MS = 6000;

/**
 * Compute one jittered backoff delay.
 *
 * @param stepMs - base backoff step in milliseconds.
 * @param random - random source returning a number (clamped to [0, 1]).
 * @returns `min(MAX_BACKOFF_MS, round(stepMs * (0.8 + 0.4 * random())))`.
 */
export function backoffDelay(stepMs: number, random: () => number): number {
  let sample = 1;
  try {
    sample = random();
  } catch {
    sample = 0.5;
  }
  const clamped = Number.isFinite(sample) ? Math.min(1, Math.max(0, sample)) : 0.5;
  const jittered = Math.round(stepMs * (1 - BACKOFF_JITTER_RATIO + 2 * BACKOFF_JITTER_RATIO * clamped));
  return Math.max(0, Math.min(MAX_BACKOFF_MS, jittered));
}

/** The Long-Poll loop handle. */
export interface LongPoll {
  /** Begin polling (idempotent). */
  start(): void;
  /** Abort the in-flight request and stop the loop (idempotent). */
  dispose(): void;
  /**
   * Interrupt a backoff wait and retry immediately, resetting the failure counter.
   * No-op while a request is in flight or the loop is not in backoff.
   */
  nudge(): void;
  /** Whether the loop is running. */
  readonly running: boolean;
}

/**
 * Create the Long-Poll loop. It is started only when this window becomes Leader.
 *
 * @param options - API, callbacks, timers.
 * @returns the loop handle.
 */
export function createLongPoll(options: LongPollOptions): LongPoll {
  const backoff = options.backoffMs ?? DEFAULT_BACKOFF_MS;
  const random = options.random ?? Math.random;
  const controller = new AbortController();
  let started = false;
  let finished = false;
  let bootId: string | null = null;
  let cursor = 0;
  let failures = 0;
  let phase: PollPhase = 'idle';
  /** Abort controller of the current backoff wait, or null when not waiting. */
  let retryWait: AbortController | null = null;

  const setPhase = (next: PollPhase): void => {
    if (phase === next) return;
    phase = next;
    options.onPhase?.(next);
  };

  const reportMalformed = (kind: 'health' | 'events' | 'event', count: number): void => {
    try {
      options.onMalformed?.(kind, count);
    } catch {
      // A diagnostics callback must never break the loop.
    }
  };

  const statusOf = (boot: string, seq: number, pendingCount: number): PollStatus => ({ bootId: boot, seq, pendingCount });

  const run = async (): Promise<void> => {
    setPhase('polling');
    while (!controller.signal.aborted) {
      try {
        if (bootId === null) {
          const health = normalizeHealth(await options.api.health(controller.signal));
          if (controller.signal.aborted) return;
          if (health === null) {
            reportMalformed('health', 1);
            throw new Error('malformed-health');
          }
          bootId = health.bootId;
          cursor = health.seq;
          failures = 0;
          setPhase('connected');
          options.onBaseline(statusOf(bootId, cursor, health.pendingCount));
          continue;
        }
        const raw: unknown = await options.api.events(cursor, bootId, controller.signal);
        const payload = normalizeStreamPayload(raw);
        if (controller.signal.aborted) return;
        if (payload === null) {
          reportMalformed('events', 1);
          throw new Error('malformed-events');
        }
        // A structurally valid envelope may still carry malformed events that the
        // validator dropped: report how many so consecutive anomalies are counted.
        const rawCount = isRecord(raw) && Array.isArray(raw.events) ? raw.events.length : payload.events.length;
        if (rawCount > payload.events.length) reportMalformed('event', rawCount - payload.events.length);
        failures = 0;
        setPhase('connected');
        const status = statusOf(payload.bootId, payload.seq, payload.pendingCount);
        if (payload.bootId !== bootId) {
          // Host restarted: new baseline, never replay anything from the old boot.
          bootId = payload.bootId;
          cursor = payload.seq;
          options.onBaseline(status);
          continue;
        }
        if (payload.seq > cursor) {
          const fresh = payload.events.filter((event) => event.seq > cursor).sort((left, right) => left.seq - right.seq);
          cursor = payload.seq;
          if (fresh.length > 0) {
            try {
              options.onEvents(fresh, status);
            } catch (error) {
              options.onError?.(error);
            }
          }
          options.onStatus(status);
        } else {
          // Server-side timeout with no news (or a stale cursor): just report status.
          options.onStatus(status);
        }
      } catch (error) {
        if (controller.signal.aborted) return;
        setPhase('reconnecting');
        const step = backoff[Math.min(failures, backoff.length - 1)] ?? 5000;
        const delay = backoffDelay(step, random);
        failures += 1;
        const wait = new AbortController();
        retryWait = wait;
        const onAbort = (): void => {
          wait.abort();
        };
        if (controller.signal.aborted) wait.abort();
        else controller.signal.addEventListener('abort', onAbort, { once: true });
        try {
          options.onError?.(error);
          await sleep(delay, wait.signal, options.timers);
        } finally {
          controller.signal.removeEventListener('abort', onAbort);
          if (retryWait === wait) retryWait = null;
        }
      }
    }
  };

  return {
    get running(): boolean {
      return started && !finished && !controller.signal.aborted;
    },
    start(): void {
      if (started) return;
      started = true;
      void run().then(
        () => {
          finished = true;
        },
        (error: unknown) => {
          finished = true;
          options.onError?.(error);
        },
      );
    },
    dispose(): void {
      if (controller.signal.aborted) return;
      controller.abort();
    },
    nudge(): void {
      if (finished || controller.signal.aborted) return;
      // Only a backoff wait is interruptible: an in-flight Long-Poll request is left
      // alone on purpose (it either answers or times out on its own).
      const wait = retryWait;
      if (wait === null) return;
      failures = 0;
      retryWait = null;
      wait.abort();
    },
  };
}
