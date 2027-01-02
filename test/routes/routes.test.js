/**
 * Route-level tests: guard decisions (403 / 405 / envelopes), Long-Poll suspend
 * and wake-up, cursor replay, cold-start baseline on boot change, settings
 * persistence + broadcast, /test, /presence, /focus assist contract, malformed input.
 *
 * The plugin is started on an ephemeral loopback port over a fake host context
 * (no real host process, no `~/.dsh`).
 */
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { readFile as readFileAsync } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { ROUTES } from '../../lib/shared/constants.js';
import { call, fakeHost, isolatedMenubarOptions, startRoutes, waitFor } from '../helpers/harness.js';

/** @type {Awaited<ReturnType<typeof startRoutes>>} */
let harness;

before(async () => {
  harness = await startRoutes();
});

after(async () => {
  await harness.dispose();
});

/**
 * Shorthand for a loopback JSON call with no extra headers.
 * @param {string} method - HTTP method.
 * @param {string} path - path.
 * @param {unknown} [body] - JSON body.
 * @param {Record<string, string>} [headers] - extra headers.
 * @returns {Promise<Awaited<ReturnType<typeof call>>>} response.
 */
function api(method, path, body, headers) {
  return call(harness.base, method, path, { body, headers });
}

/**
 * Bounded wait for an asynchronous action to land: poll `GET /health` until `pick` holds.
 *
 * A fixed `setTimeout` is not enough under the parallel `npm test` load (the async chain
 * behind a helper stdout line spans readline, the settings write, the sync hook and the
 * broadcast), so every "wait until the chain reached this state" step polls the public
 * surface with a 2 s budget. The caller's own assertions on the returned body are unchanged.
 *
 * @param {string} base - harness base URL.
 * @param {(health: any) => boolean} pick - predicate on the health body.
 * @param {string} what - label reported when the budget expires.
 * @returns {Promise<any>} the health body that satisfied `pick`.
 */
async function waitForHealth(base, pick, what) {
  let last = null;
  const held = await waitFor(async () => {
    last = (await call(base, 'GET', ROUTES.health)).body;
    return pick(last) === true;
  }, 2000);
  assert.equal(held, true, `${what}: /health never reached the expected state (last: ${JSON.stringify(last)})`);
  return last;
}

/**
 * Bounded wait for `GET /settings` to reach the expected state (see `waitForHealth`).
 * @param {string} base - harness base URL.
 * @param {(settings: any) => boolean} pick - predicate on the settings document.
 * @param {string} what - label reported when the budget expires.
 * @returns {Promise<any>} the settings document that satisfied `pick`.
 */
async function waitForSettings(base, pick, what) {
  let last = null;
  const held = await waitFor(async () => {
    last = (await call(base, 'GET', ROUTES.settings)).body;
    return pick(last) === true;
  }, 2000);
  assert.equal(held, true, `${what}: /settings never reached the expected state (last: ${JSON.stringify(last)})`);
  return last;
}

/**
 * Bounded wait for a JSON state file (the menu-bar view) to reach the expected state.
 * @param {string} path - absolute file path.
 * @param {(view: any) => boolean} pick - predicate on the parsed view.
 * @param {string} what - label reported when the budget expires.
 * @returns {Promise<any>} the parsed view that satisfied `pick`.
 */
async function waitForJsonFile(path, pick, what) {
  let last = null;
  const held = await waitFor(async () => {
    try {
      last = JSON.parse(await readFileAsync(path, 'utf8'));
    } catch {
      last = null;
    }
    return last !== null && pick(last) === true;
  }, 2000);
  assert.equal(held, true, `${what}: ${path} never reached the expected state (last: ${JSON.stringify(last)})`);
  return last;
}

describe('routes: registration shape', () => {
  it('registers one exact anonymous route per path (six paths; /settings serves GET and POST through its one handler)', () => {
    const registered = /** @type {any[]} */ (harness.host.registered);
    assert.equal(registered.length, 6, 'host webServer.register throws on a duplicate exact path, so each path is registered once');
    const seen = new Set();
    for (const route of registered) {
      assert.equal(route.kind, 'exact');
      assert.equal(route.auth, 'anonymous');
      assert.ok(route.path.startsWith('/api/dsh-notify/'));
      assert.equal(typeof route.handler, 'function');
      assert.equal(seen.has(route.path), false, `duplicate registration for ${route.path}`);
      seen.add(route.path);
    }
    assert.deepEqual(registered.map((route) => route.path).sort(), [ROUTES.events, ROUTES.focus, ROUTES.health, ROUTES.presence, ROUTES.settings, ROUTES.test].sort());
  });

  it('subscribes to the four host event sources plus the authorize hook, and the user-questions bypass with prepend', () => {
    const listeners = harness.host.listeners;
    assert.equal(listeners.get('agent/status')?.length, 1);
    assert.equal(listeners.get('agent/disposed')?.length, 1);
    assert.equal(listeners.get('session/event')?.length, 1);
    assert.equal(listeners.get('user-questions/request')?.length, 1);
    assert.equal(listeners.get('webserver/authorize')?.length, 1);
  });
});

describe('routes: health', () => {
  it('GET /health answers 200 with the complete field set', async () => {
    const res = await api('GET', ROUTES.health);
    assert.equal(res.status, 200);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.match(res.headers['content-type'] ?? '', /application\/json/);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.version, JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')).version);
    assert.equal(res.body.platform, process.platform);
    assert.equal(res.body.desktop, false, 'no desktop marker on this host');
    assert.equal(typeof res.body.bootId, 'string');
    assert.ok(res.body.bootId.length >= 16);
    assert.equal(typeof res.body.seq, 'number');
    assert.equal(typeof res.body.pendingCount, 'number');
    assert.ok(Array.isArray(res.body.faults));
    assert.equal(res.body.hostVersion, null, 'the fake host context has no profileContext service');
    assert.deepEqual(res.body.supportedHosts, ['0.4.0-rc.1', '0.4.1-alpha.2']);
    // `mutedSessionTitles` is optional and only present once a muted id resolved a title,
    // so the fixed key set is asserted on the always-present fields.
    const healthKeys = Object.keys(res.body).sort();
    assert.deepEqual(healthKeys.filter((k) => k !== 'mutedSessionTitles'), ['bootId', 'desktop', 'faults', 'hostVersion', 'menubar', 'ok', 'pendingCount', 'platform', 'seq', 'supportedHosts', 'version'].sort());
    // The shape is fixed; on darwin with the default settings the helper really starts
    // (osascript running the shipped JXA asset), on other platforms nothing is spawned.
    assert.equal(res.body.menubar.supported, process.platform === 'darwin');
    assert.equal(res.body.menubar.enabled, true);
    assert.equal(typeof res.body.menubar.active, 'boolean');
    // The launch writes the fresh view before spawning, so on darwin `active` flips to true
    // a moment after the plugin mounted: wait for it instead of assuming a sync spawn.
    if (process.platform === 'darwin') {
      await waitForHealth(harness.base, (health) => health.menubar.active === true, 'menubarEnabled defaults to true on darwin: the helper becomes active');
    } else assert.equal(res.body.menubar.active, false, 'no helper is spawned off darwin');
    assert.equal(res.body.menubar.unreadCount, 0);
    assert.deepEqual(Object.keys(res.body.menubar).sort(), ['active', 'enabled', 'supported', 'unreadCount']);
  });

  it('GET /health reports the host runtimeVersion from profileContext and tolerates a throwing ctx.get', async () => {
    const versionedHost = fakeHost();
    versionedHost.ctx.get = (name) => (name === 'profileContext' ? { runtimeVersion: '0.4.0-rc.1' } : undefined);
    const versioned = await startRoutes({ fake: versionedHost });
    try {
      const res = await call(versioned.base, 'GET', ROUTES.health);
      assert.equal(res.body.hostVersion, '0.4.0-rc.1');
      assert.deepEqual(res.body.supportedHosts, ['0.4.0-rc.1', '0.4.1-alpha.2']);
    } finally {
      await versioned.dispose();
    }
    const throwingHost = fakeHost();
    throwingHost.ctx.get = () => { throw new Error('service not ready'); };
    const throwing = await startRoutes({ fake: throwingHost });
    try {
      const res = await call(throwing.base, 'GET', ROUTES.health);
      assert.equal(res.status, 200);
      assert.equal(res.body.hostVersion, null, 'a throwing ctx.get degrades to null, never a 500');
      assert.deepEqual(res.body.supportedHosts, ['0.4.0-rc.1', '0.4.1-alpha.2']);
    } finally {
      await throwing.dispose();
    }
  });

  it('bootId stays stable across calls and setting the desktop marker changes desktop', async () => {
    const first = await api('GET', ROUTES.health);
    const second = await api('GET', ROUTES.health);
    assert.equal(first.body.bootId, second.body.bootId);

    process.env.DSH_CLIENT_VERSION = '0.4.0-rc.1';
    /** @type {Awaited<ReturnType<typeof startRoutes>>|undefined} */
    let desktopHarness;
    try {
      desktopHarness = await startRoutes();
      const health = await call(desktopHarness.base, 'GET', ROUTES.health);
      assert.equal(health.body.desktop, true);
    } finally {
      delete process.env.DSH_CLIENT_VERSION;
      await desktopHarness?.dispose();
    }
  });
});

describe('routes: method guard (405)', () => {
  const cases = [
    ['health', 'POST', ROUTES.health],
    ['settings', 'PUT', ROUTES.settings],
    ['settings', 'DELETE', ROUTES.settings],
    ['events', 'POST', ROUTES.events],
    ['test', 'GET', ROUTES.test],
    ['presence', 'GET', ROUTES.presence],
    ['focus', 'GET', ROUTES.focus],
  ];
  for (const [name, method, path] of cases) {
    it(`${method} ${name} → 405 with Allow header and failure envelope`, async () => {
      const res = await api(method, path);
      assert.equal(res.status, 405);
      const expectedAllow = path === ROUTES.settings ? 'GET, POST' : (method === 'GET' ? 'POST' : 'GET');
      assert.equal(res.headers.allow, expectedAllow);
      assert.equal(res.body.ok, false);
      assert.equal(res.body.error.code, 'E_METHOD_NOT_ALLOWED');
      assert.match(res.body.error.message, /method not allowed/);
    });
  }
});

