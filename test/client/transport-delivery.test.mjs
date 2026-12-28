import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createLeaderElector, LEADER_LOCK } from '../../src/client/domains/transport/leader.ts';
import { createLongPoll, DEFAULT_BACKOFF_MS } from '../../src/client/domains/transport/longpoll.ts';
import { createAppBadge } from '../../src/client/domains/delivery/app-badge.ts';
import { createClickHandler } from '../../src/client/domains/delivery/click-handler.ts';
import { ApiError, createApi, toApiError } from '../../src/client/shared/api.ts';
import { safeGetItem, safeRemoveItem, safeSetItem } from '../../src/client/shared/storage.ts';
import { fakeClock, fakeTimers, flush, makeLocks, makeSettings, makeShow, spyNotification, until } from './helpers.mjs';

/* ------------------------------------------------------------------ leader election */

test('leader: first elector becomes leader, a second waits as follower without polling', async () => {
  const locks = makeLocks();
  const roles1 = [];
  const roles2 = [];
  const first = createLeaderElector({ locks, onRole: (r) => roles1.push(r) });
  const second = createLeaderElector({ locks, onRole: (r) => roles2.push(r) });
  first.start();
  second.start();
  await flush();
  assert.equal(first.role, 'leader');
  assert.equal(second.role, 'follower');
  assert.deepEqual(roles1, ['leader']);
  assert.deepEqual(roles2, []);
  assert.equal(locks.waiterCount(), 1);
  // dispose of the follower removes it from the queue and rejects its request quietly:
  // the lock stays held by the first elector, which remains leader.
  second.dispose();
  assert.equal(second.role, 'follower');
  assert.equal(locks.waiterCount(), 0);
  assert.equal(first.role, 'leader');
  assert.equal(locks.isHeld(), true);
  first.dispose();
  assert.equal(first.role, 'follower');
  await flush(5); // the lock is released asynchronously, like the real Web Locks API
  assert.equal(locks.isHeld(), false);
});

test('leader: when the leader releases, the queued follower takes over without polling', async () => {
  const locks = makeLocks();
  const first = createLeaderElector({ locks });
  const second = createLeaderElector({ locks });
  first.start();
  second.start();
  await flush();
  assert.equal(first.role, 'leader');
  assert.equal(second.role, 'follower');
  locks.releaseAll();
  await flush();
  assert.equal(first.role, 'follower');
  assert.equal(second.role, 'leader');
  second.dispose();
  await flush();
  assert.equal(locks.isHeld(), false);
  await flush();
  // No unhandled rejection leaked from the aborted request.
  assert.equal(locks.waiterCount(), 0);
});

test('leader: dispose aborts the held request and the queued waiter as well (idempotent)', async () => {
  const locks = makeLocks();
  const a = createLeaderElector({ locks });
  const b = createLeaderElector({ locks });
  a.start();
  b.start();
  await flush();
  assert.equal(a.role, 'leader');
  a.dispose();
  a.dispose();
  await flush();
  assert.equal(b.role, 'leader', 'the waiter is promoted after the leader lock is released');
  b.dispose();
  await flush();
  assert.equal(locks.isHeld(), false);
});

test('leader: without navigator.locks it stays follower and reports the degradation', async () => {
  const errors = [];
  const elector = createLeaderElector({ locks: {}, onError: (e) => errors.push(String(e)) });
  elector.start();
  await flush();
  assert.equal(elector.role, 'follower');
  assert.equal(elector.started, true);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /locks-unavailable/);
  assert.doesNotThrow(() => elector.dispose());
});

test('leader: a request error (unexpected) leaves the elector follower and reports it', async () => {
  const errors = [];
  const locks = {
    request: () => Promise.reject(new Error('boom')),
  };
  const elector = createLeaderElector({ locks, onError: (e) => errors.push(String(e)) });
  elector.start();
  await flush();
  assert.equal(elector.role, 'follower');
  assert.equal(errors.length, 1);
  assert.match(errors[0], /boom/);
});

