#!/usr/bin/env node
/**
 * Phase 1 real-host verification: boots a real `dsh web --no-open --port 0` from the
 * installed DeepSeek Harness app.asar against an ISOLATED temporary DSH_HOME
 * (`mkdtemp`), with a profile that bundles `@ztqing4agents/dsh-notify` (symlinked to
 * this repository root), and asserts the Host contract end to end:
 *
 *   P1  GET  /api/dsh-notify/health  → 200, fields complete (ok, version, platform,
 *       desktop, bootId, seq, pendingCount, faults, hostVersion, supportedHosts);
 *   P2  POST /api/dsh-notify/settings { privacyMode: true } → 200; RESTART the host
 *       (same isolated DSH_HOME); GET /settings → privacyMode === true persisted;
 *   P3  a hanging GET /api/dsh-notify/events?after=<seq>&timeout=25 woken by
 *       POST /api/dsh-notify/test returns in < 300 ms with the test event and a
 *       monotonically increasing seq;
 *   P4  proxy header X-Forwarded-For → 403; wrong method → 405; foreign Origin write
 *       → 403; Origin: dsh-app://app write → 200; /focus → 200 idempotent (macOS:
 *       method dsh-url; other non-Windows: renderer-only); /test for
 *       each kind produces an event; /events short timeout → empty array;
 *       /events?boot=<old>&after=<old> → cold-start baseline (empty events).
 *
 * Authentication model (verified on the isolated host): the host mints a signed
 * cookie from the launch-token URL printed on stdout (`GET /?token=…` → 303 with
 * `set-cookie`). The plugin registers its routes as `auth: 'anonymous'` behind its
 * own loopback + Origin fence, so requests with or without the cookie both work;
 * this script obtains the cookie anyway to exercise the browser-like path.
 *
 * Isolation: NEVER touches `~/.dsh`. `DSH_HOME` is a fresh temp dir; the host is
 * spawned detached (own process group) and the whole group is killed on teardown;
 * the temp dir is removed on success and on failure unless `--keep` is given.
 *
 * Exit codes: 0 PASS, 1 FAIL / usage error, 2 environment missing (no app binary/asar).
 *
 * Usage: node scripts/verify-phase1.mjs [--keep] [--verbose]
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { HOST_ASAR } from './asar-read.mjs';
import { developmentHost } from './hosts.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const APP_BIN = process.env.DSH_APP_BIN ?? '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness';
const DSH_BIN = `${HOST_ASAR}/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js`;
const BASE_BUNDLES = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'];
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const PKG_NAME = pkg.name;
const ROUTE = '/api/dsh-notify';

const argv = process.argv.slice(2);
const KEEP = argv.includes('--keep');
const VERBOSE = argv.includes('--verbose');
const unknown = argv.filter((arg) => arg !== '--keep' && arg !== '--verbose');
if (unknown.length > 0) {
  console.error(`verify-phase1: unknown argument(s): ${unknown.join(' ')}`);
  process.exit(1);
}
// DSH_BIN lives inside app.asar, which plain Node cannot stat: only APP_BIN is checked here.
// Electron in Node mode (ELECTRON_RUN_AS_NODE=1) reads the asar-internal path at spawn time.
if (!existsSync(APP_BIN)) {
  console.error(`verify-phase1: SKIP — host not found (APP_BIN=${APP_BIN}, DSH_BIN=${DSH_BIN})`);
  process.exit(2);
}

/* ------------------------------------------------------------------ reporting */

const results = [];
/**
 * Record one assertion.
 * @param {string} id - assertion id (P1, P2, P3, P4.x).
 * @param {boolean} ok - whether it passed.
 * @param {string} label - human-readable statement.
 * @param {string} [detail] - observed value.
 * @returns {boolean} ok.
 */
