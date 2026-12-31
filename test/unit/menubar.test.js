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
import { MENUBAR_VIEW_FILE_NAME, STATE_DIR_NAME } from '../../lib/shared/constants.js';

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
 * @param {{platform?: string, enabled?: boolean, masterEnabled?: boolean, privacyMode?: boolean, locale?: string}} [opts] - options.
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
      assert.equal(f.spawn.calls.length, 1);
    } finally {
      await f.cleanup();
    }
  });

  it('setEnabled(false) stops the helper with SIGTERM and setEnabled(true) starts a new one', async () => {
    const f = await fixture();
    try {
      f.controller.start();
      const child = f.spawn.children[0];
      f.controller.setEnabled(false);
      assert.equal(child.killed, true, 'the helper is killed with SIGTERM immediately');
      assert.equal(child.killedWith, 'SIGTERM');
      assert.equal(f.controller.status().active, false);
      f.controller.setEnabled(true);
      assert.equal(f.spawn.calls.length, 2, 'turning the switch back on spawns a fresh helper');
    } finally {
      await f.cleanup();
    }
  });

  it('stop kills the child with SIGTERM and resolves', async () => {
    const f = await fixture();
    try {
      f.controller.start();
      const child = f.spawn.children[0];
      await f.controller.stop();
      assert.equal(child.killed, true);
      assert.equal(child.killedWith, 'SIGTERM');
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

  it('setEnabled(false) then setEnabled(true) clears the crash fuse and crash count', async () => {
    const f = await fixture();
    try {
      f.controller.start();
      assert.equal(MAX_RETRIES, 5);
      // Drive the helper over the crash budget so the controller fuses.
      for (let attempt = 1; attempt <= MAX_RETRIES; attempt += 1) {
        f.spawn.children[f.spawn.children.length - 1].exit(1);
        f.timers.advance(attempt * RETRY_BACKOFF_MS);
        await f.controller.flush();
      }
      f.spawn.children[f.spawn.children.length - 1].exit(1);
      f.timers.advance(10 * RETRY_BACKOFF_MS);
      const callsAtFuse = f.spawn.calls.length;
      assert.equal(f.controller.status().active, false);
      f.controller.setEnabled(false);
      f.controller.setEnabled(true);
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
      await new Promise((resolve) => setImmediate(resolve));
      await f.controller.flush();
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
      assert.equal(controller.status().active, false);
      assert.equal(warnings.length >= 1, true);
      assert.match(warnings[0], /spawn failed/);
    } finally {
      controller.dispose();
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
        on() { return this; },
        once(event, listener) { if (event === 'error') errorListener = listener; return this; },
      }),
      logger: { warn: (message) => warnings.push(message) },
      timers: { setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout },
      fs: memoryFs().fs,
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
