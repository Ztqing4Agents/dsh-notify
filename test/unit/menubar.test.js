/**
 * Unit tests for `lib/menubar.js`: the macOS menu-bar controller. No real GUI, no real
 * osascript: spawn, filesystem writer, timers and the child's stdout/stderr are injected;
 * the view builder reads the shipped locale files (read-only) and writes into a temp dir.
 *
 * The helper talks back over stdout: one JSON line per action (`{"action":"<key>"}\n`).
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { Readable } from 'node:stream';

import {
  FAULT_MENUBAR_CRASHED,
  MAX_RETRIES,
  RETRY_BACKOFF_MS,
  VIEW_THROTTLE_MS,
  buildMenubarView,
  createMenubarController,
  normalizeAction,
} from '../../lib/menubar.js';
import { createUnreadLedger } from '../../lib/unread.js';
import { NoticeQueue } from '../../lib/notices.js';
import { MENUBAR_VIEW_FILE_NAME, STATE_DIR_NAME, TEST_SESSION_ID } from '../../lib/shared/constants.js';

/** Fake timer queue: `advance(ms)` fires everything due, in order. */
function fakeTimers(start = 1000) {
  let now = start;
  let next = 1;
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
      timers.delete(handle);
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

/** Fake child handle recording kill/unref and exposing exit emission plus stdout/stderr streams. */
function fakeChild() {
  const exitListeners = [];
  const closeListeners = [];
  const errorListeners = [];
  const child = {
    pid: 4242,
    killed: false,
    killedWith: null,
    unrefed: false,
    stdout: new Readable({ read() {} }),
    stderr: new Readable({ read() {} }),
    on(event, listener) {
      if (event === 'exit') exitListeners.push(listener);
      if (event === 'close') closeListeners.push(listener);
      return child;
    },
    once(event, listener) {
      if (event === 'error') errorListeners.push(listener);
      return child;
    },
    kill(signal) {
      child.killed = true;
      child.killedWith = signal ?? null;
    },
    unref() {
      child.unrefed = true;
    },
    exit(code = 0, signal = null) {
      for (const listener of exitListeners.splice(0)) listener(code, signal);
    },
    close(code = 0, signal = null) {
      for (const listener of closeListeners.splice(0)) listener(code, signal);
    },
    emitStdout(text) {
      child.stdout.push(text);
    },
    emitStderr(text) {
      child.stderr.push(text);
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

/** In-memory view writer handed to the controller. */
function memoryFs(initial = {}) {
  const files = new Map(Object.entries(initial));
  const writes = [];
  return {
    files,
    writes,
    fs: {
      writeFileAtomic: async (path, data) => {
        writes.push({ path, data });
        files.set(path, data);
      },
    },
  };
}

/**
 * Build a controller over a temp DSH home with an unread ledger and a queue.
 * @param {{platform?: string, enabled?: boolean, masterEnabled?: boolean, privacyMode?: boolean, locale?: string, leftClick?: 'open-app'|'open-menu', showCount?: boolean, quitGraceMs?: number}} [opts] - options.
 */
async function fixture(opts = {}) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-notify-menubar-'));
  const timers = fakeTimers();
  const spawn = spawnSpy();
  const mem = memoryFs();
  // The controller reads its clock through the fs seam; bind it to the fake timers so
  // the stable-run threshold and the throttle use the same fake clock.
  mem.fs.now = () => timers.now();
  const ledger = createUnreadLedger({ now: () => timers.now() });
  const queue = new NoticeQueue({ bootId: 'boot-menubar' });
  /** In-memory settings stand-in: `toggleEnabled` must not touch the real settings.json,
   *  because this fixture injects the view-writer seam into the controller. */
  let settingsState = { schemaVersion: 1, enabled: true };
  const settings = {
    get: () => ({ ...settingsState }),
    update: async (patch) => { settingsState = { ...settingsState, ...patch }; return { ...settingsState }; },
  };
  const broadcasts = [];
  const warnings = [];
  const faults = [];
  const controller = createMenubarController({
    dshHome: home,
    platform: opts.platform ?? 'darwin',
    enabled: opts.enabled ?? true,
    masterEnabled: opts.masterEnabled ?? true,
    privacyMode: opts.privacyMode ?? false,
    locale: opts.locale ?? 'zh',
    ...(opts.leftClick !== undefined ? { leftClick: opts.leftClick } : {}),
    ...(opts.showCount !== undefined ? { showCount: opts.showCount } : {}),
    ...(opts.quitGraceMs !== undefined ? { quitGraceMs: opts.quitGraceMs } : {}),
    pid: 777,
    spawnImpl: spawn.spawnImpl,
    unreadLedger: ledger,
    queue,
    // The view writer is in-memory; the settings store writes its own real settings.json
    // under the temp home (it never touches the injected fs seam).
    toggleEnabled: async () => settings.update({ enabled: !settings.get().enabled }),
    broadcastSettings: (updated) => { broadcasts.push(updated); queue.broadcastSettings(/** @type {Record<string, unknown>} */ (updated)); },
    logger: { warn: (message) => warnings.push(message) },
    onFault: (code) => faults.push(code),
    timers: { setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout },
    fs: mem.fs,
  });
  const viewPath = join(home, STATE_DIR_NAME, MENUBAR_VIEW_FILE_NAME);
  return {
    controller, timers, spawn, mem, ledger, queue, settings, broadcasts, warnings, faults, viewPath,
    cleanup: () => rm(home, { recursive: true, force: true }),
  };
}

/** Yield microtasks/tasks until a condition holds (or a bounded number of turns). */
async function settle(condition = null) {
  for (let i = 0; i < 200; i += 1) {
    await Promise.resolve();
    if (condition !== null && condition()) return;
    if (i % 5 === 4) await new Promise((resolve) => setImmediate(resolve));
  }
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
  });

  it('privacy mode blanks item titles but keeps the kind', () => {
    const view = buildMenubarView(
      { count: 1, items: [{ sessionId: 's1', title: 'Secret Project', kind: 'failed' }] },
      { privacyMode: true, locale: 'en', enabled: true, now: () => 1 },
    );
    assert.equal(view.items[0].title, '');
    assert.equal(view.items[0].kind, 'failed');
    assert.equal(view.items[0].sessionId, 's1');
  });

  it('normalizeAction accepts only the four known action shapes', () => {
    assert.equal(normalizeAction({ action: 'show-app' }), 'show-app');
    assert.equal(normalizeAction({ action: 'open:abc' }), 'open:abc');
    assert.equal(normalizeAction({ action: 'open:' }), null);
    assert.equal(normalizeAction({ action: 'mark-all-read' }), 'mark-all-read');
    assert.equal(normalizeAction({ action: 'toggle-enabled' }), 'toggle-enabled');
    assert.equal(normalizeAction({ action: 'nope' }), null);
    assert.equal(normalizeAction({}), null);
    assert.equal(normalizeAction(null), null);
    assert.equal(normalizeAction('show-app'), null);
  });
});

