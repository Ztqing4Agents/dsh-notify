import assert from 'node:assert/strict';
import { test } from 'node:test';

import { asBusMessage, createBus, BUS_CHANNEL } from '../../src/client/domains/transport/bus.ts';
import { createSessionWatcher, readHostSessionKey } from '../../src/client/domains/delivery/session-watcher.ts';
import { createAppRuntime, COMPAT_HINT_UNKNOWN_HOST, COMPAT_MALFORMED_THRESHOLD, DEBUG_GLOBAL, TEST_IDLE_MS_KEY, TEST_SESSION_KEY } from '../../src/client/app/runtime.ts';
import { createI18n } from '../../src/client/shared/i18n.ts';
import { isVersionAboveSupported, normalizeHealth, normalizeSettings, normalizeStreamPayload } from '../../src/client/shared/validate.ts';
import { decideNotice, createAttentionGate } from '../../src/client/domains/delivery/attention-gate.ts';
import { fakeClock, flush, makeChannelHub, makeSettings, makeShow, spyNotification, until } from './helpers.mjs';

const en = createI18n('en');
const BOOT_A = 'boot-aaaaaaaaaaaaaaaa';

/* ------------------------------------------------------------------ bus */

test('bus: messages are validated, posted to the same channel, and closed cleanly', () => {
  const hub = makeChannelHub();
  const a = createBus({ Channel: hub.HubChannel, windowId: 'win-a' });
  const b = createBus({ Channel: hub.HubChannel, windowId: 'win-b' });
  assert.equal(a.available, true);
  assert.equal(BUS_CHANNEL, 'dsh-notify-bus');
  const seenA = [];
  const seenB = [];
  a.subscribe((m) => seenA.push(m));
  b.subscribe((m) => seenB.push(m));
  b.post({ type: 'state', role: 'leader', bootId: BOOT_A, seq: 3, pendingCount: 1, activeKeys: ['k'], badgeCount: 1 });
  assert.equal(seenA.length, 1);
  assert.equal(seenB.length, 0, 'the sender does not receive its own message');
  assert.equal(seenA[0].v, 1);
  assert.equal(seenA[0].windowId, 'win-b');
  assert.equal(seenA[0].type, 'state');
  assert.equal(seenA[0].badgeCount, 1);
  assert.deepEqual(seenA[0].activeKeys, ['k']);

  b.post({ type: 'notification-shown', key: 'k', sessionId: 's', tag: 'dsh-notify:k' });
  b.post({ type: 'notification-withdrawn', key: 'k', reason: 'return' });
  b.post({ type: 'settings', settings: makeSettings({ privacyMode: true }) });
  assert.deepEqual(seenA.map((m) => m.type), ['state', 'notification-shown', 'notification-withdrawn', 'settings']);
  a.close();
  a.close();
  assert.equal(hub.instances[0].closed, true);
  assert.equal(hub.instances[0].onmessage, null);
  // After close: no posts, no delivery, subscribe is a no-op returning a disposer.
  const off = a.subscribe(() => assert.fail('closed bus must not deliver'));
  a.post({ type: 'notification-withdrawn', key: 'k', reason: 'late' });
  off();
  assert.equal(seenA.length, 4);
});

test('bus: malformed inbound messages are dropped, a throwing listener does not break others', () => {
  const hub = makeChannelHub();
  const a = createBus({ Channel: hub.HubChannel, windowId: 'a' });
  const b = createBus({ Channel: hub.HubChannel, windowId: 'b' });
  const got = [];
  a.subscribe(() => { throw new Error('listener boom'); });
  a.subscribe((m) => got.push(m.type));
  const raw = hub.instances[0];
  for (const bad of [null, 42, 'str', {}, { v: 2, windowId: 'b', type: 'state' }, { v: 1, type: 'state' }, { v: 1, windowId: 'b', type: 'unknown' }, { v: 1, windowId: 'b', type: 'notification-shown' }, { v: 1, windowId: 'b', type: 'notification-withdrawn', key: 1 }, { v: 1, windowId: 'b', type: 'state', role: 'boss' }, { v: 1, windowId: 'b', type: 'state', role: 'leader', bootId: 'x', seq: '1', pendingCount: 0, badgeCount: 0, activeKeys: [] }]) {
    raw.onmessage({ data: bad });
  }
  assert.equal(got.length, 0, 'nothing malformed reaches listeners');
  b.post({ type: 'notification-withdrawn', key: 'k', reason: 'x' });
  assert.deepEqual(got, ['notification-withdrawn'], 'the second listener still received the valid message');
  assert.equal(asBusMessage({ v: 1, windowId: 'b', type: 'state', role: 'leader', bootId: 'x', seq: 1, pendingCount: 0, badgeCount: 0, activeKeys: [1, 'k'] }).activeKeys.length, 1);
  a.close();
  b.close();
});

test('bus: without BroadcastChannel it degrades to a no-op (no throw, posts dropped)', () => {
  class Broken {
    constructor() {
      throw new Error('not supported');
    }
  }
  const none = createBus({ Channel: undefined, windowId: 'a' });
  // In Node there is a real BroadcastChannel, so exercise the broken ctor explicitly.
  const broken = createBus({ Channel: Broken, windowId: 'a' });
  assert.equal(broken.available, false);
  assert.doesNotThrow(() => broken.post({ type: 'notification-withdrawn', key: 'k', reason: 'r' }));
  const off = broken.subscribe(() => {});
  off();
  broken.close();
  broken.close();
  // Undefined global gracefully unavailable is covered by the resolver returning null.
  assert.equal(typeof none.available, 'boolean');
  none.close();
});

/* ------------------------------------------------------------------ session watcher */

/** A fake host observable with invalidation listeners. */
function fakeObservable(initial) {
  let key = initial;
  const listeners = new Set();
  const subs = { subscribed: 0, unsubscribed: 0 };
  return {
    subs,
    fire() {
      for (const fn of [...listeners]) fn();
    },
    setKey(next) {
      key = next;
    },
    observable: {
      getSnapshot: () => (key === undefined ? undefined : { key }),
      subscribe(fn) {
        subs.subscribed += 1;
        listeners.add(fn);
        return () => {
          subs.unsubscribed += 1;
          listeners.delete(fn);
        };
      },
    },
    listenerCount: () => listeners.size,
  };
}

function fakeWindow() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    fire(type) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn({ type });
    },
    total() {
      let sum = 0;
      for (const set of listeners.values()) sum += set.size;
      return sum;
    },
  };
}

function fakeDoc(focused = true) {
  const win = fakeWindow();
  const state = { focused };
  return {
    addEventListener: win.addEventListener,
    removeEventListener: win.removeEventListener,
    fire: win.fire,
    total: win.total,
    hasFocus: () => state.focused,
    setFocused(value) { state.focused = value; },
  };
}

test('session watcher: initial read, no change callback for the first value, presence reported once', () => {
  const obs = fakeObservable('session-1');
  const win = fakeWindow();
  const doc = fakeDoc(true);
  const reports = [];
  const changes = [];
  const watcher = createSessionWatcher({
    ctx: { uiSession: { adapter: { current: obs.observable } } },
    window: win,
    document: doc,
    windowId: 'win-1',
    reportPresence: (r) => reports.push(r),
    onSessionChange: (k) => changes.push(k),
  });
  watcher.start();
  assert.equal(watcher.subscribed, true);
  assert.equal(watcher.currentKey, 'session-1');
  assert.deepEqual(changes, []);
  assert.deepEqual(reports, [{ windowId: 'win-1', focused: true, activeSessionId: 'session-1' }]);
  // Invalidation without a value change: no change callback and no duplicate report.
  obs.fire();
  assert.deepEqual(changes, []);
  assert.equal(reports.length, 1);
  // A real switch reports once.
  obs.setKey('session-2');
  obs.fire();
  obs.fire();
  assert.deepEqual(changes, ['session-2']);
  assert.equal(watcher.currentKey, 'session-2');
  assert.deepEqual(reports.at(-1), { windowId: 'win-1', focused: true, activeSessionId: 'session-2' });
  assert.equal(reports.length, 2);
});

test('session watcher: focus, blur and visibilitychange re-evaluate presence, deduplicated', () => {
  const obs = fakeObservable('session-1');
  const win = fakeWindow();
  const doc = fakeDoc(true);
  const reports = [];
  const watcher = createSessionWatcher({
    ctx: { uiSession: { adapter: { current: obs.observable } } },
    window: win,
    document: doc,
    windowId: 'win-1',
    reportPresence: (r) => reports.push(r),
  });
  watcher.start();
  assert.equal(reports.length, 1);
  doc.setFocused(false);
  win.fire('blur');
  win.fire('blur');
  assert.equal(reports.length, 2);
  assert.equal(reports.at(-1).focused, false);
  doc.setFocused(true);
  win.fire('focus');
  doc.fire('visibilitychange'); // same state again: deduplicated
  assert.equal(reports.length, 3);
  assert.equal(reports.at(-1).focused, true);
});

test('session watcher: dispose unsubscribes uiSession and removes window/document listeners (idempotent)', () => {
  const obs = fakeObservable('session-1');
  const win = fakeWindow();
  const doc = fakeDoc(true);
  const watcher = createSessionWatcher({
    ctx: { uiSession: { adapter: { current: obs.observable } } },
    window: win,
    document: doc,
    windowId: 'win-1',
    reportPresence: () => {},
  });
  watcher.start();
  assert.equal(obs.listenerCount(), 1);
  assert.equal(win.total(), 2);
  assert.equal(doc.total(), 1);
  watcher.dispose();
  assert.equal(watcher.unsubscribed, true);
  assert.equal(obs.subs.unsubscribed, 1);
  assert.equal(obs.listenerCount(), 0);
  assert.equal(win.total(), 0);
  assert.equal(doc.total(), 0);
  watcher.dispose();
  assert.equal(obs.subs.unsubscribed, 1);
  // Invalidation after dispose does nothing.
  obs.setKey('session-2');
  obs.fire();
  assert.equal(watcher.currentKey, 'session-1');
});

test('session watcher: missing uiSession or a throwing subscribe is reported and harmless', () => {
  const notes = [];
  const a = createSessionWatcher({ ctx: {}, window: fakeWindow(), document: fakeDoc(), windowId: 'w', reportPresence: () => {}, onDiagnostic: (m) => notes.push(m) });
  a.start();
  assert.equal(a.subscribed, false);
  assert.equal(a.currentKey, null);
  assert.ok(notes.includes('uiSession-unavailable'));
  a.dispose();
  assert.equal(a.unsubscribed, false);

  const b = createSessionWatcher({
    ctx: { uiSession: { adapter: { current: { getSnapshot: () => ({ key: 'k' }), subscribe: () => { throw new Error('inactive'); } } } } },
    window: fakeWindow(),
    document: fakeDoc(),
    windowId: 'w',
    reportPresence: () => {},
    onDiagnostic: (m) => notes.push(m),
  });
  b.start();
  assert.equal(b.subscribed, false);
  assert.ok(notes.includes('uiSession-subscribe-failed'));
  assert.equal(b.currentKey, 'k');
  b.dispose();

  const throwingObservable = {
    getSnapshot: () => { throw new Error('inactive'); },
    subscribe: () => () => {},
  };
  const c = createSessionWatcher({
    ctx: { uiSession: { adapter: { current: throwingObservable } } },
    window: fakeWindow(),
    document: fakeDoc(),
    windowId: 'w',
    reportPresence: () => {},
    onDiagnostic: (m) => notes.push(m),
  });
  c.start();
  assert.equal(c.currentKey, null);
  c.dispose();
});

test('session watcher: an exception in reportPresence or onSessionChange does not escape', () => {
  const obs = fakeObservable('session-1');
  const notes = [];
  const watcher = createSessionWatcher({
    ctx: { uiSession: { adapter: { current: obs.observable } } },
    window: fakeWindow(),
    document: fakeDoc(),
    windowId: 'w',
    reportPresence: () => { throw new Error('busy'); },
    onSessionChange: () => { throw new Error('handler boom'); },
    onDiagnostic: (m) => notes.push(m),
  });
  watcher.start();
  assert.ok(notes.includes('presence-report-failed'));
  obs.setKey('session-2');
  assert.doesNotThrow(() => obs.fire());
  assert.ok(notes.includes('session-change-handler-failed'));
  watcher.dispose();
});

test('readHostSessionKey reads getSnapshot().key and tolerates undefined', () => {
  assert.equal(readHostSessionKey({ uiSession: { adapter: { current: { getSnapshot: () => ({ key: 'abc' }), subscribe: () => () => {} } } } }), 'abc');
  assert.equal(readHostSessionKey({ uiSession: { adapter: { current: { getSnapshot: () => undefined, subscribe: () => () => {} } } } }), null);
  assert.equal(readHostSessionKey({}), null);
});

/* ------------------------------------------------------------------ runtime composition */