function check(id, ok, label, detail = '') {
  results.push({ id, ok, label, detail });
  const line = `${ok ? 'PASS' : 'FAIL'} ${id} ${label}${detail === '' ? '' : ` — ${detail}`}`;
  if (ok) console.log(`verify-phase1: ${line}`);
  else console.error(`verify-phase1: ${line}`);
  return ok;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Whether a list of stream events carries strictly increasing seq numbers.
 * @param {{seq: number}[]} events - events to inspect.
 * @returns {boolean} true when strictly increasing.
 */
function seqMonotonicAfter(events) {
  for (let index = 1; index < events.length; index += 1) {
    if (!(events[index].seq > events[index - 1].seq)) return false;
  }
  return true;
}

/* ------------------------------------------------------------------ teardown state */

/** @type {string|null} */
let home = null;
/** @type {{child: import('node:child_process').ChildProcess, output: () => string, exited: () => boolean, stop: () => Promise<void>}|null} */
let host = null;
let tornDown = false;

/**
 * Kill one detached host: SIGTERM the whole process group, wait up to 4 s, then SIGKILL.
 * @param {{child: import('node:child_process').ChildProcess, exited: () => boolean}} instance - host handle.
 * @returns {Promise<void>} resolves when the child exited or was force-killed.
 */
async function stopHost(instance) {
  if (instance.exited()) return;
  const pid = instance.child.pid;
  if (pid === undefined) return;
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try { instance.child.kill('SIGTERM'); } catch { /* already gone */ }
  }
  for (let i = 0; i < 40 && !instance.exited(); i += 1) await sleep(100);
  if (!instance.exited()) {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* already gone */ }
    for (let i = 0; i < 20 && !instance.exited(); i += 1) await sleep(100);
  }
}

/** Idempotent teardown: kill the host process group and remove the temp DSH_HOME. */
async function teardown() {
  if (tornDown) return;
  tornDown = true;
  if (host !== null) {
    try { await stopHost(host); } catch { /* best effort */ }
    host = null;
  }
  if (home !== null) {
    const current = home;
    home = null;
    if (KEEP) {
      console.log(`verify-phase1: --keep left the isolated DSH_HOME at ${current}`);
    } else {
      try {
        rmSync(current, { recursive: true, force: true });
      } catch (error) {
        console.error(`verify-phase1: failed to remove temp DSH_HOME ${current}: ${error.message}`);
      }
    }
  }
}

for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  process.on(signal, () => {
    teardown().finally(() => process.exit(code));
  });
}

/* ------------------------------------------------------------------ isolation + host */

/**
 * Build one isolated DSH_HOME with a web profile bundling this plugin.
 * @returns {{home: string, profile: string}} created dirs.
 */
function provisionHome() {
  const created = mkdtempSync(join(tmpdir(), 'dsh-notify-phase1-'));
  // Guard: the isolated home must never be the real ~/.dsh.
  const realHome = process.env.HOME ?? '';
  if (realHome !== '' && created === join(realHome, '.dsh')) throw new Error('isolation guard: refusing to use the real DSH home');
  const profile = join(created, 'profiles', 'web');
  const modules = join(profile, 'node_modules');
  const scopeDir = join(modules, ...PKG_NAME.split('/').slice(0, -1));
  mkdirSync(scopeDir, { recursive: true });
  symlinkSync(ROOT, join(modules, PKG_NAME));
  writeFileSync(join(profile, 'package.json'), `${JSON.stringify({
    name: 'dsh-profile-web',
    private: true,
    dependencies: { [PKG_NAME]: `link:${ROOT}` },
    dsh: { profile: { bundles: [...BASE_BUNDLES, PKG_NAME] } },
  }, null, 2)}\n`);
  // An existing settings file must not leak in: the home is fresh by construction.
  return { home: created, profile };
}

/**
 * Start the host with `dsh web --no-open --port 0` in its own process group.
 * @param {string} homeDir - isolated DSH_HOME.
 * @returns {{child: import('node:child_process').ChildProcess, output: () => string, exited: () => boolean}} host handle.
 */
