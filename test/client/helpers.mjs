/**
 * Shared helpers for the client unit tests (Node built-in test runner, no DOM).
 *
 * The client TypeScript modules are imported directly by Node's native type stripping;
 * every module under src/client/ avoids non-erasable syntax (no enum / namespace /
 * parameter properties), so no build step is needed to test them.
 */
import assert from 'node:assert/strict';

/** Plain deep clone through JSON (test data only). */
export function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

/** A fresh settings object with the schema defaults, optionally patched. */
export function makeSettings(patch = {}) {
  return {
    schemaVersion: 1,
    enabled: true,
    events: { approval: true, choice: true, input: true, failed: true, completed: true, burst: true },
    completedPolicy: 'background',
    idleAwayMinutes: 3,
    keepOnReturn: false,
    privacyMode: false,
    muteSubagents: true,
    muteEnabled: true,
    mutedSessionIds: [],
    menubarEnabled: true,
    menubarLeftClick: 'open-app',
    menubarShowCount: true,
    ...patch,
    events: { approval: true, choice: true, input: true, failed: true, completed: true, burst: true, ...(patch.events ?? {}) },
  };
}

/**
 * A fake clock that also implements the TimerApi: `advance(ms)` moves time and fires
 * every timer that became due, in time order.
 * @param {number} [start] - initial epoch milliseconds.
 */
export function fakeClock(start = 1_000_000) {
  let current = start;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => current,
    set: (value) => {
      current = value;
    },
    setTimeout(fn, ms) {
      const id = nextId;
      nextId += 1;
      timers.set(id, { at: current + ms, fn });
      return id;
    },
    clearTimeout(handle) {
      timers.delete(handle);
    },
    /** Number of pending (not yet fired, not cleared) timers. */
    pending() {
      return timers.size;
    },
    /** Advance by `ms`, firing every timer that becomes due at or before the target time. */
    advance(ms) {
      const target = current + ms;
      for (;;) {
        let due = null;
        for (const [id, timer] of timers) {
          if (timer.at <= target && (due === null || timer.at < due.at)) due = { id, ...timer };
        }
        if (due === null) break;
        timers.delete(due.id);
        current = due.at;
        due.fn();
      }
      current = target;
    },
  };
}

/** `fakeTimers(clock)` is the clock itself: the fake clock implements the TimerApi. */
export function fakeTimers(clock) {
  return clock;
}

/** Flush pending microtasks (several ticks). */
export async function flush(ticks = 5) {
  for (let i = 0; i < ticks; i += 1) await Promise.resolve();
}

/**
 * Wait until `predicate()` is truthy, or fail after `timeoutMs`.
 *
 * @param {() => boolean} predicate - condition.
 * @param {number} [timeoutMs] - budget.
 * @param {string} [label] - failure label.
 * @returns {Promise<void>} resolves when truthy.
 */