/**
 * In-memory Host + fetch fake for the runtime tests. `handlers` holds scripted
 * responses per route; `events` returns queued payloads or blocks until `pushEvent`.
 */
function makeHost() {
  const state = {
    settings: makeSettings(),
    bootId: BOOT_A,
    seq: 10,
    pendingCount: 0,
    calls: [],
    presence: [],
    failHealth: false,
    failSettingsWrite: false,
    failTest: false,
    // Undefined keeps /health free of the Phase 4 host-version fields (older-host shape).
    hostVersion: undefined,
    supportedHosts: undefined,
    menubar: undefined,
    mutedSessionTitles: undefined,
    mutedSessionWorkspaces: undefined,
    // Optional scripted /health response hook: (index) => Promise<healthBody> | healthBody.
    onHealth: undefined,
  };
  const waiters = [];
  const queued = [];
  let healthIndex = 0;
  const host = {
    state,
    /** Queue one payload for the next (or a waiting) events request. */
    pushEvent(payload) {
      const waiter = waiters.shift();
      if (waiter !== undefined) waiter(payload);
      else queued.push(payload);
    },
    /** Scripted response for /events after the queue is empty. */
    holdEvents: false,
    fetch: async (url, init) => {
      state.calls.push({ url, method: init?.method ?? 'GET', body: init?.body });
      const json = (status, body) => new Response(JSON.stringify(body), { status });
      if (url === '/api/dsh-notify/health') {
        if (state.failHealth) return json(500, { ok: false, error: { code: 'E_INTERNAL', message: 'down' } });
        const index = healthIndex;
        healthIndex += 1;
        const scripted = typeof state.onHealth === 'function' ? await state.onHealth(index) : undefined;
        if (scripted !== undefined) return json(200, scripted);
        return json(200, {
          ok: true,
          version: '0.1.0',
          platform: 'darwin',
          desktop: true,
          bootId: state.bootId,
          seq: state.seq,
          pendingCount: state.pendingCount,
          faults: [],
          ...(state.hostVersion !== undefined ? { hostVersion: state.hostVersion } : {}),
          ...(state.supportedHosts !== undefined ? { supportedHosts: state.supportedHosts } : {}),
          ...(state.menubar !== undefined ? { menubar: state.menubar } : {}),
          ...(state.mutedSessionTitles !== undefined ? { mutedSessionTitles: state.mutedSessionTitles } : {}),
          ...(state.mutedSessionWorkspaces !== undefined ? { mutedSessionWorkspaces: state.mutedSessionWorkspaces } : {}),
        });
      }
      if (url === '/api/dsh-notify/settings') {
        if (init?.method === 'POST') {
          if (state.failSettingsWrite) return json(422, { ok: false, error: { code: 'E_INVALID_SETTINGS', message: 'invalid' } });
          const patch = JSON.parse(init.body);
          state.settings = makeSettings({ ...state.settings, ...patch, events: { ...state.settings.events, ...(patch.events ?? {}) } });
          return json(200, state.settings);
        }
        return json(200, state.settings);
      }
      if (url === '/api/dsh-notify/test' && init?.method === 'POST') {
        if (state.failTest) return json(400, { ok: false, error: { code: 'E_BAD_REQUEST', message: 'bad kind' } });
        const body = JSON.parse(init.body);
        return json(200, { ok: true, seq: state.seq, key: 'dsh-notify-test', notice: body.kind, tag: 'dsh-notify:dsh-notify-test', withdrawAfterMs: null });
      }
      if (url.startsWith('/api/dsh-notify/events')) {
        if (queued.length > 0) return json(200, queued.shift());
        // An idle long-poll that the abort can cancel; pushing an event resolves it with a
        // real Response, exactly like fetch would.
        return new Promise((resolve, reject) => {
          waiters.push((payload) => resolve(json(200, payload)));
          init.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        });
      }
      if (url === '/api/dsh-notify/presence') {
        const report = JSON.parse(init.body);
        state.presence.push(report);
        return json(200, { ok: true, ...report, withdrawn: false });
      }
      if (url === '/api/dsh-notify/focus') {
        return json(501, { ok: false, error: { code: 'E_NOT_IMPLEMENTED', message: 'focus assist only on Windows Desktop (Phase 4)' } });
      }
      return json(404, { ok: false, error: { code: 'E_NOT_FOUND', message: 'no such route' } });
    },
  };
  return host;
}

/** Build a runtime over the in-memory host with a fresh hub, spy Notification and fake navigator. */
async function bootRuntime(host, options = {}) {
  const hub = makeChannelHub();
  const spy = options.spy ?? spyNotification();
  const locks = options.locks ?? makeSingleLocks();
  const clock = options.clock ?? fakeClock();
  const win = options.window ?? fakeWindow();
  const doc = options.document ?? fakeDoc(true);
  // `navLocks: null` explicitly means "this navigator has no locks manager".
  const navLocks = options.navLocks === undefined ? locks : options.navLocks;
  const navigator = {
    locks: navLocks,
    language: options.language ?? 'en-US',
  };
  const obs = options.observable ?? fakeObservable(options.sessionKey ?? 'session-1');
  const opened = [];
  const ctx = {
    uiSession: { adapter: { current: obs.observable } },
    uiWorkspace: { openSession: (id) => opened.push(id) },
  };
  const runtime = createAppRuntime({
    ctx,
    fetch: host.fetch,
    getNotificationCtor: () => spy.SpyNotification,
    navigator,
    Channel: hub.HubChannel,
    window: win,
    document: doc,
    timers: options.timers,
    now: options.now ?? clock.now,
    windowId: options.windowId ?? 'win-1',
    locale: options.locale ?? 'en',
  });
  return { runtime, hub, spy, locks, clock, win, doc, navigator, obs, opened, ctx };
}

/** A Web Locks fake whose request resolves when the lock is free; dispose aborts. */
function makeSingleLocks() {
  let held = false;
  const queue = [];
  return {
    release() {
      held = false;
      const next = queue.shift();
      if (next !== undefined) next();
    },
    request(name, opts, cb) {
      return new Promise((resolve, reject) => {
        const start = () => {
          held = true;
          cb().then(resolve, reject);
        };
        if (opts?.signal?.aborted) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        if (held) queue.push(start);
        else start();
      });
    },
  };
}

test('runtime: handshake reads health+settings, becomes leader, shows one approval notification (no icon)', async () => {
  const host = makeHost();
  const env = await bootRuntime(host);
  await until(() => env.runtime.diag.ready && env.runtime.diag.state().role === 'leader', 2000, 'runtime ready and leader');
  assert.equal(env.runtime.diag.state().bootId, BOOT_A);
  assert.equal(env.runtime.diag.state().seq, 10);
  assert.equal(env.runtime.diag.settings.menubarLeftClick, 'open-app');
  // The long-poll started from the baseline cursor with the boot id.
  await until(() => host.state.calls.some((c) => c.url.startsWith('/api/dsh-notify/events')), 2000, 'first poll');
  const poll = host.state.calls.find((c) => c.url.startsWith('/api/dsh-notify/events'));
  assert.equal(poll.url, `/api/dsh-notify/events?after=10&boot=${BOOT_A}&timeout=25`);
  // An event arrives.
  host.pushEvent({ bootId: BOOT_A, seq: 11, pendingCount: 1, events: [makeShow({ seq: 11, detail: 'rm -rf build', sessionTitle: 'Build' })] });
  await until(() => env.spy.state.constructed.length === 1, 2000, 'notification shown');
  const n = env.spy.state.constructed[0];
  assert.equal(n.title, 'Approval requested · Build');
  assert.equal(n.options.body, 'rm -rf build');
  assert.deepEqual(Object.keys(n.options).sort(), ['body', 'renotify', 'silent', 'tag']);
  assert.equal('icon' in n.options, false);
  assert.equal(n.options.silent, false);
  assert.equal(n.options.tag, 'dsh-notify:session-a');
  assert.equal(env.runtime.diag.state().showCount, 1);
  assert.deepEqual(env.runtime.diag.state().activeKeys, ['session-a']);
  assert.equal(env.runtime.diag.state().pendingCount, 1);
  assert.equal(env.runtime.diag.state().badgeCount, 1, 'the derived pending counter follows the pending count');
  runtime_dispose(env);
});

/** Dispose helper that also releases a held lock. */
function runtime_dispose(env) {
  env.runtime.dispose();
  env.locks.release?.();
}

test('runtime: a cold start with queued history at the same cursor emits nothing', async () => {
  const host = makeHost();
  host.state.seq = 20;
  host.state.pendingCount = 2;
  const env = await bootRuntime(host);
  await until(() => env.runtime.diag.ready && env.runtime.diag.state().role === 'leader', 2000, 'ready');
  await until(() => host.state.calls.some((c) => c.url.startsWith('/api/dsh-notify/events')), 2000, 'first poll');
  assert.equal(env.runtime.diag.state().badgeCount, 2, 'the baseline pending count syncs the derived counter');
  assert.equal(env.spy.state.constructed.length, 0, 'no historical notification is replayed');
  assert.equal(env.runtime.diag.state().showCount, 0);
  runtime_dispose(env);
});

test('runtime: a focus event switches the window to the Session via the click handler path', async () => {
  const host = makeHost();
  const env = await bootRuntime(host);
  await until(() => env.runtime.diag.ready && env.runtime.diag.state().role === 'leader', 2000, 'ready');
  host.pushEvent({ bootId: BOOT_A, seq: 11, pendingCount: 0, events: [{ seq: 11, time: 1, kind: 'focus', sessionId: 'session-z' }] });
  await until(() => env.opened.length === 1, 2000, 'session opened from the focus event');
  assert.deepEqual(env.opened, ['session-z'], 'uiWorkspace.openSession is called with the requested session');
  assert.equal(env.spy.state.constructed.length, 0, 'a focus event never constructs a notification');
  runtime_dispose(env);
});

test('runtime: a malformed focus event (missing sessionId) is dropped as a structural anomaly', async () => {
  const host = makeHost();
  const env = await bootRuntime(host);
  await until(() => env.runtime.diag.ready && env.runtime.diag.state().role === 'leader', 2000, 'ready');
  host.pushEvent({ bootId: BOOT_A, seq: 11, pendingCount: 0, events: [{ seq: 11, time: 1, kind: 'focus' }] });
  await until(() => env.runtime.diag.state().malformedEvents >= 1, 2000, 'malformed event counted');
  assert.equal(env.opened.length, 0);
  runtime_dispose(env);
});

test('runtime: menubar status from /health is exposed in the state snapshot, and absent keeps null', async () => {
  const host = makeHost();
  host.state.menubar = { supported: true, enabled: true, active: true, unreadCount: 3 };
  const env = await bootRuntime(host);
  await until(() => env.runtime.diag.ready, 2000, 'ready');
  assert.deepEqual(env.runtime.diag.state().menubar, { supported: true, enabled: true, active: true, unreadCount: 3 });
  runtime_dispose(env);

  const host2 = makeHost();
  const env2 = await bootRuntime(host2);
  await until(() => env2.runtime.diag.ready, 2000, 'ready');
  assert.equal(env2.runtime.diag.state().menubar, null, 'an older Host without the field keeps null');
  runtime_dispose(env2);
});

test('runtime: withdraw event closes the shown notification and clears the pending counter', async () => {
  const host = makeHost();
  const env = await bootRuntime(host);
  await until(() => env.runtime.diag.ready && env.runtime.diag.state().role === 'leader', 2000, 'ready');
  host.pushEvent({ bootId: BOOT_A, seq: 11, pendingCount: 1, events: [makeShow({ seq: 11 })] });
  await until(() => env.spy.state.constructed.length === 1, 2000, 'shown');
  const n = env.spy.state.constructed[0];
  host.pushEvent({ bootId: BOOT_A, seq: 12, pendingCount: 0, events: [{ seq: 12, time: 1, kind: 'withdraw', key: 'session-a', sessionId: 'session-a', tag: 'dsh-notify:session-a', reason: 'settled' }] });
  await until(() => n.closed, 2000, 'closed by withdraw');
  assert.equal(n.closeCalls, 1);
  assert.deepEqual(env.runtime.diag.state().activeKeys, []);
  assert.equal(env.runtime.diag.state().badgeCount, 0);
  runtime_dispose(env);
});

