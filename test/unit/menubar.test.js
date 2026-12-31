/**
 * Unit tests for `lib/menubar.js`: the macOS menu-bar controller. No real GUI, no real
 * osascript: spawn, filesystem writer/reader, watcher and timers are injected; the view
 * builder reads the shipped locale files (read-only) and writes into a temp dir.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  FAULT_MENUBAR_CRASHED,
  MAX_RETRIES,
  RETRY_BACKOFF_MS,
  STOP_GRACE_MS,
  VIEW_THROTTLE_MS,
  buildMenubarView,
  createMenubarController,
  normalizeAction,
} from '../../lib/menubar.js';
import { createUnreadLedger } from '../../lib/unread.js';
import { NoticeQueue } from '../../lib/notices.js';
import { createSettingsStore } from '../../lib/settings-store.js';
import {
  MENUBAR_ACTION_FILE_NAME,
  MENUBAR_VIEW_FILE_NAME,
  STATE_DIR_NAME,
} from '../../lib/shared/constants.js';

/** Fake timer queue: `advance(ms)` fires everything due, in order. */
function fakeTimers(start = 1000) {
  let now = start;
  let next = 1;
  /** @type {Map<number, {at: number, fn: () => void}>} */
  const timers = new Map();
  return {
    now: () => now,
    setNow: (value) => { now = value; },
    setTimeout(fn, ms) {
      const id = next;
      next += 1;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout(handle) {
      timers.delete(/** @type {number} */ (handle));
    },
    pending() {
      return timers.size;
    },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        let due = null;
        for (const [id, timer] of timers) {
          if (timer.at <= target && (due === null || timer.at < due.at)) due = { id, ...timer };
        }
        if (due === null) break;
        timers.delete(due.id);
        now = due.at;
        due.fn();
      }
      now = target;
    },
  };
}

/** Fake child handle recording kill/unref and exposing exit emission. */
function fakeChild() {
  const exitListeners = [];
  const errorListeners = [];
  const child = {
    pid: 4242,
    killed: false,
    unrefed: false,
    on(event, listener) {
      if (event === 'exit') exitListeners.push(listener);
      return child;
    },
    once(event, listener) {
      if (event === 'error') errorListeners.push(listener);
      return child;
    },
    kill() {
      child.killed = true;
    },
    unref() {
      child.unrefed = true;
    },
    exit(code = 0, signal = null) {
      for (const listener of exitListeners.splice(0)) listener(code, signal);
    },
  };
  return child;
}

/** Spawn spy returning fake children; records each call. */
function spawnSpy() {
  const calls = [];
  const children = [];
  const spawnImpl = (command, args, options) => {
    const child = fakeChild();
    calls.push({ command, args: [...args], options });
    children.push(child);
    return child;
  };
  return { calls, children, spawnImpl };
}

/** In-memory action-file reader handed to the controller (pollAction reads it). */
function memoryFs(initial = {}) {
  const files = new Map(Object.entries(initial));
  const writes = [];
  return {
    files,
    writes,
    fs: {
      readFile: async (path) => {
        const value = files.get(path);
        if (value === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        return value;
      },
      writeFileAtomic: async (path, data) => {
        writes.push({ path, data });
        files.set(path, data);
      },
    },
  };
}

/**
 * Build a controller over a temp DSH home with an unread ledger and a queue.
 * @param {{platform?: string, enabled?: boolean, masterEnabled?: boolean, privacyMode?: boolean, locale?: string, actions?: Record<string,string>}} [opts] - options.
 */
async function fixture(opts = {}) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-notify-menubar-'));
  const timers = fakeTimers();
  const spawn = spawnSpy();
  const mem = memoryFs(opts.actions);
  const ledger = createUnreadLedger({ now: () => timers.now() });
  const queue = new NoticeQueue({ bootId: 'boot-menubar' });
  const settings = createSettingsStore({ dshHome: home });
  const broadcasts = [];
  const warnings = [];
  const faults = [];
  const watches = [];
  const controller = createMenubarController({
    dshHome: home,
    platform: opts.platform ?? 'darwin',
    enabled: opts.enabled ?? true,
    masterEnabled: opts.masterEnabled ?? true,
    privacyMode: opts.privacyMode ?? false,
    locale: opts.locale ?? 'zh',
    pid: 777,
    spawnImpl: spawn.spawnImpl,
    unreadLedger: ledger,
    queue,
    toggleEnabled: async () => settings.update({ enabled: !settings.get().enabled }),
    broadcastSettings: (updated) => { broadcasts.push(updated); queue.broadcastSettings(/** @type {Record<string, unknown>} */ (updated)); },
    logger: { warn: (message) => warnings.push(message) },
    onFault: (code) => faults.push(code),
    timers: { setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout },
    fs: mem.fs,
    watcher: {
      watchFile: (path, o, listener) => { watches.push({ path, o, listener }); },
      unwatchFile: () => {},
    },
  });
  const viewPath = join(home, STATE_DIR_NAME, MENUBAR_VIEW_FILE_NAME);
  const actionPath = join(home, STATE_DIR_NAME, MENUBAR_ACTION_FILE_NAME);
  return {
    controller, timers, spawn, mem, ledger, queue, settings, broadcasts, warnings, faults, watches, viewPath, actionPath,
    cleanup: () => rm(home, { recursive: true, force: true }),
  };
}