describe('routes: loopback and Origin guard', () => {
  it('rejects X-Forwarded-For and CF-Connecting-IP with 403', async () => {
    for (const header of ['x-forwarded-for', 'cf-connecting-ip']) {
      for (const [method, path] of [['GET', ROUTES.health], ['GET', ROUTES.settings], ['POST', ROUTES.test], ['POST', ROUTES.settings], ['GET', ROUTES.events], ['POST', ROUTES.focus], ['POST', ROUTES.presence]]) {
        const res = await api(method, path, method === 'POST' ? {} : undefined, { [header]: '127.0.0.1' });
        assert.equal(res.status, 403, `${method} ${path} with ${header}`);
        assert.deepEqual(res.body, { ok: false, error: { code: 'E_FORBIDDEN', message: 'proxied requests are refused' } });
      }
    }
  });

  it('the guard rejects a non-loopback Host header (DNS rebinding) — asserted on the handler with an explicit Host', async () => {
    // fetch() cannot override the forbidden Host header, so call the registered handler
    // directly with a request carrying a rebound Host: the guard must answer 403.
    const { EventEmitter } = await import('node:events');
    const request = Object.assign(new EventEmitter(), { method: 'GET', url: ROUTES.health, socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'rebound.example' } });
    const captured = { status: 0, headers: /** @type {Record<string, string>} */ ({}), body: '' };
    const response = {
      headersSent: false,
      writableEnded: false,
      destroyed: false,
      setHeader(name, value) { captured.headers[name.toLowerCase()] = String(value); },
      end(payload) { captured.body = String(payload ?? ''); captured.status = captured.status || 200; },
      set statusCode(value) { captured.status = value; },
      get statusCode() { return captured.status; },
    };
    const handler = harness.host.routes.get(ROUTES.health);
    await handler(request, response);
    assert.equal(captured.status, 403);
    assert.deepEqual(JSON.parse(captured.body), { ok: false, error: { code: 'E_FORBIDDEN', message: 'loopback access only' } });
  });

  it('rejects a request the host would mark cross-site with 403', async () => {
    const res = await api('POST', ROUTES.test, { kind: 'failed' }, { 'sec-fetch-site': 'cross-site' });
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'E_FORBIDDEN');
  });

  it('rejects a write with a foreign Origin with 403 and no side effect', async () => {
    const seqBefore = (await api('GET', ROUTES.health)).body.seq;
    for (const origin of ['https://evil.example', 'http://evil.example', 'null', 'dsh-app://other', 'file://']) {
      const res = await api('POST', ROUTES.test, { kind: 'approval' }, { origin });
      assert.equal(res.status, 403, origin);
      assert.deepEqual(res.body, { ok: false, error: { code: 'E_FORBIDDEN', message: 'cross-site write refused' } });
    }
    const settings = await api('POST', ROUTES.settings, { privacyMode: true }, { origin: 'https://evil.example' });
    assert.equal(settings.status, 403);
    const after = await api('GET', ROUTES.health);
    assert.equal(after.body.seq, seqBefore, 'rejected writes must not publish events');
    assert.equal((await api('GET', ROUTES.settings)).body.privacyMode, false);
  });

  it('admits dsh-app://app and loopback origins on writes', async () => {
    for (const origin of ['dsh-app://app', 'http://127.0.0.1:58602', 'http://localhost:58602', 'http://[::1]:58602']) {
      const res = await api('POST', ROUTES.test, { kind: 'completed' }, { origin });
      assert.equal(res.status, 200, origin);
      assert.equal(res.body.ok, true);
    }
  });

  it('admits a write with no Origin header (Desktop forwarder strips Origin)', async () => {
    const res = await api('POST', ROUTES.test, { kind: 'failed' });
    assert.equal(res.status, 200);
    assert.equal(res.body.notice, 'failed');
  });

  it('the authorize hook admits only anonymous HTTP requests on the plugin prefix', () => {
    const hook = harness.host.listeners.get('webserver/authorize')?.[0];
    assert.equal(typeof hook, 'function');
    const req = (pathname, transport = 'http') => ({ url: new URL(`http://127.0.0.1:4000${pathname}`), transport, headers: {} });
    assert.deepEqual(hook?.(req('/api/dsh-notify/health'), 'anonymous'), { kind: 'allow' });
    assert.deepEqual(hook?.(req('/api/dsh-notify/settings'), 'anonymous'), { kind: 'allow' });
    assert.equal(hook?.(req('/api/dsh-notify/health'), 'required'), undefined);
    assert.equal(hook?.(req('/api/dsh-notify/health'), 'deny'), undefined);
    assert.equal(hook?.(req('/api/dsh-notify/health', 'upgrade'), 'anonymous'), undefined);
    assert.equal(hook?.(req('/api/other/health'), 'anonymous'), undefined);
    assert.equal(hook?.(req('/api/dsh-notify-evil/health'), 'anonymous'), undefined);
    assert.equal(hook?.(null, 'anonymous'), undefined);
  });
});