test('runtime: settings event updates local settings; the delivered notice stays silent:false', async () => {
  const host = makeHost();
  const env = await bootRuntime(host);
  await until(() => env.runtime.diag.ready && env.runtime.diag.state().role === 'leader', 2000, 'ready');
  host.pushEvent({ bootId: BOOT_A, seq: 11, pendingCount: 1, events: [makeShow({ seq: 11 })] });
  await until(() => env.spy.state.constructed.length === 1, 2000, 'shown');
  assert.equal(env.runtime.diag.state().badgeCount, 1);
  host.pushEvent({ bootId: BOOT_A, seq: 12, pendingCount: 1, events: [{ seq: 12, time: 2, kind: 'settings', settings: makeSettings({ privacyMode: true }) }] });
  await until(() => env.runtime.diag.settings.privacyMode === true, 2000, 'settings updated');
  // A later notice is formatted with the new settings and is never silenced by the plugin.
  host.pushEvent({ bootId: BOOT_A, seq: 13, pendingCount: 1, events: [makeShow({ seq: 13, notice: 'failed' })] });
  await until(() => env.spy.state.constructed.length === 2, 2000, 'second shown');
  assert.equal(env.spy.state.constructed[1].options.silent, false);
  assert.equal(env.spy.state.constructed[1].options.body, '', 'privacyMode empties the body');
  runtime_dispose(env);
});

test('runtime: click on the notification opens the session through uiWorkspace', async () => {
  const host = makeHost();
  const env = await bootRuntime(host);
  await until(() => env.runtime.diag.ready && env.runtime.diag.state().role === 'leader', 2000, 'ready');
  host.pushEvent({ bootId: BOOT_A, seq: 11, pendingCount: 1, events: [makeShow({ seq: 11, key: 'session-z', sessionId: 'session-z', tag: 'dsh-notify:session-z' })] });
  await until(() => env.spy.state.constructed.length === 1, 2000, 'shown');
  env.spy.state.constructed[0].onclick();
  assert.deepEqual(env.opened, ['session-z']);
  runtime_dispose(env);
});

test('runtime: returning to the viewed session closes its active notice locally (uiSession invalidation)', async () => {
  const host = makeHost();
  const env = await bootRuntime(host, { sessionKey: 'session-other' });
  await until(() => env.runtime.diag.ready && env.runtime.diag.state().role === 'leader', 2000, 'ready');
  host.pushEvent({ bootId: BOOT_A, seq: 11, pendingCount: 1, events: [makeShow({ seq: 11, key: 'session-z', sessionId: 'session-z', tag: 'dsh-notify:session-z' })] });
  await until(() => env.spy.state.constructed.length === 1, 2000, 'shown');
  const n = env.spy.state.constructed[0];
  assert.equal(n.closed, false);
  // Switch the host observable to the session with the active notice and invalidate.
  env.obs.setKey('session-z');
  env.obs.fire();
  assert.equal(n.closed, true, 'closed immediately through the local subscription path');
  assert.deepEqual(env.runtime.diag.state().activeKeys, []);
  // With keepOnReturn true the local path does not close.
  host.state.settings = makeSettings({ keepOnReturn: true });
  host.pushEvent({ bootId: BOOT_A, seq: 12, pendingCount: 1, events: [{ seq: 12, time: 5, kind: 'settings', settings: host.state.settings }] });
  await until(() => env.runtime.diag.settings.keepOnReturn === true, 2000, 'keepOnReturn updated');
  host.pushEvent({ bootId: BOOT_A, seq: 13, pendingCount: 1, events: [makeShow({ seq: 13, key: 'session-y', sessionId: 'session-y', tag: 'dsh-notify:session-y' })] });
  await until(() => env.spy.state.constructed.length === 2, 2000, 'second shown');
  const second = env.spy.state.constructed[1];
  env.obs.setKey('session-y');
  env.obs.fire();
  assert.equal(second.closed, false, 'keepOnReturn keeps the notification');
  runtime_dispose(env);
});

test('runtime: dispose aborts the long-poll, releases the lock, closes the bus, unsubscribes uiSession, removes DOM listeners, closes notifications, idempotent', async () => {
  const host = makeHost();
  const env = await bootRuntime(host);
  await until(() => env.runtime.diag.ready && env.runtime.diag.state().role === 'leader', 2000, 'ready');
  host.pushEvent({ bootId: BOOT_A, seq: 11, pendingCount: 1, events: [makeShow({ seq: 11 })] });
  await until(() => env.spy.state.constructed.length === 1, 2000, 'shown');
  const n = env.spy.state.constructed[0];
  // DOM listeners present while running: 3 activity listeners + focus/blur (watcher)
  // + online/focus (reconnect nudge) on window = 7; visibilitychange on document = 1.
  assert.equal(env.win.total(), 7);
  assert.equal(env.doc.total(), 1);
  assert.equal(env.obs.listenerCount(), 1);
  assert.equal(env.runtime.diag.parts.gate.listening, true);
  const parts = env.runtime.diag.parts;
  assert.notEqual(parts.longPoll, null);
  env.runtime.dispose();
  assert.equal(n.closed, true, 'active notifications closed');
  assert.deepEqual(env.runtime.diag.state().activeKeys, []);
  assert.equal(env.runtime.diag.state().role, 'stopped');
  assert.equal(parts.longPoll, null);
  assert.equal(env.win.total(), 0, 'window listeners removed');
  assert.equal(env.doc.total(), 0, 'document listeners removed');
  assert.equal(env.obs.listenerCount(), 0, 'uiSession unsubscribed');
  assert.equal(env.obs.subs.unsubscribed, 1);
  assert.equal(parts.gate.listening, false);
  assert.equal(parts.bus.available && hubClosed(env), true);
  // Idempotent second dispose.
  assert.doesNotThrow(() => env.runtime.dispose());
  // No further polls arrive after dispose.
  const eventCalls = host.state.calls.filter((c) => c.url.startsWith('/api/dsh-notify/events')).length;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(host.state.calls.filter((c) => c.url.startsWith('/api/dsh-notify/events')).length, eventCalls);
  // The diagnostics global was removed.
  assert.equal(globalThis[DEBUG_GLOBAL], undefined);
  env.locks.release?.();
});

/** Whether the hub channel owned by the runtime was closed. */
function hubClosed(env) {
  return env.hub.instances.every((c) => c.closed === true);
}

test('runtime: completed policy and test-idle override drive suppression (N6 semantics)', async () => {
  const host = makeHost();
  const env = await bootRuntime(host, { windowId: 'win-n6' });
  await until(() => env.runtime.diag.ready && env.runtime.diag.state().role === 'leader', 2000, 'ready');
  const clk = env.clock;
  // 1 s idle override via the diag setter.
  env.runtime.diag.setTestIdleMs(1000);
  clk.advance(1200);
  assert.equal(env.runtime.diag.parts.gate.isAway(1000), true, 'idle beyond the 1 s threshold counts as away');
  host.pushEvent({ bootId: BOOT_A, seq: 11, pendingCount: 0, events: [makeShow({ seq: 11, notice: 'completed' })] });
  await until(() => env.spy.state.constructed.length === 1, 2000, 'completed shown after idling');
  // Simulate a keydown: activity recorded -> not away -> background policy suppresses.
  env.win.fire('keydown');
  assert.equal(env.runtime.diag.parts.gate.isAway(1000), false);
  host.pushEvent({ bootId: BOOT_A, seq: 12, pendingCount: 0, events: [makeShow({ seq: 12, notice: 'completed' })] });
  await until(() => env.runtime.diag.state().lastEventSeq === 12, 2000, 'event 12 processed');
  assert.equal(env.spy.state.constructed.length, 1, 'suppressed while active');
  assert.equal(env.runtime.diag.state().lastSuppressed.reason, 'policy-background-active');
  assert.equal(env.runtime.diag.state().lastSuppressed.seq, 12);
  // The global override key works too (read at decision time).
  globalThis[TEST_IDLE_MS_KEY] = 1500;
  env.runtime.diag.setTestIdleMs(null);
  assert.equal(env.runtime.diag.parts.gate.resolveIdleMs(env.runtime.diag.settings), 1500);
  clk.advance(1500);
  host.pushEvent({ bootId: BOOT_A, seq: 13, pendingCount: 0, events: [makeShow({ seq: 13, notice: 'completed' })] });
  await until(() => env.spy.state.constructed.length === 2, 2000, 'completed shown after global-override idle');
  delete globalThis[TEST_IDLE_MS_KEY];
  assert.equal(env.runtime.diag.parts.gate.resolveIdleMs(env.runtime.diag.settings), 180_000, 'falls back to idleAwayMinutes*60000');
  runtime_dispose(env);
});

test('runtime: simulateSessionSwitch drives the same invalidation handler (N3 uiSession path)', async () => {
  const host = makeHost();
  const env = await bootRuntime(host, { sessionKey: 'session-origin' });
  await until(() => env.runtime.diag.ready && env.runtime.diag.state().role === 'leader', 2000, 'ready');
  host.pushEvent({ bootId: BOOT_A, seq: 11, pendingCount: 1, events: [makeShow({ seq: 11, key: 'notify-test', sessionId: 'notify-test', tag: 'dsh-notify:notify-test' })] });
  await until(() => env.spy.state.constructed.length === 1, 2000, 'shown');
  const n = env.spy.state.constructed[0];
  env.runtime.diag.simulateSessionSwitch('notify-test');
  assert.equal(n.closed, true);
  assert.equal(env.runtime.diag.state().currentSessionKey, 'notify-test');
  assert.equal(globalThis[TEST_SESSION_KEY], 'notify-test');
  // null returns to the host observable value.
  env.runtime.diag.simulateSessionSwitch(null);
  assert.equal(env.runtime.diag.state().currentSessionKey, 'session-origin');
  assert.equal(TEST_SESSION_KEY in globalThis, false);
  runtime_dispose(env);
});

test('runtime: follower windows never construct Notification and mirror the leader badge through the bus', async () => {
  const host = makeHost();
  const hub = makeChannelHub();
  // Leader runtime.
  const leaderSpy = spyNotification();
  const leaderNav = { locks: undefined, language: 'en-US' };
  // Instead of navigator locks, drive the leader elector manually through an injected locks object.
  const leaderLocks = makeSingleLocks();
  leaderNav.locks = leaderLocks;
  const leader = createAppRuntime({
    ctx: { uiSession: { adapter: { current: fakeObservable('s').observable } }, uiWorkspace: { openSession: () => {} } },
    fetch: host.fetch,
    getNotificationCtor: () => leaderSpy.SpyNotification,
    navigator: leaderNav,
    Channel: hub.HubChannel,
    window: fakeWindow(),
    document: fakeDoc(true),
    now: fakeClock().now,
    windowId: 'win-leader',
    locale: 'en',
  });
  await until(() => leader.diag.ready && leader.diag.state().role === 'leader', 2000, 'leader ready');
  // Follower: its navigator.locks is a manager that never grants until the leader releases.
  const blockedLocks = { request: () => new Promise(() => {}) };
  const followerSpy = spyNotification();
  const follower = createAppRuntime({
    ctx: { uiSession: { adapter: { current: fakeObservable('s').observable } }, uiWorkspace: { openSession: () => {} } },
    fetch: host.fetch,
    getNotificationCtor: () => followerSpy.SpyNotification,
    navigator: { locks: blockedLocks, language: 'en-US' },
    Channel: hub.HubChannel,
    window: fakeWindow(),
    document: fakeDoc(true),
    now: fakeClock().now,
    windowId: 'win-follower',
    locale: 'en',
  });
  await until(() => follower.diag.ready, 2000, 'follower ready');
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(follower.diag.state().role, 'follower');
  assert.equal(follower.diag.parts.longPoll, null, 'the follower has no Long-Poll loop');
  // One test event.
  host.pushEvent({ bootId: BOOT_A, seq: 11, pendingCount: 1, events: [makeShow({ seq: 11 })] });
  await until(() => leaderSpy.state.constructed.length === 1, 2000, 'leader shown');
  await until(() => follower.diag.state().badgeCount === 1, 2000, 'follower badge updated');
  assert.equal(leaderSpy.state.constructed.length + followerSpy.state.constructed.length, 1, 'exactly one Notification across both windows');
  assert.equal(followerSpy.state.constructed.length, 0, 'the follower never constructs Notification');
  assert.equal(leader.diag.state().badgeCount, 1, 'the leader derives the pending counter from the stream');
  assert.equal(follower.diag.state().badgeCount, 1, 'the follower mirrors it over the bus');
  assert.equal(follower.diag.state().pendingCount, 1);
  // Only the leader's loop ever requested /events: after the event it issued its next
  // (blocked) poll, so the total equals the leader's own request count.
  const eventCalls = host.state.calls.filter((c) => c.url.startsWith('/api/dsh-notify/events'));
  assert.equal(eventCalls.length, 2, 'one pending poll before the event, one after it: all from the leader');
  assert.equal(leader.diag.state().showCount + follower.diag.state().showCount, 1, 'only the leader processed the event');
  leader.dispose();
  await new Promise((resolve) => setTimeout(resolve, 30));
  follower.dispose();
  leaderLocks.release?.();
});

test('runtime: without navigator.locks it stays a follower, records the degradation, and shows nothing', async () => {
  const host = makeHost();
  const env = await bootRuntime(host, { navLocks: null });
  await until(() => env.runtime.diag.ready, 2000, 'ready');
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(env.runtime.diag.state().role, 'follower');
  assert.ok(env.runtime.diag.notes.some((n) => n.startsWith('leader-error:locks-unavailable')));
  assert.equal(host.state.calls.some((c) => c.url.startsWith('/api/dsh-notify/events')), false, 'no polling without leadership');
  assert.equal(env.runtime.diag.parts.longPoll, null);
  env.runtime.dispose();
  assert.doesNotThrow(() => env.runtime.dispose());
});