test('leader: default lock name is dsh-notify-leader and the request uses exclusive mode', async () => {
  const seen = [];
  const locks = {
    request(name, options, cb) {
      seen.push({ name, mode: options.mode, hasSignal: options.signal instanceof AbortSignal });
      return Promise.resolve(cb());
    },
  };
  const elector = createLeaderElector({ locks });
  assert.equal(LEADER_LOCK, 'dsh-notify-leader');
  elector.start();
  await flush();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].name, 'dsh-notify-leader');
  assert.equal(seen[0].mode, 'exclusive');
  assert.equal(seen[0].hasSignal, true);
  elector.dispose();
});

/* ------------------------------------------------------------------ long-poll */

const BOOT_A = 'boot-aaaaaaaaaaaaaaaa';
const BOOT_B = 'boot-bbbbbbbbbbbbbbbb';

/** A scripted fake API for the Long-Poll loop. */
function fakeApi(script) {
  const calls = { health: 0, events: [], signals: [] };
  const waiters = [];
  let eventsHandler = null;
  const api = {
    async health(signal) {
      calls.health += 1;
      calls.signals.push(signal);
      const next = script.health.shift();
      if (next instanceof Error) throw next;
      return next;
    },
    async events(after, boot, signal) {
      calls.events.push({ after, boot });
      calls.signals.push(signal);
      const next = script.events.shift();
      if (next === undefined) {
        // Block until the test pushes more or the signal aborts.
        return new Promise((resolve, reject) => {
          waiters.push({ resolve, reject });
          signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        });
      }
      if (typeof next === 'function') return next(after, boot, signal);
      if (next instanceof Error) throw next;
      return next;
    },
  };
  return {
    api,
    calls,
    push(item) {
      const waiter = waiters.shift();
      if (waiter !== undefined) waiter.resolve(item);
      else script.events.push(item);
    },
    waiters,
  };
}

/** An alternative API fake that records requests and yields queued responses in order. */
function queuedApi(responses) {
  const calls = { health: [], events: [] };
  return {
    calls,
    api: {
      async health(signal) {
        calls.health.push({ signal });
        const item = responses.shift();
        return item;
      },
      async events(after, boot, signal) {
        calls.events.push({ after, boot, signal });
        const item = responses.shift();
        if (item === undefined) {
          return new Promise((_, reject) => {
            signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
          });
        }
        if (item instanceof Error) throw item;
        return item;
      },
    },
  };
}

const sleepReal = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('longpoll: cold start adopts the /health baseline and never emits historical events', async () => {
  const { api, calls, push } = fakeApi({
    health: [{ bootId: BOOT_A, seq: 10, pendingCount: 2, ok: true, version: '1', platform: 'darwin', desktop: true, faults: [] }],
    events: [],
  });
  const baselines = [];
  const emitted = [];
  const loop = createLongPoll({
    api,
    onBaseline: (status) => baselines.push(status),
    onEvents: (events, status) => emitted.push({ events, status }),
    onStatus: () => {},
    timers: fakeTimers(fakeClock()),
  });
  loop.start();
  await until(() => baselines.length === 1 && calls.events.length === 1, 2000, 'baseline + first poll');
  assert.deepEqual(baselines, [{ bootId: BOOT_A, seq: 10, pendingCount: 2 }]);
  assert.equal(emitted.length, 0);
  assert.deepEqual(calls.events[0].after, 10, 'first poll starts at the baseline cursor');
  assert.equal(calls.events[0].boot, BOOT_A);
  // The next response carries only newer events: they are emitted in seq order.
  push({ bootId: BOOT_A, seq: 12, pendingCount: 2, events: [makeShow({ seq: 11 }), makeShow({ seq: 12, notice: 'failed' })] });
  await until(() => emitted.length === 1, 2000, 'first incremental events');
  assert.deepEqual(emitted[0].events.map((e) => e.seq), [11, 12]);
  await until(() => calls.events.length === 2, 2000, 'second poll issued');
  assert.equal(calls.events[1].after, 12, 'cursor advances to the returned seq');
  // Out-of-order payload events are sorted ascending.
  push({ bootId: BOOT_A, seq: 14, pendingCount: 1, events: [makeShow({ seq: 14 }), makeShow({ seq: 13 })] });
  await until(() => emitted.length === 2, 2000, 'sorted events');
  assert.deepEqual(emitted[1].events.map((e) => e.seq), [13, 14]);
  loop.dispose();
  assert.equal(loop.running, false);
});