describe('routes: error envelopes and input validation', () => {
  it('malformed JSON → 400 E_BAD_REQUEST', async () => {
    const res = await call(harness.base, 'POST', ROUTES.test, { rawBody: '{bad', headers: { 'content-type': 'application/json' } });
    assert.equal(res.status, 400);
    assert.deepEqual(res.body, { ok: false, error: { code: 'E_BAD_REQUEST', message: 'body is not valid JSON' } });
  });

  it('non-object JSON body → 400 E_BAD_REQUEST', async () => {
    for (const rawBody of ['[]', '"x"', '42', 'null']) {
      const res = await call(harness.base, 'POST', ROUTES.settings, { rawBody, headers: { 'content-type': 'application/json' } });
      assert.equal(res.status, 400, rawBody);
      assert.equal(res.body.error.code, 'E_BAD_REQUEST');
      assert.equal(res.body.error.message, 'body must be a JSON object');
    }
  });

  it('an empty body on POST /test or /settings is a 400', async () => {
    for (const path of [ROUTES.test, ROUTES.settings, ROUTES.presence]) {
      const res = await call(harness.base, 'POST', path);
      assert.equal(res.status, 400, path);
      assert.equal(res.body.error.code, 'E_BAD_REQUEST');
    }
  });

  it('oversized body → 413 E_PAYLOAD_TOO_LARGE', async () => {
    const huge = JSON.stringify({ mutedSessionIds: Array.from({ length: 20000 }, (_, i) => `session-${String(i)}-${'x'.repeat(10)}`) });
    const res = await call(harness.base, 'POST', ROUTES.settings, { rawBody: huge, headers: { 'content-type': 'application/json' } });
    assert.equal(res.status, 413);
    assert.equal(res.body.ok, false);
    assert.equal(res.body.error.code, 'E_PAYLOAD_TOO_LARGE');
  });

  it('a stalled request body → 408 E_REQUEST_TIMEOUT (route-level, injected short timeout)', async () => {
    const { EventEmitter } = await import('node:events');
    const { apply } = await import('../../index.js');
    const { fakeHost } = await import('../helpers/harness.js');
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const home = await mkdtemp(join(tmpdir(), 'dsh-notify-408-'));
    try {
      const fake = fakeHost();
      apply(fake.ctx, { dshHome: home }, { bodyTimeoutMs: 40, menubar: isolatedMenubarOptions() });
      const handler = fake.routes.get(ROUTES.test);
      const request = Object.assign(new EventEmitter(), { method: 'POST', url: ROUTES.test, socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:4000', 'content-type': 'application/json' } });
      const captured = { status: 0, headers: /** @type {Record<string, string>} */ ({}), body: '' };
      const response = {
        headersSent: false,
        writableEnded: false,
        destroyed: false,
        setHeader(name, value) { captured.headers[name.toLowerCase()] = String(value); },
        end(payload) { captured.body = String(payload ?? ''); captured.writableEnded = true; },
        set statusCode(value) { captured.status = value; },
        get statusCode() { return captured.status; },
      };
      const startedAt = Date.now();
      const pending = handler(request, response);
      request.emit('data', Buffer.from('{"kind":', 'utf8'));
      await pending;
      assert.ok(Date.now() - startedAt >= 30, 'must wait for the body timeout');
      assert.equal(captured.status, 408);
      assert.equal(captured.headers['cache-control'], 'no-store');
      assert.deepEqual(JSON.parse(captured.body), { ok: false, error: { code: 'E_REQUEST_TIMEOUT', message: 'body was not completed within 40 ms' } });
      // A late completion after the 408 must not throw or write a second response.
      request.emit('end');
      // Disposers hand back the menu-bar quit view write; settle them before the temp
      // home is removed so the atomic rename never races the recursive delete.
      const pendingCleanups = [];
      for (const cleanup of [...fake.cleanups].reverse()) {
        const result = cleanup();
        if (result !== null && typeof result === 'object' && typeof result.then === 'function') pendingCleanups.push(result);
      }
      await Promise.allSettled(pendingCleanups);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('invalid /test kind or withdrawAfterMs → 400', async () => {
    for (const body of [{}, { kind: 'choice' }, { kind: 'input' }, { kind: 42 }, { kind: 'approval', withdrawAfterMs: -1 }, { kind: 'approval', withdrawAfterMs: 1.5 }, { kind: 'approval', withdrawAfterMs: 'x' }, { kind: 'approval', withdrawAfterMs: 10_000_000 }]) {
      const res = await api('POST', ROUTES.test, body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(res.body.error.code, 'E_BAD_REQUEST');
    }
  });

  it('bad /events query values → 400 E_BAD_QUERY', async () => {
    for (const query of ['after=-1', 'after=abc', 'after=1.5', 'timeout=abc', 'timeout=-3']) {
      const res = await api('GET', `${ROUTES.events}?${query}`);
      assert.equal(res.status, 400, query);
      assert.equal(res.body.ok, false);
      assert.equal(res.body.error.code, 'E_BAD_QUERY');
    }
  });

  it('settings validation failure → 422 E_INVALID_SETTINGS without persisting', async () => {
    const res = await api('POST', ROUTES.settings, { idleAwayMinutes: 999 });
    assert.equal(res.status, 422);
    assert.equal(res.body.ok, false);
    assert.equal(res.body.error.code, 'E_INVALID_SETTINGS');
    assert.match(res.body.error.message, /idleAwayMinutes/);
    const after = await api('GET', ROUTES.settings);
    assert.equal(after.body.idleAwayMinutes, 3);
  });

  it('unknown route paths are not handled (404 from the test server)', async () => {
    const res = await api('GET', '/api/dsh-notify/unknown');
    assert.equal(res.status, 404);
  });
});

describe('routes: settings GET / POST', () => {
  it('GET /settings returns the full defaults document', async () => {
    const res = await api('GET', ROUTES.settings);
    assert.equal(res.status, 200);
    assert.equal(res.body.schemaVersion, 1);
    assert.equal(res.body.enabled, true);
    assert.deepEqual(res.body.events, { approval: true, choice: true, input: true, failed: true, completed: true, burst: true });
    assert.equal(res.body.completedPolicy, 'background');
    assert.equal(res.body.menubarLeftClick, 'open-app');
    assert.equal(res.body.menubarShowCount, true);
    assert.deepEqual(res.body.mutedSessionIds, []);
    assert.equal('soundMode' in res.body, false, 'deprecated keys are not part of the schema');
    assert.equal('badgeEnabled' in res.body, false);
  });

  it('POST /settings merges, persists to $DSH_HOME/dsh-notify/settings.json, returns the updated settings and broadcasts a settings event', async () => {
    const before = (await api('GET', ROUTES.health)).body.seq;
    const res = await api('POST', ROUTES.settings, { privacyMode: true, events: { completed: false } });
    assert.equal(res.status, 200);
    assert.equal(res.body.privacyMode, true);
    assert.equal(res.body.events.completed, false);
    assert.equal(res.body.events.approval, true);
    assert.equal(res.body.idleAwayMinutes, 3);
    const onDisk = JSON.parse(readFileSync(join(harness.dshHome, 'dsh-notify', 'settings.json'), 'utf8'));
    assert.deepEqual(onDisk, res.body);

    const poll = await api('GET', `${ROUTES.events}?after=${String(before)}&boot=${encodeURIComponent((await api('GET', ROUTES.health)).body.bootId)}`);
    assert.equal(poll.status, 200);
    const settingsEvents = poll.body.events.filter((event) => event.kind === 'settings');
    assert.equal(settingsEvents.length, 1);
    assert.deepEqual(settingsEvents[0].settings, res.body);
    assert.equal(settingsEvents[0].seq, before + 1);

    // restore for later tests
    await api('POST', ROUTES.settings, { privacyMode: false, events: { completed: true } });
  });

  it('a full settings document is accepted as a POST body', async () => {
    const current = (await api('GET', ROUTES.settings)).body;
    const next = { ...current, menubarLeftClick: 'open-menu', idleAwayMinutes: 0, mutedSessionIds: ['s-x'] };
    const res = await api('POST', ROUTES.settings, next);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, next);
    await api('POST', ROUTES.settings, { menubarLeftClick: 'open-app', idleAwayMinutes: 3, mutedSessionIds: [] });
  });
});

describe('routes: Long-Poll /events', () => {
  it('after < currentSeq returns buffered increments immediately', async () => {
    const health = (await api('GET', ROUTES.health)).body;
    const t1 = await api('POST', ROUTES.test, { kind: 'approval' });
    const t2 = await api('POST', ROUTES.test, { kind: 'failed' });
    assert.equal(t2.body.seq, t1.body.seq + 1);
    const res = await api('GET', `${ROUTES.events}?after=${String(t1.body.seq - 1)}&boot=${encodeURIComponent(health.bootId)}&timeout=25`);
    assert.equal(res.status, 200);
    assert.equal(res.body.bootId, health.bootId);
    assert.equal(res.body.seq, t2.body.seq);
    assert.deepEqual(res.body.events.map((event) => event.seq), [t1.body.seq, t2.body.seq]);
    assert.deepEqual(res.body.events.map((event) => event.notice), ['approval', 'failed']);
    assert.ok(res.ms < 500, `buffered replay must be immediate (took ${String(res.ms)} ms)`);
  });

  it('suspends while at the head, then wakes immediately when a new event is published', async () => {
    const health = (await api('GET', ROUTES.health)).body;
    const pending = call(harness.base, 'GET', `${ROUTES.events}?after=${String(health.seq)}&boot=${encodeURIComponent(health.bootId)}&timeout=25`, { timeoutMs: 10000 });
    // Fixed delay kept: it only lets the hanging poll reach the server before the event is
    // published, which is not observable through the API. The assertions below hold on the
    // first wake or on the replay of the same event, so a late registration cannot flake.
    await new Promise((resolve) => setTimeout(resolve, 150));
    // The wake-up budget is measured from the publish trigger, not from the request start:
    // `call()`'s `ms` also covers the fixed delay above and the POST round trip, which would
    // leave only ~150 ms of the 300 ms budget for the real wake-up under parallel load.
    const wakeStartedAt = performance.now();
    const fired = await api('POST', ROUTES.test, { kind: 'completed' });
    assert.equal(fired.status, 200);
    const res = await pending;
    const wakeMs = performance.now() - wakeStartedAt;
    assert.equal(res.status, 200);
    assert.equal(res.body.seq, fired.body.seq);
    assert.equal(res.body.events.length, 1);
    assert.equal(res.body.events[0].seq, fired.body.seq);
    assert.equal(res.body.events[0].notice, 'completed');
    assert.equal(res.body.events[0].key, 'dsh-notify-test');
    assert.ok(wakeMs < 300, `long-poll wake-up should be far below 300 ms (took ${wakeMs.toFixed(1)} ms after the publish)`);
  });

  it('times out with an empty events array (short timeout)', async () => {
    const health = (await api('GET', ROUTES.health)).body;
    const res = await api('GET', `${ROUTES.events}?after=${String(health.seq)}&boot=${encodeURIComponent(health.bootId)}&timeout=1`);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.events, []);
    assert.equal(res.body.seq, health.seq);
    assert.equal(res.body.bootId, health.bootId);
    assert.ok(res.ms >= 900, `should have waited about 1 s (took ${String(res.ms)} ms)`);
    assert.ok(res.ms < 3000);
  });

  it('two concurrent long-polls both receive the same published event', async () => {
    const health = (await api('GET', ROUTES.health)).body;
    const url = `${ROUTES.events}?after=${String(health.seq)}&boot=${encodeURIComponent(health.bootId)}&timeout=25`;
    const a = call(harness.base, 'GET', url, { timeoutMs: 10000 });
    const b = call(harness.base, 'GET', url, { timeoutMs: 10000 });
    // Fixed delay kept for the same reason: poll registration is not observable, and a
    // replay of the published event satisfies the assertions identically.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const fired = await api('POST', ROUTES.test, { kind: 'approval' });
    const [ra, rb] = await Promise.all([a, b]);
    assert.deepEqual(ra.body.events.map((event) => event.seq), [fired.body.seq]);
    assert.deepEqual(rb.body.events.map((event) => event.seq), [fired.body.seq]);
    assert.equal(ra.body.seq, rb.body.seq);
  });

  it('a boot different from the current bootId is a cold start: returns the baseline and no historical events', async () => {
    const health = (await api('GET', ROUTES.health)).body;
    assert.ok(health.seq > 0, 'there is history to withhold');
    const res = await api('GET', `${ROUTES.events}?boot=some-old-boot&after=0&timeout=25`);
    assert.equal(res.status, 200);
    assert.equal(res.body.bootId, health.bootId);
    assert.equal(res.body.seq, health.seq);
    assert.deepEqual(res.body.events, []);
    assert.ok(res.ms < 500, 'cold start baseline is immediate, not a hang');
  });

  it('after=0 without boot returns the buffered history (reconnect with a valid cursor)', async () => {
    const health = (await api('GET', ROUTES.health)).body;
    const res = await api('GET', `${ROUTES.events}?after=0&boot=${encodeURIComponent(health.bootId)}`);
    assert.equal(res.status, 200);
    assert.ok(res.body.events.length >= 1);
    assert.equal(res.body.events.at(-1).seq, health.seq);
  });

  it('defaults: missing timeout means 25 s hang; an oversized timeout is clamped (not an error)', async () => {
    const health = (await api('GET', ROUTES.health)).body;
    // timeout=0 returns immediately with [] — the non-hanging boundary.
    const zero = await api('GET', `${ROUTES.events}?after=${String(health.seq)}&timeout=0`);
    assert.equal(zero.status, 200);
    assert.deepEqual(zero.body.events, []);
    assert.ok(zero.ms < 500);
    // oversized timeout is accepted and clamped: verify via a wake-up well before 25 s.
    const pending = call(harness.base, 'GET', `${ROUTES.events}?after=${String(health.seq)}&timeout=999999`, { timeoutMs: 10000 });
    // Fixed delay kept: lets the hanging poll register before the wake-up event (not
    // observable through the API; a replay satisfies the assertion as well).
    await new Promise((resolve) => setTimeout(resolve, 80));
    const fired = await api('POST', ROUTES.test, { kind: 'failed' });
    const res = await pending;
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.events.map((event) => event.seq), [fired.body.seq]);
  });

  it('a client disconnecting from a hanging long-poll releases the waiter', async () => {
    const health = (await api('GET', ROUTES.health)).body;
    const controller = new AbortController();
    const pending = fetch(`${harness.base}${ROUTES.events}?after=${String(health.seq)}&timeout=25`, { signal: controller.signal }).catch(() => 'aborted');
    // Fixed delay kept: the abort is only meaningful once the request reached the server;
    // registration is not observable through the API.
    await new Promise((resolve) => setTimeout(resolve, 120));
    controller.abort();
    assert.equal(await pending, 'aborted');
    // Publishing afterwards must still work and must not crash on a dead response.
    const fired = await api('POST', ROUTES.test, { kind: 'approval' });
    assert.equal(fired.status, 200);
    const health2 = await api('GET', ROUTES.health);
    assert.equal(health2.body.seq, fired.body.seq);
  });
});

describe('routes: POST /test', () => {
  it('each allowed kind publishes a show event with the test session key and tag', async () => {
    const previous = (await api('GET', ROUTES.health)).body.seq;
    let expected = previous;
    for (const kind of ['approval', 'completed', 'failed']) {
      const res = await api('POST', ROUTES.test, { kind });
      expected += 1;
      assert.equal(res.status, 200);
      assert.equal(res.body.ok, true);
      assert.equal(res.body.seq, expected);
      assert.equal(res.body.notice, kind);
      assert.equal(res.body.key, 'dsh-notify-test');
      assert.equal(res.body.tag, 'dsh-notify:dsh-notify-test');
      assert.equal(res.body.withdrawAfterMs, null);
    }
    const health = (await api('GET', ROUTES.health)).body;
    assert.equal(health.seq, expected);
  });

  it('withdrawAfterMs publishes a withdraw event after the delay', async () => {
    const fired = await api('POST', ROUTES.test, { kind: 'approval', withdrawAfterMs: 120 });
    assert.equal(fired.body.withdrawAfterMs, 120);
    const cursor = fired.body.seq;
    const pending = call(harness.base, 'GET', `${ROUTES.events}?after=${String(cursor)}&timeout=5`, { timeoutMs: 8000 });
    const res = await pending;
    assert.equal(res.status, 200);
    const withdraw = res.body.events.find((event) => event.kind === 'withdraw');
    assert.ok(withdraw, 'a withdraw event should have been published');
    assert.equal(withdraw.key, 'dsh-notify-test');
    assert.equal(withdraw.reason, 'test-timeout');
    assert.equal(withdraw.seq, cursor + 1);
    assert.ok(res.ms >= 80, `withdraw should arrive after ~120 ms (took ${String(res.ms)} ms)`);
  });

  it('test events are delivered to a hanging poll (the verify-phase1 wake-up path)', async () => {
    const health = (await api('GET', ROUTES.health)).body;
    const pending = call(harness.base, 'GET', `${ROUTES.events}?after=${String(health.seq)}&boot=${encodeURIComponent(health.bootId)}&timeout=25`, { timeoutMs: 10000 });
    // Fixed delay kept: poll registration is not observable through the API and a replay
    // of the published test event satisfies the assertions identically.
    await new Promise((resolve) => setTimeout(resolve, 120));
    // Measured from the publish trigger (see the wake-up test above): `res.ms` also covers
    // the fixed delay that lets the hanging poll register.
    const wakeStartedAt = performance.now();
    const fired = await api('POST', ROUTES.test, { kind: 'approval' });
    const res = await pending;
    const wakeMs = performance.now() - wakeStartedAt;
    assert.equal(res.body.events[0].source, 'test');
    assert.equal(res.body.events[0].seq, fired.body.seq);
    assert.ok(wakeMs < 300, `long-poll wake-up should be far below 300 ms (took ${wakeMs.toFixed(1)} ms after the publish)`);
  });
});

describe('routes: POST /presence', () => {
  it('accepts a valid presence report and echoes it', async () => {
    const res = await api('POST', ROUTES.presence, { windowId: 'win-1', focused: true, activeSessionId: 'sess-a' });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { ok: true, windowId: 'win-1', focused: true, activeSessionId: 'sess-a', withdrawn: false });
  });

  it('returning to a session withdraws its active notice unless keepOnReturn is set', async () => {
    // A test notice is keyed under the test session id; use that id as the active session.
    await api('POST', ROUTES.test, { kind: 'approval' });
    await api('POST', ROUTES.settings, { keepOnReturn: false });
    const withdrawn = await api('POST', ROUTES.presence, { windowId: 'win-1', focused: true, activeSessionId: 'dsh-notify-test' });
    assert.equal(withdrawn.status, 200);
    assert.equal(withdrawn.body.withdrawn, true);

    await api('POST', ROUTES.test, { kind: 'approval' });
    await api('POST', ROUTES.settings, { keepOnReturn: true });
    const kept = await api('POST', ROUTES.presence, { windowId: 'win-1', focused: true, activeSessionId: 'dsh-notify-test' });
    assert.equal(kept.body.withdrawn, false);
    await api('POST', ROUTES.settings, { keepOnReturn: false });
  });

  it('an unfocused report does not withdraw', async () => {
    await api('POST', ROUTES.test, { kind: 'failed' });
    const res = await api('POST', ROUTES.presence, { windowId: 'win-2', focused: false, activeSessionId: 'dsh-notify-test' });
    assert.equal(res.status, 200);
    assert.equal(res.body.withdrawn, false);
  });

  it('rejects malformed presence bodies with 400', async () => {
    for (const body of [{ windowId: '' }, { windowId: 5 }, { focused: 'yes' }, { activeSessionId: 42 }, { activeSessionId: 'x'.repeat(300) }, { windowId: 'w'.repeat(129) }]) {
      const res = await api('POST', ROUTES.presence, body);
      assert.equal(res.status, 400, JSON.stringify(body).slice(0, 60));
      assert.equal(res.body.error.code, 'E_BAD_REQUEST');
    }
  });
});

describe('routes: POST /focus', () => {
  /**
   * A focus service that records its calls instead of spawning a real `/usr/bin/open`
   * (the default darwin service would raise the developer's real DSH window in tests).
   * @returns {{calls: number, service: {raise: () => {ok: boolean, platform: string, desktop: boolean, raised: boolean, method: string, reason: string}}}} spy.
   */
  function focusSpy() {
    const spy = { calls: 0, service: { raise: () => { spy.calls += 1; return { ok: true, platform: process.platform, desktop: false, raised: false, method: 'none', reason: 'spy' }; } } };
    return spy;
  }

  it('answers 200 with the platform contract of the injected focus service (no 501 any more)', async () => {
    const spy = focusSpy();
    const isolated = await startRoutes({ focus: spy.service });
    try {
      const res = await call(isolated.base, 'POST', ROUTES.focus, { body: {} });
      assert.equal(res.status, 200);
      assert.equal(res.body.ok, true);
      assert.equal(res.body.platform, process.platform);
      assert.equal(res.body.desktop, false);
      assert.equal(spy.calls, 1);
    } finally {
      await isolated.dispose();
    }
  });

  it('is idempotent: repeated calls answer the same 200 body', async () => {
    const isolated = await startRoutes({ focus: focusSpy().service });
    try {
      const first = await call(isolated.base, 'POST', ROUTES.focus, { body: {} });
      const second = await call(isolated.base, 'POST', ROUTES.focus, { body: {} });
      assert.equal(first.status, 200);
      assert.equal(second.status, 200);
      assert.deepEqual(second.body, first.body);
    } finally {
      await isolated.dispose();
    }
  });

  it('answers 200 even with no body, and still enforces the guards first', async () => {
    const isolated = await startRoutes({ focus: focusSpy().service });
    try {
      const empty = await call(isolated.base, 'POST', ROUTES.focus);
      assert.equal(empty.status, 200);
      assert.equal(empty.body.ok, true);
      const badOrigin = await call(isolated.base, 'POST', ROUTES.focus, { body: {}, headers: { origin: 'https://evil.example' } });
      assert.equal(badOrigin.status, 403);
      assert.equal(badOrigin.body.error.code, 'E_FORBIDDEN');
      const proxied = await call(isolated.base, 'POST', ROUTES.focus, { body: {}, headers: { 'x-forwarded-for': '1.2.3.4' } });
      assert.equal(proxied.status, 403);
    } finally {
      await isolated.dispose();
    }
  });

  it('returns exactly what an injected focus service reports', async () => {
    const expected = { ok: true, platform: 'win32', desktop: true, raised: true, method: 'second-instance' };
    const injected = await startRoutes({ focus: { raise: () => ({ ...expected }) } });
    try {
      const res = await call(injected.base, 'POST', ROUTES.focus, { body: {} });
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, expected);
    } finally {
      await injected.dispose();
    }
  });

  it('returns the safe unavailable result when the focus service is missing or throws', async () => {
    const { createRoutes } = await import('../../lib/routes.js');
    const { NoticeQueue } = await import('../../lib/notices.js');
    const { createSettingsStore } = await import('../../lib/settings-store.js');
    const { createServer } = await import('node:http');
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dshHome = await mkdtemp(join(tmpdir(), 'dsh-notify-focus-route-'));
    const baseDeps = () => ({
      version: '0.1.0',
      platform: 'linux',
      desktop: false,
      bootId: 'boot-focus-route',
      queue: new NoticeQueue({ bootId: 'boot-focus-route', getSettings: () => createSettingsStore({ dshHome }).get() }),
      settings: createSettingsStore({ dshHome }),
      warn: () => {},
    });
    for (const variant of ['missing', 'throwing']) {
      const deps = baseDeps();
      if (variant === 'throwing') {
        deps.focus = { raise: () => { throw new Error('focus boom'); } };
      }
      const runtime = createRoutes(deps);
      const handler = runtime.routes.find((route) => route.path === ROUTES.focus).handler;
      const server = createServer((req, res) => { void handler(req, res); });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      try {
        const res = await call(`http://127.0.0.1:${port}`, 'POST', ROUTES.focus, { body: {} });
        assert.equal(res.status, 200, variant);
        assert.deepEqual(res.body, { ok: true, platform: 'linux', desktop: false, raised: false, method: 'none', reason: 'unavailable' }, variant);
      } finally {
        await new Promise((resolve) => server.close(() => resolve(undefined)));
        server.closeAllConnections?.();
        runtime.dispose();
        deps.queue.dispose();
      }
    }
    await rm(dshHome, { recursive: true, force: true });
  });
});

describe('routes: host event ingestion through the plugin', () => {
  it('session/event and agent/* listeners feed the stream end to end', async () => {
    // Use a fresh isolated harness so the global listeners belong to this test only.
    const isolated = await startRoutes();
    try {
      const sessionEvent = isolated.host.listeners.get('session/event')?.[0];
      const statusListener = isolated.host.listeners.get('agent/status')?.[0];
      const disposedListener = isolated.host.listeners.get('agent/disposed')?.[0];
      const questionsListener = isolated.host.listeners.get('user-questions/request')?.[0];
      assert.equal(typeof sessionEvent, 'function');
      const session = { id: 'sess-42', header: { id: 'sess-42' } };
      const health0 = (await call(isolated.base, 'GET', ROUTES.health)).body;
      sessionEvent?.(session, { type: 'approval/asked', seq: 1, time: Date.now(), data: { id: 'a1', toolName: 'bash', reason: 'run tests' } });
      const health1 = (await call(isolated.base, 'GET', ROUTES.health)).body;
      assert.equal(health1.seq, health0.seq + 1);
      assert.equal(health1.pendingCount, 1);
      const poll = await call(isolated.base, 'GET', `${ROUTES.events}?after=${String(health0.seq)}&timeout=25`);
      const show = poll.body.events[0];
      assert.equal(show.kind, 'show');
      assert.equal(show.key, 'sess-42');
      assert.equal(show.notice, 'approval');
      assert.equal(show.detail, 'bash · run tests');
      assert.equal(show.tag, 'dsh-notify:sess-42');

      sessionEvent?.(session, { type: 'approval/decided', seq: 2, time: Date.now(), data: { id: 'a1', outcome: 'allowed-once' } });
      const poll2 = await call(isolated.base, 'GET', `${ROUTES.events}?after=${String(health1.seq)}&timeout=25`);
      assert.equal(poll2.body.events[0].kind, 'withdraw');
      assert.equal(poll2.body.events[0].reason, 'decided');
      assert.equal(poll2.body.pendingCount, 0);

      // user-questions bypass: next() is invoked immediately, its answer returned unchanged,
      // and the notice stays pending until next() actually settles.
      let nextCalled = 0;
      let releaseAnswer;
      const answer = { answers: [{ id: 'q1', selected: ['Deny'] }] };
      const pending = questionsListener?.({ agent: { id: 'sess-42', session }, signal: new AbortController().signal, questions: [{ id: 'q1', question: 'Allow access?', options: [{ label: 'Allow' }, { label: 'Deny' }] }] }, () => {
        nextCalled += 1;
        return new Promise((resolve) => { releaseAnswer = resolve; });
      });
      assert.equal(nextCalled, 1, 'next() is called synchronously: the bypass never blocks the answerer chain');
      const midHealth = (await call(isolated.base, 'GET', ROUTES.health)).body;
      assert.equal(midHealth.pendingCount, 1);
      assert.equal(midHealth.seq, health1.seq + 2, 'decide withdraw + user-questions show (the approval show was already counted in health1)');
      releaseAnswer(answer);
      const settled = await pending;
      assert.equal(settled, answer, 'the answer passes through unchanged');
      const endHealth = (await call(isolated.base, 'GET', ROUTES.health)).body;
      assert.equal(endHealth.pendingCount, 0);
      assert.equal(endHealth.seq, midHealth.seq + 1, 'settlement publishes a withdraw');

      // subagent status transitions
      const childAgent = { id: 'child-1', status: 'running', session: { id: 'child-1', header: { origin: 'subagent', parentSession: 'sess-42', delegationDepth: 1 } } };
      statusListener?.({ agent: childAgent, status: 'running' });
      sessionEvent?.(session, { type: 'turn/end', seq: 3, time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } });
      const suppressed = (await call(isolated.base, 'GET', ROUTES.health)).body;
      assert.equal(suppressed.seq, endHealth.seq, 'parent completed is suppressed while the child runs');
      statusListener?.({ agent: childAgent, status: 'idle' });
      sessionEvent?.(session, { type: 'turn/end', seq: 4, time: Date.now(), data: { turn: 2, reason: { kind: 'completed' } } });
      const reported = (await call(isolated.base, 'GET', ROUTES.health)).body;
      assert.equal(reported.seq, suppressed.seq + 1);
      // Disposing the child removes it from the registry without publishing anything.
      const beforeDispose = (await call(isolated.base, 'GET', ROUTES.health)).body;
      disposedListener?.({ agent: childAgent });
      const afterDispose = (await call(isolated.base, 'GET', ROUTES.health)).body;
      assert.equal(afterDispose.seq, beforeDispose.seq);
    } finally {
      await isolated.dispose();
    }
  });
});