test('runtime: presence reports are sent on start and on session/focus changes, deduplicated', async () => {
  const host = makeHost();
  const env = await bootRuntime(host, { sessionKey: 'session-1', windowId: 'win-p' });
  await until(() => host.state.presence.length === 1, 2000, 'initial presence');
  assert.deepEqual(host.state.presence[0], { windowId: 'win-p', focused: true, activeSessionId: 'session-1', locale: 'en' });
  env.obs.setKey('session-2');
  env.obs.fire();
  await until(() => host.state.presence.length === 2, 2000, 'session switch presence');
  assert.deepEqual(host.state.presence[1], { windowId: 'win-p', focused: true, activeSessionId: 'session-2', locale: 'en' });
  env.doc.setFocused(false);
  env.win.fire('blur');
  await until(() => host.state.presence.length === 3, 2000, 'blur presence');
  assert.deepEqual(host.state.presence[2], { windowId: 'win-p', focused: false, activeSessionId: 'session-2', locale: 'en' });
  env.win.fire('blur'); // duplicate: no new report
  env.doc.fire('visibilitychange');
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(host.state.presence.length, 3);
  runtime_dispose(env);
});

test('runtime: a UI locale switch re-reports presence with the new locale so the Host hot-syncs the menu bar', async () => {
  const host = makeHost();
  let localeListener = null;
  let activeLocale = 'en-US';
  const ctx = {
    uiSession: { adapter: { current: fakeObservable('session-1').observable } },
    uiWorkspace: { openSession: () => {} },
    locale: {
      getLocale: () => ({ active: activeLocale }),
      subscribe: (fn) => { localeListener = fn; return () => { localeListener = null; }; },
    },
  };
  const hub = makeChannelHub();
  const clock = fakeClock();
  const runtime = createAppRuntime({
    ctx,
    fetch: host.fetch,
    getNotificationCtor: () => spyNotification().SpyNotification,
    navigator: { locks: null, language: 'en-US' },
    Channel: hub.HubChannel,
    window: fakeWindow(),
    document: fakeDoc(true),
    now: clock.now,
    windowId: 'win-locale',
    locale: 'en',
  });
  try {
    await until(() => host.state.presence.length === 1, 2000, 'initial presence');
    assert.deepEqual(host.state.presence[0], { windowId: 'win-locale', focused: true, activeSessionId: 'session-1', locale: 'en' });
    activeLocale = 'zh-CN';
    localeListener?.();
    await until(() => host.state.presence.length === 2, 2000, 'locale-switch presence');
    assert.deepEqual(
      host.state.presence[1],
      { windowId: 'win-locale', focused: true, activeSessionId: 'session-1', locale: 'zh' },
      'the repeated report carries the last focus/session facts and the new locale',
    );
    assert.equal(runtime.getSnapshot().locale, 'zh');
    // Repeating the same locale value does not send another report.
    localeListener?.();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(host.state.presence.length, 2, 'no duplicate report when the locale did not change');
  } finally {
    runtime.dispose();
  }
});

test('runtime: health/settings failures are recorded, the runtime still starts and serves nothing stale', async () => {
  const host = makeHost();
  host.state.failHealth = true;
  const env = await bootRuntime(host);
  await until(() => env.runtime.diag.ready, 2000, 'ready despite health failure');
  assert.ok(env.runtime.diag.notes.some((n) => n.startsWith('health-failed')));
  // Settings were still loaded (defaults if the request had failed too).
  assert.equal(env.runtime.diag.settings.schemaVersion, 1);
  runtime_dispose(env);
});

test('runtime: malformed events/settings on the stream are ignored without breaking the loop', async () => {
  const host = makeHost();
  const env = await bootRuntime(host);
  await until(() => env.runtime.diag.ready && env.runtime.diag.state().role === 'leader', 2000, 'ready');
  // A settings event with a bad shape is dropped and noted.
  host.pushEvent({ bootId: BOOT_A, seq: 11, pendingCount: 0, events: [{ seq: 11, time: 1, kind: 'settings', settings: { schemaVersion: 2 } }] });
  await until(() => env.runtime.diag.notes.includes('malformed-settings-event'), 2000, 'malformed settings noted');
  assert.equal(env.runtime.diag.settings.schemaVersion, 1);
  // A valid event still arrives afterwards.
  host.pushEvent({ bootId: BOOT_A, seq: 12, pendingCount: 1, events: [makeShow({ seq: 12 })] });
  await until(() => env.spy.state.constructed.length === 1, 2000, 'valid event after malformed one');
  runtime_dispose(env);
});

test('runtime: privacy mode empties the notification body while keeping kind + session title', async () => {
  const host = makeHost();
  host.state.settings = makeSettings({ privacyMode: true });
  const env = await bootRuntime(host);
  await until(() => env.runtime.diag.ready && env.runtime.diag.state().role === 'leader', 2000, 'ready');
  host.pushEvent({ bootId: BOOT_A, seq: 11, pendingCount: 1, events: [makeShow({ seq: 11, detail: 'secret tool reason', sessionTitle: 'Vault' })] });
  await until(() => env.spy.state.constructed.length === 1, 2000, 'shown');
  const n = env.spy.state.constructed[0];
  assert.equal(n.options.body, '');
  assert.equal(n.title, 'Approval requested · Vault');
  runtime_dispose(env);
});

test('runtime: subscribe-side send and decision helpers stay pure for direct checks', () => {
  // Sanity: decideNotice with a fresh gate and default settings on a focused, active window.
  const clock = fakeClock();
  const gate = createAttentionGate({ target: fakeWindow(), document: fakeDoc(true), now: clock.now });
  gate.start();
  clock.advance(100);
  assert.equal(decideNotice(gate, makeSettings(), 'completed', { sessionId: 's', key: 's' }), false);
});

void en;
void flush;

/* ------------------------------------------------------------------ Phase 3 runtime API */

test('runtime: updateSettings persists through the host, updates state, broadcasts to followers and clears diagnostics', async () => {
  const host = makeHost();
  const env = await bootRuntime(host);
  try {
    await until(() => env.runtime.diag.ready && env.runtime.diag.state().role === 'leader', 2000, 'ready');
    assert.equal(env.runtime.diag.state().settings.enabled, true);
    const seen = [];
    const off = env.runtime.subscribe(() => seen.push(env.runtime.getSnapshot().settings.enabled));
    const ok = await env.runtime.updateSettings({ enabled: false, privacyMode: true });
    assert.equal(ok, true);
    assert.equal(env.runtime.diag.state().settings.enabled, false);
    assert.equal(env.runtime.diag.state().settings.privacyMode, true);
    assert.equal(env.runtime.getSnapshot().settings.enabled, false);
    assert.ok(seen.length >= 1, 'subscriber was notified on the settings change');
    assert.equal(seen[seen.length - 1], false);
    assert.equal(env.runtime.diag.state().settingsError, null);
    // The host received the partial patch (POST /settings) and the settings event was broadcast.
    const post = host.state.calls.find((c) => c.url === '/api/dsh-notify/settings' && c.method === 'POST');
    assert.ok(post !== undefined);
    assert.deepEqual(JSON.parse(post.body), { enabled: false, privacyMode: true });
    // A follower window receives the settings BroadcastChannel message directly.
    const follower = await bootRuntime(host, { navLocks: null });
    try {
      await until(() => follower.runtime.diag.ready && follower.runtime.diag.state().role === 'follower', 2000, 'follower ready');
      assert.equal(follower.runtime.diag.state().settings.enabled, false, 'follower picked up the saved settings from GET /settings');
    } finally {
      runtime_dispose(follower);
    }
    off();
    // events patch merges by key.
    await env.runtime.updateSettings({ events: { burst: false, choice: false, input: false } });
    assert.equal(env.runtime.diag.state().settings.events.burst, false);
    assert.equal(env.runtime.diag.state().settings.events.choice, false);
    assert.equal(env.runtime.diag.state().settings.events.approval, true);
    // A failed write records settingsError and keeps the previous settings.
    host.state.failSettingsWrite = true;
    const bad = await env.runtime.updateSettings({ enabled: true });
    assert.equal(bad, false);
    assert.equal(env.runtime.diag.state().settings.enabled, false);
    assert.equal(env.runtime.diag.state().settingsError, 'E_INVALID_SETTINGS');
    assert.ok(env.runtime.diag.notes.some((n) => n === 'settings-write-failed:E_INVALID_SETTINGS'));
  } finally {
    runtime_dispose(env);
  }
});

test('runtime: triggerTest posts /test and records the outcome (success and failure)', async () => {
  const host = makeHost();
  const env = await bootRuntime(host);
  try {
    await until(() => env.runtime.diag.ready && env.runtime.diag.state().role === 'leader', 2000, 'ready');
    assert.equal(env.runtime.diag.state().testOutcome, null);
    const seen = [];
    env.runtime.subscribe(() => seen.push(env.runtime.getSnapshot().testOutcome));
    const res = await env.runtime.triggerTest('failed');
    assert.notEqual(res, null);
    assert.equal(res.ok, true);
    assert.equal(typeof res.seq, 'number');
    assert.equal(env.runtime.diag.state().testOutcome.kind, 'failed');
    assert.equal(env.runtime.diag.state().testOutcome.ok, true);
    const post = host.state.calls.find((c) => c.url === '/api/dsh-notify/test' && c.method === 'POST');
    assert.ok(post !== undefined);
    assert.deepEqual(JSON.parse(post.body), { kind: 'failed' });
    assert.ok(seen.length >= 1);
    host.state.failTest = true;
    const bad = await env.runtime.triggerTest('completed');
    assert.equal(bad, null);
    assert.equal(env.runtime.diag.state().testOutcome.ok, false);
    assert.equal(env.runtime.diag.state().testOutcome.error, 'E_BAD_REQUEST');
  } finally {
    runtime_dispose(env);
  }
});

test('runtime: diagnostics snapshot carries permission, pollPhase, locale and stays referentially stable between changes', async () => {
  const host = makeHost();
  const env = await bootRuntime(host);
  try {
    await until(() => env.runtime.diag.ready && env.runtime.diag.state().role === 'leader' && env.runtime.diag.state().pollPhase === 'connected', 2000, 'ready + connected');
    const snap = env.runtime.getSnapshot();
    assert.equal(env.runtime.getSnapshot(), snap, 'same reference until the next change');
    assert.equal(snap.permission, 'granted');
    assert.equal(snap.pollPhase, 'connected');
    assert.equal(snap.locale, 'en');
    assert.equal(typeof env.runtime.translate('notice.approval.title', { session: 'X' }), 'string');
    assert.equal(env.runtime.translate('settings.summary.desktopOn'), 'Desktop notifications on');
    assert.equal(env.runtime.translate('settings.summary.join'), ' · ');
    // A local subscription lets the runtime translator change with the locale.
    let localeListener = null;
    let activeLocale = 'en-US';
    const ctx2 = {
      uiSession: { adapter: { current: fakeObservable('s').observable } },
      uiWorkspace: { openSession: () => {} },
      locale: {
        getLocale: () => ({ active: activeLocale }),
        subscribe: (fn) => { localeListener = fn; return () => { localeListener = null; }; },
      },
    };
    const hub = makeChannelHub();
    const r2 = createAppRuntime({ ctx: ctx2, fetch: host.fetch, getNotificationCtor: () => spyNotification().SpyNotification, navigator: { locks: null, language: 'en-US' }, Channel: hub.HubChannel, windowId: 'win-2' });
    try {
      await until(() => r2.diag.ready, 2000, 'r2 ready');
      assert.equal(r2.diag.state().locale, 'en');
      const before = r2.getSnapshot();
      const seen = [];
      r2.subscribe(() => seen.push(r2.getSnapshot().locale));
      activeLocale = 'zh-CN';
      localeListener?.();
      assert.ok(seen.length >= 1);
      assert.equal(r2.getSnapshot().locale, 'zh');
      assert.equal(r2.translate('settings.summary.desktopOff'), '桌面通知已关闭');
      assert.notEqual(before, r2.getSnapshot());
    } finally {
      r2.dispose();
    }
    host.state.failSettingsWrite = false;
  } finally {
    runtime_dispose(env);
  }
});


/* ------------------------------------------------------------------ Phase 4 self-healing */