function startHost(homeDir) {
  const child = spawn(APP_BIN, [DSH_BIN, 'web', '--no-open', '--port', '0'], {
    env: { ...process.env, DSH_HOME: homeDir, ELECTRON_RUN_AS_NODE: '1', DSH_NOTIFY_NO_MENUBAR: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  return { child, output: () => output, exited: () => child.exitCode !== null || child.signalCode !== null };
}

/**
 * Wait until the host prints its token URL.
 * @param {{output: () => string, exited: () => boolean, child: import('node:child_process').ChildProcess}} instance - host handle.
 * @param {number} [timeoutMs] - budget.
 * @returns {Promise<{base: string, port: number, token: string}>} connection facts.
 */
async function waitForUrl(instance, timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const match = /http:\/\/127\.0\.0\.1:(\d+)\/\?token=([A-Za-z0-9_-]+)/.exec(instance.output());
    if (match !== null) return { base: `http://127.0.0.1:${match[1]}`, port: Number(match[1]), token: match[2] };
    if (instance.exited()) {
      throw new Error(`host exited before printing its URL (code ${String(instance.child.exitCode)}):\n${instance.output().slice(-3000)}`);
    }
    if (Date.now() > deadline) throw new Error(`host did not print its URL within ${String(timeoutMs)} ms:\n${instance.output().slice(-3000)}`);
    await sleep(250);
  }
}

/**
 * Raw HTTP request that does not follow redirects (needed for the token exchange).
 * @param {number} port - loopback port.
 * @param {string} method - HTTP method.
 * @param {string} path - path + query.
 * @param {{headers?: Record<string, string>, body?: unknown, timeoutMs?: number}} [options] - request options.
 * @returns {Promise<{status: number, headers: import('node:http').IncomingHttpHeaders, text: string, body: any, ms: number}>} response.
 */
function raw(port, method, path, options = {}) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
    const headers = { ...(options.headers ?? {}) };
    if (payload !== undefined && headers['content-type'] === undefined) headers['content-type'] = 'application/json';
    if (payload !== undefined) headers['content-length'] = String(Buffer.byteLength(payload));
    import('node:http').then(({ request }) => {
      const req = request({ host: '127.0.0.1', port, method, path, headers, timeout: options.timeoutMs ?? 30000 }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { text += chunk; });
        res.on('end', () => {
          let body = null;
          try { body = text === '' ? null : JSON.parse(text); } catch { body = null; }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, text, body, ms: Date.now() - started });
        });
      });
      req.on('timeout', () => req.destroy(new Error(`request timed out after ${String(options.timeoutMs ?? 30000)} ms`)));
      req.on('error', reject);
      if (payload !== undefined) req.write(payload);
      req.end();
    }, reject);
  });
}

/* ------------------------------------------------------------------ main */

let exitCode = 1;