describe('routes: sessionQuery enrichment and apply re-entry', () => {
  it('a completed turn is published already enriched, so the FIRST Long-Poll wake carries the session title and cleaned reply snippet', async () => {
    const { fakeHost } = await import('../helpers/harness.js');
    const fake = fakeHost();
    /** @type {any} */ (fake.ctx).sessionQuery = {
      readTitle: async (id) => ({ title: `## Session ${id} **title**`, messageSeqs: [], source: { kind: 'fallback' }, eventSeq: 1, updatedAt: 1 }),
      readSurface: async () => ({ events: [{ type: 'assistant/message', data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '# Done\n\nFixed the **login** bug, see [PR](https://example.com/pr).' + ' more text'.repeat(20) }] }, stream: [] } }] }),
    };
    const isolated = await startRoutes({ fake });
    try {
      await isolated.ready;
      const sessionEvent = fake.listeners.get('session/event')?.[0];
      const health0 = (await call(isolated.base, 'GET', ROUTES.health)).body;
      // The poll is hanging BEFORE the turn ends: its first wake is the only delivery
      // path the Phase 2 client consumes (no replay, no amend).
      const hanging = call(isolated.base, 'GET', `${ROUTES.events}?after=${String(health0.seq)}&boot=${encodeURIComponent(health0.bootId)}&timeout=25`, { timeoutMs: 8000 });
      // Fixed delay kept: it only lets the hanging poll register before the turn ends
      // (not observable through the API). The wake carries the event either way.
      await new Promise((resolve) => setTimeout(resolve, 60));
      // Measured from the turn-end trigger: `firstWake.ms` also covers the fixed delay that
      // lets the hanging poll register, so it is not the wake-up latency.
      const wakeStartedAt = performance.now();
      sessionEvent?.({ id: 'sess-enrich', header: { id: 'sess-enrich' } }, { type: 'turn/end', seq: 1, time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } });
      const firstWake = await hanging;
      const wakeMs = performance.now() - wakeStartedAt;
      assert.equal(firstWake.status, 200);
      assert.equal(firstWake.body.events.length, 1, 'exactly one show event is delivered on first wake');
      const event = firstWake.body.events[0];
      assert.equal(event.kind, 'show');
      assert.equal(event.notice, 'completed');
      assert.equal(event.key, 'sess-enrich');
      assert.equal(event.sessionTitle, 'Session sess-enrich title', 'first-wake event must already carry the cleaned session title');
      assert.equal(event.detail.length, 80);
      assert.ok(event.detail.startsWith('Done Fixed the login bug, see PR. more text'), `unexpected detail: ${event.detail}`);
      assert.ok(event.detail.endsWith('…'));
      assert.ok(wakeMs < 300, `the wake should arrive well within 300 ms of the turn ending (waited ${wakeMs.toFixed(1)} ms after the turn ended)`);
    } finally {
      await isolated.dispose();
    }
  });

  it('applying the plugin twice on the same context is a no-op; after cleanup it can be applied again', async () => {
    const { apply } = await import('../../index.js');
    const { fakeHost } = await import('../helpers/harness.js');
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const home = await mkdtemp(join(tmpdir(), 'dsh-notify-reapply-'));
    try {
      const fake = fakeHost();
      apply(fake.ctx, { dshHome: home }, { menubar: isolatedMenubarOptions() });
      assert.equal(fake.registered.length, 6);
      const listenersBefore = fake.listeners.get('session/event')?.length ?? 0;
      apply(fake.ctx, { dshHome: home }, { menubar: isolatedMenubarOptions() });
      assert.equal(fake.registered.length, 6, 'second apply on the same context registers nothing');
      assert.equal(fake.listeners.get('session/event')?.length, listenersBefore, 'no duplicate listeners');
      // Settle the menu-bar quit view write before re-applying: a stale quit view landing
      // after the fresh helper's first write would make the new helper exit.
      const firstCleanups = [];
      for (const cleanup of [...fake.cleanups].reverse()) {
        const result = cleanup();
        if (result !== null && typeof result === 'object' && typeof result.then === 'function') firstCleanups.push(result);
      }
      await Promise.allSettled(firstCleanups);
      assert.equal(fake.registered.length, 0, 'cleanup removes every route');
      assert.equal(fake.listeners.get('session/event')?.length, 0, 'cleanup removes every listener');
      apply(fake.ctx, { dshHome: home }, { menubar: isolatedMenubarOptions() });
      assert.equal(fake.registered.length, 6, 're-apply after dispose mounts again');
      const pendingCleanups = [];
      for (const cleanup of [...fake.cleanups].reverse()) {
        const result = cleanup();
        if (result !== null && typeof result === 'object' && typeof result.then === 'function') pendingCleanups.push(result);
      }
      await Promise.allSettled(pendingCleanups);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe('routes: unread ledger and the menu-bar health field', () => {
  /**
   * Start an isolated harness whose plugin is driven through its host listeners directly
   * (session/event, agent/disposed, presence) without touching any real DSH home.
   * @returns {Promise<Awaited<ReturnType<typeof startRoutes>>>} isolated harness.
   */
  async function isolated() {
    return startRoutes();
  }

  it('GET /health carries menubar { supported, enabled, active, unreadCount } and unreadCount follows the ledger', async () => {
    const h = await isolated();
    try {
      const before = (await call(h.base, 'GET', ROUTES.health)).body;
      assert.equal(before.menubar.supported, process.platform === 'darwin');
      assert.equal(before.menubar.unreadCount, 0);
      assert.equal(before.menubar.enabled, true);
      const sessionEvent = h.host.listeners.get('session/event')?.[0];
      sessionEvent?.({ id: 'sess-u', header: { id: 'sess-u' } }, { type: 'tool/call', seq: 1, time: 1, data: { callId: 'c1', name: 'ask_user_question', arguments: '{"questions":[{"id":"q1","question":"Pick one","options":[{"label":"a"}]}]}' } });
      const after = await waitForHealth(h.base, (health) => health.menubar.unreadCount === 1, 'the tool/call question reaches the ledger');
      assert.equal(after.menubar.unreadCount, 1);
    } finally {
      await h.dispose();
    }
  });

  it('POST /presence with focused + activeSessionId clears that session from the unread ledger', async () => {
    const h = await isolated();
    try {
      const sessionEvent = h.host.listeners.get('session/event')?.[0];
      sessionEvent?.({ id: 'sess-f', header: { id: 'sess-f' } }, { type: 'turn/end', seq: 1, time: 1, data: { turn: 1, reason: { kind: 'completed' } } });
      await waitForHealth(h.base, (health) => health.menubar.unreadCount === 1, 'the completed notice reaches the ledger');
      assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.unreadCount, 1);
      // Unfocused report: does not clear.
      const unfocused = await call(h.base, 'POST', ROUTES.presence, { body: { windowId: 'w1', focused: false, activeSessionId: 'sess-f' } });
      assert.equal(unfocused.status, 200);
      assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.unreadCount, 1);
      // Focused report on another session: does not clear.
      await call(h.base, 'POST', ROUTES.presence, { body: { windowId: 'w1', focused: true, activeSessionId: 'sess-other' } });
      assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.unreadCount, 1);
      // Focused report on this session: clears.
      await call(h.base, 'POST', ROUTES.presence, { body: { windowId: 'w1', focused: true, activeSessionId: 'sess-f' } });
      assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.unreadCount, 0);
    } finally {
      await h.dispose();
    }
  });

  it('POST /presence with focused + keepOnReturn=false clears a pending approval through withdraw', async () => {
    const h = await isolated();
    try {
      const sessionEvent = h.host.listeners.get('session/event')?.[0];
      sessionEvent?.({ id: 'sess-p', header: { id: 'sess-p' } }, { type: 'approval/asked', seq: 1, time: 1, data: { id: 'ap1', toolName: 'bash' } });
      await waitForHealth(h.base, (health) => health.menubar.unreadCount === 1, 'the pending approval reaches the ledger');
      assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.unreadCount, 1);
      const res = await call(h.base, 'POST', ROUTES.presence, { body: { windowId: 'w2', focused: true, activeSessionId: 'sess-p' } });
      assert.equal(res.body.withdrawn, true);
      assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.unreadCount, 0);
    } finally {
      await h.dispose();
    }
  });

  it('POST /settings clears muted sessions; only menubarEnabled=false wipes the ledger (enabled is decoupled)', async () => {
    const h = await isolated();
    try {
      const sessionEvent = h.host.listeners.get('session/event')?.[0];
      sessionEvent?.({ id: 'sess-m', header: { id: 'sess-m' } }, { type: 'approval/asked', seq: 1, time: 1, data: { id: 'ap2', toolName: 'bash' } });
      sessionEvent?.({ id: 'sess-n', header: { id: 'sess-n' } }, { type: 'approval/asked', seq: 1, time: 1, data: { id: 'ap3', toolName: 'bash' } });
      await waitForHealth(h.base, (health) => health.menubar.unreadCount === 2, 'both pending approvals reach the ledger');
      assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.unreadCount, 2);
      const muted = await call(h.base, 'POST', ROUTES.settings, { body: { mutedSessionIds: ['sess-m'] } });
      assert.equal(muted.status, 200);
      assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.unreadCount, 1);
      // Turning desktop popups off leaves the ledger alone.
      const off = await call(h.base, 'POST', ROUTES.settings, { body: { enabled: false } });
      assert.equal(off.status, 200);
      assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.unreadCount, 1, 'enabled does not clear unread entries');
      await call(h.base, 'POST', ROUTES.settings, { body: { enabled: true } });
      // The menu-bar switch itself is the only ledger wipe.
      const menubarOff = await call(h.base, 'POST', ROUTES.settings, { body: { menubarEnabled: false } });
      assert.equal(menubarOff.status, 200);
      assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.unreadCount, 0);
      await call(h.base, 'POST', ROUTES.settings, { body: { menubarEnabled: true, mutedSessionIds: [] } });
    } finally {
      await h.dispose();
    }
  });

  it('POST /settings strips deprecated keys and still rejects any other unknown key', async () => {
    const h = await isolated();
    try {
      const legacy = await call(h.base, 'POST', ROUTES.settings, { body: { soundMode: 'off', badgeEnabled: false } });
      assert.equal(legacy.status, 200, 'an old client patch is accepted');
      assert.equal('soundMode' in legacy.body, false);
      assert.equal('badgeEnabled' in legacy.body, false);
      const unknown = await call(h.base, 'POST', ROUTES.settings, { body: { bogus: 1 } });
      assert.equal(unknown.status, 422);
      assert.equal(unknown.body.error.code, 'E_INVALID_SETTINGS');
    } finally {
      await h.dispose();
    }
  });

  it('GET /health reports mutedSessionTitles for the muted ids that resolve, GET /settings stays pure', async () => {
    const h = await isolated();
    try {
      const query = { readTitle: async (id) => ({ title: `Title of ${id}`, messageSeqs: [], source: { kind: 'fallback' }, eventSeq: 1, updatedAt: 1 }) };
      h.host.ctx.get = (name) => (name === 'sessionQuery' ? query : undefined);
      await call(h.base, 'POST', ROUTES.settings, { body: { mutedSessionIds: ['sess-t1'] } });
      const health = await call(h.base, 'GET', ROUTES.health);
      assert.deepEqual(health.body.mutedSessionTitles, { 'sess-t1': 'Title of sess-t1' });
      const settings = await call(h.base, 'GET', ROUTES.settings);
      assert.equal('mutedSessionTitles' in settings.body, false, 'GET /settings stays a pure settings document');
      assert.deepEqual(settings.body.mutedSessionIds, ['sess-t1']);
      await call(h.base, 'POST', ROUTES.settings, { body: { mutedSessionIds: [] } });
      const empty = await call(h.base, 'GET', ROUTES.health);
      assert.equal('mutedSessionTitles' in empty.body, false, 'no muted ids means the optional field is omitted');
    } finally {
      await h.dispose();
    }
  });

  it('a notice for the session the user is looking at is NOT added to the unread ledger', async () => {
    const h = await isolated();
    try {
      const sessionEvent = h.host.listeners.get('session/event')?.[0];
      await call(h.base, 'POST', ROUTES.presence, { body: { windowId: 'w3', focused: true, activeSessionId: 'sess-v' } });
      sessionEvent?.({ id: 'sess-v', header: { id: 'sess-v' } }, { type: 'turn/end', seq: 1, time: 1, data: { turn: 1, reason: { kind: 'completed' } } });
      sessionEvent?.({ id: 'sess-v', header: { id: 'sess-v' } }, { type: 'approval/asked', seq: 2, time: 2, data: { id: 'ap4', toolName: 'bash' } });
      // Negative wait: this asserts that nothing was recorded, so it can only sleep.
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.unreadCount, 0);
      // An unfocused window with the same active session does not count as viewing.
      await call(h.base, 'POST', ROUTES.presence, { body: { windowId: 'w3', focused: false, activeSessionId: 'sess-v' } });
      sessionEvent?.({ id: 'sess-v', header: { id: 'sess-v' } }, { type: 'approval/asked', seq: 3, time: 3, data: { id: 'ap5', toolName: 'bash' } });
      await waitForHealth(h.base, (health) => health.menubar.unreadCount === 1, 'the unfocused approval reaches the ledger');
      assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.unreadCount, 1);
    } finally {
      await h.dispose();
    }
  });

  it('POST /settings { menubarEnabled: false } stops the helper and true starts it again (mock spawn, no real osascript)', async () => {
    const spawnCalls = [];
    const children = [];
    const spawnImpl = (command, args, options) => {
      const child = { killed: false, unrefed: false, kill() { child.killed = true; }, unref() { child.unrefed = true; }, on() { return child; }, once() { return child; } };
      spawnCalls.push({ command, args: [...args], options });
      children.push(child);
      return child;
    };
    // A tiny quit grace: the mock child never exits on its own, so the SIGTERM fallback
    // lands well inside the 30 ms wait below.
    const h = await startRoutes({ menubar: { spawnImpl, throttleMs: 0, quitGraceMs: 10 } });
    try {
      if (process.platform === 'darwin') {
        // The launch writes the fresh view before spawning: wait for the spawn instead of
        // assuming it happened synchronously with apply().
        assert.equal(await waitFor(() => spawnCalls.length === 1, 2000), true, 'menubarEnabled defaults to true on darwin: the helper starts once');
        assert.equal(spawnCalls[0].command, '/usr/bin/osascript');
        const off = await call(h.base, 'POST', ROUTES.settings, { body: { menubarEnabled: false } });
        assert.equal(off.status, 200);
        assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.enabled, false);
        assert.equal(await waitFor(() => children[0].killed === true, 2000), true, 'the SIGTERM fallback fires after the quit grace');
        assert.equal(children[0].killed, true, 'turning the switch off kills the helper with SIGTERM');
        const on = await call(h.base, 'POST', ROUTES.settings, { body: { menubarEnabled: true } });
        assert.equal(on.status, 200);
        assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.enabled, true);
        assert.equal(await waitFor(() => spawnCalls.length === 2, 2000), true, 'turning the switch on starts a fresh helper');
      } else {
        assert.equal(spawnCalls.length, 0, 'off darwin no helper is ever spawned');
        assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.active, false);
      }
    } finally {
      await h.dispose();
    }
  });

  it('privacyMode flips the view written for the menu bar (titles blanked)', async () => {
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const home = await mkdtemp(join(tmpdir(), 'dsh-notify-privacy-view-'));
    const h = await startRoutes({ dshHome: home, menubar: { throttleMs: 0 } });
    try {
      if (process.platform !== 'darwin') return;
      const sessionEvent = h.host.listeners.get('session/event')?.[0];
      sessionEvent?.({ id: 'sess-priv', header: { id: 'sess-priv' } }, { type: 'approval/asked', seq: 1, time: 1, data: { id: 'apv', toolName: 'bash' } });
      const viewPath = join(home, 'dsh-notify', 'menubar-view.json');
      const before = await waitForJsonFile(viewPath, (view) => view.count === 1, 'the approval reaches the written view');
      assert.equal(before.count, 1);
      await call(h.base, 'POST', ROUTES.settings, { body: { privacyMode: true } });
      const after = await waitForJsonFile(viewPath, (view) => view.items?.[0]?.title === '', 'privacyMode blanks the view title');
      assert.equal(after.items[0].title, '', 'privacyMode blanks titles in the view');
      assert.equal(after.items[0].kind, 'approval');
    } finally {
      await h.dispose();
      await rm(home, { recursive: true, force: true });
    }
  });

  it('agent/disposed drops a pending-only entry; an attached completed outcome survives until focus', async () => {
    const h = await isolated();
    try {
      const sessionEvent = h.host.listeners.get('session/event')?.[0];
      const disposed = h.host.listeners.get('agent/disposed')?.[0];
      sessionEvent?.({ id: 'sess-x', header: { id: 'sess-x' } }, { type: 'approval/asked', seq: 1, time: 1, data: { id: 'ap6', toolName: 'bash' } });
      await waitForHealth(h.base, (health) => health.menubar.unreadCount === 1, 'the pending approval reaches the ledger');
      disposed?.({ agent: { id: 'sess-x', session: { header: { id: 'sess-x' } } } });
      await waitForHealth(h.base, (health) => health.menubar.unreadCount === 0, 'agent/disposed drops the pending-only entry');
      assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.unreadCount, 0, 'no attached completed/failed: the settled pending entry is removed');
      // A completed notice attached while an approval is pending survives the settle.
      sessionEvent?.({ id: 'sess-y', header: { id: 'sess-y' } }, { type: 'approval/asked', seq: 1, time: 1, data: { id: 'ap7', toolName: 'bash' } });
      await waitForHealth(h.base, (health) => health.menubar.unreadCount === 1, 'the pending approval reaches the ledger');
      const seqBeforeCompleted = (await call(h.base, 'GET', ROUTES.health)).body.seq;
      sessionEvent?.({ id: 'sess-y', header: { id: 'sess-y' } }, { type: 'turn/end', seq: 2, time: 1, data: { turn: 1, reason: { kind: 'completed' } } });
      // The completed outcome is attached when its notice is published (the seq moves).
      await waitForHealth(h.base, (health) => health.seq > seqBeforeCompleted, 'the completed notice is published and attached');
      disposed?.({ agent: { id: 'sess-y', session: { header: { id: 'sess-y' } } } });
      await waitForHealth(h.base, (health) => health.menubar.unreadCount === 1, 'the attached completed outcome keeps the entry after dispose');
      assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.unreadCount, 1, 'the attached completed outcome keeps the session unread');
      await call(h.base, 'POST', ROUTES.presence, { body: { windowId: 'w4', focused: true, activeSessionId: 'sess-y' } });
      assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.unreadCount, 0);
    } finally {
      await h.dispose();
    }
  });
});

