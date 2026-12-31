/**
 * Route-level tests: guard decisions (403 / 405 / envelopes), Long-Poll suspend
 * and wake-up, cursor replay, cold-start baseline on boot change, settings
 * persistence + broadcast, /test, /presence, /focus assist contract, malformed input.
 *
 * The plugin is started on an ephemeral loopback port over a fake host context
 * (no real host process, no `~/.dsh`).
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { ROUTES } from '../../lib/shared/constants.js';
import { call, fakeHost, startRoutes } from '../helpers/harness.js';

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
    assert.deepEqual(res.body.supportedHosts, ['0.4.0-rc.1']);
    assert.deepEqual(Object.keys(res.body).sort(), ['bootId', 'desktop', 'faults', 'hostVersion', 'menubar', 'ok', 'pendingCount', 'platform', 'seq', 'supportedHosts', 'version'].sort());
    // The shape is fixed; on darwin with the default settings the helper really starts
    // (osascript running the shipped JXA asset), on other platforms nothing is spawned.
    assert.equal(res.body.menubar.supported, process.platform === 'darwin');
    assert.equal(res.body.menubar.enabled, true);
    assert.equal(typeof res.body.menubar.active, 'boolean');
    if (process.platform === 'darwin') assert.equal(res.body.menubar.active, true, 'menubarEnabled defaults to true on darwin');
    else assert.equal(res.body.menubar.active, false, 'no helper is spawned off darwin');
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
      assert.deepEqual(res.body.supportedHosts, ['0.4.0-rc.1']);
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
      assert.deepEqual(res.body.supportedHosts, ['0.4.0-rc.1']);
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
      apply(fake.ctx, { dshHome: home }, { bodyTimeoutMs: 40 });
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
      for (const cleanup of [...fake.cleanups].reverse()) cleanup();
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
    assert.equal(res.body.soundMode, 'system');
    assert.deepEqual(res.body.mutedSessionIds, []);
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
    const next = { ...current, soundMode: 'off', idleAwayMinutes: 0, mutedSessionIds: ['s-x'] };
    const res = await api('POST', ROUTES.settings, next);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, next);
    await api('POST', ROUTES.settings, { soundMode: 'system', idleAwayMinutes: 3, mutedSessionIds: [] });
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
    await new Promise((resolve) => setTimeout(resolve, 150));
    const fired = await api('POST', ROUTES.test, { kind: 'completed' });
    assert.equal(fired.status, 200);
    const res = await pending;
    assert.equal(res.status, 200);
    assert.equal(res.body.seq, fired.body.seq);
    assert.equal(res.body.events.length, 1);
    assert.equal(res.body.events[0].seq, fired.body.seq);
    assert.equal(res.body.events[0].notice, 'completed');
    assert.equal(res.body.events[0].key, 'dsh-notify-test');
    assert.ok(res.ms < 300, `long-poll wake-up should be far below 300 ms (took ${String(res.ms)} ms)`);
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
    await new Promise((resolve) => setTimeout(resolve, 120));
    const fired = await api('POST', ROUTES.test, { kind: 'approval' });
    const res = await pending;
    assert.equal(res.body.events[0].source, 'test');
    assert.equal(res.body.events[0].seq, fired.body.seq);
    assert.ok(res.ms < 300);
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
      await new Promise((resolve) => setTimeout(resolve, 60));
      sessionEvent?.({ id: 'sess-enrich', header: { id: 'sess-enrich' } }, { type: 'turn/end', seq: 1, time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } });
      const firstWake = await hanging;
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
      assert.ok(firstWake.ms < 300, `the wake should arrive well within 300 ms of the turn ending (waited ${String(firstWake.ms)} ms in total)`);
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
      apply(fake.ctx, { dshHome: home });
      assert.equal(fake.registered.length, 6);
      const listenersBefore = fake.listeners.get('session/event')?.length ?? 0;
      apply(fake.ctx, { dshHome: home });
      assert.equal(fake.registered.length, 6, 'second apply on the same context registers nothing');
      assert.equal(fake.listeners.get('session/event')?.length, listenersBefore, 'no duplicate listeners');
      for (const cleanup of [...fake.cleanups].reverse()) cleanup();
      assert.equal(fake.registered.length, 0, 'cleanup removes every route');
      assert.equal(fake.listeners.get('session/event')?.length, 0, 'cleanup removes every listener');
      apply(fake.ctx, { dshHome: home });
      assert.equal(fake.registered.length, 6, 're-apply after dispose mounts again');
      for (const cleanup of [...fake.cleanups].reverse()) cleanup();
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
      await new Promise((resolve) => setTimeout(resolve, 20));
      const after = (await call(h.base, 'GET', ROUTES.health)).body;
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
      await new Promise((resolve) => setTimeout(resolve, 30));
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
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.unreadCount, 1);
      const res = await call(h.base, 'POST', ROUTES.presence, { body: { windowId: 'w2', focused: true, activeSessionId: 'sess-p' } });
      assert.equal(res.body.withdrawn, true);
      assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.unreadCount, 0);
    } finally {
      await h.dispose();
    }
  });

  it('POST /settings clears muted sessions and wipes the ledger when the master switch is turned off', async () => {
    const h = await isolated();
    try {
      const sessionEvent = h.host.listeners.get('session/event')?.[0];
      sessionEvent?.({ id: 'sess-m', header: { id: 'sess-m' } }, { type: 'approval/asked', seq: 1, time: 1, data: { id: 'ap2', toolName: 'bash' } });
      sessionEvent?.({ id: 'sess-n', header: { id: 'sess-n' } }, { type: 'approval/asked', seq: 1, time: 1, data: { id: 'ap3', toolName: 'bash' } });
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.unreadCount, 2);
      const muted = await call(h.base, 'POST', ROUTES.settings, { body: { mutedSessionIds: ['sess-m'] } });
      assert.equal(muted.status, 200);
      assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.unreadCount, 1);
      const off = await call(h.base, 'POST', ROUTES.settings, { body: { enabled: false } });
      assert.equal(off.status, 200);
      assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.unreadCount, 0);
      await call(h.base, 'POST', ROUTES.settings, { body: { enabled: true } });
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
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.unreadCount, 0);
      // An unfocused window with the same active session does not count as viewing.
      await call(h.base, 'POST', ROUTES.presence, { body: { windowId: 'w3', focused: false, activeSessionId: 'sess-v' } });
      sessionEvent?.({ id: 'sess-v', header: { id: 'sess-v' } }, { type: 'approval/asked', seq: 3, time: 3, data: { id: 'ap5', toolName: 'bash' } });
      await new Promise((resolve) => setTimeout(resolve, 30));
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
    const h = await startRoutes({ menubar: { spawnImpl, throttleMs: 0 } });
    try {
      if (process.platform === 'darwin') {
        assert.equal(spawnCalls.length, 1, 'menubarEnabled defaults to true on darwin: the helper starts once');
        assert.equal(spawnCalls[0].command, '/usr/bin/osascript');
        const off = await call(h.base, 'POST', ROUTES.settings, { body: { menubarEnabled: false } });
        assert.equal(off.status, 200);
        assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.enabled, false);
        await new Promise((resolve) => setTimeout(resolve, 30));
        assert.equal(children[0].killed, true, 'turning the switch off kills the helper with SIGTERM');
        const on = await call(h.base, 'POST', ROUTES.settings, { body: { menubarEnabled: true } });
        assert.equal(on.status, 200);
        assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.enabled, true);
        assert.equal(spawnCalls.length, 2, 'turning the switch on starts a fresh helper');
      } else {
        assert.equal(spawnCalls.length, 0, 'off darwin no helper is ever spawned');
        assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.active, false);
      }
    } finally {
      await h.dispose();
    }
  });

  it('privacyMode flips the view written for the menu bar (titles blanked)', async () => {
    const { readFile, mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const home = await mkdtemp(join(tmpdir(), 'dsh-notify-privacy-view-'));
    const spawnImpl = () => ({ killed: false, kill() {}, unref() {}, on() { return this; }, once() { return this; } });
    const h = await startRoutes({ dshHome: home, menubar: { spawnImpl, throttleMs: 0 } });
    try {
      if (process.platform !== 'darwin') return;
      const sessionEvent = h.host.listeners.get('session/event')?.[0];
      sessionEvent?.({ id: 'sess-priv', header: { id: 'sess-priv' } }, { type: 'approval/asked', seq: 1, time: 1, data: { id: 'apv', toolName: 'bash' } });
      await new Promise((resolve) => setTimeout(resolve, 30));
      const before = JSON.parse(await readFile(join(home, 'dsh-notify', 'menubar-view.json'), 'utf8'));
      assert.equal(before.count, 1);
      await call(h.base, 'POST', ROUTES.settings, { body: { privacyMode: true } });
      await new Promise((resolve) => setTimeout(resolve, 40));
      const after = JSON.parse(await readFile(join(home, 'dsh-notify', 'menubar-view.json'), 'utf8'));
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
      await new Promise((resolve) => setTimeout(resolve, 30));
      disposed?.({ agent: { id: 'sess-x', session: { header: { id: 'sess-x' } } } });
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.unreadCount, 0, 'no attached completed/failed: the settled pending entry is removed');
      // A completed notice attached while an approval is pending survives the settle.
      sessionEvent?.({ id: 'sess-y', header: { id: 'sess-y' } }, { type: 'approval/asked', seq: 1, time: 1, data: { id: 'ap7', toolName: 'bash' } });
      await new Promise((resolve) => setTimeout(resolve, 30));
      sessionEvent?.({ id: 'sess-y', header: { id: 'sess-y' } }, { type: 'turn/end', seq: 2, time: 1, data: { turn: 1, reason: { kind: 'completed' } } });
      await new Promise((resolve) => setTimeout(resolve, 30));
      disposed?.({ agent: { id: 'sess-y', session: { header: { id: 'sess-y' } } } });
      await new Promise((resolve) => setTimeout(resolve, 30));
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
    return startRoutes({ menubar: { spawnImpl: () => ({ kill() {}, unref() {}, on() { return this; }, once() { return this; } }), throttleMs: 0 } });
  }

  it('POST /presence focused + keepOnReturn=true keeps a pending blocking entry unread, but clears a finished outcome', async () => {
    const h = await isolated();
    try {
      const sessionEvent = h.host.listeners.get('session/event')?.[0];
      // Pending approval: the banner is still waiting; choosing to keep it keeps the session unread.
      sessionEvent?.({ id: 'sess-k', header: { id: 'sess-k' } }, { type: 'approval/asked', seq: 1, time: 1, data: { id: 'apk', toolName: 'bash' } });
      await new Promise((resolve) => setTimeout(resolve, 30));
      await call(h.base, 'POST', ROUTES.settings, { body: { keepOnReturn: true } });
      await call(h.base, 'POST', ROUTES.presence, { body: { windowId: 'wk', focused: true, activeSessionId: 'sess-k' } });
      assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.unreadCount, 1, 'keepOnReturn keeps the pending entry unread');
      // A completed outcome is marked read as soon as the focused window reports the session.
      sessionEvent?.({ id: 'sess-k2', header: { id: 'sess-k2' } }, { type: 'turn/end', seq: 2, time: 1, data: { turn: 1, reason: { kind: 'completed' } } });
      await new Promise((resolve) => setTimeout(resolve, 30));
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
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.unreadCount, 0, 'a muted session never reaches the ledger');
    } finally {
      await h.dispose();
    }
  });

  it('an unfocused window reporting a session never clears it from the unread ledger', async () => {
    const h = await isolated();
    try {
      const sessionEvent = h.host.listeners.get('session/event')?.[0];
      sessionEvent?.({ id: 'sess-u2', header: { id: 'sess-u2' } }, { type: 'turn/end', seq: 1, time: 1, data: { turn: 1, reason: { kind: 'completed' } } });
      await new Promise((resolve) => setTimeout(resolve, 30));
      await call(h.base, 'POST', ROUTES.presence, { body: { windowId: 'wu', focused: false, activeSessionId: 'sess-u2' } });
      assert.equal((await call(h.base, 'GET', ROUTES.health)).body.menubar.unreadCount, 1);
    } finally {
      await h.dispose();
    }
  });
});