try {
  const provisioned = provisionHome();
  home = provisioned.home;
  console.log(`verify-phase1: isolated DSH_HOME=${home} (host baseline ${developmentHost}, plugin ${PKG_NAME}@${pkg.version})`);

  host = startHost(home);
  let { port, token } = await waitForUrl(host);
  console.log(`verify-phase1: host up on 127.0.0.1:${String(port)}`);

  // Browser-like session: exchange the launch token for the signed cookie.
  const exchange = await raw(port, 'GET', `/?token=${token}`);
  const setCookie = exchange.headers['set-cookie'];
  const cookie = String(Array.isArray(setCookie) ? setCookie[0] : (setCookie ?? '')).split(';')[0];
  const cookieOk = exchange.status === 303 && cookie.includes('=');
  check('A0', cookieOk, 'launch token exchanged for a signed host cookie', `status=${String(exchange.status)} cookie=${cookieOk ? '<redacted>' : 'none'}`);

  const origin = `http://127.0.0.1:${String(port)}`;
  /** Browser-like headers: loopback Origin plus the host cookie. */
  const browser = { origin, cookie };
  /** @param {string} method @param {string} path @param {unknown} [body] @param {Record<string,string>} [headers] */
  const call = (method, path, body, headers = {}) => raw(port, method, `${ROUTE}${path}`, { body, headers: { ...headers } });

  /* ---------------- P1 health */
  const health = await call('GET', '/health');
  const body = health.body ?? {};
  const fields = ['ok', 'version', 'platform', 'desktop', 'bootId', 'seq', 'pendingCount', 'faults', 'hostVersion', 'supportedHosts'];
  const missing = fields.filter((field) => !(field in body));
  const hostVersionOk = body.hostVersion === null || typeof body.hostVersion === 'string';
  const supportedHostsOk = Array.isArray(body.supportedHosts) && body.supportedHosts.includes(developmentHost);
  const healthOk = health.status === 200
    && body.ok === true
    && body.version === pkg.version
    && body.platform === process.platform
    && body.desktop === false
    && typeof body.bootId === 'string' && body.bootId.length >= 16
    && typeof body.seq === 'number'
    && typeof body.pendingCount === 'number'
    && Array.isArray(body.faults) && body.faults.length === 0
    && hostVersionOk
    && supportedHostsOk
    && missing.length === 0
    && health.headers['cache-control'] === 'no-store';
  check('P1.1', healthOk, 'GET /health → 200 with complete fields', `status=${String(health.status)} missing=[${missing.join(',')}] version=${String(body.version)} platform=${String(body.platform)} desktop=${String(body.desktop)} hostVersion=${JSON.stringify(body.hostVersion)} supportedHosts=${JSON.stringify(body.supportedHosts)} seq=${String(body.seq)} pending=${String(body.pendingCount)} faults=${JSON.stringify(body.faults)}`);
  const bootId = body.bootId;
  const seq0 = typeof body.seq === 'number' ? body.seq : 0;

  /* ---------------- P4 guard checks first (no state change) */
  const proxied = await call('GET', '/health', undefined, { 'x-forwarded-for': '127.0.0.1', ...browser });
  check('P4.1', proxied.status === 403 && proxied.body?.error?.code === 'E_FORBIDDEN', 'X-Forwarded-For → 403', `status=${String(proxied.status)} code=${String(proxied.body?.error?.code)}`);
  const proxiedCf = await call('GET', '/health', undefined, { 'cf-connecting-ip': '127.0.0.1', ...browser });
  check('P4.1b', proxiedCf.status === 403, 'CF-Connecting-IP → 403', `status=${String(proxiedCf.status)}`);
  const wrongMethod = await call('DELETE', '/health', undefined, browser);
  check('P4.2', wrongMethod.status === 405 && wrongMethod.headers.allow === 'GET' && wrongMethod.body?.error?.code === 'E_METHOD_NOT_ALLOWED', 'DELETE /health → 405 with Allow + envelope', `status=${String(wrongMethod.status)} allow=${String(wrongMethod.headers.allow)}`);
  const wrongMethod2 = await call('GET', '/test', undefined, browser);
  check('P4.2b', wrongMethod2.status === 405, 'GET /test → 405', `status=${String(wrongMethod2.status)}`);
  const badOrigin = await call('POST', '/test', { kind: 'failed' }, { origin: 'https://evil.example', cookie });
  check('P4.3', badOrigin.status === 403 && badOrigin.body?.error?.code === 'E_FORBIDDEN', 'foreign Origin write → 403', `status=${String(badOrigin.status)} code=${String(badOrigin.body?.error?.code)}`);
  const seqAfterRejected = (await call('GET', '/health')).body?.seq;
  check('P4.3b', seqAfterRejected === seq0, 'rejected write left no side effect (seq unchanged)', `seq=${String(seqAfterRejected)}`);
  const dshAppOrigin = await call('POST', '/test', { kind: 'failed' }, { origin: 'dsh-app://app' });
  check('P4.4', dshAppOrigin.status === 200 && dshAppOrigin.body?.ok === true && dshAppOrigin.body?.notice === 'failed', 'Origin dsh-app://app write → 200 (admitted by the plugin authorize hook + Origin guard)', `status=${String(dshAppOrigin.status)} notice=${String(dshAppOrigin.body?.notice)} seq=${String(dshAppOrigin.body?.seq)}`);
  const loopbackLocalhost = await call('POST', '/test', { kind: 'failed' }, { origin: `http://localhost:${String(port)}` });
  check('P4.4b', loopbackLocalhost.status === 200, 'Origin http://localhost:<port> write → 200', `status=${String(loopbackLocalhost.status)}`);
  const focus = await call('POST', '/focus', {}, browser);
  const focusAgain = await call('POST', '/focus', {}, browser);
  // lib/focus.js platform contract: darwin raises through `open dsh://open` (method
  // 'dsh-url', raised:true with no reason field unless the spawn failed), linux/freebsd
  // stay renderer-only, and win32 without the Desktop shell answers not-desktop.
  const focusExpectOk = process.platform === 'win32'
    ? focus.body?.raised === false && focus.body?.method === 'none' && focus.body?.reason === 'not-desktop'
    : process.platform === 'darwin'
      ? focus.body?.method === 'dsh-url' && (focus.body?.raised === true ? focus.body?.reason === undefined : focus.body?.raised === false && focus.body?.reason === 'spawn-failed')
      : focus.body?.raised === false && focus.body?.method === 'renderer' && focus.body?.reason === 'renderer-only';
  const focusOk = focus.status === 200
    && focus.body?.ok === true
    && focus.body?.platform === process.platform
    && focus.body?.desktop === false
    && focusExpectOk
    && JSON.stringify(focusAgain.body) === JSON.stringify(focus.body);
  check('P4.5', focusOk, 'POST /focus → 200 idempotent on this platform (macOS: method:dsh-url, raised:true and no reason; Linux: raised:false method:renderer reason:renderer-only; Windows: method:none reason:not-desktop)', `status=${String(focus.status)} body=${JSON.stringify(focus.body)} again=${JSON.stringify(focusAgain.body)}`);

  /* ---------------- P4.6 /test each kind + P3 concurrent long-poll wake-up */
  const before = (await call('GET', '/health')).body;
  const hangStart = Date.now();
  const hanging = call('GET', `/events?after=${String(before.seq)}&boot=${encodeURIComponent(bootId)}&timeout=25`, undefined, browser);
  await sleep(250);
  const firedAt = Date.now();
  const fired = await call('POST', '/test', { kind: 'approval' }, browser);
  const firedDone = Date.now();
  const woken = await hanging;
  // Wake latency = when the hanging response arrived minus when POST /test was issued
  // (it includes the POST round trip; the deliberate 250 ms sleep is excluded).
  const wakeLatency = (hangStart + woken.ms) - firedAt;
  const didHang = woken.ms >= 250;
  const wokenEvent = woken.body?.events?.[0];
  const wakeOk = fired.status === 200 && fired.body?.ok === true && fired.body?.notice === 'approval'
    && woken.status === 200 && Array.isArray(woken.body?.events) && woken.body.events.length === 1
    && wokenEvent?.kind === 'show' && wokenEvent?.notice === 'approval' && wokenEvent?.key === 'dsh-notify-test'
    && wokenEvent?.tag === 'dsh-notify:dsh-notify-test'
    && woken.body?.seq === fired.body?.seq && fired.body?.seq > before.seq
    && woken.body?.bootId === bootId
    && didHang && wakeLatency < 300 && wakeLatency >= -50;
  check('P3.1', wakeOk, 'hanging /events?after=<seq>&timeout=25 woken by POST /test within 300 ms', `hang=${String(woken.ms)} ms, POST /test took ${String(firedDone - firedAt)} ms, wake latency after POST issued=${String(wakeLatency)} ms, status=${String(woken.status)}, seq ${String(before.seq)} → ${String(woken.body?.seq)}, event.seq=${String(wokenEvent?.seq)}, notice=${String(wokenEvent?.notice)}, tag=${String(wokenEvent?.tag)}`);
  check('P3.2', fired.body?.seq === before.seq + 1 && wokenEvent?.seq === fired.body?.seq && seqMonotonicAfter(woken.body?.events ?? []), 'seq is monotonic across the wake-up', `before=${String(before.seq)} event=${String(wokenEvent?.seq)} after=${String(woken.body?.seq)}`);

  const seqs = [];
  for (const kind of ['completed', 'failed', 'approval', 'failed']) {
    const r = await call('POST', '/test', { kind }, browser);
    seqs.push({ kind, status: r.status, seq: r.body?.seq, notice: r.body?.notice, ok: r.body?.ok });
  }
  const seqMonotonic = seqs.every((item, index) => item.status === 200 && item.ok === true && item.notice === item.kind && (index === 0 || item.seq > seqs[index - 1].seq));
  check('P4.6', seqMonotonic, 'POST /test accepts approval / completed / failed and each produces an event with an increasing seq', seqs.map((item) => `${item.kind}→${String(item.seq)}`).join(' '));

  /* ---------------- P4.7 buffered increment replay via after */
  const cursor = (await call('GET', '/health')).body;
  const replay = await call('GET', `/events?after=${String(cursor.seq - 2)}&boot=${encodeURIComponent(bootId)}&timeout=25`, undefined, browser);
  check('P4.7', replay.status === 200 && replay.body.events.length === 2 && replay.body.events[0].seq === cursor.seq - 1 && replay.body.events[1].seq === cursor.seq && replay.ms < 500, 'after < currentSeq returns the buffered increment immediately', `events=[${replay.body?.events?.map((/** @type {any} */ e) => e.seq).join(',')}] in ${String(replay.ms)} ms`);

  /* ---------------- P4.8 short timeout → empty array */
  const timeoutRes = await call('GET', `/events?after=${String(cursor.seq)}&boot=${encodeURIComponent(bootId)}&timeout=1`, undefined, browser);
  check('P4.8', timeoutRes.status === 200 && Array.isArray(timeoutRes.body.events) && timeoutRes.body.events.length === 0 && timeoutRes.body.seq === cursor.seq && timeoutRes.ms >= 900, 'short timeout with no new events → 200 with events: []', `status=${String(timeoutRes.status)} events=[] waited=${String(timeoutRes.ms)} ms`);

  /* ---------------- P4.9 cold-start baseline on boot change */
  const cold = await call('GET', `/events?boot=previous-boot-id&after=0&timeout=25`, undefined, browser);
  check('P4.9', cold.status === 200 && cold.body.bootId === bootId && cold.body.seq === cursor.seq && Array.isArray(cold.body.events) && cold.body.events.length === 0 && cold.ms < 500, 'boot mismatch → cold-start baseline (empty events, current seq/bootId)', `status=${String(cold.status)} seq=${String(cold.body?.seq)} events=${String(cold.body?.events?.length)} in ${String(cold.ms)} ms`);

  /* ---------------- P4.10 settings GET + invalid POST */
  const settingsGet = await call('GET', '/settings', undefined, browser);
  check('P4.10', settingsGet.status === 200 && settingsGet.body?.schemaVersion === 1 && settingsGet.body?.privacyMode === false && settingsGet.body?.enabled === true, 'GET /settings → full schema-1 defaults', `status=${String(settingsGet.status)} privacyMode=${String(settingsGet.body?.privacyMode)} idleAwayMinutes=${String(settingsGet.body?.idleAwayMinutes)}`);
  const invalid = await call('POST', '/settings', { idleAwayMinutes: 999 }, browser);
  check('P4.11', invalid.status === 422 && invalid.body?.error?.code === 'E_INVALID_SETTINGS', 'invalid settings POST → 422 E_INVALID_SETTINGS', `status=${String(invalid.status)} message=${String(invalid.body?.error?.message ?? '')}`);

  /* ---------------- P2 settings persist across a host restart */
  const before2 = (await call('GET', '/health')).body;
  const hang2 = call('GET', `/events?after=${String(before2.seq)}&boot=${encodeURIComponent(bootId)}&timeout=25`, undefined, browser).catch(() => null);
  await sleep(150);
  const update = await call('POST', '/settings', { privacyMode: true }, browser);
  const updatedOk = update.status === 200 && update.body?.privacyMode === true && update.body?.events?.approval === true;
  check('P2.1', updatedOk, 'POST /settings { privacyMode: true } → 200 with updated settings', `status=${String(update.status)} privacyMode=${String(update.body?.privacyMode)}`);
  const broadcast = await hang2;
  const settingsEvent = broadcast?.body?.events?.find((/** @type {any} */ event) => event.kind === 'settings');
  check('P2.2', settingsEvent !== undefined && settingsEvent?.settings?.privacyMode === true, 'the settings change is broadcast as a settings stream event (waking the hanging poll)', `event.seq=${String(settingsEvent?.seq)} broadcast=${String(broadcast?.ms)} ms`);
  const onDisk = JSON.parse(readFileSync(join(home, 'dsh-notify', 'settings.json'), 'utf8'));
  check('P2.3', onDisk.privacyMode === true && onDisk.schemaVersion === 1, 'settings.json written under the isolated $DSH_HOME/dsh-notify', `path=${join('$DSH_HOME', 'dsh-notify', 'settings.json')} privacyMode=${String(onDisk.privacyMode)}`);

  // Restart the host on the same isolated DSH_HOME.
  await stopHost(host);
  const oldBootId = bootId;
  host = startHost(home);
  const restarted = await waitForUrl(host);
  port = restarted.port;
  token = restarted.token;
  const exchange2 = await raw(port, 'GET', `/?token=${token}`);
  const cookie2 = String(Array.isArray(exchange2.headers['set-cookie']) ? exchange2.headers['set-cookie'][0] : '').split(';')[0];
  const browser2 = { origin: `http://127.0.0.1:${String(port)}`, cookie: cookie2 };
  const health2 = await raw(port, 'GET', `${ROUTE}/health`, { headers: browser2 });
  const settings2 = await raw(port, 'GET', `${ROUTE}/settings`, { headers: browser2 });
  check('P2.4', health2.status === 200 && health2.body?.bootId !== oldBootId, 'host restarted over the same DSH_HOME with a fresh bootId', `bootId ${String(oldBootId).slice(0, 8)}… → ${String(health2.body?.bootId).slice(0, 8)}…`);
  check('P2.5', settings2.status === 200 && settings2.body?.privacyMode === true && settings2.body?.idleAwayMinutes === 3 && settings2.body?.schemaVersion === 1, 'GET /settings after restart → privacyMode === true persisted', `status=${String(settings2.status)} privacyMode=${String(settings2.body?.privacyMode)}`);

  // A second restart must be avoidable: the fresh boot's long-poll starts from its own baseline.
  const cold2 = await raw(port, 'GET', `${ROUTE}/events?boot=${encodeURIComponent(oldBootId)}&after=5&timeout=25`, { headers: browser2 });
  check('P2.6', cold2.status === 200 && cold2.body?.bootId !== oldBootId && cold2.body?.events?.length === 0, 'a client with the pre-restart bootId gets the new baseline, never the old history', `seq=${String(cold2.body?.seq)} bootChanged=${String(cold2.body?.bootId !== oldBootId)}`);

  const failedCount = results.filter((item) => !item.ok).length;
  exitCode = failedCount === 0 ? 0 : 1;
  console.log(`verify-phase1: RESULT ${failedCount === 0 ? 'PASS' : 'FAIL'} (${String(results.length - failedCount)}/${String(results.length)} checks passed)`);
} catch (error) {
  console.error(`verify-phase1: FAIL — ${error instanceof Error ? error.message : String(error)}`);
  if (VERBOSE && host !== null) console.error(`verify-phase1: host output tail:\n${host.output().slice(-4000)}`);
  exitCode = 1;
} finally {
  await teardown();
}

process.exit(exitCode);