test('validate: isVersionAboveSupported compares semantic versions (prerelease aware)', () => {
  assert.equal(isVersionAboveSupported('0.5.0', ['0.4.0-rc.1']), true);
  assert.equal(isVersionAboveSupported('0.4.0', ['0.4.0-rc.1']), true, 'a release outranks its own prerelease');
  assert.equal(isVersionAboveSupported('0.4.0-rc.2', ['0.4.0-rc.1']), true);
  assert.equal(isVersionAboveSupported('0.4.0-rc.1', ['0.4.0-rc.1']), false);
  assert.equal(isVersionAboveSupported('0.4.0-rc.1', ['0.4.0-rc.2', '0.4.0-rc.1']), false, 'compared with the highest supported version');
  assert.equal(isVersionAboveSupported('0.4.0-beta.2', ['0.4.0-rc.1']), false);
  assert.equal(isVersionAboveSupported('0.3.9', ['0.4.0-rc.1']), false);
  assert.equal(isVersionAboveSupported('1.0.0', ['0.4.0-rc.1', '0.5.0']), true);
  assert.equal(isVersionAboveSupported('0.5.0', []), false, 'no supported list: never hint');
  assert.equal(isVersionAboveSupported(null, ['0.4.0-rc.1']), false);
  assert.equal(isVersionAboveSupported(undefined, ['0.4.0-rc.1']), false);
  assert.equal(isVersionAboveSupported('not-a-version', ['0.4.0-rc.1']), false);
  assert.equal(isVersionAboveSupported('0.5.0', ['garbage']), false);
  assert.equal(isVersionAboveSupported('v0.5.0', ['0.4.0-rc.1']), true, 'a leading v is tolerated');
});

test('runtime: host version fields are adopted from /health; a health without them degrades to null/[]', async () => {
  const legacyHost = makeHost();
  const legacy = await bootRuntime(legacyHost);
  try {
    await until(() => legacy.runtime.diag.ready && legacy.runtime.diag.state().role === 'leader', 2000, 'legacy ready');
    const st = legacy.runtime.diag.state();
    assert.equal(st.hostVersion, null);
    assert.deepEqual(st.supportedHosts, []);
    assert.equal(st.compatHint, null);
    assert.equal(st.malformedEvents, 0);
  } finally {
    runtime_dispose(legacy);
  }
  const versionedHost = makeHost();
  versionedHost.state.hostVersion = '0.4.0-rc.1';
  versionedHost.state.supportedHosts = ['0.4.0-rc.1'];
  const versioned = await bootRuntime(versionedHost);
  try {
    await until(() => versioned.runtime.diag.ready && versioned.runtime.diag.state().role === 'leader', 2000, 'versioned ready');
    const st = versioned.runtime.diag.state();
    assert.equal(st.hostVersion, '0.4.0-rc.1');
    assert.deepEqual(st.supportedHosts, ['0.4.0-rc.1']);
    assert.equal(st.compatHint, null);
  } finally {
    runtime_dispose(versioned);
  }
});

test('runtime: online/focus window events nudge the leader Long-Poll out of backoff and it recovers', async () => {
  const host = makeHost();
  host.state.failHealth = true;
  const clock = fakeClock();
  const env = await bootRuntime(host, { timers: clock, random: () => 0.5 });
  try {
    await until(() => env.runtime.diag.ready && env.runtime.diag.state().pollPhase === 'reconnecting', 2000, 'reconnecting after failing health');
    const lp = env.runtime.diag.parts.longPoll;
    assert.notEqual(lp, null, 'the leader has a Long-Poll loop');
    let nudges = 0;
    const original = lp.nudge.bind(lp);
    lp.nudge = () => {
      nudges += 1;
      original();
    };
    const healthCalls = () => host.state.calls.filter((c) => c.url === '/api/dsh-notify/health').length;
    const before = healthCalls();
    env.win.fire('online');
    env.win.fire('focus');
    assert.equal(nudges, 2, 'both online and focus nudge the loop');
    await until(() => healthCalls() > before, 500, 'immediate retry without advancing the fake clock');
    assert.equal(clock.now(), 1_000_000, 'the fake clock never moved: the backoff wait was interrupted, not awaited');
    // Still failing: a fresh backoff wait is armed. Recover the host and nudge again.
    host.state.failHealth = false;
    env.win.fire('online');
    await until(() => env.runtime.diag.state().pollPhase === 'connected' && env.runtime.diag.state().bootId === BOOT_A, 2000, 'recovered after nudge');
    assert.equal(env.runtime.diag.state().role, 'leader');
    // dispose removes the listeners: later online/focus events never nudge again.
    const atDispose = nudges;
    env.runtime.dispose();
    env.win.fire('online');
    env.win.fire('focus');
    assert.equal(nudges, atDispose);
    assert.equal(env.win.total(), 0, 'window listeners removed on dispose');
  } finally {
    env.locks.release?.();
  }
});

test('runtime: a host restart (bootId change) resets the baseline without replaying history', async () => {
  const host = makeHost();
  const BOOT_B = 'boot-bbbbbbbbbbbbbbbb';
  const env = await bootRuntime(host);
  try {
    await until(() => env.runtime.diag.ready && env.runtime.diag.state().role === 'leader' && env.runtime.diag.state().pollPhase === 'connected', 2000, 'ready + connected');
    host.pushEvent({ bootId: BOOT_A, seq: 11, pendingCount: 1, events: [makeShow({ seq: 11 })] });
    await until(() => env.spy.state.constructed.length === 1, 2000, 'first shown');
    assert.equal(env.runtime.diag.state().lastEventSeq, 11);
    // Host restarted: new bootId, a lower seq, and historical events in the payload.
    host.pushEvent({
      bootId: BOOT_B,
      seq: 2,
      pendingCount: 0,
      events: [makeShow({ seq: 1, key: 'old-1', sessionId: 'old-1', tag: 'dsh-notify:old-1' }), makeShow({ seq: 2, key: 'old-2', sessionId: 'old-2', tag: 'dsh-notify:old-2' })],
    });
    await until(() => env.runtime.diag.state().bootId === BOOT_B, 2000, 'new baseline adopted');
    await new Promise((resolve) => setTimeout(resolve, 30));
    const after = env.runtime.diag.state();
    assert.equal(env.spy.state.constructed.length, 1, 'no historical notification is replayed after the boot change');
    assert.equal(after.showCount, 1);
    assert.equal(after.seq, 2, 'the cursor adopts the new boot baseline');
    assert.ok(after.lastEventSeq >= 11, 'lastEventSeq never moves backwards');
    assert.equal(after.lastSuppressed, null, 'no suppression is recorded for the baseline reset');
    // A fresh event on the new boot is delivered normally.
    host.pushEvent({ bootId: BOOT_B, seq: 3, pendingCount: 1, events: [makeShow({ seq: 3, key: 'fresh', sessionId: 'fresh', tag: 'dsh-notify:fresh' })] });
    await until(() => env.spy.state.constructed.length === 2, 2000, 'fresh event shown');
    assert.equal(env.spy.state.constructed[1].options.tag, 'dsh-notify:fresh');
    assert.equal(env.runtime.diag.state().bootId, BOOT_B);
  } finally {
    runtime_dispose(env);
  }
});

test('runtime: compatHint unknown-host needs a newer host plus 3 consecutive anomalies; a valid event resets the streak', async () => {
  assert.equal(COMPAT_MALFORMED_THRESHOLD, 3);
  assert.equal(COMPAT_HINT_UNKNOWN_HOST, 'unknown-host');
  const host = makeHost();
  host.state.hostVersion = '0.5.0';
  host.state.supportedHosts = ['0.4.0-rc.1'];
  const env = await bootRuntime(host);
  try {
    await until(() => env.runtime.diag.ready && env.runtime.diag.state().role === 'leader' && env.runtime.diag.state().pollPhase === 'connected', 2000, 'ready');
    const st0 = env.runtime.diag.state();
    assert.equal(st0.hostVersion, '0.5.0');
    assert.deepEqual(st0.supportedHosts, ['0.4.0-rc.1']);
    assert.equal(st0.compatHint, null);
    assert.equal(st0.malformedEvents, 0);
    // Two malformed events in a valid envelope: below the threshold.
    host.pushEvent({ bootId: BOOT_A, seq: 11, pendingCount: 0, events: [{ bogus: 1 }, { bogus: 2 }] });
    await until(() => env.runtime.diag.state().malformedEvents === 2, 2000, 'two anomalies counted');
    assert.equal(env.runtime.diag.state().compatHint, null);
    // A valid event resets the consecutive counter.
    host.pushEvent({ bootId: BOOT_A, seq: 12, pendingCount: 1, events: [makeShow({ seq: 12 })] });
    await until(() => env.runtime.diag.state().lastEventSeq === 12, 2000, 'valid event');
    assert.equal(env.runtime.diag.state().malformedEvents, 0);
    assert.equal(env.runtime.diag.state().compatHint, null);
    // Two more anomalies still below the threshold.
    host.pushEvent({ bootId: BOOT_A, seq: 13, pendingCount: 1, events: [{ bogus: 3 }, { bogus: 4 }] });
    await until(() => env.runtime.diag.state().malformedEvents === 2, 2000, 'two more anomalies');
    assert.equal(env.runtime.diag.state().compatHint, null);
    // The third consecutive anomaly flips the hint on.
    host.pushEvent({ bootId: BOOT_A, seq: 14, pendingCount: 1, events: [{ bogus: 5 }] });
    await until(() => env.runtime.diag.state().compatHint === 'unknown-host', 2000, 'compat hint');
    assert.equal(env.runtime.diag.state().malformedEvents, 3);
    assert.ok(env.runtime.diag.notes.includes('unknown-host-compat'));
    assert.equal(env.spy.state.constructed.length, 1, 'malformed events never reach the notifier');
  } finally {
    runtime_dispose(env);
  }
});

test('runtime: the compat hint never fires for the supported host, a lower host or a missing host version', async () => {
  const variants = [
    { hostVersion: '0.4.0-rc.1', supportedHosts: ['0.4.0-rc.1'] },
    { hostVersion: '0.4.0-beta.9', supportedHosts: ['0.4.0-rc.1'] },
    { hostVersion: undefined, supportedHosts: undefined },
    { hostVersion: '0.4.0-rc.1', supportedHosts: [] },
  ];
  for (const variant of variants) {
    const host = makeHost();
    if (variant.hostVersion !== undefined) host.state.hostVersion = variant.hostVersion;
    if (variant.supportedHosts !== undefined) host.state.supportedHosts = variant.supportedHosts;
    const env = await bootRuntime(host);
    try {
      await until(() => env.runtime.diag.ready && env.runtime.diag.state().role === 'leader' && env.runtime.diag.state().pollPhase === 'connected', 2000, 'ready');
      host.pushEvent({ bootId: BOOT_A, seq: 11, pendingCount: 0, events: [{ bogus: 1 }, { bogus: 2 }, { bogus: 3 }] });
      await until(() => env.runtime.diag.state().malformedEvents >= 3, 2000, 'anomalies counted');
      assert.equal(env.runtime.diag.state().compatHint, null, JSON.stringify(variant));
      assert.equal(env.spy.state.constructed.length, 0);
    } finally {
      runtime_dispose(env);
    }
  }
});

test('runtime: malformed stream envelopes and health payloads count as anomalies too (no hint on the supported host)', async () => {
  const host = makeHost();
  host.state.hostVersion = '0.5.0';
  host.state.supportedHosts = ['0.4.0-rc.1'];
  const env = await bootRuntime(host);
  try {
    await until(() => env.runtime.diag.ready && env.runtime.diag.state().role === 'leader' && env.runtime.diag.state().pollPhase === 'connected', 2000, 'ready');
    // A rejected envelope (normalizeStreamPayload -> null) is one anomaly and backs off.
    host.pushEvent({ bogus: true });
    await until(() => env.runtime.diag.state().malformedEvents === 1 && env.runtime.diag.state().pollPhase === 'reconnecting', 2000, 'malformed envelope counted');
    // A malformed settings event (normalizeSettings fails) is another anomaly.
    host.pushEvent({ bootId: BOOT_A, seq: 12, pendingCount: 0, events: [{ seq: 12, time: 1, kind: 'settings', settings: { schemaVersion: 99 } }] });
    await until(() => env.runtime.diag.state().malformedEvents === 2, 2000, 'malformed settings event counted');
    assert.equal(env.runtime.diag.state().compatHint, null);
    assert.ok(env.runtime.diag.notes.includes('malformed-settings-event'));
    host.pushEvent({ bootId: BOOT_A, seq: 13, pendingCount: 0, events: [{ bogus: 6 }] });
    await until(() => env.runtime.diag.state().compatHint === 'unknown-host', 2000, 'third anomaly flips the hint');
  } finally {
    runtime_dispose(env);
  }
});