describe('routes: unread ledger clearing edge cases', () => {
  /**
   * Start an isolated harness with a mocked menubar spawn (no real osascript/_open_).
   * @returns {Promise<Awaited<ReturnType<typeof startRoutes>>>} isolated harness.
   */
  async function isolated() {
    return startRoutes({ menubar: { throttleMs: 0 } });
  }

  it('POST /presence focused + keepOnReturn=true keeps a pending blocking entry unread, but clears a finished outcome', async () => {
    const h = await isolated();
    try {
      const sessionEvent = h.host.listeners.get('session/event')?.[0];
      // Pending approval: the banner is still waiting; choosing to keep it keeps the session unread.
      sessionEvent?.({ id: 'sess-k', header: { id: 'sess-k' } }, { type: 'approval/asked', seq: 1, time: 1, data: { id: 'apk', toolName: 'bash' } });
      await waitForHealth(h.base, (health) => health.menubar.unreadCount === 1, 'the pending approval reaches the ledger');
      await call(h.base, 'POST', ROUTES.settings, { body: { keepOnReturn: true } });
      await call(h.base, 'POST', ROUTES.presence, { body: { windowId: 'wk', focused: true, activeSessionId: 'sess-k' } });
      assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.unreadCount, 1, 'keepOnReturn keeps the pending entry unread');
      // A completed outcome is marked read as soon as the focused window reports the session.
      sessionEvent?.({ id: 'sess-k2', header: { id: 'sess-k2' } }, { type: 'turn/end', seq: 2, time: 1, data: { turn: 1, reason: { kind: 'completed' } } });
      await waitForHealth(h.base, (health) => health.menubar.unreadCount === 2, 'the completed notice reaches the ledger');
      assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.unreadCount, 2);
      await call(h.base, 'POST', ROUTES.presence, { body: { windowId: 'wk', focused: true, activeSessionId: 'sess-k2' } });
      assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.unreadCount, 1, 'the finished outcome clears, the pending one stays');
    } finally {
      await h.dispose();
    }
  });

  it('a muted session stops adding new unread entries (mutedSessionIds is honoured before the ledger)', async () => {
    const h = await isolated();
    try {
      const sessionEvent = h.host.listeners.get('session/event')?.[0];
      await call(h.base, 'POST', ROUTES.settings, { body: { mutedSessionIds: ['sess-mute'] } });
      sessionEvent?.({ id: 'sess-mute', header: { id: 'sess-mute' } }, { type: 'approval/asked', seq: 1, time: 1, data: { id: 'apm', toolName: 'bash' } });
      // Negative wait: the assertion is that nothing was recorded, so it can only sleep.
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.unreadCount, 0, 'a muted session never reaches the ledger');
    } finally {
      await h.dispose();
    }
  });

  it('muteEnabled=false keeps muted sessions in the unread ledger and re-enabling muting clears their entries', async () => {
    const h = await isolated();
    try {
      const sessionEvent = h.host.listeners.get('session/event')?.[0];
      await call(h.base, 'POST', ROUTES.settings, { body: { muteEnabled: false, mutedSessionIds: ['sess-off'] } });
      sessionEvent?.({ id: 'sess-off', header: { id: 'sess-off' } }, { type: 'approval/asked', seq: 1, time: 1, data: { id: 'ap-off', toolName: 'bash' } });
      await waitForHealth(h.base, (health) => health.menubar.unreadCount === 1, 'a muted session still reaches the ledger while muting is off');
      assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.unreadCount, 1);
      // Re-saving the mute list while the switch is off must not clear the ledger.
      const resaved = await call(h.base, 'POST', ROUTES.settings, { body: { mutedSessionIds: ['sess-off'] } });
      assert.equal(resaved.status, 200);
      assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.unreadCount, 1, 'clearByMuted gets an empty list while muting is off');
      // Turning muting back on clears the entries of the now-muted sessions.
      const on = await call(h.base, 'POST', ROUTES.settings, { body: { muteEnabled: true } });
      assert.equal(on.status, 200);
      assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.unreadCount, 0, 're-enabling muting clears the muted sessions from the ledger');
    } finally {
      await h.dispose();
    }
  });

  it('an unfocused window reporting a session never clears it from the unread ledger', async () => {
    const h = await isolated();
    try {
      const sessionEvent = h.host.listeners.get('session/event')?.[0];
      sessionEvent?.({ id: 'sess-u2', header: { id: 'sess-u2' } }, { type: 'turn/end', seq: 1, time: 1, data: { turn: 1, reason: { kind: 'completed' } } });
      await waitForHealth(h.base, (health) => health.menubar.unreadCount === 1, 'the completed notice reaches the ledger');
      await call(h.base, 'POST', ROUTES.presence, { body: { windowId: 'wu', focused: false, activeSessionId: 'sess-u2' } });
      assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.unreadCount, 1);
    } finally {
      await h.dispose();
    }
  });
});