export async function until(predicate, timeoutMs = 2000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Assert a promise rejects with an ApiError-like `{code, status}`. */
export async function expectReject(promise, code, status) {
  let error = null;
  try {
    await promise;
  } catch (caught) {
    error = caught;
  }
  assert.ok(error !== null, 'expected rejection');
  if (code !== undefined) assert.equal(error.code, code);
  if (status !== undefined) assert.equal(error.status, status);
  return error;
}

/** Build a `show` event for tests. */
export function makeShow(patch = {}) {
  return {
    seq: 1,
    time: 1_700_000_000_000,
    kind: 'show',
    key: 'session-a',
    sessionId: 'session-a',
    notice: 'approval',
    tag: 'dsh-notify:session-a',
    detail: 'bash · rm -rf build',
    sessionTitle: 'Refactor build',
    meta: {},
    ...patch,
  };
}

/** Build a fake Notification class recording every construction. */
export function spyNotification({ permission = 'granted' } = {}) {
  const state = { constructed: [], throwOnConstruct: false };
  class SpyNotification {
    static get permission() {
      return permission;
    }
    constructor(title, options) {
      if (state.throwOnConstruct) throw new Error('construct failed');
      this.title = title;
      this.options = options;
      this.onclick = null;
      this.onclose = null;
      this.onerror = null;
      this.closed = false;
      this.closeCalls = 0;
      state.constructed.push(this);
    }
    close() {
      this.closed = true;
      this.closeCalls += 1;
    }
  }
  return { SpyNotification, state };
}

/** An in-memory BroadcastChannel style hub: instances created by the same ctor hear each other. */
export function makeChannelHub() {
  const instances = [];
  class HubChannel {
    constructor(name) {
      this.name = name;
      this.onmessage = null;
      this.closed = false;
      instances.push(this);
    }
    postMessage(message) {
      if (this.closed) throw new Error('channel closed');
      const copy = JSON.parse(JSON.stringify(message));
      for (const other of instances) {
        if (other === this || other.closed || other.name !== this.name) continue;
        if (typeof other.onmessage === 'function') other.onmessage({ data: copy });
      }
    }
    close() {
      this.closed = true;
    }
  }
  return { HubChannel, instances };
}

/**
 * A manual Web Locks manager with exclusive, queue-ordered semantics:
 *   - `request(name, { signal }, cb)`: the first waiter becomes holder and `cb` runs;
 *   - a callback returning a pending promise holds the lock until that promise settles;
 *   - `signal` abort removes a queued waiter (request promise rejects with AbortError),
 *     or rejects the request promise of the holder while the lock stays held until the
 *     callback promise settles (same as the real API);
 *   - `releaseAll()` resolves the held callback promise, so queued waiters proceed.
 */
export function makeLocks() {
  /** @type {Array<{id: number, cb: () => unknown, resolve: Function, reject: Function, held: boolean}>} */
  let queue = [];
  const log = [];
  let nextId = 1;
  /** @type {{cb: () => unknown, resolve: Function, release: Function}|null} */
  let holder = null;
  const grantNext = () => {
    while (holder === null && queue.length > 0) {
      const entry = queue.shift();
      if (entry.signal?.aborted) {
        entry.reject(new DOMException('Aborted', 'AbortError'));
        continue;
      }
      entry.held = true;
      log.push(`grant ${entry.id}`);
      let result;
      try {
        result = entry.cb();
      } catch (error) {
        entry.held = false;
        entry.reject(error);
        continue;
      }
      const current = {
        cb: entry.cb,
        resolve: entry.resolve,
        release: () => {
          if (holder !== current) return;
          holder = null;
          entry.held = false;
          entry.resolve(undefined);
          log.push(`release ${entry.id}`);
          grantNext();
        },
      };
      holder = current;
      Promise.resolve(result).then(() => current.release(), () => current.release());
    }
  };
  return {
    log,
    /** Release the currently held lock (tests only). */
    releaseAll() {
      if (holder === null) return false;
      holder.release();
      return true;
    },
    /** Number of waiters queued behind the holder. */
    waiterCount() {
      return queue.length;
    },
    /** Whether a holder currently exists. */
    isHeld() {
      return holder !== null;
    },
    request(name, options, callback) {
      const signal = options?.signal;
      return new Promise((resolve, reject) => {
        const id = nextId;
        nextId += 1;
        const entry = { id, cb: callback, resolve, reject, signal, held: false };
        queue.push(entry);
        log.push(`queue ${id}`);
        if (signal !== undefined) {
          signal.addEventListener('abort', () => {
            const index = queue.indexOf(entry);
            if (index >= 0) {
              queue.splice(index, 1);
              reject(new DOMException('Aborted', 'AbortError'));
              log.push(`abort-queued ${id}`);
            } else if (entry.held) {
              reject(new DOMException('Aborted', 'AbortError'));
              log.push(`abort-held ${id}`);
            }
          }, { once: true });
        }
        grantNext();
      });
    },
  };
}