test('longpoll: a changed bootId resets to the new baseline without emitting anything', async () => {
  const { api, calls, push } = fakeApi({ health: [{ bootId: BOOT_A, seq: 5, pendingCount: 1 }], events: [] });
  const baselines = [];
  const emitted = [];
  const loop = createLongPoll({
    api,
    onBaseline: (s) => baselines.push(s),
    onEvents: (events) => emitted.push(events),
    onStatus: () => {},
    timers: fakeTimers(fakeClock()),
  });
  loop.start();
  await until(() => calls.events.length === 1, 2000, 'first poll');
  // Host restarted: new bootId; even if old events were in the payload they must not surface.
  push({ bootId: BOOT_B, seq: 3, pendingCount: 0, events: [makeShow({ seq: 2 }), makeShow({ seq: 3 })] });
  await until(() => baselines.length === 2, 2000, 'new baseline');
  assert.equal(emitted.length, 0);
  assert.deepEqual(baselines[1], { bootId: BOOT_B, seq: 3, pendingCount: 0 });
  await until(() => calls.events.length === 2, 2000, 'poll after reset');
  assert.equal(calls.events[1].after, 3);
  assert.equal(calls.events[1].boot, BOOT_B);
  push({ bootId: BOOT_B, seq: 4, pendingCount: 1, events: [makeShow({ seq: 4, key: 'session-x', sessionId: 'session-x' })] });
  await until(() => emitted.length === 1, 2000, 'event after new boot');
  assert.deepEqual(emitted[0].map((e) => e.seq), [4]);
  loop.dispose();
});

test('longpoll: empty events (server timeout) continue polling with the same cursor', async () => {
  const { api, calls, push } = fakeApi({
    health: [{ bootId: BOOT_A, seq: 4, pendingCount: 0 }],
    events: [{ bootId: BOOT_A, seq: 4, pendingCount: 0, events: [] }],
  });
  const statuses = [];
  const loop = createLongPoll({
    api,
    onBaseline: () => {},
    onEvents: () => assert.fail('empty timeout payload must not emit'),
    onStatus: (s) => statuses.push(s),
    timers: fakeTimers(fakeClock()),
  });
  loop.start();
  await until(() => calls.events.length === 2, 2000, 'two polls after an empty response');
  assert.deepEqual(calls.events.map((c) => c.after), [4, 4]);
  assert.equal(statuses.length, 1);
  push({ bootId: BOOT_A, seq: 5, pendingCount: 1, events: [makeShow({ seq: 5 })] });
  await until(() => calls.events.length === 3, 2000, 'third poll');
  assert.equal(calls.events[2].after, 5);
  loop.dispose();
});

test('longpoll: network errors retry with backoff 0.5s / 1s / 2s / 5s / 5s', async () => {
  const clock = fakeClock(0);
  const timers = fakeTimers(clock);
  const errors = [];
  const attempts = [];
  let fail = true;
  const api = {
    async health(signal) {
      attempts.push(clock.now());
      if (fail) throw new Error('network down');
      return { bootId: BOOT_A, seq: 7, pendingCount: 0 };
    },
    events: () => new Promise(() => {}),
  };
  const loop = createLongPoll({
    api,
    onBaseline: () => {},
    onEvents: () => {},
    onStatus: () => {},
    onError: (e) => errors.push(String(e)),
    timers,
  });
  loop.start();
  await flush(10);
  assert.equal(attempts.length, 1);
  assert.equal(errors.length, 1);
  // First backoff 500 ms.
  timers.advance(499);
  await flush(10);
  assert.equal(attempts.length, 1);
  timers.advance(1);
  await flush(10);
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts, [0, 500]);
  timers.advance(1000);
  await flush(10);
  assert.equal(attempts.length, 3);
  timers.advance(2000);
  await flush(10);
  assert.equal(attempts.length, 4);
  timers.advance(5000);
  await flush(10);
  assert.equal(attempts.length, 5);
  // Cap: the last step repeats.
  timers.advance(5000);
  await flush(10);
  assert.equal(attempts.length, 6);
  assert.deepEqual(attempts, [0, 500, 1500, 3500, 8500, 13500]);
  assert.deepEqual([...DEFAULT_BACKOFF_MS], [500, 1000, 2000, 5000]);
  // Recovery: the next attempt succeeds and adopts the baseline.
  fail = false;
  timers.advance(5000);
  let baselined = false;
  await flush(10);
  assert.equal(attempts.length >= 7, true);
  loop.dispose();
  void baselined;
});

