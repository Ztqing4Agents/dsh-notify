/**
 * Single-Leader election over the Web Locks API (`navigator.locks`).
 *
 * Every window requests the exclusive lock `dsh-notify-leader`. The holder is the
 * Leader: it alone runs the Long-Poll and constructs `Notification`. Web Locks queues
 * waiters in request order, so when the Leader's lock is released (window closed, page
 * reloaded, explicit dispose) the next waiter becomes Leader without polling.
 *
 * The lock is held by keeping the request callback's promise pending until release.
 * `dispose()` aborts the request's AbortSignal (removes a queued Follower, or aborts a
 * held request) and resolves the pending callback promise, so the lock is released on
 * every path. The lock manager is injectable for Node-based tests.
 */
import type { LeaderRole, LockManagerLike } from '../../shared/types.ts';

/** Lock name shared by every window of the plugin. */
export const LEADER_LOCK = 'dsh-notify-leader';

/** Options of `createLeaderElector`. */
export interface LeaderOptions {
  /**
   * Lock manager; `undefined` reads the ambient `navigator.locks` on start, `null`
   * explicitly means "no lock manager available" (stays Follower).
   */
  locks?: LockManagerLike | null | undefined;
  /** Lock name. */
  name?: string | undefined;
  /** Called on every role transition (`follower` at start, `leader` once acquired). */
  onRole?: ((role: LeaderRole) => void) | undefined;
  /** Called once when a failed lock request (unexpected error) was observed. */
  onError?: ((error: unknown) => void) | undefined;
}

/** Leader elector handle. */
export interface LeaderElector {
  /** Begin requesting the lock (idempotent). */
  start(): void;
  /** Release the lock / leave the queue. Idempotent. */
  dispose(): void;
  /** Current role. */
  readonly role: LeaderRole;
  /** Whether `start()` was called. */
  readonly started: boolean;
}

/**
 * Resolve the ambient Web Locks manager, or null when unavailable.
 *
 * @param options - optional injected manager.
 * @returns manager, or null.
 */
function resolveLocks(options: LeaderOptions): LockManagerLike | null {
  if (options.locks !== undefined) return options.locks;
  try {
    const nav = (globalThis as unknown as { navigator?: { locks?: LockManagerLike } }).navigator;
    return nav?.locks === undefined ? null : nav.locks;
  } catch {
    return null;
  }
}

/**
 * Create a leader elector. Without `navigator.locks` the window stays Follower forever
 * (no Long-Poll, no Notification: a follower-only window degrades quietly).
 *
 * @param options - injectable locks / callbacks.
 * @returns the elector.
 */
export function createLeaderElector(options: LeaderOptions = {}): LeaderElector {
  const name = options.name ?? LEADER_LOCK;
  const controller = new AbortController();
  let role: LeaderRole = 'follower';
  let started = false;
  let disposed = false;
  let acquired = false;
  let release: (() => void) | null = null;

  const setRole = (next: LeaderRole): void => {
    if (role === next) return;
    role = next;
    options.onRole?.(next);
  };

  const drop = (): void => {
    acquired = false;
    const pending = release;
    release = null;
    if (pending !== null) {
      try {
        pending();
      } catch {
        // resolving twice is harmless
      }
    }
  };

  return {
    get role(): LeaderRole {
      return role;
    },
    get started(): boolean {
      return started;
    },
    start(): void {
      if (started || disposed) return;
      started = true;
      const locks = resolveLocks(options);
      if (locks === null || typeof locks.request !== 'function') {
        options.onError?.(new Error('locks-unavailable'));
        return;
      }
      let request: Promise<void>;
      try {
        request = locks.request(name, { mode: 'exclusive', signal: controller.signal }, () => {
          if (disposed) return Promise.resolve();
          acquired = true;
          setRole('leader');
          return new Promise<void>((resolve) => {
            release = resolve;
          });
        });
      } catch (error) {
        options.onError?.(error);
        return;
      }
      Promise.resolve(request).then(
        () => {
          // Request settled: released by dispose(), or the hold promise resolved.
          acquired = false;
          if (!disposed) {
            drop();
            setRole('follower');
          }
        },
        (error: unknown) => {
          acquired = false;
          release = null;
          if (!disposed) {
            setRole('follower');
            options.onError?.(error);
          }
        },
      );
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      try {
        controller.abort();
      } catch {
        // Aborting an already-settled signal is harmless.
      }
      drop();
      setRole('follower');
    },
  };
}
