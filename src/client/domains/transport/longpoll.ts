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
 * - network failure / timeout abort: retry after the backoff step (0.5s, 1s, 2s, 5s cap).
 *
 * Every request is bounded by the API client's one-shot timeout (35 s). `dispose()`
 * aborts the in-flight request and any backoff wait; nothing leaks behind.
 */
import { sleep } from '../../shared/timeout.ts';
import { normalizeHealth, normalizeStreamPayload } from '../../shared/validate.ts';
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
  /** Called whenever the connection phase changes (diagnostics card). */
  onPhase?(phase: PollPhase): void;
}

/** Reconnect backoff steps (ms). */
export const DEFAULT_BACKOFF_MS: readonly number[] = [500, 1000, 2000, 5000];

/** The Long-Poll loop handle. */
export interface LongPoll {
  /** Begin polling (idempotent). */
  start(): void;
  /** Abort the in-flight request and stop the loop (idempotent). */
  dispose(): void;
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
  const controller = new AbortController();
  let started = false;
  let finished = false;
  let bootId: string | null = null;
  let cursor = 0;
  let failures = 0;
  let phase: PollPhase = 'idle';

  const setPhase = (next: PollPhase): void => {
    if (phase === next) return;
    phase = next;
    options.onPhase?.(next);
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
            throw new Error('malformed-health');
          }
          bootId = health.bootId;
          cursor = health.seq;
          failures = 0;
          setPhase('connected');
          options.onBaseline(statusOf(bootId, cursor, health.pendingCount));
          continue;
        }
        const payload = normalizeStreamPayload(await options.api.events(cursor, bootId, controller.signal));
        if (controller.signal.aborted) return;
        if (payload === null) {
          throw new Error('malformed-events');
        }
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
        options.onError?.(error);
        const step = backoff[Math.min(failures, backoff.length - 1)] ?? 5000;
        failures += 1;
        await sleep(step, controller.signal, options.timers);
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
  };
}