test('longpoll: a failing events request backs off, then resumes from the same cursor', async () => {
  const clock = fakeClock(0);
  const timers = fakeTimers(clock);
  const requests = [];
  const responses = [
    { bootId: BOOT_A, seq: 2, pendingCount: 0, events: [] },
    new Error('reset'),
    { bootId: BOOT_A, seq: 3, pendingCount: 1, events: [makeShow({ seq: 3 })] },
  ];
  const api = {
    async health() { return { bootId: BOOT_A, seq: 1, pendingCount: 0 }; },
    async events(after, boot) {
      requests.push({ after, boot });
      const next = responses.shift();
      if (next instanceof Error) throw next;
      if (next === undefined) return new Promise(() => {});
      return next;
    },
  };
  const emitted = [];
  const errors = [];
  const loop = createLongPoll({ api, onBaseline: () => {}, onEvents: (e) => emitted.push(...e), onStatus: () => {}, onError: (e) => errors.push(String(e?.message ?? e)), timers });
  loop.start();
  await until(() => requests.length === 2 && errors.length === 1, 2000, 'error after first events request');
  assert.equal(emitted.length, 0);
  timers.advance(500);
  await until(() => requests.length >= 3 && emitted.length === 1, 2000, 'retry from the same cursor');
  // First response advanced the cursor to 2 (empty timeout payload); the retry resumes from it.
  assert.deepEqual(requests.slice(0, 3), [{ after: 1, boot: BOOT_A }, { after: 2, boot: BOOT_A }, { after: 2, boot: BOOT_A }]);
  assert.deepEqual(emitted.map((e) => e.seq), [3]);
  loop.dispose();
});

test('longpoll: malformed payloads are treated as errors and never emit', async () => {
  const clock = fakeClock(0);
  const timers = fakeTimers(clock);
  const errors = [];
  let phase = 0;
  const api = {
    async health() {
      phase += 1;
      if (phase === 1) return { bootId: '', seq: 'x' }; // malformed -> error -> retry health
      return { bootId: BOOT_A, seq: 2, pendingCount: 0 };
    },
    async events() {
      return { bootId: BOOT_A, seq: 3, pendingCount: 0, events: 'nope' };
    },
  };
  const emitted = [];
  const baselines = [];
  const loop = createLongPoll({ api, onBaseline: (s) => baselines.push(s), onEvents: (e) => emitted.push(...e), onStatus: () => {}, onError: (e) => errors.push(String(e?.message ?? e)), timers });
  loop.start();
  await flush(10);
  assert.equal(errors.length, 1);
  timers.advance(500);
  await flush(10);
  assert.equal(baselines.length, 1);
  assert.equal(baselines[0].seq, 2);
  assert.equal(errors.length, 2);
  assert.equal(emitted.length, 0);
  loop.dispose();
});

test('longpoll: malformed events inside a valid payload are dropped, valid ones delivered', async () => {
  let polled = 0;
  const api = {
    async health() { return { bootId: BOOT_A, seq: 1, pendingCount: 0 }; },
    async events() {
      polled += 1;
      // After the first payload the fake waits (like a real idle Long-Poll would) instead of
      // returning synchronously, so the loop does not spin.
      if (polled > 1) return new Promise(() => {});
      return {
        bootId: BOOT_A,
        seq: 3,
        pendingCount: 0,
        events: [{ bogus: true }, { ...makeShow({ seq: 2 }), notice: 'not-a-kind' }, makeShow({ seq: 3 })],
      };
    },
  };
  const emitted = [];
  const loop = createLongPoll({ api, onBaseline: () => {}, onEvents: (e) => emitted.push(...e), onStatus: () => {}, timers: fakeTimers(fakeClock()) });
  loop.start();
  await until(() => emitted.length === 1, 2000, 'valid event');
  assert.deepEqual(emitted.map((e) => e.seq), [3]);
  loop.dispose();
});