test('runtime: Notification.permission denied degrades silently: no throw, no console.error, permission-denied recorded', async () => {
  const host = makeHost();
  const denied = spyNotification({ permission: 'denied' });
  let consoleErrors = 0;
  const originalError = console.error;
  console.error = () => { consoleErrors += 1; };
  const env = await bootRuntime(host, { spy: denied });
  try {
    await until(() => env.runtime.diag.ready && env.runtime.diag.state().role === 'leader', 2000, 'ready');
    assert.equal(env.runtime.diag.state().permission, 'denied');
    host.pushEvent({ bootId: BOOT_A, seq: 11, pendingCount: 1, events: [makeShow({ seq: 11 })] });
    await until(() => env.runtime.diag.state().lastEventSeq === 11, 2000, 'event processed');
    const st = env.runtime.diag.state();
    assert.equal(st.showCount, 0);
    assert.equal(denied.state.constructed.length, 0, 'no Notification is constructed while denied');
    assert.equal(st.lastSuppressed.reason, 'permission-denied');
    assert.equal(st.lastSuppressed.seq, 11);
    assert.equal(st.permission, 'denied');
    assert.ok(env.runtime.diag.notes.includes('notification-denied'));
    // A second kind (failed) degrades the same way, still without throwing.
    host.pushEvent({ bootId: BOOT_A, seq: 12, pendingCount: 1, events: [makeShow({ seq: 12, notice: 'failed' })] });
    await until(() => env.runtime.diag.state().lastEventSeq === 12, 2000, 'second event processed');
    assert.equal(env.runtime.diag.state().lastSuppressed.reason, 'permission-denied');
    assert.equal(denied.state.constructed.length, 0);
    assert.equal(consoleErrors, 0, 'no console.error on the denied path');
  } finally {
    console.error = originalError;
    runtime_dispose(env);
  }
});


/* ------------------------------------------------------------------ validate: focus + menubar */

test('validate: asStreamEvent accepts a well-formed focus event and drops a malformed one', () => {
  const payload = normalizeStreamPayload({
    bootId: 'b',
    seq: 3,
    pendingCount: 0,
    events: [
      { seq: 1, time: 10, kind: 'focus', sessionId: 'sess-a' },
      { seq: 2, time: 11, kind: 'focus' },
      { seq: 3, time: 12, kind: 'focus', sessionId: '' },
    ],
  });
  assert.ok(payload !== null);
  assert.equal(payload.events.length, 1);
  assert.deepEqual(payload.events[0], { seq: 1, time: 10, kind: 'focus', sessionId: 'sess-a' });
});

test('validate: a show event with an unknown notice kind is dropped while a valid kind survives', () => {
  // isNoticeKind is no longer exported; its behaviour still guards asShowEvent internally.
  const show = { seq: 1, time: 10, kind: 'show', key: 'k', sessionId: 'sess-a', notice: 'approval', tag: 't' };
  const valid = normalizeStreamPayload({ bootId: 'b', seq: 3, pendingCount: 0, events: [show] });
  assert.ok(valid !== null);
  assert.equal(valid.events.length, 1, 'a known notice kind survives normalization');
  assert.equal(valid.events[0].notice, 'approval');
  const bogus = normalizeStreamPayload({ bootId: 'b', seq: 3, pendingCount: 0, events: [{ ...show, notice: 'bogus' }] });
  assert.ok(bogus !== null);
  assert.equal(bogus.events.length, 0, 'an unknown notice kind is dropped');
});

test('validate: normalizeHealth reads the optional menubar block and ignores a malformed one', () => {
  const base = { ok: true, version: '0.1.0', platform: 'darwin', desktop: true, bootId: 'b', seq: 1, pendingCount: 0, faults: [] };
  const withMenubar = normalizeHealth({ ...base, menubar: { supported: true, enabled: true, active: true, unreadCount: 2 } });
  assert.deepEqual(withMenubar.menubar, { supported: true, enabled: true, active: true, unreadCount: 2 });
  assert.equal(normalizeHealth(base).menubar, undefined, 'an older Host without the field still parses');
  for (const bad of [{ supported: true }, { supported: true, enabled: true, active: true, unreadCount: -1 }, { supported: 'yes', enabled: true, active: true, unreadCount: 0 }, 'x']) {
    assert.equal(normalizeHealth({ ...base, menubar: bad }).menubar, undefined);
  }
});

test('validate: menubarEnabled defaults to true when missing and rejects a non-boolean', () => {
  const base = makeSettings();
  delete base.menubarEnabled;
  assert.equal(normalizeSettings(base).menubarEnabled, true, 'older Host settings without the field normalize to the default');
  assert.equal(normalizeSettings(makeSettings({ menubarEnabled: false })).menubarEnabled, false);
  assert.equal(normalizeSettings(makeSettings({ menubarEnabled: 'off' })), null);
});

test('validate: normalizeHealth narrows mutedSessionTitles and drops malformed entries', () => {
  const base = { ok: true, version: '0.1.0', platform: 'darwin', desktop: true, bootId: 'b', seq: 1, pendingCount: 0, faults: [] };
  // Missing field: an older Host still parses, and the map normalizes to empty.
  assert.deepEqual(normalizeHealth(base).mutedSessionTitles, {});
  // Well-formed map survives intact.
  assert.deepEqual(
    normalizeHealth({ ...base, mutedSessionTitles: { 'sess-a': 'Refactor build', 'sess-b': 'Docs' } }).mutedSessionTitles,
    { 'sess-a': 'Refactor build', 'sess-b': 'Docs' },
  );
  // Non-object payloads collapse to an empty map (never a parse failure).
  for (const bad of ['x', 42, null, true, [], ['a'], undefined]) {
    const health = normalizeHealth({ ...base, mutedSessionTitles: bad });
    assert.notEqual(health, null, `payload ${JSON.stringify(bad)} still parses`);
    assert.deepEqual(health.mutedSessionTitles, {}, `payload ${JSON.stringify(bad)} drops to empty`);
  }
  // Individual entries: non-string, empty and whitespace-only titles are dropped; the id itself is kept verbatim.
  const mixed = normalizeHealth({
    ...base,
    mutedSessionTitles: { keep: 'Title', numeric: 5, nullish: null, empty: '', blank: '   ', object: { a: 1 }, array: ['x'], '': 'empty id' },
  });
  assert.deepEqual(mixed.mutedSessionTitles, { keep: 'Title' });
  // A non-empty id mapping to a title with surrounding spaces is kept as shipped (the Host already cleaned it).
  assert.deepEqual(normalizeHealth({ ...base, mutedSessionTitles: { s: ' Padded ' } }).mutedSessionTitles, { s: ' Padded ' });
});

test('validate: normalizeHealth narrows mutedSessionWorkspaces and drops malformed entries', () => {
  const base = { ok: true, version: '0.1.0', platform: 'darwin', desktop: true, bootId: 'b', seq: 1, pendingCount: 0, faults: [] };
  // Missing field: an older Host still parses, and the map normalizes to empty.
  assert.deepEqual(normalizeHealth(base).mutedSessionWorkspaces, {});
  // Well-formed map survives intact.
  assert.deepEqual(
    normalizeHealth({ ...base, mutedSessionWorkspaces: { 'sess-a': 'dsh-notify', 'sess-b': 'Docs' } }).mutedSessionWorkspaces,
    { 'sess-a': 'dsh-notify', 'sess-b': 'Docs' },
  );
  // Non-object payloads collapse to an empty map (never a parse failure).
  for (const bad of ['x', 42, null, true, [], ['a'], undefined]) {
    const health = normalizeHealth({ ...base, mutedSessionWorkspaces: bad });
    assert.notEqual(health, null, `payload ${JSON.stringify(bad)} still parses`);
    assert.deepEqual(health.mutedSessionWorkspaces, {}, `payload ${JSON.stringify(bad)} drops to empty`);
  }
  // Individual entries: non-string, empty and whitespace-only names are dropped; the id itself is kept verbatim.
  const mixed = normalizeHealth({
    ...base,
    mutedSessionWorkspaces: { keep: 'dsh-notify', numeric: 5, nullish: null, empty: '', blank: '   ', object: { a: 1 }, array: ['x'], '': 'empty id' },
  });
  assert.deepEqual(mixed.mutedSessionWorkspaces, { keep: 'dsh-notify' });
  // The two maps are independent: one may resolve while the other is absent.
  const onlyWorkspace = normalizeHealth({ ...base, mutedSessionWorkspaces: { 'sess-a': 'dsh-notify' } });
  assert.deepEqual(onlyWorkspace.mutedSessionTitles, {});
  assert.deepEqual(onlyWorkspace.mutedSessionWorkspaces, { 'sess-a': 'dsh-notify' });
});

test('validate: normalizeSettings defaults and validates menubarLeftClick / menubarShowCount', () => {
  const withLeftClick = makeSettings();
  delete withLeftClick.menubarLeftClick;
  delete withLeftClick.menubarShowCount;
  const normalized = normalizeSettings(withLeftClick);
  assert.equal(normalized.menubarLeftClick, 'open-app', 'an older Host settings without the field takes the default');
  assert.equal(normalized.menubarShowCount, true);
  assert.equal(normalizeSettings(makeSettings({ menubarLeftClick: 'open-menu' })).menubarLeftClick, 'open-menu');
  assert.equal(normalizeSettings(makeSettings({ menubarShowCount: false })).menubarShowCount, false);
  // Both values are accepted for the enum; anything else rejects the whole document.
  for (const bad of ['open-settings', 'OPEN-MENU', '', 1, true, null, {}]) {
    assert.equal(normalizeSettings(makeSettings({ menubarLeftClick: bad })), null, `menubarLeftClick=${JSON.stringify(bad)}`);
  }
  for (const bad of ['yes', 1, null, 0, {}]) {
    assert.equal(normalizeSettings(makeSettings({ menubarShowCount: bad })), null, `menubarShowCount=${JSON.stringify(bad)}`);
  }
  // The deprecated keys are simply unknown fields: they never break normalization, they are dropped.
  const legacy = makeSettings();
  legacy.soundMode = 'off';
  legacy.badgeEnabled = false;
  const fromLegacy = normalizeSettings(legacy);
  assert.notEqual(fromLegacy, null, 'an old Host settings document still normalizes');
  assert.equal('soundMode' in fromLegacy, false, 'the removed keys do not survive normalization');
  assert.equal('badgeEnabled' in fromLegacy, false);
  // Every field survives the round trip.
  assert.deepEqual(normalizeSettings(makeSettings()), makeSettings());
});

test('validate: normalizeSettings defaults muteEnabled to true and rejects non-boolean values', () => {
  const legacy = makeSettings();
  delete legacy.muteEnabled;
  assert.equal(normalizeSettings(legacy).muteEnabled, true, 'a Host that predates muteEnabled normalizes to the default true');
  assert.equal(normalizeSettings(makeSettings({ muteEnabled: false })).muteEnabled, false);
  assert.equal(normalizeSettings(makeSettings({ muteEnabled: true })).muteEnabled, true);
  for (const bad of ['yes', 1, null, 0, {}, []]) {
    assert.equal(normalizeSettings(makeSettings({ muteEnabled: bad })), null, `muteEnabled=${JSON.stringify(bad)}`);
  }
});

test('runtime: mutedSessionTitles from /health reach the state snapshot and default to an empty map', async () => {
  const host = makeHost();
  host.state.mutedSessionTitles = { 'sess-m': 'Muted build' };
  const env = await bootRuntime(host);
  await until(() => env.runtime.diag.ready, 2000, 'ready');
  assert.deepEqual(env.runtime.diag.state().mutedSessionTitles, { 'sess-m': 'Muted build' });
  runtime_dispose(env);

  const host2 = makeHost();
  const env2 = await bootRuntime(host2);
  await until(() => env2.runtime.diag.ready, 2000, 'ready');
  assert.deepEqual(env2.runtime.diag.state().mutedSessionTitles, {}, 'an older Host without the field yields an empty map');
  runtime_dispose(env2);
});

test('runtime: mutedSessionWorkspaces from /health reach the state snapshot and default to an empty map', async () => {
  const host = makeHost();
  host.state.mutedSessionTitles = { 'sess-m': 'Muted build' };
  host.state.mutedSessionWorkspaces = { 'sess-m': 'dsh-notify' };
  const env = await bootRuntime(host);
  try {
    await until(() => env.runtime.diag.ready, 2000, 'ready');
    assert.deepEqual(env.runtime.diag.state().mutedSessionWorkspaces, { 'sess-m': 'dsh-notify' });
  } finally {
    runtime_dispose(env);
  }

  const host2 = makeHost();
  const env2 = await bootRuntime(host2);
  try {
    await until(() => env2.runtime.diag.ready, 2000, 'ready');
    assert.deepEqual(env2.runtime.diag.state().mutedSessionWorkspaces, {}, 'an older Host without the field yields an empty map');
  } finally {
    runtime_dispose(env2);
  }
});