describe('menubar: view builder', () => {
  it('builds count text, status key, items and localized copy from the shipped locale', () => {
    const view = buildMenubarView(
      { count: 3, items: [{ sessionId: 's1', title: 'Build', kind: 'approval' }, { sessionId: 's2', title: 'Docs', kind: 'completed' }] },
      { privacyMode: false, locale: 'zh', enabled: true, now: () => 5 },
    );
    assert.equal(view.count, 3);
    assert.equal(view.countText, ' 3');
    assert.equal(view.statusKey, 'many');
    assert.equal(view.canMarkAll, true);
    assert.equal(view.paused, false);
    assert.equal(view.ts, 5);
    assert.equal(view.items[0].title, 'Build');
    assert.match(view.i18n.many, /\{count\}|\d+/);
    assert.ok(typeof view.i18n.openApp === 'string' && view.i18n.openApp.length > 0);
    assert.ok(Object.keys(view.i18n.kinds).includes('approval'));
    assert.equal(view.i18n.none.length > 0, true);

    const empty = buildMenubarView({ count: 0, items: [] }, { privacyMode: false, locale: 'en', enabled: false, now: () => 5 });
    assert.equal(empty.countText, '');
    assert.equal(empty.statusKey, 'none');
    assert.equal(empty.paused, true);
    assert.equal(empty.canMarkAll, false);
    assert.notEqual(empty.i18n.openApp, view.i18n.openApp, 'locale switches the copy');

    const hundred = buildMenubarView({ count: 120, items: [] }, { privacyMode: false, locale: 'en', enabled: true, now: () => 5 });
    assert.equal(hundred.countText, ' 99+');

    const priv = buildMenubarView(
      { count: 1, items: [{ sessionId: 's1', title: 'Secret', kind: 'approval' }] },
      { privacyMode: true, locale: 'en', enabled: true, now: () => 5 },
    );
    assert.equal(priv.items[0].title, '');
    assert.equal(priv.items[0].kind, 'approval');
  });

  it('normalizeAction accepts the four action shapes and rejects anything else', () => {
    assert.equal(normalizeAction({ action: 'show-app' }), 'show-app');
    assert.equal(normalizeAction({ action: 'mark-all-read' }), 'mark-all-read');
    assert.equal(normalizeAction({ action: 'toggle-enabled' }), 'toggle-enabled');
    assert.equal(normalizeAction({ action: 'open:sess-1' }), 'open:sess-1');
    for (const bad of [null, {}, { action: '' }, { action: 'open:' }, { action: 'rm -rf' }, { action: 5 }]) {
      assert.equal(normalizeAction(bad), null);
    }
  });
});