test('longpoll: dispose aborts the in-flight request and stops the loop (idempotent)', async () => {
  const { api, calls } = fakeApi({ health: [{ bootId: BOOT_A, seq: 1, pendingCount: 0 }], events: [] });
  const loop = createLongPoll({ api, onBaseline: () => {}, onEvents: () => {}, onStatus: () => {}, timers: fakeTimers(fakeClock()) });
  loop.start();
  await until(() => calls.events.length === 1, 2000, 'in-flight poll');
  const signal = calls.events.length > 0 ? calls.signals[calls.signals.length - 1] : null;
  assert.equal(signal.aborted, false);
  loop.dispose();
  loop.dispose();
  assert.equal(signal.aborted, true, 'the in-flight request signal is aborted');
  assert.equal(loop.running, false);
  await flush(10);
  assert.equal(calls.events.length, 1, 'no further requests after dispose');
});

test('longpoll: health errors also back off and retry', async () => {
  const clock = fakeClock(0);
  const timers = fakeTimers(clock);
  let n = 0;
  const errors = [];
  const api = {
    async health() {
      n += 1;
      if (n === 1) throw new ApiError('E_NET', 'down', 0);
      return { bootId: BOOT_A, seq: 1, pendingCount: 0 };
    },
    async events() { return new Promise(() => {}); },
  };
  const baselines = [];
  const loop = createLongPoll({ api, onBaseline: (s) => baselines.push(s), onEvents: () => {}, onStatus: () => {}, onError: (e) => errors.push(e), timers });
  loop.start();
  await flush(10);
  assert.equal(baselines.length, 0);
  assert.equal(errors.length, 1);
  timers.advance(499);
  await flush(10);
  assert.equal(baselines.length, 0);
  timers.advance(1);
  await flush(10);
  assert.equal(baselines.length, 1);
  loop.dispose();
});

/* ------------------------------------------------------------------ api client */

test('api: builds same-origin URLs with cache no-store, parses errors into ApiError', async () => {
  const calls = [];
  const fetchFake = async (url, init) => {
    calls.push({ url, init });
    if (url === '/api/dsh-notify/health') {
      return new Response(JSON.stringify({ ok: true, version: '0.1.0', platform: 'darwin', desktop: true, bootId: BOOT_A, seq: 3, pendingCount: 1, faults: [] }), { status: 200 });
    }
    if (url.startsWith('/api/dsh-notify/events')) {
      return new Response(JSON.stringify({ bootId: BOOT_A, seq: 3, pendingCount: 1, events: [] }), { status: 200 });
    }
    if (url === '/api/dsh-notify/focus') {
      return new Response(JSON.stringify({ ok: false, error: { code: 'E_NOT_IMPLEMENTED', message: 'focus assist is only available on Windows Desktop (Phase 4)' } }), { status: 501 });
    }
    if (url === '/api/dsh-notify/settings') {
      if (init.method === 'POST') return new Response(JSON.stringify({ ...makeSettings(), soundMode: 'off' }), { status: 200 });
      return new Response(JSON.stringify(makeSettings()), { status: 200 });
    }
    return new Response('nope', { status: 500 });
  };
  const clock = fakeClock();
  const api = createApi({ fetch: fetchFake, timers: fakeTimers(clock) });
  const health = await api.health();
  assert.equal(health.seq, 3);
  assert.equal(calls[0].url, '/api/dsh-notify/health');
  assert.equal(calls[0].init.cache, 'no-store');
  assert.equal(calls[0].init.method, 'GET');
  assert.ok(calls[0].init.signal instanceof AbortSignal);

  const payload = await api.events(3, BOOT_A);
  assert.equal(payload.seq, 3);
  assert.equal(calls[1].url, `/api/dsh-notify/events?after=3&boot=${BOOT_A}&timeout=25`);
  assert.equal(calls[1].init.cache, 'no-store');

  // Long-Poll timeout uses the 35 s budget, then aborts the request signal.
  const pendingCall = calls.length;
  const pending = api.events(3, BOOT_A).catch((e) => e);
  void pendingCall;
  await flush(3);
  const eventsCall = calls[calls.length - 1];
  assert.equal(eventsCall.init.signal.aborted, false);
  clock.advance(34_999);
  assert.equal(eventsCall.init.signal.aborted, false);
  clock.advance(1);
  assert.equal(eventsCall.init.signal.aborted, true);
  await pending;

  const updated = await api.updateSettings({ soundMode: 'off' });
  assert.equal(updated.soundMode, 'off');
  const post = calls[calls.length - 1];
  assert.equal(post.init.method, 'POST');
  assert.equal(post.init.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(post.init.body), { soundMode: 'off' });

  const error = await api.focus().catch((e) => e);
  assert.ok(error instanceof ApiError);
  assert.equal(error.code, 'E_NOT_IMPLEMENTED');
  assert.equal(error.status, 501);
  assert.equal(error.message.length > 0, true);
});