test('runtime: openSession forwards a non-empty session id to ctx.uiWorkspace and never throws', async () => {
  const host = makeHost();
  const env = await bootRuntime(host);
  try {
    assert.equal(typeof env.runtime.openSession, 'function', 'the runtime exposes openSession for the muted-list jump');
    env.runtime.openSession('session-z');
    assert.deepEqual(env.opened, ['session-z'], 'the id is forwarded to uiWorkspace.openSession');
    env.runtime.openSession('');
    env.runtime.openSession('   ');
    assert.deepEqual(env.opened, ['session-z'], 'blank ids are ignored');
    // A throwing host navigation is swallowed.
    env.ctx.uiWorkspace.openSession = () => { throw new Error('unknown session'); };
    assert.doesNotThrow(() => env.runtime.openSession('session-boom'));
    // A host without uiWorkspace is tolerated.
    env.ctx.uiWorkspace = undefined;
    assert.doesNotThrow(() => env.runtime.openSession('session-missing'));
  } finally {
    runtime_dispose(env);
  }
});

test('runtime: handleEvent(focus) goes through the click handler path: window.focus + openSession, never a Notification', async () => {
  const host = makeHost();
  const env = await bootRuntime(host);
  await until(() => env.runtime.diag.ready && env.runtime.diag.state().role === 'leader', 2000, 'ready');
  let focusCalls = 0;
  env.win.focus = () => { focusCalls += 1; };
  host.pushEvent({ bootId: BOOT_A, seq: 12, pendingCount: 0, events: [{ seq: 12, time: 2, kind: 'focus', sessionId: 'session-scroll' }] });
  await until(() => env.opened.length === 1, 2000, 'session opened');
  assert.equal(env.spy.state.constructed.length, 0, 'a focus event never constructs a Notification');
  assert.equal(focusCalls, 1, 'the click handler called window.focus once');
  runtime_dispose(env);
});

test('runtime: refreshHealth re-reads /health (menubar + muted titles + pending) without moving the cursor', async () => {
  const host = makeHost();
  host.state.menubar = { supported: true, enabled: true, active: true, unreadCount: 1 };
  host.state.mutedSessionTitles = { 'sess-m': 'First' };
  const env = await bootRuntime(host);
  try {
    await until(() => env.runtime.diag.ready && env.runtime.diag.state().role === 'leader', 2000, 'ready');
    assert.deepEqual(env.runtime.diag.state().menubar, { supported: true, enabled: true, active: true, unreadCount: 1 });
    assert.deepEqual(env.runtime.diag.state().mutedSessionTitles, { 'sess-m': 'First' });
    const bootBefore = env.runtime.diag.state().bootId;
    const seqBefore = env.runtime.diag.state().seq;
    // The Host changed underneath (e.g. the sidebar muted a session): refreshHealth picks it up.
    host.state.menubar = { supported: true, enabled: true, active: true, unreadCount: 4 };
    host.state.mutedSessionTitles = { 'sess-m': 'Renamed', 'sess-n': 'Second' };
    host.state.pendingCount = 2;
    let notified = 0;
    env.runtime.subscribe(() => { notified += 1; });
    await env.runtime.refreshHealth();
    const st = env.runtime.diag.state();
    assert.deepEqual(st.menubar, { supported: true, enabled: true, active: true, unreadCount: 4 });
    assert.deepEqual(st.mutedSessionTitles, { 'sess-m': 'Renamed', 'sess-n': 'Second' });
    assert.equal(st.pendingCount, 2);
    assert.equal(st.bootId, bootBefore, 'the Long-Poll baseline cursor is untouched');
    assert.equal(st.seq, seqBefore, 'the Long-Poll cursor seq is untouched');
    assert.ok(notified >= 1, 'subscribers were notified');
  } finally {
    runtime_dispose(env);
  }
});

test('runtime: refreshHealth failure is swallowed into a diagnostic note and never throws', async () => {
  const host = makeHost();
  host.state.menubar = { supported: true, enabled: true, active: true, unreadCount: 2 };
  const env = await bootRuntime(host);
  try {
    await until(() => env.runtime.diag.ready, 2000, 'ready');
    host.state.failHealth = true;
    await env.runtime.refreshHealth();
    assert.deepEqual(env.runtime.diag.state().menubar, { supported: true, enabled: true, active: true, unreadCount: 2 }, 'a failed refresh keeps the last known state');
    assert.ok(env.runtime.diag.notes.some((note) => note.startsWith('health-refresh-failed')), 'the failure is recorded as a diagnostic note');
  } finally {
    runtime_dispose(env);
  }
});

test('runtime: updateSettings / triggerTest follow up with refreshHealth', async () => {
  const host = makeHost();
  host.state.mutedSessionTitles = { 'sess-a': 'Before' };
  const env = await bootRuntime(host);
  try {
    await until(() => env.runtime.diag.ready && env.runtime.diag.state().role === 'leader', 2000, 'ready');
    host.state.mutedSessionTitles = { 'sess-a': 'After mute' };
    host.state.menubar = { supported: true, enabled: true, active: true, unreadCount: 1 };
    const before = host.state.calls.filter((c) => c.url === '/api/dsh-notify/health').length;
    assert.equal(await env.runtime.updateSettings({ mutedSessionIds: ['sess-a'] }), true);
    await until(() => env.runtime.diag.state().mutedSessionTitles['sess-a'] === 'After mute', 2000, 'titles refreshed after save');
    assert.ok(host.state.calls.filter((c) => c.url === '/api/dsh-notify/health').length > before, 'updateSettings triggered a /health read');
    const afterSettings = host.state.calls.filter((c) => c.url === '/api/dsh-notify/health').length;
    await env.runtime.triggerTest('approval');
    await until(() => env.runtime.diag.state().menubar?.unreadCount === 1, 2000, 'menubar refreshed after test');
    assert.ok(host.state.calls.filter((c) => c.url === '/api/dsh-notify/health').length > afterSettings, 'triggerTest triggered a /health read');
  } finally {
    runtime_dispose(env);
  }
});

test('runtime: a delivered notice clears an older suppression so diagnostics shows the latest event', async () => {
  const host = makeHost();
  const env = await bootRuntime(host);
  try {
    await until(() => env.runtime.diag.ready && env.runtime.diag.state().role === 'leader', 2000, 'ready');
    // 1) suppressed event (completed while the window is focused and not idle)
    host.pushEvent({ bootId: BOOT_A, seq: 20, pendingCount: 0, events: [makeShow({ seq: 20, notice: 'completed' })] });
    await until(() => env.runtime.diag.state().lastEventSeq === 20, 2000, 'suppressed event processed');
    assert.equal(env.runtime.diag.state().lastSuppressed.reason, 'policy-background-active');
    assert.equal(env.runtime.diag.state().lastNotification, null);
    // 2) then a delivered notice (approval): it supersedes the suppression.
    host.pushEvent({ bootId: BOOT_A, seq: 21, pendingCount: 1, events: [makeShow({ seq: 21, notice: 'approval' })] });
    await until(() => env.spy.state.constructed.length === 1, 2000, 'approval shown');
    const st = env.runtime.diag.state();
    assert.notEqual(st.lastNotification, null, 'the delivered notice is recorded');
    assert.equal(st.lastSuppressed, null, 'the older suppression is cleared');
    // 3) and a newer suppression clears the delivered notice in turn.
    host.pushEvent({ bootId: BOOT_A, seq: 22, pendingCount: 0, events: [makeShow({ seq: 22, notice: 'completed' })] });
    await until(() => env.runtime.diag.state().lastEventSeq === 22, 2000, 'second suppressed event processed');
    assert.equal(env.runtime.diag.state().lastNotification, null);
    assert.equal(env.runtime.diag.state().lastSuppressed.seq, 22);
  } finally {
    runtime_dispose(env);
  }
});

test('runtime: muteEnabled=false stops handleShow from suppressing a muted session with reason muted', async () => {
  const host = makeHost();
  host.state.settings = makeSettings({ muteEnabled: true, mutedSessionIds: ['sess-muted'] });
  const env = await bootRuntime(host);
  try {
    await until(() => env.runtime.diag.ready && env.runtime.diag.state().role === 'leader', 2000, 'ready');
    // Muting on: the client gate still drops a Host show event for the muted session.
    host.pushEvent({ bootId: BOOT_A, seq: 60, pendingCount: 0, events: [makeShow({ seq: 60, key: 'sess-muted', sessionId: 'sess-muted', notice: 'failed', tag: 'dsh-notify:sess-muted' })] });
    await until(() => env.runtime.diag.state().lastEventSeq === 60, 2000, 'muted show processed');
    assert.equal(env.spy.state.constructed.length, 0, 'muting on: the muted session is suppressed');
    assert.equal(env.runtime.diag.state().lastSuppressed?.reason, 'muted');
    assert.equal(env.runtime.diag.state().lastNotification, null);
    // Turning the master switch off lifts the client-side muted filter (the list itself is kept).
    host.pushEvent({ bootId: BOOT_A, seq: 61, pendingCount: 0, events: [{ seq: 61, time: 2, kind: 'settings', settings: makeSettings({ muteEnabled: false, mutedSessionIds: ['sess-muted'] }) }] });
    await until(() => env.runtime.diag.state().lastEventSeq === 61, 2000, 'muting off applied');
    assert.equal(env.runtime.diag.state().settings.muteEnabled, false);
    assert.deepEqual(env.runtime.diag.state().settings.mutedSessionIds, ['sess-muted'], 'the saved list is kept');
    // The Host now publishes the show event; the client must deliver it instead of suppressing with 'muted'.
    host.pushEvent({ bootId: BOOT_A, seq: 62, pendingCount: 0, events: [makeShow({ seq: 62, key: 'sess-muted', sessionId: 'sess-muted', notice: 'failed', tag: 'dsh-notify:sess-muted' })] });
    await until(() => env.spy.state.constructed.length === 1, 2000, 'the notice bypassing the mute list is shown');
    assert.equal(env.runtime.diag.state().lastSuppressed, null, 'no muted suppression was recorded');
    assert.equal(env.runtime.diag.state().lastNotification?.key, 'sess-muted');
    assert.equal(env.spy.state.constructed[0].options.tag, 'dsh-notify:sess-muted');
  } finally {
    runtime_dispose(env);
  }
});

test('runtime: a test:true completed notice bypasses the foreground suppression (focused window)', async () => {
  const host = makeHost();
  const env = await bootRuntime(host);
  try {
    await until(() => env.runtime.diag.ready && env.runtime.diag.state().role === 'leader', 2000, 'ready');
    // The window is focused and not idle (fakeDoc(true) / fresh clock): a normal
    // completed notice is suppressed, but a synthetic test one must still be shown.
    host.pushEvent({ bootId: BOOT_A, seq: 30, pendingCount: 0, events: [makeShow({ seq: 30, sessionId: 'dsh-notify-test', key: 'dsh-notify-test', tag: 'dsh-notify:dsh-notify-test', notice: 'completed', source: 'test' })] });
    await until(() => env.runtime.diag.state().lastEventSeq === 30, 2000, 'test event processed');
    assert.equal(env.spy.state.constructed.length, 1, 'the test completed banner is shown even while the window is focused');
    assert.equal(env.runtime.diag.state().lastSuppressed, null);
    assert.equal(env.runtime.diag.state().lastNotification?.key, 'dsh-notify-test');
  } finally {
    runtime_dispose(env);
  }
});

test('runtime: a synthetic test notice records the localized test title in lastNotification (no untitled fallback)', async () => {
  const host = makeHost();
  const env = await bootRuntime(host, { locale: 'zh' });
  try {
    await until(() => env.runtime.diag.ready && env.runtime.diag.state().role === 'leader', 2000, 'ready');
    // The Host publishes the localized test title as sessionTitle (POST /test).
    host.pushEvent({ bootId: BOOT_A, seq: 32, pendingCount: 0, events: [makeShow({ seq: 32, sessionId: 'dsh-notify-test', key: 'dsh-notify-test', tag: 'dsh-notify:dsh-notify-test', notice: 'approval', source: 'test', sessionTitle: '测试通知' })] });
    await until(() => env.runtime.diag.state().lastEventSeq === 32, 2000, 'test event processed');
    const state = env.runtime.diag.state();
    assert.equal(state.lastNotification?.title, '审批请求 · 测试通知', 'the diagnostics last-delivery row carries the localized test title');
    assert.equal(state.lastNotification?.title.includes('未命名会话'), false, 'the test notice never shows the untitled fallback');
    assert.equal(env.spy.state.constructed.length, 1);
    assert.equal(env.spy.state.constructed[0].title, '审批请求 · 测试通知', 'the banner title uses the same localized test title');
  } finally {
    runtime_dispose(env);
  }
});

test('runtime: a test:true notice still respects the enabled master switch', async () => {
  const host = makeHost();
  host.state.settings = makeSettings({ enabled: false });
  const env = await bootRuntime(host);
  try {
    await until(() => env.runtime.diag.ready && env.runtime.diag.state().role === 'leader', 2000, 'ready');
    host.pushEvent({ bootId: BOOT_A, seq: 31, pendingCount: 0, events: [makeShow({ seq: 31, sessionId: 'dsh-notify-test', key: 'dsh-notify-test', tag: 'dsh-notify:dsh-notify-test', notice: 'completed', source: 'test' })] });
    await until(() => env.runtime.diag.state().lastEventSeq === 31, 2000, 'test event processed');
    assert.equal(env.spy.state.constructed.length, 0, 'enabled=false still suppresses the popup');
    assert.equal(env.runtime.diag.state().lastSuppressed.reason, 'disabled');
  } finally {
    runtime_dispose(env);
  }
});