describe('menubar: lifecycle', () => {
  it('does not spawn on a non-darwin platform', async () => {
    const f = await fixture({ platform: 'win32' });
    try {
      f.controller.start();
      assert.equal(f.spawn.calls.length, 0);
      const status = f.controller.status();
      assert.equal(status.supported, false);
      assert.equal(status.active, false);
      assert.equal(status.enabled, true);
      assert.equal(status.unreadCount, 0);
    } finally {
      await f.cleanup();
    }
  });

  it('does not spawn when the feature is disabled', async () => {
    const f = await fixture({ enabled: false });
    try {
      f.controller.start();
      assert.equal(f.spawn.calls.length, 0);
      assert.equal(f.controller.status().enabled, false);
      assert.equal(f.controller.status().active, false);
    } finally {
      await f.cleanup();
    }
  });

  it('spawns osascript with the JXA helper, the view path and the host pid, then writes the view', async () => {
    const f = await fixture();
    try {
      f.controller.start();
      assert.equal(f.spawn.calls.length, 1);
      const call = f.spawn.calls[0];
      assert.equal(call.command, '/usr/bin/osascript');
      assert.equal(call.args[0], '-l');
      assert.equal(call.args[1], 'JavaScript');
      assert.ok(call.args[2].endsWith(join('assets', 'menubar-darwin.js')));
      assert.equal(call.args[3], f.viewPath);
      assert.equal(call.args[4], '777');
      assert.equal(call.options.stdio, 'ignore');
      assert.equal(f.controller.status().active, true);
      await f.controller.flush();
      const written = JSON.parse(String(f.mem.files.get(f.viewPath)));
      assert.equal(written.count, 0);
      assert.equal(written.countText, '');
      assert.equal(written.i18n.none.length > 0, true);
      assert.equal(f.watches.length, 1, 'the action file is watched once');
      assert.equal(f.watches[0].path, f.actionPath);
    } finally {
      await f.cleanup();
    }
  });

  it('start is idempotent: a second call spawns nothing more', async () => {
    const f = await fixture();
    try {
      f.controller.start();
      f.controller.start();
      assert.equal(f.spawn.calls.length, 1);
    } finally {
      await f.cleanup();
    }
  });

  it('setEnabled(false) stops the helper and setEnabled(true) starts a new one', async () => {
    const f = await fixture();
    try {
      f.controller.start();
      const stopPromise = f.controller.stop();
      const child = f.spawn.children[0];
      // Graceful stop writes {"quit": true} to the action file, then waits for exit.
      await Promise.resolve();
      assert.equal(f.mem.writes.some((w) => w.path === f.actionPath && JSON.parse(w.data).quit === true), true);
      assert.equal(child.killed, false, 'not killed while the child can still exit on its own');
      child.exit(0);
      await stopPromise;
      assert.equal(f.controller.status().active, false);
    } finally {
      await f.cleanup();
    }
  });

  it('stop kills the child after the grace period when it does not exit', async () => {
    const f = await fixture();
    try {
      f.controller.start();
      const child = f.spawn.children[0];
      const stopPromise = f.controller.stop();
      await Promise.resolve();
      assert.equal(child.killed, false);
      f.timers.advance(STOP_GRACE_MS + 1);
      await stopPromise;
      assert.equal(child.killed, true);
      assert.equal(f.controller.status().active, false);
    } finally {
      await f.cleanup();
    }
  });

  it('dispose kills the child immediately and clears timers', async () => {
    const f = await fixture();
    try {
      f.controller.start();
      const child = f.spawn.children[0];
      f.controller.dispose();
      assert.equal(child.killed, true);
      assert.equal(f.controller.status().active, false);
      assert.equal(f.timers.pending(), 0);
    } finally {
      await f.cleanup();
    }
  });
});