test('api: an external abort signal cancels the request and rejects', async () => {
  const fetchFake = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
  });
  const controller = new AbortController();
  const api = createApi({ fetch: fetchFake, timers: fakeTimers(fakeClock()) });
  const pending = api.events(1, BOOT_A, controller.signal);
  controller.abort();
  const error = await pending.catch((e) => e);
  assert.equal(error.name, 'AbortError');
});

test('api: toApiError falls back to HTTP_<status> when no envelope is present', () => {
  const plain = toApiError(null, 502);
  assert.equal(plain.code, 'HTTP_502');
  assert.equal(plain.status, 502);
  const envelope = toApiError({ ok: false, error: { code: 'E_BAD_QUERY', message: 'bad' } }, 400);
  assert.equal(envelope.code, 'E_BAD_QUERY');
  assert.equal(envelope.message, 'bad');
});

test('api: request timeout aborts an ordinary call (15 s) and clears its timer after success', async () => {
  const clock = fakeClock();
  const timers = fakeTimers(clock);
  let seen = null;
  let mode = 'hang';
  const fetchFake = (url, init) => {
    seen = init.signal;
    if (mode === 'hang') {
      return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError'))));
    }
    return Promise.resolve(new Response(JSON.stringify(makeSettings()), { status: 200 }));
  };
  const api = createApi({ fetch: fetchFake, timers });
  const pending = api.getSettings().catch((e) => e);
  await flush(2);
  clock.advance(14_999);
  assert.equal(seen.aborted, false);
  clock.advance(1);
  assert.equal(seen.aborted, true);
  await pending;
  assert.equal(timers.pending(), 0, 'the one-shot timer is cleared when the request settled');
  mode = 'ok';
  await api.getSettings();
  assert.equal(timers.pending(), 0);
});

/* ------------------------------------------------------------------ app badge */

test('badge: set/clear call navigator APIs with try/catch and swallow rejections', async () => {
  let reject = false;
  const calls = [];
  let mode = 'ok';
  const nav = {
    setAppBadge: (n) => {
      calls.push(['set', n]);
      if (mode === 'throw') throw new Error('badge denied');
      if (reject) return Promise.reject(new Error('rejected'));
      return Promise.resolve();
    },
    clearAppBadge: () => {
      calls.push(['clear']);
      if (mode === 'throw') throw new Error('badge denied');
      return Promise.resolve();
    },
  };
  let unhandled = 0;
  const onUnhandled = () => { unhandled += 1; };
  process.on('unhandledRejection', onUnhandled);
  const badge = createAppBadge({ getNavigator: () => nav });
  assert.equal(badge.set(2), true);
  assert.equal(badge.lastCount, 2);
  reject = true;
  assert.equal(badge.set(3), true);
  assert.equal(badge.lastCount, 3);
  assert.equal(badge.set(0), true);
  assert.equal(badge.lastCount, 0);
  assert.equal(badge.clear(), true);
  reject = false;
  await sleepReal(20);
  process.off('unhandledRejection', onUnhandled);
  assert.equal(unhandled, 0, 'rejected badge promises must never leak');
  assert.deepEqual(calls, [['set', 2], ['set', 3], ['clear'], ['clear']]);

  mode = 'throw';
  assert.equal(badge.set(1), false);
  assert.equal(badge.clear(), false);
  assert.doesNotThrow(() => badge.set(5));
});