describe('routes: desktop popups vs menu-bar badge are fully decoupled', () => {
  /**
   * Start an isolated harness with a mocked menubar spawn so no real osascript runs.
   * @returns {Promise<Awaited<ReturnType<typeof startRoutes>>>} isolated harness.
   */
  async function isolated() {
    return startRoutes({ menubar: { throttleMs: 0 } });
  }

  it('POST /settings { enabled: false } keeps menubarEnabled, keeps counting unread and only suppresses the popup queue', async () => {
    const h = await isolated();
    try {
      const sessionEvent = h.host.listeners.get('session/event')?.[0];
      const off = await call(h.base, 'POST', ROUTES.settings, { body: { enabled: false } });
      assert.equal(off.status, 200);
      // menubarEnabled is untouched by the popup switch in either direction.
      const settingsAfterOff = (await call(h.base, 'GET', ROUTES.settings)).body;
      assert.equal(settingsAfterOff.menubarEnabled, true, 'enabled=false leaves menubarEnabled alone');
      assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.enabled, true, 'the helper stays enabled');
      const before = (await call(h.base, 'GET', ROUTES.health)).body;
      assert.equal(before.menubar.unreadCount, 0);

      // A new notice while popups are off: the unread ledger still grows, the queue stays silent.
      sessionEvent?.({ id: 'sess-off', header: { id: 'sess-off' } }, { type: 'approval/asked', seq: 1, time: 1, data: { id: 'ap-off', toolName: 'bash' } });
      const after = await waitForHealth(h.base, (health) => health.menubar.unreadCount === 1, 'the approval reaches the ledger with popups off');
      assert.equal(after.menubar.unreadCount, 1, 'the ledger counts even with popups off');
      assert.equal(after.seq, before.seq, 'no stream event is published while the popup master switch is off');
      const poll = await call(h.base, 'GET', `${ROUTES.events}?after=${String(before.seq)}&timeout=0`);
      assert.deepEqual(poll.body.events, [], 'the popup queue received nothing');
      assert.equal(after.pendingCount, 0, 'no blocking notice is pending while popups are off');

      // Turning popups back on re-enables the queue for new notices; the ledger entry stays.
      await call(h.base, 'POST', ROUTES.settings, { body: { enabled: true } });
      assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.unreadCount, 1, 're-enabling popups does not clear the ledger');
      const cursor = (await call(h.base, 'GET', ROUTES.health)).body.seq;
      sessionEvent?.({ id: 'sess-on', header: { id: 'sess-on' } }, { type: 'approval/asked', seq: 2, time: 2, data: { id: 'ap-on', toolName: 'bash' } });
      const on = await waitForHealth(h.base, (health) => health.seq === cursor + 1, 'the popup queue publishes again once popups are on');
      assert.equal(on.seq, cursor + 1, 'the queue publishes again once popups are on');
      assert.equal(on.menubar.unreadCount, 2);
      await call(h.base, 'POST', ROUTES.settings, { body: { enabled: true, menubarEnabled: true } });
    } finally {
      await h.dispose();
    }
  });

  it('POST /settings { menubarEnabled: false } wipes the ledger but leaves desktop popups and the queue untouched', async () => {
    const h = await isolated();
    try {
      const sessionEvent = h.host.listeners.get('session/event')?.[0];
      sessionEvent?.({ id: 'sess-mb1', header: { id: 'sess-mb1' } }, { type: 'approval/asked', seq: 1, time: 1, data: { id: 'ap-mb1', toolName: 'bash' } });
      await waitForHealth(h.base, (health) => health.menubar.unreadCount === 1, 'the pending approval reaches the ledger');
      assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.unreadCount, 1);

      const menubarOff = await call(h.base, 'POST', ROUTES.settings, { body: { menubarEnabled: false } });
      assert.equal(menubarOff.status, 200);
      const settings = (await call(h.base, 'GET', ROUTES.settings)).body;
      assert.equal(settings.enabled, true, 'menubarEnabled=false leaves the popup master switch alone');
      const afterOff = (await call(h.base, 'GET', ROUTES.health)).body;
      assert.equal(afterOff.menubar.unreadCount, 0, 'clearWhenDisabled wipes the ledger');
      assert.equal(afterOff.menubar.enabled, false);
      assert.equal(afterOff.pendingCount, 1, 'the already-shown blocking notice stays pending');
      const seqBefore = afterOff.seq;

      // A brand-new notice with the menu bar off still goes through the popup queue.
      sessionEvent?.({ id: 'sess-mb2', header: { id: 'sess-mb2' } }, { type: 'approval/asked', seq: 2, time: 2, data: { id: 'ap-mb2', toolName: 'bash' } });
      const afterNew = await waitForHealth(h.base, (health) => health.seq === seqBefore + 1, 'the popup queue still publishes with the menu bar off');
      assert.equal(afterNew.seq, seqBefore + 1, 'the popup queue still publishes with the menu bar off');
      assert.equal(afterNew.pendingCount, 2, 'the blocking notices still count as pending');
      assert.equal(afterNew.menubar.unreadCount, 0, 'the ledger accepts nothing while menubarEnabled is false');
      const poll = await call(h.base, 'GET', `${ROUTES.events}?after=${String(seqBefore)}&timeout=0`);
      assert.equal(poll.body.events.some((event) => event.kind === 'show' && event.key === 'sess-mb2'), true, 'the notice reaches the popup queue');
      await call(h.base, 'POST', ROUTES.settings, { body: { menubarEnabled: true } });
    } finally {
      await h.dispose();
    }
  });

  it('the menu-bar toggle-enabled action flips only settings.enabled and leaves the ledger intact', async () => {
    // The helper is only spawned on macOS; on other platforms the stdout protocol has no
    // child to talk to, so this case is macOS-only like the other helper-driven cases.
    if (process.platform !== 'darwin') return;
    // Mock spawn whose child exposes a pipe the test can write the JSON action line into,
    // so the whole action protocol runs: stdout line -> menubar.handler -> toggleEnabled.
    const { Readable } = await import('node:stream');
    let child = null;
    const spawnImpl = () => {
      child = {
        kill() {},
        unref() {},
        stdout: new Readable({ read() {} }),
        on() { return this; },
        once() { return this; },
      };
      return child;
    };
    const h = await startRoutes({ menubar: { spawnImpl, throttleMs: 0 } });
    try {
      const sessionEvent = h.host.listeners.get('session/event')?.[0];
      sessionEvent?.({ id: 'sess-tg', header: { id: 'sess-tg' } }, { type: 'approval/asked', seq: 1, time: 1, data: { id: 'ap-tg', toolName: 'bash' } });
      await waitForHealth(h.base, (health) => health.menubar.unreadCount === 1, 'the pending approval reaches the ledger');
      assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.unreadCount, 1);
      const before = (await call(h.base, 'GET', ROUTES.health)).body;
      assert.equal(await waitFor(() => child?.stdout instanceof Readable, 2000), true, 'the helper child carries the stdout pipe the action protocol reads');

      // The helper reports the toggle action over stdout.
      child.stdout.push(`${JSON.stringify({ action: 'toggle-enabled' })}\n`);
      // The stdout line travels readline -> handleAction -> settings write -> sync hook ->
      // broadcast; wait for the persisted state instead of sleeping a fixed 60 ms.
      await waitForSettings(h.base, (settings) => settings.enabled === false, 'the toggle-enabled action flips settings.enabled');
      const settings = (await call(h.base, 'GET', ROUTES.settings)).body;
      assert.equal(settings.enabled, false, 'the popup master switch flips');
      assert.equal(settings.menubarEnabled, true, 'the menu-bar switch is untouched by its own pause action');
      const health = (await call(h.base, 'GET', ROUTES.health)).body;
      assert.equal(health.menubar.unreadCount, 1, 'pausing the popups never clears the ledger');
      assert.equal(health.menubar.enabled, true, 'the helper stays enabled');
      assert.equal(health.pendingCount, 1, 'the already-pending blocking notice is untouched');
      // The only stream event is the settings broadcast.
      const events = (await call(h.base, 'GET', `${ROUTES.events}?after=${String(before.seq)}&timeout=0`)).body.events;
      assert.deepEqual(events.map((event) => event.kind), ['settings']);
      assert.equal(events[0].settings.enabled, false);
      // And a new notice while paused still counts in the ledger but never reaches the queue.
      sessionEvent?.({ id: 'sess-tg2', header: { id: 'sess-tg2' } }, { type: 'approval/asked', seq: 2, time: 2, data: { id: 'ap-tg2', toolName: 'bash' } });
      await waitForHealth(h.base, (health) => health.menubar.unreadCount === 2, 'the notice while paused reaches the ledger');
      const paused = (await call(h.base, 'GET', ROUTES.health)).body;
      assert.equal(paused.menubar.unreadCount, 2, 'the ledger keeps counting while popups are paused');
      assert.equal(paused.seq, health.seq, 'no popup event is published while paused');

      // Toggling back resumes the popups without clearing the ledger either.
      child.stdout.push(`${JSON.stringify({ action: 'toggle-enabled' })}\n`);
      await waitForSettings(h.base, (settings) => settings.enabled === true, 'the toggle-enabled action flips settings.enabled back');
      assert.equal((await call(h.base, 'GET', ROUTES.settings)).body.enabled, true);
      assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.unreadCount, 2, 'resuming never clears the ledger');
      await call(h.base, 'POST', ROUTES.settings, { body: { enabled: true, menubarEnabled: true } });
    } finally {
      await h.dispose();
    }
  });
});