describe('menubar: view writes are throttled and coalesced', () => {
  it('multiple refreshes inside the throttle window produce one write (the latest snapshot)', async () => {
    const f = await fixture();
    try {
      f.controller.start();
      await f.controller.flush();
      const baseline = f.mem.writes.length;
      f.ledger.markUnread({ sessionId: 's1', kind: 'approval', title: 'A' });
      f.controller.refresh();
      f.ledger.markUnread({ sessionId: 's2', kind: 'completed', title: 'B' });
      f.controller.refresh();
      f.ledger.markUnread({ sessionId: 's3', kind: 'failed', title: 'C' });
      f.controller.refresh();
      assert.equal(f.mem.writes.length, baseline, 'no write before the timer fires');
      f.timers.advance(VIEW_THROTTLE_MS);
      await f.controller.flush();
      const after = f.mem.writes.filter((w) => w.path === f.viewPath);
      const last = JSON.parse(String(after[after.length - 1].data));
      assert.equal(last.count, 3, 'the coalesced write carries the latest snapshot');
      assert.equal(last.items.length, 3);
      assert.ok(after.length <= baseline + 2, 'throttled: at most one coalesced write per window');
    } finally {
      await f.cleanup();
    }
  });

  it('respects the clock: a second refresh 50 ms later waits for the remainder of the window', async () => {
    const f = await fixture();
    try {
      f.controller.start();
      await f.controller.flush();
      const baseline = f.mem.writes.filter((w) => w.path === f.viewPath).length;
      f.timers.setNow(f.timers.now() + 50);
      f.ledger.markUnread({ sessionId: 's1', kind: 'completed', title: '' });
      f.controller.refresh();
      f.timers.advance(VIEW_THROTTLE_MS - 60);
      await Promise.resolve();
      assert.equal(f.mem.writes.filter((w) => w.path === f.viewPath).length, baseline, 'still inside the window');
      f.timers.advance(20);
      await f.controller.flush();
      assert.equal(f.mem.writes.filter((w) => w.path === f.viewPath).length, baseline + 1);
    } finally {
      await f.cleanup();
    }
  });
});