test('badge: negative/NaN counts clear, missing navigator or methods are a silent no-op', () => {
  const calls = [];
  const nav = { setAppBadge: (n) => { calls.push(['set', n]); }, clearAppBadge: () => { calls.push(['clear']); } };
  const badge = createAppBadge({ getNavigator: () => nav });
  badge.set(-3);
  badge.set(Number.NaN);
  badge.set(2.9);
  assert.deepEqual(calls, [['clear'], ['clear'], ['set', 2]]);
  const none = createAppBadge({ getNavigator: () => undefined });
  assert.equal(none.set(1), false);
  assert.equal(none.clear(), false);
  const partial = createAppBadge({ getNavigator: () => ({}) });
  assert.equal(partial.set(1), false);
  assert.equal(partial.clear(), false);
});

/* ------------------------------------------------------------------ click handler */

test('click handler: calls window.focus() and uiWorkspace.openSession(sessionId)', () => {
  const calls = [];
  const win = { focus: () => calls.push('focus') };
  const ctx = { uiWorkspace: { openSession: (id) => calls.push(`open:${id}`) } };
  const handler = createClickHandler({ ctx, window: win });
  handler.onClick('session-42');
  assert.deepEqual(calls, ['focus', 'open:session-42']);
});

test('click handler: failures in focus or openSession never escape (no console.error)', () => {
  let errored = 0;
  const original = console.error;
  console.error = () => { errored += 1; };
  try {
    const notes = [];
    const win = { focus: () => { throw new Error('cannot focus'); } };
    const ctx = { uiWorkspace: { openSession: () => { throw new Error('unknown session'); } } };
    const handler = createClickHandler({ ctx, window: win, onDiagnostic: (m) => notes.push(m) });
    assert.doesNotThrow(() => handler.onClick('missing'));
    assert.deepEqual(notes, ['window-focus-failed', 'open-session-failed']);
    // Missing workspace / missing window are also harmless.
    const empty = createClickHandler({ ctx: {}, window: undefined, onDiagnostic: (m) => notes.push(m) });
    assert.doesNotThrow(() => empty.onClick('x'));
    // openSession is read off the context on each click (a replaced method is honoured).
    const replaced = [];
    const mutable = { uiWorkspace: { openSession: () => assert.fail('replaced method must be used') } };
    const h2 = createClickHandler({ ctx: mutable, window: win });
    mutable.uiWorkspace.openSession = (id) => replaced.push(id);
    h2.onClick('session-9');
    assert.deepEqual(replaced, ['session-9']);
  } finally {
    console.error = original;
  }
  assert.equal(errored, 0);
});

/* ------------------------------------------------------------------ storage */

test('storage: every access is guarded; throwing storage degrades to null/false', () => {
  const memory = new Map();
  const ok = {
    getItem: (k) => (memory.has(k) ? memory.get(k) : null),
    setItem: (k, v) => { memory.set(k, v); },
    removeItem: (k) => { memory.delete(k); },
  };
  assert.equal(safeSetItem(ok, 'a', '1'), true);
  assert.equal(safeGetItem(ok, 'a'), '1');
  assert.equal(safeRemoveItem(ok, 'a'), true);
  assert.equal(safeGetItem(ok, 'a'), null);

  const throwing = {
    getItem: () => { throw new Error('SecurityError'); },
    setItem: () => { throw new Error('QuotaExceeded'); },
    removeItem: () => { throw new Error('SecurityError'); },
  };
  assert.equal(safeGetItem(throwing, 'a'), null);
  assert.equal(safeSetItem(throwing, 'a', '1'), false);
  assert.equal(safeRemoveItem(throwing, 'a'), false);
  assert.equal(safeGetItem(null, 'a'), null);
  assert.equal(safeSetItem(undefined, 'a', '1'), false);
  assert.equal(safeRemoveItem(null, 'a'), false);
  // A storage whose getItem returns a non-string is treated as absent.
  assert.equal(safeGetItem({ getItem: () => 42 }, 'a'), null);
});

void spyNotification;
void makeShow;