describe('routes: deprecated keys and the new menu-bar fields over HTTP', () => {
  it('POST /settings with soundMode/badgeEnabled returns 200 without them and keeps other fields', async () => {
    const h = await startRoutes();
    try {
      const res = await call(h.base, 'POST', ROUTES.settings, { body: { soundMode: 'off', badgeEnabled: false, privacyMode: true } });
      assert.equal(res.status, 200);
      assert.equal('soundMode' in res.body, false);
      assert.equal('badgeEnabled' in res.body, false);
      assert.equal(res.body.privacyMode, true, 'the valid part of the patch still applies');
      const onDisk = JSON.parse(readFileSync(join(h.dshHome, 'dsh-notify', 'settings.json'), 'utf8'));
      assert.equal('soundMode' in onDisk, false, 'the persisted document never carries the deprecated keys');
      assert.equal('badgeEnabled' in onDisk, false);
      const get = await call(h.base, 'GET', ROUTES.settings);
      assert.equal('soundMode' in get.body, false);
      assert.equal('badgeEnabled' in get.body, false);
      // Any other unknown key is still a 422.
      for (const body of [{ bogus: 1 }, { soundMode: 'off', bogus: 1 }]) {
        const unknown = await call(h.base, 'POST', ROUTES.settings, { body });
        assert.equal(unknown.status, 422, JSON.stringify(body));
        assert.equal(unknown.body.error.code, 'E_INVALID_SETTINGS');
      }
    } finally {
      await h.dispose();
    }
  });

  it('a legacy settings.json on disk loads over HTTP with defaults for the new fields', async () => {
    const { mkdir } = await import('node:fs/promises');
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const home = await mkdtemp(join(tmpdir(), 'dsh-notify-legacy-http-'));
    try {
      await mkdir(join(home, 'dsh-notify'), { recursive: true });
      const legacy = {
        schemaVersion: 1,
        enabled: true,
        events: { approval: true, choice: true, input: true, failed: true, completed: true, burst: true },
        completedPolicy: 'background',
        idleAwayMinutes: 5,
        keepOnReturn: false,
        privacyMode: false,
        muteSubagents: true,
        mutedSessionIds: [],
        menubarEnabled: true,
        soundMode: 'system',
        badgeEnabled: true,
      };
      writeFileSync(join(home, 'dsh-notify', 'settings.json'), `${JSON.stringify(legacy, null, 2)}\n`, 'utf8');
      const h = await startRoutes({ dshHome: home });
      try {
        const get = await call(h.base, 'GET', ROUTES.settings);
        assert.equal(get.status, 200);
        assert.equal(get.body.idleAwayMinutes, 5, 'the stored value survives');
        assert.equal(get.body.menubarLeftClick, 'open-app', 'the new field takes its default');
        assert.equal(get.body.menubarShowCount, true);
        assert.equal('soundMode' in get.body, false);
        assert.equal('badgeEnabled' in get.body, false);
        const health = await call(h.base, 'GET', ROUTES.health);
        assert.deepEqual(health.body.faults, [], 'deprecated keys are not reported as faults');
      } finally {
        await h.dispose();
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('POST /settings accepts menubarLeftClick/menubarShowCount and rejects invalid values', async () => {
    const h = await startRoutes();
    try {
      const ok = await call(h.base, 'POST', ROUTES.settings, { body: { menubarLeftClick: 'open-menu', menubarShowCount: false } });
      assert.equal(ok.status, 200);
      assert.equal(ok.body.menubarLeftClick, 'open-menu');
      assert.equal(ok.body.menubarShowCount, false);
      for (const body of [{ menubarLeftClick: 'open-settings' }, { menubarShowCount: 'off' }]) {
        const bad = await call(h.base, 'POST', ROUTES.settings, { body });
        assert.equal(bad.status, 422, JSON.stringify(body));
        assert.equal(bad.body.error.code, 'E_INVALID_SETTINGS');
      }
      const after = (await call(h.base, 'GET', ROUTES.settings)).body;
      assert.equal(after.menubarLeftClick, 'open-menu', 'a rejected patch is not persisted');
      assert.equal(after.menubarShowCount, false);
    } finally {
      await h.dispose();
    }
  });

  it('menubarLeftClick / menubarShowCount reach the view.json the helper reads', async () => {
    if (process.platform !== 'darwin') return;
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const home = await mkdtemp(join(tmpdir(), 'dsh-notify-view-options-'));
    const h = await startRoutes({ dshHome: home, menubar: { throttleMs: 0 } });
    try {
      const viewPath = join(home, 'dsh-notify', 'menubar-view.json');
      const before = await waitForJsonFile(viewPath, (view) => view.leftClick === 'open-app', 'the helper starts with the default view');
      assert.equal(before.leftClick, 'open-app');
      assert.equal(before.showCount, true);
      const res = await call(h.base, 'POST', ROUTES.settings, { body: { menubarLeftClick: 'open-menu', menubarShowCount: false } });
      assert.equal(res.status, 200);
      const after = await waitForJsonFile(viewPath, (view) => view.leftClick === 'open-menu' && view.showCount === false, 'the helper receives the left-click choice');
      assert.equal(after.leftClick, 'open-menu', 'the helper receives the left-click choice');
      assert.equal(after.showCount, false);
      assert.equal(after.countText, '', 'showCount=false blanks the count text the helper sets as the badge title');
      assert.equal(after.count, 0, 'the numeric count is still present');
    } finally {
      await h.dispose();
      await rm(home, { recursive: true, force: true });
    }
  });

  it('GET /health omits mutedSessionTitles when the title lookup fails, and never leaks it into /settings', async () => {
    const h = await startRoutes();
    try {
      h.host.ctx.get = (name) => (name === 'sessionQuery' ? { readTitle: async () => { throw new Error('readTitle failed'); } } : undefined);
      await call(h.base, 'POST', ROUTES.settings, { body: { mutedSessionIds: ['sess-fail'] } });
      const health = await call(h.base, 'GET', ROUTES.health);
      assert.equal(health.status, 200, 'a failing title lookup never breaks /health');
      assert.equal('mutedSessionTitles' in health.body, false, 'a failed lookup omits the optional field');
      assert.deepEqual(health.body.faults, []);
      const settings = await call(h.base, 'GET', ROUTES.settings);
      assert.equal('mutedSessionTitles' in settings.body, false);
      assert.deepEqual(settings.body.mutedSessionIds, ['sess-fail']);
      await call(h.base, 'POST', ROUTES.settings, { body: { mutedSessionIds: [] } });
    } finally {
      await h.dispose();
    }
  });

  it('GET /health resolves a title only for muted ids, and the cache serves repeats without re-reading', async () => {
    const h = await startRoutes();
    try {
      let reads = 0;
      const query = { readTitle: async (id) => { reads += 1; return { title: `Title of ${id}` }; } };
      h.host.ctx.get = (name) => (name === 'sessionQuery' ? query : undefined);
      await call(h.base, 'POST', ROUTES.settings, { body: { mutedSessionIds: ['sess-cache'] } });
      const first = await call(h.base, 'GET', ROUTES.health);
      assert.deepEqual(first.body.mutedSessionTitles, { 'sess-cache': 'Title of sess-cache' });
      const readsAfterFirst = reads;
      const second = await call(h.base, 'GET', ROUTES.health);
      assert.deepEqual(second.body.mutedSessionTitles, { 'sess-cache': 'Title of sess-cache' });
      assert.equal(reads, readsAfterFirst, 'the TTL cache avoids re-reading sessionQuery on every /health');
      const settings = await call(h.base, 'GET', ROUTES.settings);
      assert.equal('mutedSessionTitles' in settings.body, false, 'GET /settings stays a pure settings document');
      await call(h.base, 'POST', ROUTES.settings, { body: { mutedSessionIds: [] } });
    } finally {
      await h.dispose();
    }
  });

  it('GET /health resolves all 8 muted titles when each lookup exceeds the 80 ms enrichment budget', async () => {
    const h = await startRoutes();
    try {
      const ids = Array.from({ length: 8 }, (_, i) => `sess-bulk-${i}`);
      let active = 0;
      let peak = 0;
      h.host.ctx.get = (name) => (name === 'sessionQuery' ? {
        readTitle: async (id) => {
          active += 1;
          peak = Math.max(peak, active);
          try {
            await new Promise((resolve) => setTimeout(resolve, 120));
            return { title: `Title of ${id}` };
          } finally {
            active -= 1;
          }
        },
      } : undefined);
      await call(h.base, 'POST', ROUTES.settings, { body: { mutedSessionIds: ids } });
      const health = await call(h.base, 'GET', ROUTES.health, { timeoutMs: 3000 });
      assert.equal(health.status, 200);
      assert.deepEqual(
        health.body.mutedSessionTitles,
        Object.fromEntries(ids.map((id) => [id, `Title of ${id}`])),
        'the 500 ms / 4-concurrency budget resolves every muted id even past 80 ms',
      );
      assert.ok(peak <= 4, `concurrency stays bounded by 4 (peak ${peak})`);
    } finally {
      await h.dispose();
    }
  });

  it('GET /health never caches a failed title lookup: the next /health retries and recovers', async () => {
    const h = await startRoutes();
    try {
      let reads = 0;
      let fail = true;
      h.host.ctx.get = (name) => (name === 'sessionQuery' ? {
        readTitle: async (id) => {
          reads += 1;
          if (fail) throw new Error('readTitle failed');
          return { title: `Title of ${id}` };
        },
      } : undefined);
      await call(h.base, 'POST', ROUTES.settings, { body: { mutedSessionIds: ['sess-retry'] } });
      const first = await call(h.base, 'GET', ROUTES.health);
      assert.equal('mutedSessionTitles' in first.body, false, 'the failed lookup omits the optional field');
      assert.equal(reads, 1);
      fail = false;
      const second = await call(h.base, 'GET', ROUTES.health);
      assert.deepEqual(second.body.mutedSessionTitles, { 'sess-retry': 'Title of sess-retry' }, 'the retry recovers the title');
      assert.equal(reads, 2, 'no empty string was cached from the failure');
    } finally {
      await h.dispose();
    }
  });

  it('GET /health reports mutedSessionWorkspaces: the workspace title wins, an untitled workspace falls back to the main directory basename', async () => {
    const h = await startRoutes();
    try {
      const resolved = [];
      const registry = {
        resolveBySession: (id) => {
          resolved.push(id);
          if (id === 'sess-titled') return { title: '  Notify Workspace  ', defaultEnvironmentId: 'env-1' };
          if (id === 'sess-untitled') return { title: '   ', defaultEnvironmentId: 'env-2' };
          return null;
        },
        environments: {
          mainDirectory: (environmentId) => (environmentId === 'env-2' ? '/Users/dev/projects/dsh-notify' : '/nowhere'),
        },
      };
      h.host.ctx.get = (name) => (name === 'workspaceRegistry' ? registry : undefined);
      await call(h.base, 'POST', ROUTES.settings, { body: { mutedSessionIds: ['sess-titled', 'sess-untitled', 'sess-missing'] } });
      const health = await call(h.base, 'GET', ROUTES.health);
      assert.equal(health.status, 200);
      assert.deepEqual(health.body.mutedSessionWorkspaces, {
        'sess-titled': 'Notify Workspace',
        'sess-untitled': 'dsh-notify',
      });
      assert.equal(resolved.includes('sess-missing'), true, 'the unknown id is looked up and skipped silently');
      assert.equal('mutedSessionTitles' in health.body, false, 'no sessionQuery is configured here: the title field stays absent');
      const settings = await call(h.base, 'GET', ROUTES.settings);
      assert.equal('mutedSessionWorkspaces' in settings.body, false, 'GET /settings stays a pure settings document');
      await call(h.base, 'POST', ROUTES.settings, { body: { mutedSessionIds: [] } });
      const empty = await call(h.base, 'GET', ROUTES.health);
      assert.equal('mutedSessionWorkspaces' in empty.body, false, 'no muted ids means the optional field is omitted');
    } finally {
      await h.dispose();
    }
  });

  it('GET /health skips both the title and workspace lookups while muteEnabled is false, keeping the saved mute list', async () => {
    const h = await startRoutes();
    try {
      let titleReads = 0;
      let workspaceLookups = 0;
      const query = { readTitle: async (id) => { titleReads += 1; return { title: `Title of ${id}` }; } };
      const registry = {
        resolveBySession: (id) => { workspaceLookups += 1; return { title: `Workspace of ${id}`, defaultEnvironmentId: 'env-1' }; },
        environments: { mainDirectory: () => '/tmp/ws' },
      };
      h.host.ctx.get = (name) => (name === 'sessionQuery' ? query : name === 'workspaceRegistry' ? registry : undefined);
      await call(h.base, 'POST', ROUTES.settings, { body: { mutedSessionIds: ['sess-off'] } });
      const enabled = await call(h.base, 'GET', ROUTES.health);
      assert.deepEqual(enabled.body.mutedSessionTitles, { 'sess-off': 'Title of sess-off' });
      assert.deepEqual(enabled.body.mutedSessionWorkspaces, { 'sess-off': 'Workspace of sess-off' });
      const titleReadsBefore = titleReads;
      const lookupsBefore = workspaceLookups;
      const off = await call(h.base, 'POST', ROUTES.settings, { body: { muteEnabled: false } });
      assert.equal(off.status, 200);
      const health = await call(h.base, 'GET', ROUTES.health);
      assert.equal('mutedSessionTitles' in health.body, false, 'muting off omits the title map');
      assert.equal('mutedSessionWorkspaces' in health.body, false, 'muting off omits the workspace map');
      assert.equal(titleReads, titleReadsBefore, 'no title lookup while muteEnabled is false');
      assert.equal(workspaceLookups, lookupsBefore, 'no workspace lookup while muteEnabled is false');
      const settings = await call(h.base, 'GET', ROUTES.settings);
      assert.equal(settings.body.muteEnabled, false);
      assert.deepEqual(settings.body.mutedSessionIds, ['sess-off'], 'the saved mute list survives the master switch');
      await call(h.base, 'POST', ROUTES.settings, { body: { muteEnabled: true, mutedSessionIds: [] } });
    } finally {
      await h.dispose();
    }
  });
});

describe('routes: POST /test writes the menu-bar ledger (plan B)', () => {
  it('menubarEnabled=true: a test notice lands in unreadLedger with the localized test title', async () => {
    // On darwin with a mock child the controller writes menubar-view.json, so the localized
    // test title can be asserted on the real view file; off darwin the ledger count is
    // asserted through /health (no helper is spawned there).
    const h = await startRoutes({ menubar: { throttleMs: 0 } });
    try {
      const before = (await call(h.base, 'GET', ROUTES.health)).body;
      assert.equal(before.menubar.unreadCount, 0);
      assert.equal(before.menubar.enabled, true);
      const res = await call(h.base, 'POST', ROUTES.test, { body: { kind: 'approval' } });
      assert.equal(res.status, 200);
      const after = (await call(h.base, 'GET', ROUTES.health)).body;
      assert.equal(after.menubar.unreadCount, 1, 'the test notice is recorded as one unread session');
      if (process.platform === 'darwin') {
        const { join: joinPath } = await import('node:path');
        const viewPath = joinPath(h.dshHome, 'dsh-notify', 'menubar-view.json');
        const view = await waitForJsonFile(viewPath, (parsed) => Array.isArray(parsed.items) && parsed.items.some((item) => item.sessionId === 'dsh-notify-test'), 'the test notice reaches the written view');
        const row = view.items.find((item) => item.sessionId === 'dsh-notify-test');
        assert.ok(row !== undefined, 'the view lists the test session');
        assert.equal(row.title, '测试通知', 'the localized test title comes from the locale');
        assert.equal(row.kind, 'approval');
      }
    } finally {
      await h.dispose();
    }
  });

  it('menubarEnabled=false: a test notice is not written to the ledger', async () => {
    const h = await startRoutes();
    try {
      await call(h.base, 'POST', ROUTES.settings, { body: { menubarEnabled: false } });
      await call(h.base, 'POST', ROUTES.test, { body: { kind: 'failed' } });
      const health = (await call(h.base, 'GET', ROUTES.health)).body;
      assert.equal(health.menubar.unreadCount, 0, 'the menu bar is off so the ledger stays empty');
      // The desktop popup queue still publishes the test notice.
      const poll = await call(h.base, 'GET', `${ROUTES.events}?after=${String(health.seq - 1)}&timeout=0`);
      assert.equal(poll.body.events.some((event) => event.source === 'test'), true);
    } finally {
      await h.dispose();
    }
  });

  it('withdrawAfterMs cleans the test entry from the ledger when the banner timeout fires', async () => {
    const h = await startRoutes();
    try {
      const fired = await call(h.base, 'POST', ROUTES.test, { body: { kind: 'approval', withdrawAfterMs: 80 } });
      assert.equal(fired.status, 200);
      assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.unreadCount, 1, 'entered the ledger immediately');
      const after = await waitForHealth(h.base, (health) => health.menubar.unreadCount === 0, 'the withdraw timeout clears the test entry');
      assert.equal(after.menubar.unreadCount, 0, 'the withdraw timeout clears the test entry');
    } finally {
      await h.dispose();
    }
  });

  it('a real notice plus a test notice are separate ledger entries; the timeout only clears the test one', async () => {
    const h = await startRoutes();
    try {
      const sessionEvent = h.host.listeners.get('session/event')?.[0];
      sessionEvent?.({ id: 'sess-real', header: { id: 'sess-real' } }, { type: 'approval/asked', seq: 1, time: 1, data: { id: 'ap-real', toolName: 'bash' } });
      await waitForHealth(h.base, (health) => health.menubar.unreadCount === 1, 'the real approval reaches the ledger');
      await call(h.base, 'POST', ROUTES.test, { body: { kind: 'approval', withdrawAfterMs: 60 } });
      assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.unreadCount, 2);
      const after = await waitForHealth(h.base, (health) => health.menubar.unreadCount === 1, 'the withdraw timeout clears only the test entry');
      assert.equal(after.menubar.unreadCount, 1, 'only the test entry expires; the real session stays unread');
    } finally {
      await h.dispose();
    }
  });
});

describe('routes: POST /test publishes the localized test title as sessionTitle (v0.2.2)', () => {
  it('the show event carries the localized title for zh and en, so diagnostics never read "untitled"', async () => {
    const h = await startRoutes({ menubar: { throttleMs: 0, quitGraceMs: 10 } });
    try {
      const post = (path, body) => call(h.base, 'POST', path, { body });
      const presence = (locale) => post(ROUTES.presence, { windowId: 'w-title', focused: false, activeSessionId: null, locale });

      // zh: the desktop notice carries 「测试通知」 as its session title.
      await presence('zh');
      const beforeZh = (await call(h.base, 'GET', ROUTES.health)).body.seq;
      const zhRes = await post(ROUTES.test, { kind: 'approval' });
      assert.equal(zhRes.status, 200);
      const zhEvents = (await call(h.base, 'GET', `${ROUTES.events}?after=${String(beforeZh)}&timeout=0`)).body.events;
      const zhShow = zhEvents.find((event) => event.kind === 'show' && event.key === 'dsh-notify-test');
      assert.ok(zhShow, 'the test notice is published to the queue');
      assert.equal(zhShow.sessionTitle, '测试通知', 'the published notice carries the localized test title');
      assert.equal(zhShow.source, 'test');
      assert.equal(zhShow.sessionId, 'dsh-notify-test');

      // en: after the locale hot-switch the same notice carries "Test Notification".
      await presence('en');
      const beforeEn = (await call(h.base, 'GET', ROUTES.health)).body.seq;
      const enRes = await post(ROUTES.test, { kind: 'failed' });
      assert.equal(enRes.status, 200);
      const enEvents = (await call(h.base, 'GET', `${ROUTES.events}?after=${String(beforeEn)}&timeout=0`)).body.events;
      const enShow = enEvents.find((event) => event.kind === 'show' && event.key === 'dsh-notify-test');
      assert.ok(enShow, 'the second test notice is published');
      assert.equal(enShow.sessionTitle, 'Test Notification', 'the English locale publishes the English test title');
      assert.notEqual(enShow.sessionTitle, zhShow.sessionTitle);

      // An unknown locale keeps the previous copy (no untitled fallback either way).
      await presence('fr');
      const beforeFr = (await call(h.base, 'GET', ROUTES.health)).body.seq;
      await post(ROUTES.test, { kind: 'approval' });
      const frEvents = (await call(h.base, 'GET', `${ROUTES.events}?after=${String(beforeFr)}&timeout=0`)).body.events;
      const frShow = frEvents.find((event) => event.kind === 'show' && event.key === 'dsh-notify-test');
      assert.equal(frShow.sessionTitle, 'Test Notification', 'an unsupported locale leaves the last valid title in place');
      assert.equal(typeof frShow.sessionTitle === 'string' && frShow.sessionTitle.length > 0, true);
    } finally {
      await h.dispose();
    }
  });
});