test('runtime: rememberSessionTitle fills the muted title immediately and yields to authoritative /health titles', async () => {
  const baseHealth = (titles) => ({
    ok: true,
    version: '0.1.0',
    platform: 'darwin',
    desktop: true,
    bootId: BOOT_A,
    seq: 10,
    pendingCount: 0,
    faults: [],
    mutedSessionTitles: titles,
  });
  const host = makeHost();
  host.state.onHealth = (index) => (index === 0 ? baseHealth({}) : baseHealth({ 'sess-authoritative': 'Authoritative title' }));
  const env = await bootRuntime(host);
  try {
    await until(() => env.runtime.diag.ready, 2000, 'ready');
    assert.equal(await env.runtime.updateSettings({ mutedSessionIds: ['sess-opt', 'sess-authoritative'] }), true);
    await until(() => env.runtime.diag.state().mutedSessionTitles['sess-authoritative'] === 'Authoritative title', 2000, 'authoritative title arrived');
    env.runtime.rememberSessionTitle('sess-opt', '  Optimistic title  ');
    env.runtime.rememberSessionTitle('sess-authoritative', 'Stale title');
    assert.equal(env.runtime.diag.state().mutedSessionTitles['sess-opt'], 'Optimistic title', 'the optimistic title is visible at once');
    assert.equal(env.runtime.diag.state().mutedSessionTitles['sess-authoritative'], 'Authoritative title', 'authoritative /health titles win');
    await env.runtime.refreshHealth();
    assert.equal(env.runtime.diag.state().mutedSessionTitles['sess-opt'], 'Optimistic title', 'the optimistic title survives a /health refresh while the authoritative map lacks it');
    assert.equal(await env.runtime.updateSettings({ mutedSessionIds: ['sess-authoritative'] }), true);
    assert.equal(env.runtime.diag.state().mutedSessionTitles['sess-opt'], undefined, 'unmuting drops the optimistic title');
  } finally {
    runtime_dispose(env);
  }
});

test('runtime: a slow older /health response never overwrites a newer mutedSessionTitles snapshot', async () => {
  const baseHealth = (titles) => ({
    ok: true,
    version: '0.1.0',
    platform: 'darwin',
    desktop: true,
    bootId: BOOT_A,
    seq: 10,
    pendingCount: 0,
    faults: [],
    mutedSessionTitles: titles,
  });
  let releaseOld;
  const oldPending = new Promise((resolve) => { releaseOld = resolve; });
  const host = makeHost();
  host.state.onHealth = (index) => {
    if (index === 0) return baseHealth({});
    if (index === 1) return oldPending.then(() => baseHealth({ 'sess-m': 'Old title' }));
    return baseHealth({ 'sess-m': 'New title' });
  };
  const env = await bootRuntime(host);
  try {
    await until(() => env.runtime.diag.ready, 2000, 'ready');
    assert.deepEqual(env.runtime.diag.state().mutedSessionTitles, {}, 'the handshake snapshot is pending');
    const slowRefresh = env.runtime.refreshHealth();
    await flush();
    await env.runtime.refreshHealth();
    assert.deepEqual(env.runtime.diag.state().mutedSessionTitles, { 'sess-m': 'New title' }, 'the newer /health response lands first');
    releaseOld();
    await slowRefresh;
    assert.deepEqual(env.runtime.diag.state().mutedSessionTitles, { 'sess-m': 'New title' }, 'the older slow response is discarded by healthRefreshSeq');
  } finally {
    runtime_dispose(env);
  }
});

test('runtime: external Long-Poll and BroadcastChannel settings pushes with missing titles trigger /health backfill', async () => {
  const baseHealth = (titles) => ({
    ok: true,
    version: '0.1.0',
    platform: 'darwin',
    desktop: true,
    bootId: BOOT_A,
    seq: 10,
    pendingCount: 0,
    faults: [],
    mutedSessionTitles: titles,
  });
  const host = makeHost();
  host.state.onHealth = (index) => (index === 0 ? baseHealth({}) : baseHealth({ 'sess-pushed': 'Pushed title', 'sess-second': 'Second title' }));
  const env = await bootRuntime(host);
  const healthCalls = () => host.state.calls.filter((c) => c.url === '/api/dsh-notify/health').length;
  try {
    await until(() => env.runtime.diag.ready && env.runtime.diag.state().role === 'leader', 2000, 'ready');
    // Both external paths deliver settings without waiting for /health to resolve titles.
    const beforePoll = healthCalls();
    host.pushEvent({ bootId: BOOT_A, seq: 40, pendingCount: 0, events: [{ seq: 40, time: 2, kind: 'settings', settings: makeSettings({ mutedSessionIds: ['sess-pushed'] }) }] });
    await until(() => env.runtime.diag.state().mutedSessionTitles['sess-pushed'] === 'Pushed title', 2000, 'Long-Poll settings title backfill');
    assert.ok(healthCalls() > beforePoll, 'the Long-Poll settings push triggered a /health read');
    // Wait for the Long-Poll loop to re-enter /events (leader election can also issue
    // a /health read right after the first settings push).
    await until(() => host.state.calls.some((c) => c.url.startsWith('/api/dsh-notify/events?after=40')), 2000, 'Long-Poll resumes');

    const beforeBus = healthCalls();
    // A peer window posts the same settings envelope shape as `bus.post`.
    const sender = new env.hub.HubChannel('dsh-notify-bus');
    sender.postMessage({ v: 1, windowId: 'win-other', type: 'settings', settings: makeSettings({ mutedSessionIds: ['sess-pushed', 'sess-second'] }) });
    sender.close();
    await until(() => env.runtime.diag.state().mutedSessionTitles['sess-second'] === 'Second title', 2000, `BroadcastChannel settings title backfill (calls ${healthCalls()}, before ${beforeBus})`);
  } finally {
    runtime_dispose(env);
  }
});

test('runtime: refreshHealth updates titles without moving the Long-Poll cursor, while handshake initializes it', async () => {
  const baseHealth = (patch = {}) => ({
    ok: true,
    version: '0.1.0',
    platform: 'darwin',
    desktop: true,
    bootId: BOOT_A,
    seq: 10,
    pendingCount: 0,
    faults: [],
    ...patch,
  });
  const host = makeHost();
  const handshakeHealth = baseHealth({ seq: 10, mutedSessionTitles: { 'sess-m': 'Handshake title' } });
  const refreshedHealth = baseHealth({ bootId: 'boot-bbbbbbbbbbbbbb', seq: 99, pendingCount: 2, mutedSessionTitles: { 'sess-m': 'Refreshed title' } });
  // index 0: handshake; index 1: Long-Poll baseline (agrees with handshake); index 2: refreshHealth.
  host.state.onHealth = (index) => {
    if (index === 0) return handshakeHealth;
    if (index === 1) return { ...handshakeHealth };
    if (index === 2) return refreshedHealth;
    return undefined;
  };
  const env = await bootRuntime(host);
  try {
    await until(() => env.runtime.diag.ready, 2000, 'ready');
    assert.equal(env.runtime.diag.state().seq, 10, 'handshake initializes the Long-Poll cursor seq');
    assert.equal(env.runtime.diag.state().bootId, BOOT_A, 'handshake initializes the Long-Poll cursor bootId');
    assert.equal(env.runtime.diag.state().pendingCount, 0, 'handshake adopts the initial pending count');
    await until(() => host.state.calls.some((c) => c.url.startsWith('/api/dsh-notify/events?')), 2000, 'Long-Poll baseline read');
    await env.runtime.refreshHealth();
    await flush(20);
    assert.equal(env.runtime.diag.state().seq, 10, 'refreshHealth never moves the Long-Poll cursor seq');
    assert.equal(env.runtime.diag.state().bootId, BOOT_A, 'refreshHealth never moves the Long-Poll cursor bootId');
    assert.equal(env.runtime.diag.state().pendingCount, 2, 'refreshHealth still updates pendingCount');
    assert.deepEqual(env.runtime.diag.state().mutedSessionTitles, { 'sess-m': 'Refreshed title' }, 'refreshHealth still updates authoritative titles');
  } finally {
    runtime_dispose(env);
  }
});

test('runtime: updateSettings emits one /health backfill even when a Long-Poll settings echo repeats the same muted ids', async () => {
  const baseHealth = (titles) => ({
    ok: true,
    version: '0.1.0',
    platform: 'darwin',
    desktop: true,
    bootId: BOOT_A,
    seq: 10,
    pendingCount: 0,
    faults: [],
    mutedSessionTitles: titles,
  });
  const host = makeHost();
  host.state.onHealth = (index) => (index === 0 ? baseHealth({}) : baseHealth({ 'sess-x': 'Resolved X' }));
  const env = await bootRuntime(host);
  const healthCalls = () => host.state.calls.filter((c) => c.url === '/api/dsh-notify/health').length;
  try {
    await until(() => env.runtime.diag.ready && env.runtime.diag.state().role === 'leader', 2000, 'ready');
    // Wait for the Long-Poll loop's baseline /health before counting backfill requests.
    await until(() => host.state.calls.some((c) => c.url.startsWith('/api/dsh-notify/events?')), 2000, 'Long-Poll started');
    const before = healthCalls();
    assert.equal(await env.runtime.updateSettings({ mutedSessionIds: ['sess-x'] }), true);
    await until(() => env.runtime.diag.state().mutedSessionTitles['sess-x'] === 'Resolved X', 2000, 'updateSettings backfilled the title');
    // The Host echoes the saved settings document through Long-Poll; it must not add a second /health.
    host.pushEvent({ bootId: BOOT_A, seq: 41, pendingCount: 0, events: [{ seq: 41, time: 2, kind: 'settings', settings: makeSettings({ mutedSessionIds: ['sess-x'] }) }] });
    await until(() => env.runtime.diag.state().lastEventSeq === 41, 2000, 'the echoed settings event was processed');
    await flush(20);
    assert.equal(healthCalls() - before, 1, 'one updateSettings produces exactly one /health backfill');

    const beforeUnrelated = healthCalls();
    host.pushEvent({ bootId: BOOT_A, seq: 42, pendingCount: 0, events: [{ seq: 42, time: 3, kind: 'settings', settings: makeSettings({ mutedSessionIds: ['sess-x'], privacyMode: true }) }] });
    await until(() => env.runtime.diag.state().lastEventSeq === 42, 2000, 'the unrelated settings event was processed');
    await flush(20);
    assert.equal(healthCalls() - beforeUnrelated, 0, 'an unrelated settings change does not re-read /health');
    assert.equal(env.runtime.diag.settings.privacyMode, true);
  } finally {
    runtime_dispose(env);
  }
});

test('runtime: muteEnabled=false skips the /health refresh and turning it back on triggers one', async () => {
  const host = makeHost();
  const env = await bootRuntime(host);
  const healthCalls = () => host.state.calls.filter((c) => c.url === '/api/dsh-notify/health').length;
  try {
    await until(() => env.runtime.diag.ready && env.runtime.diag.state().role === 'leader', 2000, 'ready');
    // Wait for the Long-Poll loop's baseline /health before counting backfill requests.
    await until(() => host.state.calls.some((c) => c.url.startsWith('/api/dsh-notify/events?')), 2000, 'Long-Poll started');
    const before = healthCalls();
    // Turning the mute master switch off needs no /health read: the Host skips both lookups.
    host.pushEvent({ bootId: BOOT_A, seq: 50, pendingCount: 0, events: [{ seq: 50, time: 2, kind: 'settings', settings: makeSettings({ muteEnabled: false, mutedSessionIds: ['sess-m'] }) }] });
    await until(() => env.runtime.diag.state().lastEventSeq === 50, 2000, 'muting off applied');
    await flush(20);
    assert.equal(env.runtime.diag.state().settings.muteEnabled, false);
    assert.equal(healthCalls(), before, 'no /health while muteEnabled is false');
    // Turning it back on needs one refresh to restore titles and workspace names.
    host.pushEvent({ bootId: BOOT_A, seq: 51, pendingCount: 0, events: [{ seq: 51, time: 3, kind: 'settings', settings: makeSettings({ muteEnabled: true, mutedSessionIds: ['sess-m'] }) }] });
    await until(() => env.runtime.diag.state().lastEventSeq === 51, 2000, 'muting on applied');
    await until(() => healthCalls() > before, 2000, 'false->true re-enabled refresh');
    await flush(20);
    assert.equal(healthCalls() - before, 1, 'exactly one /health read for the re-enable');
  } finally {
    runtime_dispose(env);
  }
});