describe('menubar: lifecycle', () => {
  it('does not spawn on a non-darwin platform', async () => {
    const f = await fixture({ platform: 'linux' });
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

  it('spawns osascript with piped stdio, the JXA helper, the view path and the host pid, then writes the view', async () => {
    const f = await fixture();
    try {
      f.controller.start();
      await settle(() => f.spawn.calls.length === 1);
      assert.equal(f.spawn.calls.length, 1);
      const call = f.spawn.calls[0];
      assert.equal(call.command, '/usr/bin/osascript');
      assert.equal(call.args[0], '-l');
      assert.equal(call.args[1], 'JavaScript');
      assert.ok(call.args[2].endsWith(join('assets', 'menubar-darwin.js')));
      assert.equal(call.args[3], f.viewPath);
      assert.equal(call.args[4], '777');
      assert.deepEqual(call.options.stdio, ['ignore', 'pipe', 'pipe']);
      assert.equal(f.controller.status().active, true);
      await f.controller.flush();
      const written = JSON.parse(String(f.mem.files.get(f.viewPath)));
      assert.equal(written.count, 0);
      assert.equal(written.countText, '');
      assert.equal(written.i18n.none.length > 0, true);
    } finally {
      await f.cleanup();
    }
  });

  it('start is idempotent: a second call spawns nothing more', async () => {
    const f = await fixture();
    try {
      f.controller.start();
      f.controller.start();
      await settle();
      assert.equal(f.spawn.calls.length, 1);
    } finally {
      await f.cleanup();
    }
  });

  it('setEnabled(false) asks the helper to quit and setEnabled(true) starts a new one', async () => {
    const f = await fixture({ quitGraceMs: 5 });
    try {
      f.controller.start();
      await settle(() => f.spawn.calls.length === 1);
      const child = f.spawn.children[0];
      f.controller.setEnabled(false);
      assert.equal(f.controller.status().active, false);
      await settle();
      assert.equal(JSON.parse(String(f.mem.files.get(f.viewPath))).quit, true, 'the quit view asks the helper to remove its icon and exit');
      assert.equal(child.killed, false, 'no SIGTERM before the grace period');
      f.timers.advance(5);
      assert.equal(child.killed, true, 'the grace fallback kills a helper that ignores the quit view');
      assert.equal(child.killedWith, 'SIGTERM');
      f.controller.setEnabled(true);
      await settle(() => f.spawn.calls.length === 2);
      assert.equal(f.spawn.calls.length, 2, 'turning the switch back on spawns a fresh helper');
    } finally {
      await f.cleanup();
    }
  });

  it('stop waits for the quitting child to exit and resolves without SIGTERM', async () => {
    const f = await fixture({ quitGraceMs: 10 });
    try {
      f.controller.start();
      await settle(() => f.spawn.calls.length === 1);
      const child = f.spawn.children[0];
      const stopped = f.controller.stop();
      await settle();
      assert.equal(JSON.parse(String(f.mem.files.get(f.viewPath))).quit, true);
      child.exit(0);
      await stopped;
      assert.equal(child.killed, false, 'a graceful exit needs no SIGTERM');
      assert.equal(f.controller.status().active, false);
    } finally {
      await f.cleanup();
    }
  });

  it('dispose writes the quit view, leaves the exit to the grace timer and clears timers', async () => {
    const f = await fixture({ quitGraceMs: 10 });
    try {
      f.controller.start();
      await settle(() => f.spawn.calls.length === 1);
      const child = f.spawn.children[0];
      await f.controller.dispose();
      assert.equal(JSON.parse(String(f.mem.files.get(f.viewPath))).quit, true, 'the quit view is written before dispose resolves');
      assert.equal(child.killed, false, 'no SIGTERM before the grace period');
      assert.equal(f.controller.status().active, false);
      f.timers.advance(10);
      assert.equal(child.killed, true);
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

describe('menubar: crash recovery and fuse', () => {
  it('unexpected exits are retried with linear backoff up to MAX_RETRIES, then the controller fuses', async () => {
    const f = await fixture();
    try {
      f.controller.start();
      await settle(() => f.spawn.calls.length === 1);
      assert.equal(f.spawn.calls.length, 1);
      assert.equal(MAX_RETRIES, 5);
      for (let attempt = 1; attempt <= MAX_RETRIES; attempt += 1) {
        f.spawn.children[f.spawn.children.length - 1].exit(1);
        assert.equal(f.spawn.calls.length, attempt, `no respawn before the backoff timer (attempt ${String(attempt)})`);
        f.timers.advance(attempt * RETRY_BACKOFF_MS);
        await settle(() => f.spawn.calls.length === attempt + 1);
        assert.equal(f.spawn.calls.length, attempt + 1, `respawn after the backoff of attempt ${String(attempt)}`);
      }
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
      await settle(() => f.spawn.calls.length === 1);
      f.spawn.children[0].exit(0);
      f.timers.advance(10 * RETRY_BACKOFF_MS);
      assert.equal(f.spawn.calls.length, 1);
      assert.equal(f.controller.status().active, false);
    } finally {
      await f.cleanup();
    }
  });

  it('setEnabled(false) then setEnabled(true) clears the crash fuse and crash count', async () => {
    const f = await fixture();
    try {
      f.controller.start();
      await settle(() => f.spawn.calls.length === 1);
      assert.equal(MAX_RETRIES, 5);
      // Drive the helper over the crash budget so the controller fuses.
      for (let attempt = 1; attempt <= MAX_RETRIES; attempt += 1) {
        f.spawn.children[f.spawn.children.length - 1].exit(1);
        f.timers.advance(attempt * RETRY_BACKOFF_MS);
        await settle(() => f.spawn.calls.length === attempt + 1);
      }
      f.spawn.children[f.spawn.children.length - 1].exit(1);
      f.timers.advance(10 * RETRY_BACKOFF_MS);
      await settle();
      const callsAtFuse = f.spawn.calls.length;
      assert.equal(f.controller.status().active, false);
      f.controller.setEnabled(false);
      f.controller.setEnabled(true);
      await settle(() => f.spawn.calls.length === callsAtFuse + 1);
      assert.equal(f.spawn.calls.length, callsAtFuse + 1, 'toggling the switch restarts the fused helper');
      assert.equal(f.controller.status().active, true);
    } finally {
      await f.cleanup();
    }
  });

  it('a helper that ran stably for >= 30s resets the crash streak on its next exit', async () => {
    const f = await fixture();
    try {
      f.controller.start();
      await settle(() => f.spawn.calls.length === 1);
      // Burn MAX_RETRIES - 1 crashes with the default fake clock (no stable runs).
      for (let attempt = 1; attempt < MAX_RETRIES; attempt += 1) {
        f.spawn.children[f.spawn.children.length - 1].exit(1);
        f.timers.advance(attempt * RETRY_BACKOFF_MS);
        await f.controller.flush();
      }
      // Let the pending view throttle timers settle before measuring a stable run.
      f.timers.advance(VIEW_THROTTLE_MS * 2);
      await f.controller.flush();
      const child = f.spawn.children[f.spawn.children.length - 1];
      // Let the last helper run stably for 30 s, then exit unexpectedly once.
      f.timers.advance(30_000);
      child.exit(1);
      // The streak reset, so this exit is retried like a first crash (not fused).
      const callsBeforeRetry = f.spawn.calls.length;
      f.timers.advance(RETRY_BACKOFF_MS);
      await settle(() => f.spawn.calls.length === callsBeforeRetry + 1);
      assert.equal(f.spawn.calls.length, callsBeforeRetry + 1, 'a stable run resets the crash streak instead of fusing');
      assert.equal(f.controller.status().active, true);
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
    });
    try {
      controller.start();
      await settle();
      assert.equal(controller.status().active, false);
      assert.equal(warnings.length >= 1, true);
      assert.match(warnings[0], /spawn failed/);
    } finally {
      await controller.dispose();
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe('menubar: stdout line protocol and actions', () => {
  it('a stdout line {"action":"open:<id>"} opens dsh://open, publishes a focus event and clears the session', async () => {
    const f = await fixture();
    try {
      f.controller.start();
      await f.controller.flush();
      f.ledger.markUnread({ sessionId: 'sess-a', kind: 'approval', title: 'A' });
      f.spawn.children[0].emitStdout(`${JSON.stringify({ action: 'open:sess-a' })}\n`);
      await settle();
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

  it('open:<test session> settles the test entry, calls onCleared and raises DSH without a focus event', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-notify-menubar-open-test-'));
    const timers = fakeTimers();
    const spawn = spawnSpy();
    const mem = memoryFs();
    const ledger = createUnreadLedger({ now: () => timers.now() });
    const queue = new NoticeQueue({ bootId: 'boot-menubar-open-test' });
    let clearedCalls = 0;
    const controller = createMenubarController({
      dshHome: home,
      platform: 'darwin',
      enabled: true,
      pid: 889,
      spawnImpl: spawn.spawnImpl,
      unreadLedger: ledger,
      queue,
      onCleared: () => { clearedCalls += 1; },
      logger: { warn: () => {} },
      timers: { setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout },
      fs: mem.fs,
    });
    try {
      controller.start();
      await controller.flush();
      ledger.markUnread({ sessionId: 'dsh-notify-test', kind: 'approval', title: 'Test Notification' });
      ledger.markUnread({ sessionId: 'sess-real', kind: 'completed', title: 'Real' });
      spawn.children[0].emitStdout(`${JSON.stringify({ action: 'open:dsh-notify-test' })}\n`);
      await settle();
      const openCall = spawn.calls.find((call) => call.command === '/usr/bin/open');
      assert.ok(openCall, 'the DSH window is raised');
      assert.deepEqual(openCall.args, ['dsh://open']);
      assert.equal(ledger.get('dsh-notify-test'), undefined, 'the test entry is cleared');
      assert.equal(ledger.get('sess-real')?.kind, 'completed', 'a real unread session is untouched');
      // No focus event: the client must never try to open a synthetic session id.
      const payload = await queue.waitForEvents({ after: 0, timeoutMs: 0 });
      assert.equal(payload.events.some((event) => event.kind === 'focus'), false);
      assert.equal(clearedCalls, 1, 'onCleared refreshes the emptied view');
    } finally {
      await controller.dispose();
      await rm(home, { recursive: true, force: true });
    }
  });

  it('a stdout line {"action":"show-app"} (status button left click) opens dsh://open only', async () => {
    const f = await fixture();
    try {
      f.controller.start();
      await f.controller.flush();
      f.ledger.markUnread({ sessionId: 'sess-a', kind: 'approval', title: 'A' });
      f.spawn.children[0].emitStdout(`${JSON.stringify({ action: 'show-app' })}\n`);
      await settle();
      const openCall = f.spawn.calls.find((call) => call.command === '/usr/bin/open');
      assert.ok(openCall);
      assert.deepEqual(openCall.args, ['dsh://open']);
      assert.equal(openCall.options.stdio, 'ignore', 'open dsh:// uses stdio: ignore (no pipes)');
      assert.equal(f.controller.status().unreadCount, 1, 'the ledger is untouched');
      assert.equal(f.queue.currentSeq, 0);
    } finally {
      await f.cleanup();
    }
  });

  it('a stdout line {"action":"mark-all-read"} clears every unread session', async () => {
    const f = await fixture();
    try {
      f.controller.start();
      await f.controller.flush();
      f.ledger.markUnread({ sessionId: 'sess-a', kind: 'approval', title: 'A' });
      f.ledger.markUnread({ sessionId: 'sess-b', kind: 'completed', title: 'B' });
      f.spawn.children[0].emitStdout(`${JSON.stringify({ action: 'mark-all-read' })}\n`);
      await settle();
      assert.equal(f.controller.status().unreadCount, 0);
      assert.equal(f.ledger.count(), 0);
    } finally {
      await f.cleanup();
    }
  });

  it('a stdout line {"action":"toggle-enabled"} flips settings.enabled and broadcasts a settings event', async () => {
    const f = await fixture();
    try {
      f.controller.start();
      await f.controller.flush();
      assert.equal(f.settings.get().enabled, true);
      f.spawn.children[0].emitStdout(`${JSON.stringify({ action: 'toggle-enabled' })}\n`);
      await settle(() => f.settings.get().enabled === false);
      assert.equal(f.settings.get().enabled, false);
      assert.equal(f.broadcasts.length, 1);
      assert.equal(f.broadcasts[0].enabled, false);
      assert.equal(f.queue.currentSeq, 1, 'broadcastSettings published one settings event');
    } finally {
      await f.cleanup();
    }
  });

  it('malformed, unknown and blank stdout lines are ignored silently', async () => {
    const f = await fixture();
    try {
      f.controller.start();
      await f.controller.flush();
      f.ledger.markUnread({ sessionId: 'sess-a', kind: 'approval', title: 'A' });
      const child = f.spawn.children[0];
      child.emitStdout('{not json\n');
      child.emitStdout(`${JSON.stringify({ action: 'nope' })}\n`);
      child.emitStdout('\n');
      child.emitStdout(`${JSON.stringify({ action: 'open:' })}\n`);
      await settle();
      assert.equal(f.ledger.count(), 1, 'no action changed the ledger');
      assert.equal(f.controller.status().active, true);
    } finally {
      await f.cleanup();
    }
  });

  it('stderr chunks are logged (truncated) instead of being swallowed', async () => {
    const f = await fixture();
    try {
      f.controller.start();
      await settle(() => f.spawn.calls.length === 1);
      f.spawn.children[0].emitStderr('helpers: TypeError: boom\n');
      await settle();
      assert.equal(f.warnings.some((message) => message.includes('helper stderr') && message.includes('TypeError: boom')), true);
      f.spawn.children[0].emitStderr('x'.repeat(5000));
      await settle();
      const truncated = f.warnings.find((message) => message.includes('helper stderr') && message.includes('xxxx'));
      assert.ok(truncated !== undefined);
      assert.ok(truncated.length <= 2100, 'stderr chunk is truncated before logging');
    } finally {
      await f.cleanup();
    }
  });

  it('handleAction works without a running helper (direct dispatch)', async () => {
    const f = await fixture();
    try {
      f.ledger.markUnread({ sessionId: 'sess-a', kind: 'approval', title: 'A' });
      await f.controller.handleAction('open:sess-a');
      const openCall = f.spawn.calls.find((call) => call.command === '/usr/bin/open');
      assert.ok(openCall);
      assert.equal(f.ledger.count(), 0);
      await f.controller.handleAction('mark-all-read');
      await f.controller.handleAction('toggle-enabled');
      assert.equal(f.settings.get().enabled, false);
      await f.controller.handleAction('nope');
      await f.controller.handleAction('open:');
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
    });
    try {
      controller.start();
      await controller.flush();
      const view = JSON.parse(await readFile(join(home, STATE_DIR_NAME, MENUBAR_VIEW_FILE_NAME), 'utf8'));
      assert.equal(view.count, 0);
      assert.equal(view.i18n.openApp, 'Open DeepSeek Harness');
      assert.equal(typeof view.countText, 'string');
    } finally {
      await controller.dispose();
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
    });
    try {
      controller.start();
      await settle();
      assert.equal(controller.status().active, false);
      assert.match(warnings.join(' '), /no child handle/);
    } finally {
      await controller.dispose();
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
    });
    try {
      controller.start();
      assert.equal(spawn.calls.length, 0);
      assert.equal(controller.status().active, false);
      assert.match(warnings.join(' '), /helper not found/);
    } finally {
      await controller.dispose();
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
        on() { return this; },
        once(event, listener) { if (event === 'error') errorListener = listener; return this; },
      }),
      logger: { warn: (message) => warnings.push(message) },
      timers: { setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout },
      fs: memoryFs().fs,
    });
    try {
      controller.start();
      await settle(() => errorListener !== null);
      if (typeof errorListener === 'function') errorListener(new Error('spawn EPERM'));
      assert.equal(warnings.some((m) => m.includes('child error')), true);
      await controller.dispose();
      await controller.stop();
      assert.equal(controller.status().active, false);
    } finally {
      await controller.dispose();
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
      await controller.dispose();
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe('menubar: leftClick and showCount options (view builder + controller)', () => {
  it('buildMenubarView defaults leftClick to open-app and showCount to true', () => {
    const view = buildMenubarView({ count: 2, items: [] }, { privacyMode: false, locale: 'zh', enabled: true, now: () => 1 });
    assert.equal(view.leftClick, 'open-app');
    assert.equal(view.showCount, true);
    assert.equal(view.countText, ' 2');
  });

  it('buildMenubarView honours both leftClick values and any other value falls back to open-app', () => {
    const openMenu = buildMenubarView({ count: 1, items: [] }, { privacyMode: false, locale: 'zh', enabled: true, leftClick: 'open-menu', now: () => 1 });
    assert.equal(openMenu.leftClick, 'open-menu');
    const openApp = buildMenubarView({ count: 1, items: [] }, { privacyMode: false, locale: 'zh', enabled: true, leftClick: 'open-app', now: () => 1 });
    assert.equal(openApp.leftClick, 'open-app');
    for (const bad of ['open-settings', '', undefined, null, 42, 'OPEN-MENU']) {
      const view = buildMenubarView({ count: 1, items: [] }, { privacyMode: false, locale: 'zh', enabled: true, leftClick: bad, now: () => 1 });
      assert.equal(view.leftClick, 'open-app', `leftClick ${String(bad)} falls back to open-app`);
    }
  });

  it('showCount=false blanks countText while count, statusKey and canMarkAll stay intact', () => {
    for (const [count, expectedCountText] of [[0, ''], [1, ' 1'], [5, ' 5'], [99, ' 99'], [100, ' 99+']]) {
      const shown = buildMenubarView({ count, items: [] }, { privacyMode: false, locale: 'zh', enabled: true, showCount: true, now: () => 1 });
      assert.equal(shown.countText, expectedCountText, `count ${String(count)} with showCount=true`);
      const hidden = buildMenubarView({ count, items: [] }, { privacyMode: false, locale: 'zh', enabled: true, showCount: false, now: () => 1 });
      assert.equal(hidden.countText, '', `count ${String(count)} with showCount=false`);
      assert.equal(hidden.count, count, 'the numeric count is preserved for the menu');
      assert.equal(hidden.showCount, false);
      assert.equal(hidden.canMarkAll, count > 0, 'canMarkAll is still driven by count > 0');
      assert.equal(hidden.statusKey, count === 0 ? 'none' : count === 1 ? 'some' : 'many');
    }
  });

  it('paused reflects enabled===false and the view carries the localized pausedSuffix', () => {
    const pausedZh = buildMenubarView({ count: 1, items: [] }, { privacyMode: false, locale: 'zh', enabled: false, now: () => 1 });
    assert.equal(pausedZh.paused, true);
    assert.equal(pausedZh.i18n.pausedSuffix, '弹窗已暂停');
    const pausedEn = buildMenubarView({ count: 1, items: [] }, { privacyMode: false, locale: 'en', enabled: false, now: () => 1 });
    assert.equal(pausedEn.paused, true);
    assert.equal(pausedEn.i18n.pausedSuffix, 'desktop popups paused');
    const running = buildMenubarView({ count: 1, items: [] }, { privacyMode: false, locale: 'zh', enabled: true, now: () => 1 });
    assert.equal(running.paused, false);
    assert.equal(running.i18n.pausedSuffix, '弹窗已暂停', 'the suffix copy is present even while running');
  });

  it('the shipped locale dictionaries carry the pause / resume / pausedSuffix copy', async () => {
    const dictionaries = {};
    for (const language of ['zh', 'en']) {
      dictionaries[language] = JSON.parse(await readFile(new URL(`../../locale/${language}.json`, import.meta.url), 'utf8'));
    }
    assert.equal(dictionaries.zh['menubar.pause'], '暂停桌面弹窗');
    assert.equal(dictionaries.zh['menubar.resume'], '恢复桌面弹窗');
    assert.equal(dictionaries.zh['menubar.pausedSuffix'], '弹窗已暂停');
    assert.equal(dictionaries.en['menubar.pause'], 'Pause desktop popups');
    assert.equal(dictionaries.en['menubar.resume'], 'Resume desktop popups');
    assert.equal(dictionaries.en['menubar.pausedSuffix'], 'desktop popups paused');
    // Every i18n field the view builder emits is backed by a non-empty dictionary string.
    for (const language of ['zh', 'en']) {
      const view = buildMenubarView({ count: 2, items: [] }, { privacyMode: false, locale: language, enabled: true, now: () => 1 });
      for (const key of ['none', 'some', 'many', 'unknownSession', 'item', 'markAll', 'openApp', 'pause', 'resume', 'pausedSuffix']) {
        assert.equal(typeof view.i18n[key], 'string', `${language} i18n.${key}`);
        assert.ok(view.i18n[key].length > 0, `${language} i18n.${key} is non-empty`);
      }
    }
  });
});

describe('menubar: controller wiring of leftClick / showCount', () => {
  it('constructor leftClick / showCount reach the written view.json', async () => {
    const f = await fixture({ leftClick: 'open-menu', showCount: false });
    try {
      f.controller.start();
      await f.controller.flush();
      const view = JSON.parse(String(f.mem.files.get(f.viewPath)));
      assert.equal(view.leftClick, 'open-menu');
      assert.equal(view.showCount, false);
      assert.equal(view.countText, '');
      assert.equal(view.count, 0);
    } finally {
      await f.cleanup();
    }
  });

  it('the constructor defaults are open-app / true', async () => {
    const f = await fixture();
    try {
      f.controller.start();
      await f.controller.flush();
      const view = JSON.parse(String(f.mem.files.get(f.viewPath)));
      assert.equal(view.leftClick, 'open-app');
      assert.equal(view.showCount, true);
    } finally {
      await f.cleanup();
    }
  });

  it('updateConfig({ leftClick, showCount, enabled }) updates the view and the pause flag', async () => {
    const f = await fixture();
    try {
      f.controller.start();
      await f.controller.flush();
      f.controller.updateConfig({ leftClick: 'open-menu', showCount: false });
      await f.controller.flush();
      const menuView = JSON.parse(String(f.mem.files.get(f.viewPath)));
      assert.equal(menuView.leftClick, 'open-menu');
      assert.equal(menuView.showCount, false);
      assert.equal(menuView.countText, '');
      f.ledger.markUnread({ sessionId: 'sess-c', kind: 'approval', title: 'C' });
      f.controller.updateConfig({ leftClick: 'open-app', showCount: true, enabled: false });
      await f.controller.flush();
      const pausedView = JSON.parse(String(f.mem.files.get(f.viewPath)));
      assert.equal(pausedView.leftClick, 'open-app');
      assert.equal(pausedView.showCount, true);
      assert.equal(pausedView.countText, ' 1');
      assert.equal(pausedView.paused, true, 'enabled=false in updateConfig pauses the view');
      assert.equal(pausedView.i18n.pausedSuffix, '弹窗已暂停');
      // Invalid values leave the previous configuration in place.
      f.controller.updateConfig({ leftClick: 'nope', showCount: 'no' });
      await f.controller.flush();
      const unchanged = JSON.parse(String(f.mem.files.get(f.viewPath)));
      assert.equal(unchanged.leftClick, 'open-app');
      assert.equal(unchanged.showCount, true);
    } finally {
      await f.cleanup();
    }
  });

  it('buildView() reflects the current options without writing a file', async () => {
    const f = await fixture({ leftClick: 'open-menu', showCount: false });
    try {
      const view = f.controller.buildView();
      assert.equal(view.leftClick, 'open-menu');
      assert.equal(view.showCount, false);
      assert.equal(view.countText, '');
      f.controller.updateConfig({ leftClick: 'open-app', showCount: true });
      const next = f.controller.buildView();
      assert.equal(next.leftClick, 'open-app');
      assert.equal(next.showCount, true);
    } finally {
      await f.cleanup();
    }
  });

  it('toggle-enabled action only flips settings.enabled and leaves the unread ledger untouched', async () => {
    const f = await fixture();
    try {
      f.controller.start();
      await f.controller.flush();
      f.ledger.markUnread({ sessionId: 'sess-a', kind: 'approval', title: 'A' });
      const before = f.ledger.count();
      await f.controller.handleAction('toggle-enabled');
      assert.equal(f.settings.get().enabled, false, 'the popup master switch flips');
      assert.equal(f.ledger.count(), before, 'pausing the popups never clears the unread ledger');
      assert.equal(f.controller.status().unreadCount, before);
      assert.equal(f.broadcasts.length, 1);
      assert.equal(f.broadcasts[0].enabled, false, 'the updated settings document is broadcast');
      // The Host re-applies the settings to the controller after the write (syncMenubarFromSettings):
      // only then does the view show the paused suffix.
      f.controller.updateConfig({ enabled: f.settings.get().enabled });
      await f.controller.flush();
      const pausedView = JSON.parse(String(f.mem.files.get(f.viewPath)));
      assert.equal(pausedView.paused, true, 'the menu bar shows the paused state');
      await f.controller.handleAction('toggle-enabled');
      assert.equal(f.settings.get().enabled, true);
      assert.equal(f.ledger.count(), before, 'un-pausing keeps the ledger as well');
      f.controller.updateConfig({ enabled: f.settings.get().enabled });
      await f.controller.flush();
      const runningView = JSON.parse(String(f.mem.files.get(f.viewPath)));
      assert.equal(runningView.paused, false);
    } finally {
      await f.cleanup();
    }
  });
});

describe('menubar: shipped JXA asset click and paused-suffix source guards', () => {
  // The asset only runs inside osascript/JavaScriptCore (AppKit bridge), so the click
  // branches are guarded at the source level instead of executing them.
  /** @returns {Promise<string>} the shipped helper source. */
  async function helperSource() {
    return readFile(new URL('../../assets/menubar-darwin.js', import.meta.url), 'utf8');
  }

  it('the statusItemClicked: block reads viewState.leftClick and branches on open-menu', async () => {
    const source = await helperSource();
    assert.ok(source.includes("$.NSSelectorFromString($('statusItemClicked:'))"), 'the status item action selector is registered');
    assert.ok(source.includes("viewState = { leftClick: v.leftClick === 'open-menu' ? 'open-menu' : 'open-app' };"), 'applyView narrows leftClick from the view');
    const clickBlockStart = source.indexOf('var clickBlock = ObjC.block');
    const clickBlockEnd = source.indexOf('var menuBlock = ObjC.block');
    assert.ok(clickBlockStart > 0 && clickBlockEnd > clickBlockStart, 'the click block is present before the menu block');
    const clickBlock = source.slice(clickBlockStart, clickBlockEnd);
    // Left-click + open-menu pops the menu; plain left-click otherwise reports show-app.
    assert.ok(clickBlock.includes("if (viewState.leftClick === 'open-menu') {"), 'the click block branches on the configured left click');
    assert.ok(clickBlock.includes('statusItem.popUpStatusItemMenu(menu);'), 'open-menu pops the menu');
    assert.ok(clickBlock.includes("report('show-app');"), 'open-app reports show-app');
    // Right click and Control+left click always pop the menu.
    assert.ok(clickBlock.includes('$.NSEventTypeRightMouseUp'), 'right mouse up is detected');
    assert.ok(clickBlock.includes('$.NSEventTypeLeftMouseUp && ev.modifierFlags & $.NSEventModifierFlagControl'), 'Control+left click is detected');
    assert.ok(clickBlock.includes('if (right) {'), 'the right-click branch is checked before the left-click branch');
    const rightIndex = clickBlock.indexOf('if (right) {');
    const leftIndex = clickBlock.indexOf("if (viewState.leftClick === 'open-menu') {");
    assert.ok(rightIndex < leftIndex, 'a right click / Ctrl+left click always wins over leftClick');
    // The no-event fallback keeps the same leftClick branch.
    const noEvent = clickBlock.slice(clickBlock.indexOf('if (!ev || ev.isNil()) {'), clickBlock.indexOf('var right ='));
    assert.ok(noEvent.includes("if (viewState.leftClick === 'open-menu' && menu !== null) {"), 'the fallback honours leftClick');
    assert.ok(noEvent.includes("report('show-app');"), 'the fallback reports show-app');
  });

  it('applyView appends i18n.pausedSuffix to the header only while paused', async () => {
    const source = await helperSource();
    assert.ok(source.includes("if (v.paused === true && typeof i18n.pausedSuffix === 'string' && i18n.pausedSuffix !== '') {"), 'the suffix is gated on paused and a non-empty localized string');
    assert.ok(source.includes("headerText = headerText === '' ? i18n.pausedSuffix : headerText + ' \\u00b7 ' + i18n.pausedSuffix;"), 'the suffix joins the status line with a middle dot');
    assert.ok(source.includes("addRow(v.paused === true ? (i18n.resume || '') : (i18n.pause || ''), 'toggle-enabled', true);"), 'the toggle row switches between pause and resume copy');
  });

  it('the helper reads countText from the view (showCount is decided by the Host)', async () => {
    const source = await helperSource();
    assert.ok(source.includes("button.setTitle($(typeof v.countText === 'string' ? v.countText : ''));"), 'the badge text is exactly view.countText');
    assert.ok(!source.includes('v.showCount'), 'the helper never re-derives the count visibility itself');
  });
});

describe('menubar: graceful quit (v0.2.2)', () => {
  it('the quit view keeps the whole view and only adds quit:true', async () => {
    const f = await fixture({ quitGraceMs: 10 });
    try {
      f.controller.start();
      await f.controller.flush();
      f.ledger.markUnread({ sessionId: 'sess-q', kind: 'approval', title: 'Quit Me' });
      f.controller.refresh();
      await f.controller.flush();
      const stopped = f.controller.stop();
      await settle();
      const quitView = JSON.parse(String(f.mem.files.get(f.viewPath)));
      assert.equal(quitView.quit, true, 'the helper is told to quit through the view');
      assert.equal(quitView.count, 1, 'the rest of the view is preserved for the helper');
      assert.equal(quitView.items[0].title, 'Quit Me');
      assert.equal(quitView.i18n.openApp.length > 0, true, 'the localized copy stays in the quit view');
      assert.equal(quitView.leftClick, 'open-app');
      f.spawn.children[0].exit(0);
      await stopped;
      assert.equal(f.spawn.children[0].killed, false, 'a helper that honours the quit view is never SIGTERM-ed');
    } finally {
      await f.cleanup();
    }
  });

  it('setEnabled(false): a helper that exits within the grace window is not SIGTERM-ed and schedules no retry', async () => {
    const f = await fixture({ quitGraceMs: 20 });
    try {
      f.controller.start();
      await settle(() => f.spawn.calls.length === 1);
      const child = f.spawn.children[0];
      f.controller.setEnabled(false);
      await settle();
      assert.equal(JSON.parse(String(f.mem.files.get(f.viewPath))).quit, true);
      child.exit(0);
      f.timers.advance(10 * RETRY_BACKOFF_MS);
      await settle();
      assert.equal(child.killed, false, 'no SIGTERM when the helper exits by itself');
      assert.equal(f.spawn.calls.length, 1, 'no respawn after an intentional stop');
      assert.equal(f.timers.pending(), 0, 'the grace timer is cleared by the exit');
    } finally {
      await f.cleanup();
    }
  });

  it('dispose: a helper that exits within the grace window is not SIGTERM-ed and the grace timer is cleared', async () => {
    const f = await fixture({ quitGraceMs: 20 });
    try {
      f.controller.start();
      await settle(() => f.spawn.calls.length === 1);
      const child = f.spawn.children[0];
      await f.controller.dispose();
      child.exit(0);
      f.timers.advance(1000);
      assert.equal(child.killed, false, 'the exit cancelled the SIGTERM fallback');
      assert.equal(f.timers.pending(), 0, 'no timer survives the graceful exit');
    } finally {
      await f.cleanup();
    }
  });

  it('stop resolves on a close event too: a helper that closes within the grace window is not SIGTERM-ed', async () => {
    const f = await fixture({ quitGraceMs: 10 });
    try {
      f.controller.start();
      await settle(() => f.spawn.calls.length === 1);
      const child = f.spawn.children[0];
      const stopped = f.controller.stop();
      await settle();
      assert.equal(JSON.parse(String(f.mem.files.get(f.viewPath))).quit, true);
      child.close(0);
      await stopped;
      assert.equal(child.killed, false, 'a close within the grace window needs no SIGTERM');
      assert.equal(f.timers.pending(), 0, 'the grace timer is cleared by the close');
    } finally {
      await f.cleanup();
    }
  });

  it('an intentional stop is never counted as a crash: no retry timer, no menubar_crashed fault, no respawn', async () => {
    const f = await fixture({ quitGraceMs: 50 });
    try {
      f.controller.start();
      await settle(() => f.spawn.calls.length === 1);
      const child = f.spawn.children[0];
      f.controller.setEnabled(false);
      await settle();
      // The helper dies with a non-zero code while it was asked to quit.
      child.exit(1);
      f.timers.advance(10 * RETRY_BACKOFF_MS);
      await settle();
      assert.equal(f.spawn.calls.length, 1, 'an intentional stop never respawns the helper');
      assert.deepEqual(f.faults, [], 'no menubar_crashed fault is recorded');
      assert.equal(f.warnings.some((message) => message.includes('retrying')), false, 'no crash-retry warning is logged');
      assert.equal(f.timers.pending(), 0, 'no retry timer is left behind');
      assert.equal(f.controller.status().active, false);
    } finally {
      await f.cleanup();
    }
  });

  it('the quit grace timer is unref-ed so a quitting helper never keeps the Host alive', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-notify-menubar-unref-'));
    const base = fakeTimers();
    const handles = [];
    const timers = {
      setTimeout(fn, ms) {
        const handle = { id: base.setTimeout(fn, ms), ms, unrefed: false };
        handle.unref = () => { handle.unrefed = true; };
        handles.push(handle);
        return handle;
      },
      clearTimeout(handle) {
        base.clearTimeout(handle?.id);
      },
    };
    const spawn = spawnSpy();
    const controller = createMenubarController({
      dshHome: home,
      platform: 'darwin',
      enabled: true,
      quitGraceMs: 25,
      pid: 777,
      spawnImpl: spawn.spawnImpl,
      logger: { warn: () => {} },
      timers,
      fs: memoryFs().fs,
    });
    try {
      controller.start();
      await settle(() => spawn.calls.length === 1);
      controller.setEnabled(false);
      await settle();
      const grace = handles.find((handle) => handle.ms === 25);
      assert.ok(grace !== undefined, 'the grace timer was scheduled with quitGraceMs');
      assert.equal(grace.unrefed, true, 'the grace timer is unref-ed');
      // The helper never exits: the fallback still fires once the grace window elapses.
      base.advance(25);
      assert.equal(spawn.children[0].killed, true);
      assert.equal(spawn.children[0].killedWith, 'SIGTERM');
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe('menubar: shipped JXA helper graceful-quit source guard (v0.2.2)', () => {
  /** @returns {Promise<string>} the shipped helper source. */
  async function helperSource() {
    return readFile(new URL('../../assets/menubar-darwin.js', import.meta.url), 'utf8');
  }

  it('applyView handles v.quit === true before the signature dedupe: shut down through the shared shutdown()', async () => {
    const source = await helperSource();
    const applyStart = source.indexOf('function applyView(v) {');
    assert.ok(applyStart > 0, 'applyView exists');
    const quitIndex = source.indexOf('if (v.quit === true) {', applyStart);
    const sigIndex = source.indexOf('var sig = JSON.stringify(v);', applyStart);
    assert.ok(quitIndex > applyStart, 'applyView carries a v.quit === true branch');
    assert.ok(sigIndex > quitIndex, 'the quit branch precedes the JSON.stringify signature dedupe');
    const branch = source.slice(quitIndex, sigIndex);
    assert.ok(branch.includes('shutdown();'), 'the branch shuts the helper down through the shared shutdown()');
    assert.ok(branch.includes('return;'), 'the branch returns without applying the rest of the view');
    // shutdown() removes the helper's own status item, then terminates the app.
    const shutdownStart = source.indexOf('function shutdown() {');
    assert.ok(shutdownStart > 0, 'the helper carries a shared shutdown()');
    const shutdownBody = source.slice(shutdownStart, source.indexOf('\n  }', shutdownStart));
    const removeIndex = shutdownBody.indexOf('$.NSStatusBar.systemStatusBar.removeStatusItem(statusItem);');
    const terminateIndex = shutdownBody.indexOf('app.terminate($());');
    assert.ok(removeIndex > 0, 'shutdown removes the helper\'s own status item');
    assert.ok(terminateIndex > removeIndex, 'shutdown terminates the app after removing the item');
  });

  it('the helper never leaves a ghost icon: the status item is removed before termination', async () => {
    const source = await helperSource();
    const shutdownStart = source.indexOf('function shutdown() {');
    assert.ok(shutdownStart > 0, 'the helper carries a shared shutdown()');
    const body = source.slice(shutdownStart, source.indexOf('\n  }', shutdownStart));
    const removeIndex = body.indexOf('removeStatusItem(statusItem)');
    const terminateIndex = body.indexOf('app.terminate($())');
    assert.ok(removeIndex > 0 && terminateIndex > removeIndex, 'removeStatusItem runs before app.terminate');
  });
});

describe('menubar: helper instance identity and launch ordering (v0.2.2)', () => {
  /** A fake child that records spawn order and never exits on its own. */
  function orderedSpawn(order) {
    const calls = [];
    const spawnImpl = (command, args, options) => {
      calls.push({ command, args: [...args], options });
      order?.push('spawn');
      const child = { killed: false, kill() {}, unref() {}, on() { return child; }, once() { return child; } };
      return child;
    };
    return { calls, spawnImpl };
  }

  it('start() writes a non-quit view carrying the instanceId before spawning, and spawn args[5] matches it', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-notify-menubar-instance-'));
    const base = fakeTimers();
    const order = [];
    const writes = [];
    const spawn = orderedSpawn(order);
    const controller = createMenubarController({
      dshHome: home,
      platform: 'darwin',
      enabled: true,
      pid: 777,
      spawnImpl: spawn.spawnImpl,
      logger: { warn: () => {} },
      timers: { setTimeout: base.setTimeout, clearTimeout: base.clearTimeout },
      fs: {
        now: () => base.now(),
        writeFileAtomic: async (path, data) => {
          writes.push({ path, view: JSON.parse(data) });
          order.push(`write:${JSON.parse(data).quit === true ? 'quit' : 'view'}`);
        },
      },
    });
    try {
      controller.start();
      await settle(() => spawn.calls.length === 1);
      assert.equal(writes.length >= 1, true, 'the view is written before the helper spawns');
      const first = writes[0].view;
      assert.equal(typeof first.instanceId, 'string', 'the view carries the helper instance identity');
      assert.equal(first.instanceId.length, 8, 'the instance id is 8 characters (randomUUID().slice(0, 8))');
      assert.equal(first.quit === true, false, 'the first view is not a quit view');
      assert.equal(spawn.calls.length, 1);
      assert.equal(spawn.calls[0].args[5], first.instanceId, 'the helper receives its own instanceId as the third argument');
      assert.equal(spawn.calls[0].args[3], writes[0].path, 'the helper still receives the view path first');
      assert.deepEqual(order.slice(0, 2), ['write:view', 'spawn'], 'the fresh view lands before the helper starts');
      assert.equal(controller.buildView().instanceId, first.instanceId, 'buildView() carries the current instanceId');
      assert.equal(controller.status().active, true);
    } finally {
      await controller.dispose();
      await rm(home, { recursive: true, force: true });
    }
  });

  it('stop() then start() immediately: a late quit view never deactivates the new helper and the fresh view lands last', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-notify-menubar-race-'));
    const base = fakeTimers();
    const spawn = orderedSpawn();
    const writes = [];
    const files = new Map();
    const viewPath = join(home, STATE_DIR_NAME, MENUBAR_VIEW_FILE_NAME);
    let releaseQuit = null;
    let holdQuit = true;
    const controller = createMenubarController({
      dshHome: home,
      platform: 'darwin',
      enabled: true,
      pid: 777,
      quitGraceMs: 50,
      spawnImpl: spawn.spawnImpl,
      logger: { warn: () => {} },
      timers: { setTimeout: base.setTimeout, clearTimeout: base.clearTimeout },
      fs: {
        now: () => base.now(),
        writeFileAtomic: async (path, data) => {
          const view = JSON.parse(data);
          if (holdQuit && view.quit === true) {
            // Hold the quit view in flight so the test can order the writes itself.
            await new Promise((resolve) => { releaseQuit = resolve; });
          }
          writes.push(view);
          files.set(path, data);
        },
      },
    });
    try {
      controller.start();
      await settle(() => spawn.calls.length === 1);
      const firstId = JSON.parse(files.get(viewPath)).instanceId;
      assert.equal(spawn.calls[0].args[5], firstId, 'the first helper carries the first instance id');

      // Turn the helper off, then on again right away while the quit view is still on its way.
      controller.setEnabled(false);
      await settle(() => releaseQuit !== null);
      assert.equal(releaseQuit !== null, true, 'the quit view write is held in flight');
      controller.setEnabled(true);
      controller.setEnabled(true); // a repeated on is a no-op
      await settle();
      assert.equal(spawn.calls.length, 1, 'the new helper waits for the quit view to land');

      releaseQuit();
      await settle(() => spawn.calls.length === 2);
      const quitView = writes.find((view) => view.quit === true);
      assert.ok(quitView, 'the stopped instance got its quit view');
      assert.equal(quitView.instanceId, firstId, 'the quit view keeps the stopped instance identity');
      const last = JSON.parse(files.get(viewPath));
      assert.equal(last.quit === true, false, 'the final view on disk is the fresh non-quit view');
      assert.notEqual(last.instanceId, firstId, 'a fresh instance id is generated for the new helper');
      assert.equal(last.instanceId.length, 8);
      assert.equal(spawn.calls[1].args[5], last.instanceId, 'the new helper is spawned with the new instance id');
      assert.equal(writes[writes.length - 1].instanceId, last.instanceId, 'the fresh view is the last write');
      assert.equal(writes.some((view) => view.quit === true && view.instanceId === firstId), true);
      assert.equal(controller.status().active, true, 'the new helper stays active after the late quit view landed');
      assert.equal(spawn.calls.length, 2, 'exactly one new helper was spawned');
    } finally {
      holdQuit = false;
      await controller.dispose();
      await rm(home, { recursive: true, force: true });
    }
  });

  it('show-app clears the synthetic test entry from the ledger (with onCleared) but leaves real sessions unread', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-notify-menubar-show-app-'));
    const base = fakeTimers();
    const spawn = spawnSpy();
    const mem = memoryFs();
    const ledger = createUnreadLedger({ now: () => base.now() });
    const queue = new NoticeQueue({ bootId: 'boot-menubar-show-app' });
    let clearedCalls = 0;
    const controller = createMenubarController({
      dshHome: home,
      platform: 'darwin',
      enabled: true,
      pid: 889,
      spawnImpl: spawn.spawnImpl,
      unreadLedger: ledger,
      queue,
      onCleared: () => { clearedCalls += 1; },
      logger: { warn: () => {} },
      timers: { setTimeout: base.setTimeout, clearTimeout: base.clearTimeout },
      fs: mem.fs,
    });
    const viewPath = join(home, STATE_DIR_NAME, MENUBAR_VIEW_FILE_NAME);
    try {
      controller.start();
      await settle(() => spawn.children.length === 1);
      ledger.markUnread({ sessionId: TEST_SESSION_ID, kind: 'approval', title: '测试通知' });
      ledger.markUnread({ sessionId: 'sess-real', kind: 'completed', title: 'Real' });
      assert.equal(ledger.count(), 2);

      await controller.handleAction('show-app');
      assert.equal(ledger.get(TEST_SESSION_ID), undefined, 'the synthetic test entry is settled by the status-button click');
      assert.equal(ledger.get('sess-real')?.kind, 'completed', 'a real unread session is untouched by show-app');
      assert.equal(ledger.count(), 1);
      assert.equal(clearedCalls, 1, 'onCleared refreshes the emptied view');
      const openCall = spawn.calls.find((call) => call.command === '/usr/bin/open');
      assert.ok(openCall, 'the app is still raised');
      assert.deepEqual(openCall.args, ['dsh://open']);

      // A second show-app with no test entry does not call onCleared again.
      await controller.handleAction('show-app');
      assert.equal(clearedCalls, 1);
      assert.equal(ledger.get('sess-real')?.kind, 'completed');

      await controller.flush();
      const view = JSON.parse(String(mem.files.get(viewPath)));
      assert.equal(view.items.some((item) => item.sessionId === TEST_SESSION_ID), false, 'the view no longer lists the test entry');
      assert.equal(view.items.some((item) => item.sessionId === 'sess-real'), true, 'the real unread session stays in the view');
      assert.equal(view.count, 1);
    } finally {
      await controller.dispose();
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe('menubar: shipped JXA helper instance-identity source guards (v0.2.2)', () => {
  /** @returns {Promise<string>} the shipped helper source. */
  async function helperSource() {
    return readFile(new URL('../../assets/menubar-darwin.js', import.meta.url), 'utf8');
  }

  it('the helper reads its instance id from args[2] and owns a shared shutdown()', async () => {
    const source = await helperSource();
    assert.ok(source.includes("var myInstanceId = args && args[2] ? String(args[2]) : '';"), 'the helper reads the third argument as its instance id');
    const shutdownStart = source.indexOf('function shutdown() {');
    assert.ok(shutdownStart > 0, 'the helper carries a shared shutdown()');
    const body = source.slice(shutdownStart, source.indexOf('\n  }', shutdownStart));
    assert.ok(body.includes('$.NSStatusBar.systemStatusBar.removeStatusItem(statusItem);'), 'shutdown removes the status item');
    assert.ok(body.includes('app.terminate($());'), 'shutdown terminates the app');
  });

  it('pollOnce shuts down through shutdown() when the Host is gone', async () => {
    const source = await helperSource();
    const pollStart = source.indexOf('function pollOnce() {');
    assert.ok(pollStart > 0, 'pollOnce exists');
    const body = source.slice(pollStart, source.indexOf('\n  }', pollStart));
    const aliveCheck = body.indexOf('if (!processAlive(hostPid)) {');
    assert.ok(aliveCheck >= 0, 'pollOnce checks the Host pid');
    const branch = body.slice(aliveCheck, aliveCheck + 140);
    assert.ok(branch.includes('shutdown();'), 'a dead Host triggers the shared shutdown()');
    assert.ok(branch.includes('return;'), 'the tick stops after shutting down');
    assert.ok(!branch.includes('app.terminate'), 'pollOnce no longer calls app.terminate directly');
  });

  it('applyView honours a quit view only for its own instance and leaves when another instance owns the view', async () => {
    const source = await helperSource();
    const applyStart = source.indexOf('function applyView(v) {');
    const quitIndex = source.indexOf('if (v.quit === true) {', applyStart);
    const sigIndex = source.indexOf('var sig = JSON.stringify(v);', applyStart);
    assert.ok(applyStart > 0 && quitIndex > applyStart && sigIndex > quitIndex, 'the quit branch still precedes the signature dedupe');
    const branch = source.slice(quitIndex, sigIndex);
    assert.ok(branch.includes("if (myInstanceId === '' || !v.instanceId || v.instanceId === myInstanceId) {"), 'a quit view is honoured only by its own instance (or an identity-less view)');
    assert.ok(branch.includes('shutdown();'), 'the honoured quit view shuts down through shutdown()');
    assert.ok(source.includes("if (myInstanceId !== '' && typeof v.instanceId === 'string' && v.instanceId !== '' && v.instanceId !== myInstanceId) {"), 'a view owned by another instance makes this helper exit');
  });

  it('statKey includes the file inode so a rewrite with the same second and size is still noticed', async () => {
    const source = await helperSource();
    assert.ok(source.includes("var inode = info.objectForKey($('NSFileSystemFileNumber'));"), 'the stat key reads the inode');
    assert.ok(source.includes("return mt + ':' + sz + ':' + ino;"), 'the stat key includes the inode');
  });

  it('a leftover quit view at startup paints the empty bar instead of quitting', async () => {
    const source = await helperSource();
    assert.ok(source.includes('if (initial !== null && initial.quit === true) {'), 'the startup path detects a leftover quit view');
    assert.ok(source.includes("applyView({ count: 0, items: [], i18n: {}, countText: '', leftClick: 'open-app' });"), 'a leftover quit view paints the empty bar');
  });
});

describe('menubar: status().active covers the in-flight launch (v0.2.2)', () => {
  /** A mock child that records spawns and never exits on its own. */
  function activeSpawn(calls) {
    return (command, args, options) => {
      calls.push({ command, args: [...args], options });
      const child = { killed: false, kill() {}, unref() {}, on() { return child; }, once() { return child; } };
      return child;
    };
  }

  it('active is true while the fresh view is being written and stays true after the spawn', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-notify-menubar-active-'));
    const base = fakeTimers();
    const spawnCalls = [];
    let releaseWrite = null;
    let holdWrite = true;
    const controller = createMenubarController({
      dshHome: home,
      platform: 'darwin',
      enabled: true,
      pid: 777,
      spawnImpl: activeSpawn(spawnCalls),
      logger: { warn: () => {} },
      timers: { setTimeout: base.setTimeout, clearTimeout: base.clearTimeout },
      fs: {
        now: () => base.now(),
        writeFileAtomic: async () => {
          if (holdWrite) await new Promise((resolve) => { releaseWrite = resolve; });
        },
      },
    });
    try {
      assert.equal(controller.status().active, false, 'no helper is active before start');
      controller.start();
      await settle(() => releaseWrite !== null);
      assert.equal(releaseWrite !== null, true, 'the fresh view write is held in flight');
      assert.equal(spawnCalls.length, 0, 'the helper is not spawned before its view landed');
      assert.equal(controller.status().active, true, 'an in-flight launch counts as active');
      releaseWrite();
      await settle(() => spawnCalls.length === 1);
      assert.equal(spawnCalls.length, 1);
      assert.equal(controller.status().active, true, 'the spawned helper stays active');
    } finally {
      holdWrite = false;
      await controller.dispose();
      await rm(home, { recursive: true, force: true });
    }
  });

  it('active turns false as soon as the helper is stopped (during the quit write and after)', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-notify-menubar-active-stop-'));
    const base = fakeTimers();
    const spawnCalls = [];
    const views = [];
    let releaseQuit = null;
    let holdQuit = true;
    const controller = createMenubarController({
      dshHome: home,
      platform: 'darwin',
      enabled: true,
      pid: 777,
      quitGraceMs: 50,
      spawnImpl: activeSpawn(spawnCalls),
      logger: { warn: () => {} },
      timers: { setTimeout: base.setTimeout, clearTimeout: base.clearTimeout },
      fs: {
        now: () => base.now(),
        writeFileAtomic: async (path, data) => {
          const view = JSON.parse(data);
          views.push(view);
          if (holdQuit && view.quit === true) {
            await new Promise((resolve) => { releaseQuit = resolve; });
          }
        },
      },
    });
    try {
      controller.start();
      await settle(() => spawnCalls.length === 1);
      assert.equal(controller.status().active, true);

      controller.setEnabled(false);
      assert.equal(controller.status().active, false, 'setEnabled(false) reports inactive immediately');
      await settle(() => releaseQuit !== null);
      assert.equal(releaseQuit !== null, true, 'the quit view write is held in flight');
      assert.equal(controller.status().active, false, 'inactive while the quit view is still being written');
      releaseQuit();
      await settle(() => views.some((view) => view.quit === true));
      assert.equal(controller.status().active, false, 'inactive after the quit view landed');
      assert.equal(views[views.length - 1].quit, true);

      // Turning the switch back on reports active again from the moment the launch starts.
      controller.setEnabled(true);
      assert.equal(controller.status().active, true, 'an in-flight launch after re-enable counts as active');
      await settle(() => spawnCalls.length === 2);
      assert.equal(controller.status().active, true, 'the fresh helper stays active');

      holdQuit = false; // let the dispose quit view land
      await controller.dispose();
      assert.equal(controller.status().active, false, 'disposed is never active');
    } finally {
      holdQuit = false;
      await controller.dispose();
      await rm(home, { recursive: true, force: true });
    }
  });

  it('stop() reports inactive immediately and while the quit view is still being written', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-notify-menubar-active-stop2-'));
    const base = fakeTimers();
    const spawnCalls = [];
    let releaseQuit = null;
    const controller = createMenubarController({
      dshHome: home,
      platform: 'darwin',
      enabled: true,
      pid: 777,
      quitGraceMs: 10,
      spawnImpl: activeSpawn(spawnCalls),
      logger: { warn: () => {} },
      timers: { setTimeout: base.setTimeout, clearTimeout: base.clearTimeout },
      fs: {
        now: () => base.now(),
        writeFileAtomic: async (_path, data) => {
          if (JSON.parse(data).quit === true) await new Promise((resolve) => { releaseQuit = resolve; });
        },
      },
    });
    try {
      controller.start();
      await settle(() => spawnCalls.length === 1);
      const stopped = controller.stop();
      assert.equal(controller.status().active, false, 'stop() reports inactive immediately');
      await settle(() => releaseQuit !== null);
      assert.equal(controller.status().active, false, 'inactive while the quit view is still in flight');
      releaseQuit();
      // The mock child never exits by itself: fire the unref'd grace timer so stop() resolves.
      await settle(() => releaseQuit !== null);
      base.advance(10);
      await stopped;
      assert.equal(controller.status().active, false, 'inactive after stop() resolved');
    } finally {
      await controller.dispose();
      await rm(home, { recursive: true, force: true });
    }
  });
});