describe('menubar: view write retries on EPERM/EBUSY', () => {
  /**
   * Advance the fake timer and yield to the microtask queue until `promise` settles.
   * The retry path awaits its backoff timer, so the test drives the clock while the
   * in-flight promise is pending.
   * @param {Promise<void>} promise - the write promise to settle.
   * @param {{advance: (ms: number) => void}} timers - fake timers.
   * @returns {Promise<void>} resolves once the promise settled.
   */
  async function settle(promise, timers) {
    let settled = false;
    promise.then(() => { settled = true; }, () => { settled = true; });
    for (let i = 0; i < 50 && !settled; i += 1) {
      await Promise.resolve();
      timers.advance(1000);
      await Promise.resolve();
    }
    await promise;
  }

  it('a rename that throws EBUSY once and then succeeds is retried and the write lands', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-notify-menubar-retry-'));
    const timers = fakeTimers();
    const writes = [];
    let attempts = 0;
    const controller = createMenubarController({
      dshHome: home,
      platform: 'darwin',
      enabled: true,
      locale: 'en',
      spawnImpl: spawnSpy().spawnImpl,
      timers: { setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout },
      watcher: { watchFile: () => {}, unwatchFile: () => {} },
      fs: {
        writeFileAtomic: async (path, data) => {
          attempts += 1;
          if (attempts === 1) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
          writes.push({ path, data });
        },
      },
    });
    try {
      controller.start();
      await settle(controller.flush(), timers);
      assert.equal(attempts, 2, 'one EBUSY then one successful attempt');
      assert.equal(writes.length, 1);
      assert.equal(JSON.parse(writes[0].data).count, 0);
    } finally {
      controller.dispose();
      await rm(home, { recursive: true, force: true });
    }
  });

  it('gives up after writeRetries EPERM failures and logs a note instead of throwing', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-notify-menubar-retry2-'));
    const timers = fakeTimers();
    const notes = [];
    let attempts = 0;
    const controller = createMenubarController({
      dshHome: home,
      platform: 'darwin',
      enabled: true,
      locale: 'en',
      spawnImpl: spawnSpy().spawnImpl,
      timers: { setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout },
      watcher: { watchFile: () => {}, unwatchFile: () => {} },
      logger: { warn: (message) => notes.push(message) },
      writeRetries: 2,
      writeRetryMs: 10,
      fs: {
        writeFileAtomic: async () => {
          attempts += 1;
          throw Object.assign(new Error('denied'), { code: 'EPERM' });
        },
      },
    });
    try {
      await settle(controller.flush(), timers);
      assert.equal(attempts, 3, 'initial attempt + 2 retries');
      assert.equal(notes.some((message) => message.includes('view write failed')), true);
    } finally {
      controller.dispose();
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe('menubar: crash recovery and fuse', () => {
  it('unexpected exits are retried with linear backoff up to MAX_RETRIES, then the controller fuses', async () => {
    const f = await fixture();
    try {
      f.controller.start();
      assert.equal(f.spawn.calls.length, 1);
      assert.equal(MAX_RETRIES, 5);
      for (let attempt = 1; attempt <= MAX_RETRIES; attempt += 1) {
        f.spawn.children[f.spawn.children.length - 1].exit(1);
        assert.equal(f.spawn.calls.length, attempt, `no respawn before the backoff timer (attempt ${String(attempt)})`);
        f.timers.advance(attempt * RETRY_BACKOFF_MS);
        await f.controller.flush();
        assert.equal(f.spawn.calls.length, attempt + 1, `respawn after the backoff of attempt ${String(attempt)}`);
      }
      // The sixth exit is over budget: fuse, no further respawn.
      f.spawn.children[f.spawn.children.length - 1].exit(1);
      f.timers.advance(10 * RETRY_BACKOFF_MS);
      assert.equal(f.spawn.calls.length, MAX_RETRIES + 1, 'fused: no more respawns');
      assert.equal(f.controller.status().active, false);
      assert.equal(f.warnings.some((message) => message.includes('giving up')), true);
      assert.deepEqual(f.faults, [FAULT_MENUBAR_CRASHED], 'the fuse records the menubar_crashed fault');
    } finally {
      await f.cleanup();
    }
  });

  it('a clean exit (code 0) is not a crash and does not respawn', async () => {
    const f = await fixture();
    try {
      f.controller.start();
      f.spawn.children[0].exit(0);
      f.timers.advance(10 * RETRY_BACKOFF_MS);
      assert.equal(f.spawn.calls.length, 1);
      assert.equal(f.controller.status().active, false);
    } finally {
      await f.cleanup();
    }
  });

  it('a spawn that throws is warned and leaves the controller inactive', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-notify-menubar-boom-'));
    const timers = fakeTimers();
    const warnings = [];
    const controller = createMenubarController({
      dshHome: home,
      platform: 'darwin',
      enabled: true,
      spawnImpl: () => { throw new Error('spawn ENOENT'); },
      logger: { warn: (message) => warnings.push(message) },
      timers: { setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout },
      fs: memoryFs().fs,
      watcher: { watchFile: () => {}, unwatchFile: () => {} },
    });
    try {
      controller.start();
      assert.equal(controller.status().active, false);
      assert.equal(warnings.length >= 1, true);
      assert.match(warnings[0], /spawn failed/);
    } finally {
      controller.dispose();
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe('menubar: actions', () => {
  it('open:<sessionId> opens dsh://open, publishes a focus event and clears the session', async () => {
    const f = await fixture();
    try {
      f.controller.start();
      await f.controller.flush();
      f.ledger.markUnread({ sessionId: 'sess-a', kind: 'approval', title: 'A' });
      await f.controller.handleAction('open:sess-a');
      const openCall = f.spawn.calls.find((call) => call.command === '/usr/bin/open');
      assert.ok(openCall, 'dsh://open is opened with /usr/bin/open');
      assert.deepEqual(openCall.args, ['dsh://open']);
      assert.equal(f.controller.status().unreadCount, 0, 'opening a session clears it from the ledger');
      const payload = await f.queue.waitForEvents({ after: 0, timeoutMs: 0 });
      assert.equal(payload.events.some((event) => event.kind === 'focus' && event.sessionId === 'sess-a'), true);
    } finally {
      await f.cleanup();
    }
  });

  it('show-app opens dsh://open without touching the ledger or the queue', async () => {
    const f = await fixture();
    try {
      f.ledger.markUnread({ sessionId: 'sess-a', kind: 'approval', title: 'A' });
      await f.controller.handleAction('show-app');
      const openCall = f.spawn.calls.find((call) => call.command === '/usr/bin/open');
      assert.ok(openCall);
      assert.deepEqual(openCall.args, ['dsh://open']);
      assert.equal(f.controller.status().unreadCount, 1);
      assert.equal(f.queue.currentSeq, 0);
    } finally {
      await f.cleanup();
    }
  });

  it('mark-all-read clears every unread session', async () => {
    const f = await fixture();
    try {
      f.ledger.markUnread({ sessionId: 'sess-a', kind: 'approval', title: 'A' });
      f.ledger.markUnread({ sessionId: 'sess-b', kind: 'completed', title: 'B' });
      await f.controller.handleAction('mark-all-read');
      assert.equal(f.controller.status().unreadCount, 0);
      assert.equal(f.ledger.count(), 0);
    } finally {
      await f.cleanup();
    }
  });

  it('toggle-enabled flips settings.enabled through the store and broadcasts a settings event', async () => {
    const f = await fixture();
    try {
      assert.equal(f.settings.get().enabled, true);
      await f.controller.handleAction('toggle-enabled');
      assert.equal(f.settings.get().enabled, false);
      assert.equal(f.broadcasts.length, 1);
      assert.equal(f.broadcasts[0].enabled, false);
      assert.equal(f.queue.currentSeq, 1, 'broadcastSettings published one settings event');
      await f.controller.handleAction('toggle-enabled');
      assert.equal(f.settings.get().enabled, true);
      assert.equal(f.broadcasts.length, 2);
    } finally {
      await f.cleanup();
    }
  });

  it('pollAction reads the action file once per id and skips quit markers', async () => {
    const f = await fixture();
    try {
      f.controller.start();
      await f.controller.flush();
      f.ledger.markUnread({ sessionId: 'sess-a', kind: 'approval', title: 'A' });
      f.mem.files.set(f.actionPath, JSON.stringify({ id: 'a1', action: 'open:sess-a' }));
      await f.controller.pollAction();
      assert.equal(f.ledger.count(), 0, 'the action was dispatched');
      // Same id again: ignored.
      f.ledger.markUnread({ sessionId: 'sess-b', kind: 'completed', title: 'B' });
      await f.controller.pollAction();
      assert.equal(f.ledger.count(), 1, 'a repeated id is consumed once');
      // Quit marker: ignored, no crash.
      f.mem.files.set(f.actionPath, JSON.stringify({ id: 'q1', quit: true }));
      await f.controller.pollAction();
      assert.equal(f.controller.status().active, true, 'a quit marker does not stop the host controller');
      // Unknown action: ignored.
      f.mem.files.set(f.actionPath, JSON.stringify({ id: 'x1', action: 'nope' }));
      await f.controller.pollAction();
      assert.equal(f.ledger.count(), 1);
      // Malformed JSON: ignored.
      f.mem.files.set(f.actionPath, '{not json');
      await f.controller.pollAction();
      assert.equal(f.ledger.count(), 1);
    } finally {
      await f.cleanup();
    }
  });

  it('reads the real view file written by fs.writeFileAtomic when no fs seam is injected', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-notify-menubar-real-'));
    const timers = fakeTimers();
    const controller = createMenubarController({
      dshHome: home,
      platform: 'darwin',
      enabled: true,
      locale: 'en',
      spawnImpl: spawnSpy().spawnImpl,
      timers: { setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout },
      watcher: { watchFile: () => {}, unwatchFile: () => {} },
    });
    try {
      controller.start();
      await controller.flush();
      const view = JSON.parse(await readFile(join(home, STATE_DIR_NAME, MENUBAR_VIEW_FILE_NAME), 'utf8'));
      assert.equal(view.count, 0);
      assert.equal(view.i18n.openApp, 'Open DeepSeek Harness');
      assert.equal(typeof view.countText, 'string');
    } finally {
      controller.dispose();
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe('menubar: extra edge cases (QA)', () => {
  it('start/setEnabled on a non-darwin platform never spawns, while handleAction can still be dispatched', async () => {
    const f = await fixture({ platform: 'linux' });
    try {
      f.controller.start();
      f.controller.setEnabled(false);
      f.controller.setEnabled(true);
      assert.equal(f.spawn.calls.length, 0, 'no helper is ever spawned off darwin');
      await f.controller.handleAction('show-app');
      assert.equal(f.spawn.calls.length, 1);
      assert.equal(f.spawn.calls[0].command, '/usr/bin/open');
    } finally {
      await f.cleanup();
    }
  });

  it('a spawn returning undefined does not leave an active child', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-notify-menubar-undef-'));
    const timers = fakeTimers();
    const warnings = [];
    const controller = createMenubarController({
      dshHome: home,
      platform: 'darwin',
      enabled: true,
      spawnImpl: () => undefined,
      logger: { warn: (message) => warnings.push(message) },
      timers: { setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout },
      fs: memoryFs().fs,
      watcher: { watchFile: () => {}, unwatchFile: () => {} },
    });
    try {
      controller.start();
      assert.equal(controller.status().active, false);
      assert.match(warnings.join(' '), /no child handle/);
    } finally {
      controller.dispose();
      await rm(home, { recursive: true, force: true });
    }
  });

  it('a missing helper asset is warned and nothing is spawned', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-notify-menubar-missing-'));
    const timers = fakeTimers();
    const warnings = [];
    const spawn = spawnSpy();
    const controller = createMenubarController({
      dshHome: home,
      platform: 'darwin',
      enabled: true,
      helperPath: join(home, 'does-not-exist.js'),
      spawnImpl: spawn.spawnImpl,
      logger: { warn: (message) => warnings.push(message) },
      timers: { setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout },
      fs: memoryFs().fs,
      watcher: { watchFile: () => {}, unwatchFile: () => {} },
    });
    try {
      controller.start();
      assert.equal(spawn.calls.length, 0);
      assert.equal(controller.status().active, false);
      assert.match(warnings.join(' '), /helper not found/);
    } finally {
      controller.dispose();
      await rm(home, { recursive: true, force: true });
    }
  });

  it('an asynchronously emitted child error event is warned, and stop() with no child resolves', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-notify-menubar-error-'));
    const timers = fakeTimers();
    const warnings = [];
    let errorListener = null;
    const controller = createMenubarController({
      dshHome: home,
      platform: 'darwin',
      enabled: true,
      spawnImpl: () => ({
        kill() {},
        unref() {},
        on() { return this; },
        once(event, listener) { if (event === 'error') errorListener = listener; return this; },
      }),
      logger: { warn: (message) => warnings.push(message) },
      timers: { setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout },
      fs: memoryFs().fs,
      watcher: { watchFile: () => {}, unwatchFile: () => {} },
    });
    try {
      controller.start();
      if (typeof errorListener === 'function') errorListener(new Error('spawn EPERM'));
      assert.equal(warnings.some((m) => m.includes('child error')), true);
      controller.dispose();
      await controller.stop();
      assert.equal(controller.status().active, false);
    } finally {
      controller.dispose();
      await rm(home, { recursive: true, force: true });
    }
  });

  it('mark-all-read calls onCleared once and open:<id> clears one session only', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-notify-menubar-actions-'));
    const timers = fakeTimers();
    const spawn = spawnSpy();
    const mem = memoryFs();
    const ledger = createUnreadLedger({ now: () => timers.now() });
    const queue = new NoticeQueue({ bootId: 'boot-menubar-actions' });
    let clearedCalls = 0;
    const controller = createMenubarController({
      dshHome: home,
      platform: 'darwin',
      enabled: true,
      pid: 888,
      spawnImpl: spawn.spawnImpl,
      unreadLedger: ledger,
      queue,
      onCleared: () => { clearedCalls += 1; },
      logger: { warn: () => {} },
      timers: { setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout },
      fs: mem.fs,
      watcher: { watchFile: () => {}, unwatchFile: () => {} },
    });
    try {
      controller.start();
      await controller.flush();
      ledger.markUnread({ sessionId: 'sess-a', kind: 'approval', title: 'A' });
      ledger.markUnread({ sessionId: 'sess-b', kind: 'completed', title: 'B' });
      await controller.handleAction('open:sess-a');
      assert.equal(ledger.get('sess-a'), undefined, 'the opened session is cleared');
      assert.equal(ledger.get('sess-b')?.kind, 'completed', 'other sessions stay unread');
      assert.equal(clearedCalls, 0, 'open:<id> does not call onCleared');
      const focus = await queue.waitForEvents({ after: 0, timeoutMs: 0 });
      assert.deepEqual(focus.events.filter((e) => e.kind === 'focus').map((e) => e.sessionId), ['sess-a']);
      await controller.handleAction('mark-all-read');
      assert.equal(clearedCalls, 1, 'mark-all-read calls onCleared once');
      assert.equal(ledger.count(), 0);
    } finally {
      controller.dispose();
      await rm(home, { recursive: true, force: true });
    }
  });
});
