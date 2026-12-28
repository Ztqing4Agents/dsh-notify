#!/usr/bin/env node
/**
 * Phase 2 real-host verification: boots a real `dsh web --no-open --port 0` from the
 * installed DeepSeek Harness app.asar against an ISOLATED temporary DSH_HOME
 * (`mkdtemp`), with a profile that bundles `@ztqing4agents/dsh-notify` (symlinked to
 * this repository root), opens headless Chrome through the zero-dependency CDP client,
 * injects a Notification / badge / AudioContext spy BEFORE any page script runs, and
 * asserts the Client delivery engine end to end:
 *
 *   N1  native icon red line: POST /test {kind:'approval'} -> the Notification spy
 *       records exactly one instance whose options carry keys [body, renotify, silent,
 *       tag] (no `icon` key, options.icon === undefined) and a localized title.
 *   N2  sound mutex: soundMode system -> silent === false and no AudioContext created;
 *       off -> silent === true and no audio; custom -> silent === true and exactly one
 *       chime started through the AudioContext spy.
 *   N3  auto withdraw: (a) POST /test {kind:'approval', withdrawAfterMs} -> the spy
 *       instance's close() is called; (b) returning to the active session through the
 *       uiSession invalidation path closes the notification synchronously.
 *   N4  click to open the session: the spied instance's onclick -> window.focus() and
 *       ctx.uiWorkspace.openSession(sessionId) are called; zero console errors.
 *   N5  single leader: two tabs on the same origin; one test event -> exactly one
 *       Notification constructed in total (the Leader tab only) and both tabs update
 *       their badge to the same value; closing the leader tab hands leadership to the
 *       follower, which then delivers the next event.
 *   N6  on-demand idle gate: the leader tab in the FOREGROUND with a 1 s idle threshold
 *       (test override): after 1.2 s without input a `completed` notice IS shown; after
 *       one keydown the next `completed` notice is suppressed.
 *
 * Isolation: NEVER touches `~/.dsh`. `DSH_HOME` is a fresh temp dir; the host is
 * spawned detached (own process group) and the whole group is killed on teardown;
 * Chrome runs with a throwaway profile; temp dirs are removed unless `--keep`.
 *
 * Exit codes: 0 PASS, 1 FAIL / usage error, 2 environment missing (no app binary/Chrome).
 *
 * Usage: node scripts/verify-phase2.mjs [--keep] [--verbose]
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { launchBrowser } from './cdp.mjs';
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
  console.error(`verify-phase2: unknown argument(s): ${unknown.join(' ')}`);
  process.exit(1);
}
if (!existsSync(APP_BIN)) {
  console.error(`verify-phase2: SKIP - host not found (APP_BIN=${APP_BIN}, DSH_BIN=${DSH_BIN})`);
  process.exit(2);
}
const CHROME = process.env.CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
if (!existsSync(CHROME)) {
  console.error(`verify-phase2: SKIP - Chrome not found (CHROME_BIN=${CHROME})`);
  process.exit(2);
}

/* ------------------------------------------------------------------ reporting */

const results = [];
/**
 * Record one assertion.
 * @param {string} id - assertion id (N1.1 ...).
 * @param {boolean} ok - whether it passed.
 * @param {string} label - human-readable statement.
 * @param {string} [detail] - observed value.
 * @returns {boolean} ok.
 */
function check(id, ok, label, detail = '') {
  results.push({ id, ok, label, detail });
  const line = `${ok ? 'PASS' : 'FAIL'} ${id} ${label}${detail === '' ? '' : ` - ${detail}`}`;
  if (ok) console.log(`verify-phase2: ${line}`);
  else console.error(`verify-phase2: ${line}`);
  return ok;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const verbose = (...parts) => {
  if (VERBOSE) console.log('verify-phase2:   ', ...parts);
};

/* ------------------------------------------------------------------ teardown state */

let home = null;
let host = null;
let browser = null;
let tornDown = false;

/**
 * Stop the detached host process group.
 * @param {{child: import('node:child_process').ChildProcess, exited: () => boolean}} instance - host handle.
 * @returns {Promise<void>} resolves when stopped.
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

/** Idempotent teardown: browser, host process group, temp DSH_HOME. */
async function teardown() {
  if (tornDown) return;
  tornDown = true;
  if (browser !== null) {
    try { await browser.close(); } catch { /* best effort */ }
    browser = null;
  }
  if (host !== null) {
    try { await stopHost(host); } catch { /* best effort */ }
    host = null;
  }
  if (home !== null) {
    const current = home;
    home = null;
    if (KEEP) {
      console.log(`verify-phase2: --keep left the isolated DSH_HOME at ${current}`);
    } else {
      try {
        rmSync(current, { recursive: true, force: true });
      } catch (error) {
        console.error(`verify-phase2: failed to remove temp DSH_HOME ${current}: ${error.message}`);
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
  const created = mkdtempSync(join(tmpdir(), 'dsh-notify-phase2-'));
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
  return { home: created, profile };
}

/**
 * Start the host with `dsh web --no-open --port 0` in its own process group.
 * @param {string} homeDir - isolated DSH_HOME.
 * @returns {{child: import('node:child_process').ChildProcess, output: () => string, exited: () => boolean}} host handle.
 */
function startHost(homeDir) {
  const child = spawn(APP_BIN, [DSH_BIN, 'web', '--no-open', '--port', '0'], {
    env: { ...process.env, DSH_HOME: homeDir, ELECTRON_RUN_AS_NODE: '1' },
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
 * Raw HTTP request that does not follow redirects.
 * @param {number} port - loopback port.
 * @param {string} method - HTTP method.
 * @param {string} path - path + query.
 * @param {{headers?: Record<string, string>, body?: unknown, timeoutMs?: number}} [options] - request options.
 * @returns {Promise<{status: number, headers: import('node:http').IncomingHttpHeaders, text: string, body: any}>} response.
 */
function raw(port, method, path, options = {}) {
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
          resolve({ status: res.statusCode ?? 0, headers: res.headers, text, body });
        });
      });
      req.on('timeout', () => req.destroy(new Error('request timed out')));
      req.on('error', reject);
      if (payload !== undefined) req.write(payload);
      req.end();
    }, reject);
  });
}

/* ------------------------------------------------------------------ page scripts */

/**
 * Init script installed before any page script on every tab: replaces Notification,
 * navigator.setAppBadge / clearAppBadge and AudioContext with recording spies.
 * The Notification spy keeps the static `permission` / `requestPermission` shape so
 * the engine's dynamic constructor lookup sees a granted, constructible class.
 */
const SPY_INIT = `
(() => {
  const spy = { instances: [], constructed: 0 };
  class SpyNotification {
    constructor(title, options) {
      this.id = spy.constructed++;
      this.title = title;
      this.options = options;
      this.onclick = null;
      this.onclose = null;
      this.onerror = null;
      this.closed = false;
      this.closeCalls = 0;
      spy.instances.push(this);
    }
    close() {
      this.closeCalls += 1;
      if (this.closed) return;
      this.closed = true;
      try { if (typeof this.onclose === 'function') this.onclose({ type: 'close' }); } catch (e) {}
    }
    static get permission() { return 'granted'; }
    static requestPermission() { return Promise.resolve('granted'); }
  }
  Object.defineProperty(window, 'Notification', { value: SpyNotification, configurable: true, writable: true });
  window.__notifySpy = spy;

  const badge = { set: [], clears: 0, last: null };
  Object.defineProperty(navigator, 'setAppBadge', {
    configurable: true,
    writable: true,
    value: (count) => { badge.set.push(count); badge.last = count; return Promise.resolve(); },
  });
  Object.defineProperty(navigator, 'clearAppBadge', {
    configurable: true,
    writable: true,
    value: () => { badge.clears += 1; badge.last = 0; return Promise.resolve(); },
  });
  window.__badgeSpy = badge;

  const audio = { contexts: 0, oscillators: 0, started: 0, stops: 0, resumes: 0, closed: 0 };
  class SpyAudioContext {
    constructor() {
      this.state = 'suspended';
      this.currentTime = 0;
      this.destination = {};
      audio.contexts += 1;
    }
    resume() { audio.resumes += 1; this.state = 'running'; return Promise.resolve(); }
    close() { audio.closed += 1; this.state = 'closed'; return Promise.resolve(); }
    createOscillator() {
      audio.oscillators += 1;
      const counter = audio;
      return {
        type: 'sine',
        frequency: { value: 0 },
        onended: null,
        connect() {},
        disconnect() {},
        start() { counter.started += 1; },
        stop() { counter.stops += 1; },
      };
    }
    createGain() {
      return {
        gain: { value: 0, setValueAtTime() {}, exponentialRampToValueAtTime() {} },
        connect() {},
      };
    }
  }
  Object.defineProperty(window, 'AudioContext', { value: SpyAudioContext, configurable: true, writable: true });
  window.__audioSpy = audio;
})();
`;

/** Open one tab on the app URL with the spy init script installed. */
async function openTab(base) {
  const page = await browser.newPage();
  await page.addInitScript(SPY_INIT);
  await page.goto(`${base}/?token=${baseToken}`);
  await page.waitFor('window.__dshNotify && window.__dshNotify.ready === true', { timeoutMs: 30000 });
  return page;
}

/** Read a JSON-serialisable expression from a page. */
async function readJson(page, expression) {
  const text = await page.evaluate(`JSON.stringify(${expression})`);
  return JSON.parse(text);
}

/** Trigger one synthetic Host notice from inside the page (same-origin fetch, real cookies). */
async function trigger(page, body) {
  const text = await page.evaluate(`fetch(${JSON.stringify(`${ROUTE}/test`)}, { method: 'POST', headers: { 'content-type': 'application/json' }, body: ${JSON.stringify(JSON.stringify(body))} }).then((r) => r.text())`);
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  return { text, body: parsed };
}

/** POST a settings patch from inside the page. */
async function postSettings(page, patch) {
  const text = await page.evaluate(`fetch(${JSON.stringify(`${ROUTE}/settings`)}, { method: 'POST', headers: { 'content-type': 'application/json' }, body: ${JSON.stringify(JSON.stringify(patch))} }).then((r) => r.text())`);
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  return { text, body: parsed };
}

/** The diagnostic state of one page. */
async function stateOf(page) {
  return readJson(page, 'window.__dshNotify.state()');
}

/** The spy's view of the most recent notification instance. */
async function lastInstance(page) {
  return readJson(page, `(() => { const s = window.__notifySpy; const n = s.instances[s.instances.length - 1]; return n === undefined ? null : { id: n.id, title: n.title, keys: Object.keys(n.options), options: n.options, iconIn: ('icon' in n.options), closed: n.closed, closeCalls: n.closeCalls, hasOnclick: typeof n.onclick === 'function' }; })()`);
}

/* ------------------------------------------------------------------ main */

let baseToken = '';
let exitCode = 1;

try {
  const provisioned = provisionHome();
  home = provisioned.home;
  console.log(`verify-phase2: isolated DSH_HOME=${home} (host baseline ${developmentHost}, plugin ${PKG_NAME}@${pkg.version})`);

  host = startHost(home);
  const { base, port, token } = await waitForUrl(host);
  baseToken = token;
  console.log(`verify-phase2: host up on 127.0.0.1:${String(port)}`);
  const origin = `http://127.0.0.1:${String(port)}`;

  // Sanity: the Host answers /health before we open Chrome.
  const health = await raw(port, 'GET', `${ROUTE}/health`, { headers: { origin } });
  check('N0', health.status === 200 && health.body?.ok === true && typeof health.body?.bootId === 'string', 'isolated host is up and /health answers', `status=${String(health.status)} bootId=${String(health.body?.bootId).slice(0, 8)}... seq=${String(health.body?.seq)}`);

  browser = await launchBrowser();
  await browser.grantNotifications(origin);

  /* ============================================================ page 1 (leader) */
  const page1 = await openTab(base);
  await page1.bringToFront();
  await page1.waitFor('window.__dshNotify.state().role === "leader"', { timeoutMs: 10000 });
  const s0 = await stateOf(page1);
  const notes0 = await readJson(page1, 'window.__dshNotify.notes.slice()');
  check('N1.0', s0.role === 'leader' && s0.ready === true && notes0.length === 0, 'tab 1 boots the client bundle, becomes leader, zero diagnostics notes', `role=${s0.role} pending=${String(s0.pendingCount)} notes=[${notes0.join(',')}]`);

  /* ---------------- N1 icon red line */
  {
    const before = await page1.evaluate('window.__notifySpy.constructed');
    const res = await trigger(page1, { kind: 'approval' });
    const shown = await page1.waitFor(`window.__notifySpy.constructed >= ${before + 1}`, { timeoutMs: 5000 });
    const inst = await lastInstance(page1);
    const titleIsLocalized = inst !== null && (
      inst.title === '审批请求 · 未命名会话' || inst.title === 'Approval requested · Untitled session'
    );
    check('N1.1', res.body?.ok === true && shown && inst !== null, 'POST /test {kind:"approval"} reaches the leader and constructs one Notification', `seq=${String(res.body?.seq)} title=${JSON.stringify(inst?.title)}`);
    check('N1.2', inst !== null && inst.iconIn === false && inst.options.icon === undefined, 'options.icon === undefined and no "icon" key exists on the options object', `keys=[${inst?.keys.join(',')}] iconIn=${String(inst?.iconIn)}`);
    check('N1.3', inst !== null && JSON.stringify([...inst.keys].sort()) === JSON.stringify(['body', 'renotify', 'silent', 'tag']), 'options keys are exactly body, renotify, silent, tag', `keys=[${inst?.keys.join(',')}] renotify=${String(inst?.options?.renotify)}`);
    check('N1.4', titleIsLocalized && inst.options.tag === 'dsh-notify:dsh-notify-test' && inst.options.silent === false && inst.hasOnclick === true, 'title is localized (kind + untitled session fallback), tag matches the Host, default soundMode=system gives silent:false', `title=${JSON.stringify(inst?.title)} tag=${String(inst?.options?.tag)} silent=${String(inst?.options?.silent)}`);
    const st = await stateOf(page1);
    check('N1.5', JSON.stringify(st.activeKeys) === JSON.stringify(['dsh-notify-test']) && st.showCount === 1 && st.lastEventSeq === res.body?.seq, 'runtime tracks the active notice and the consumed sequence', `active=${JSON.stringify(st.activeKeys)} showCount=${String(st.showCount)} lastEventSeq=${String(st.lastEventSeq)}`);
  }

  /* ---------------- N2 sound mutex */
  {
    // system: silent false, no AudioContext
    let st = await stateOf(page1);
    check('N2.1', st.settings.soundMode === 'system', 'default soundMode is system', `soundMode=${st.settings.soundMode}`);
    await postSettings(page1, { soundMode: 'system' });
    await page1.waitFor('window.__dshNotify.state().settings.soundMode === "system"', { timeoutMs: 5000 });
    let before = await page1.evaluate('window.__notifySpy.constructed');
    let audioBefore = await readJson(page1, 'window.__audioSpy');
    let res = await trigger(page1, { kind: 'failed' });
    await page1.waitFor(`window.__notifySpy.constructed >= ${before + 1}`, { timeoutMs: 5000 });
    let inst = await lastInstance(page1);
    let audioAfter = await readJson(page1, 'window.__audioSpy');
    check('N2.2', res.body?.ok === true && inst.options.silent === false && audioAfter.started === audioBefore.started && audioAfter.contexts === audioBefore.contexts, 'soundMode=system: silent=false and no audio is synthesized', `silent=${String(inst.options.silent)} audioStarted=${String(audioAfter.started)} contexts=${String(audioAfter.contexts)}`);

    // off: silent true, no audio
    await postSettings(page1, { soundMode: 'off' });
    const offLanded = await page1.waitFor('window.__dshNotify.state().settings.soundMode === "off"', { timeoutMs: 5000 });
    before = await page1.evaluate('window.__notifySpy.constructed');
    audioBefore = await readJson(page1, 'window.__audioSpy');
    res = await trigger(page1, { kind: 'failed' });
    await page1.waitFor(`window.__notifySpy.constructed >= ${before + 1}`, { timeoutMs: 5000 });
    inst = await lastInstance(page1);
    audioAfter = await readJson(page1, 'window.__audioSpy');
    check('N2.3', offLanded && res.body?.ok === true && inst.options.silent === true && audioAfter.started === audioBefore.started && audioAfter.contexts === audioBefore.contexts, 'soundMode=off: settings broadcast lands, silent=true and no audio', `silent=${String(inst.options.silent)} audioStarted=${String(audioAfter.started)} contexts=${String(audioAfter.contexts)}`);

    // custom: silent true, one chime
    await postSettings(page1, { soundMode: 'custom' });
    const customLanded = await page1.waitFor('window.__dshNotify.state().settings.soundMode === "custom"', { timeoutMs: 5000 });
    before = await page1.evaluate('window.__notifySpy.constructed');
    audioBefore = await readJson(page1, 'window.__audioSpy');
    res = await trigger(page1, { kind: 'failed' });
    await page1.waitFor(`window.__notifySpy.constructed >= ${before + 1}`, { timeoutMs: 5000 });
    inst = await lastInstance(page1);
    audioAfter = await readJson(page1, 'window.__audioSpy');
    check('N2.4', customLanded && res.body?.ok === true && inst.options.silent === true && audioAfter.started === audioBefore.started + 1 && audioAfter.stops === audioBefore.stops + 1 && audioAfter.contexts === audioBefore.contexts + 1, 'soundMode=custom: silent=true and exactly one synthesized chime (one oscillator started and stopped)', `silent=${String(inst.options.silent)} started=${String(audioAfter.started)} stops=${String(audioAfter.stops)} contexts=${String(audioAfter.contexts)}`);

    // restore default for the following checks
    await postSettings(page1, { soundMode: 'system' });
    await page1.waitFor('window.__dshNotify.state().settings.soundMode === "system"', { timeoutMs: 5000 });
  }

  /* ---------------- N3 auto withdraw */
  {
    // (a) Host withdraw event after withdrawAfterMs.
    let before = await page1.evaluate('window.__notifySpy.constructed');
    const res = await trigger(page1, { kind: 'approval', withdrawAfterMs: 120 });
    await page1.waitFor(`window.__notifySpy.constructed >= ${before + 1}`, { timeoutMs: 5000 });
    const inst = await lastInstance(page1);
    const closedOk = await page1.waitFor(`window.__notifySpy.instances[${inst.id}].closed === true`, { timeoutMs: 5000 });
    const closedInst = await readJson(page1, `(() => { const n = window.__notifySpy.instances[${inst.id}]; return { closed: n.closed, closeCalls: n.closeCalls }; })()`);
    const st = await stateOf(page1);
    check('N3.1', res.body?.ok === true && closedOk && closedInst.closed === true && closedInst.closeCalls === 1, 'withdraw event (withdrawAfterMs=120) closes the matching notification instance via close()', `seq=${String(res.body?.seq)} closed=${String(closedInst.closed)} closeCalls=${String(closedInst.closeCalls)}`);
    await page1.waitFor('window.__dshNotify.state().pendingCount === 0', { timeoutMs: 5000 });
    const stAfter = await stateOf(page1);
    check('N3.2', stAfter.activeKeys.length === 0 && stAfter.pendingCount === 0 && stAfter.badgeCount === 0, 'after withdraw the active map and the pending badge are empty', `active=${JSON.stringify(stAfter.activeKeys)} pending=${String(stAfter.pendingCount)} badge=${String(stAfter.badgeCount)}`);

    // (b) uiSession return path: invalidate the host observable with the active session key.
    await page1.bringToFront();
    await page1.waitFor('document.hasFocus() === true', { timeoutMs: 5000 });
    before = await page1.evaluate('window.__notifySpy.constructed');
    const res2 = await trigger(page1, { kind: 'approval' });
    await page1.waitFor(`window.__notifySpy.constructed >= ${before + 1}`, { timeoutMs: 5000 });
    const inst2 = await lastInstance(page1);
    const stBefore = await stateOf(page1);
    const subscribed = await page1.evaluate('window.__dshNotify.parts.watcher.subscribed === true');
    // The diag helper sets the test-only session override and calls watcher.refresh(), the
    // exact zero-argument callback that ctx.uiSession.adapter.current.subscribe registered.
    const returned = await readJson(page1, `(() => { window.__dshNotify.simulateSessionSwitch('dsh-notify-test'); const n = window.__notifySpy.instances[${inst2.id}]; const s = window.__dshNotify.state(); return { closed: n.closed, closeCalls: n.closeCalls, active: s.activeKeys, current: s.currentSessionKey }; })()`);
    check('N3.3', subscribed === true && JSON.stringify(stBefore.activeKeys) === JSON.stringify(['dsh-notify-test']), 'uiSession subscription is established and the approval notice is active', `subscribed=${String(subscribed)} active=${JSON.stringify(stBefore.activeKeys)}`);
    check('N3.4', returned.closed === true && returned.closeCalls === 1 && returned.active.length === 0 && returned.current === 'dsh-notify-test', 'returning to the viewed session (uiSession invalidation) closes the active notification synchronously - the local path, before any Host round-trip', `closed=${String(returned.closed)} active=${JSON.stringify(returned.active)} current=${String(returned.current)}`);
    await page1.waitFor('window.__dshNotify.state().pendingCount === 0', { timeoutMs: 5000 });
    // Leave the override: back to the host-reported session key.
    const restored = await readJson(page1, `(() => { window.__dshNotify.simulateSessionSwitch(null); const s = window.__dshNotify.state(); return { current: s.currentSessionKey, override: ('__DSH_NOTIFY_TEST_SESSION__' in window) }; })()`);
    check('N3.5', restored.override === false && typeof restored.current === 'string' && restored.current.startsWith('session-'), 'clearing the test session override returns to the host-reported session key', `current=${String(restored.current)}`);
  }

  /* ---------------- N4 click to open the session */
  {
    await page1.evaluate(`(() => {
      try {
        const ws = window.__dshNotify.ctx.uiWorkspace;
        window.__openSessionCalls = [];
        window.__openSessionOriginal = ws.openSession.bind(ws);
        ws.openSession = function (id) { window.__openSessionCalls.push(id); };
        window.__focusCalls = 0;
        const originalFocus = window.focus.bind(window);
        window.focus = function () { window.__focusCalls += 1; try { originalFocus(); } catch (e) {} };
        return true;
      } catch (e) { return 'ERR ' + e.message; }
    })()`);
    const before = await page1.evaluate('window.__notifySpy.constructed');
    const res = await trigger(page1, { kind: 'approval' });
    await page1.waitFor(`window.__notifySpy.constructed >= ${before + 1}`, { timeoutMs: 5000 });
    const inst = await lastInstance(page1);
    // Trigger the click exactly as the Notification would: call the instance's onclick handler.
    const clicked = await readJson(page1, `(() => { const n = window.__notifySpy.instances[${inst.id}]; try { n.onclick(); return { ok: true }; } catch (e) { return { ok: false, error: String(e) }; } })()`);
    const calls = await readJson(page1, 'window.__openSessionCalls');
    const focusCalls = await page1.evaluate('window.__focusCalls');
    check('N4.1', clicked.ok === true && Array.isArray(calls) && calls.length === 1 && calls[0] === 'dsh-notify-test', 'spied n.onclick() calls ctx.uiWorkspace.openSession(sessionId) with the notice session id', `calls=${JSON.stringify(calls)}`);
    check('N4.2', focusCalls >= 1, 'the click also calls window.focus() to bring the window forward', `focusCalls=${String(focusCalls)}`);
    // restore the original openSession on the shared workspace object
    await page1.evaluate('(() => { try { window.__dshNotify.ctx.uiWorkspace.openSession = window.__openSessionOriginal; } catch (e) {} })()');
    // withdraw the notice to start N5 from a clean pending state
    await raw(port, 'POST', `${ROUTE}/presence`, { body: { windowId: 'verify-phase2-cleanup', focused: true, activeSessionId: 'dsh-notify-test' }, headers: { origin } });
    await page1.waitFor('window.__dshNotify.state().pendingCount === 0 && window.__dshNotify.state().activeKeys.length === 0', { timeoutMs: 5000 });
  }

  /* ---------------- N5 single leader + badge sync across two tabs */
  const page2 = await openTab(base);
  await page2.bringToFront();
  const role2 = await page2.waitFor('window.__dshNotify.state().role === "follower"', { timeoutMs: 10000 });
  await page1.bringToFront();
  await page1.waitFor('document.hasFocus() === true', { timeoutMs: 5000 });
  {
    const st1 = await stateOf(page1);
    const st2 = await stateOf(page2);
    check('N5.1', st1.role === 'leader' && st2.role === 'follower' && role2 === true, 'with two tabs open exactly one is leader and the other is a follower (real navigator.locks)', `tab1=${st1.role} tab2=${st2.role}`);
    check('N5.2', (await page2.evaluate('window.__dshNotify.parts.longPoll === null')) === true, 'the follower has no Long-Poll loop', 'tab2 longPoll === null');

    // Reset badge spies and remember Notification counters.
    await page1.evaluate('window.__badgeSpy.set = []; window.__badgeSpy.last = null;');
    await page2.evaluate('window.__badgeSpy.set = []; window.__badgeSpy.last = null;');
    const c1Before = await page1.evaluate('window.__notifySpy.constructed');
    const c2Before = await page2.evaluate('window.__notifySpy.constructed');

    const res = await trigger(page1, { kind: 'approval' });
    const got1 = await page1.waitFor(`window.__notifySpy.constructed >= ${c1Before + 1}`, { timeoutMs: 5000 });
    const badgeSynced = await page2.waitFor('window.__dshNotify.state().badgeCount === 1 && window.__badgeSpy.last === 1', { timeoutMs: 5000 });
    await sleep(250);
    const c1After = await page1.evaluate('window.__notifySpy.constructed');
    const c2After = await page2.evaluate('window.__notifySpy.constructed');
    const b1 = await readJson(page1, 'window.__badgeSpy');
    const b2 = await readJson(page2, 'window.__badgeSpy');
    const st1b = await stateOf(page1);
    const st2b = await stateOf(page2);
    check('N5.3', res.body?.ok === true && got1 && c1After - c1Before === 1, 'the leader delivers the single test event', `seq=${String(res.body?.seq)} leaderNew=${String(c1After - c1Before)}`);
    check('N5.4', c2After - c2Before === 0, 'the follower never constructs a Notification', `followerNew=${String(c2After - c2Before)}`);
    check('N5.5', (c1After - c1Before) + (c2After - c2Before) === 1, 'one event across two tabs triggers exactly one new Notification in total', `total=${String((c1After - c1Before) + (c2After - c2Before))}`);
    check('N5.6', badgeSynced && b1.last === 1 && b2.last === 1 && b1.set.includes(1) && b2.set.includes(1) && st1b.badgeCount === 1 && st2b.badgeCount === 1, 'both tabs updated their badge to the same value (1) through BroadcastChannel fan-out', `tab1 set=[${b1.set.join(',')}] cleared=${String(b1.clears)} | tab2 set=[${b2.set.join(',')}] cleared=${String(b2.clears)}`);

    // Closing the leader tab hands leadership to the follower (Web Locks queue).
    await page1.close();
    const tookOver = await page2.waitFor('window.__dshNotify.state().role === "leader"', { timeoutMs: 5000 });
    check('N5.7', tookOver === true, 'closing the leader tab promotes the follower to leader (lock released by the browser)', `tab2 role=${(await stateOf(page2)).role}`);
  }

  /* ---------------- N6 on-demand idle gate (tab 2 is now the leader) */
  {
    await page2.bringToFront();
    await page2.waitFor('document.hasFocus() === true && document.visibilityState === "visible"', { timeoutMs: 5000 });
    // Clean slate: pending 0, no active notification, default background policy + system sound.
    const stClean = await stateOf(page2);
    verbose('N6 start state', JSON.stringify({ role: stClean.role, pending: stClean.pendingCount, policy: stClean.settings.completedPolicy, idle: stClean.settings.idleAwayMinutes, sound: stClean.settings.soundMode, active: stClean.activeKeys }));
    const focusOk = await page2.evaluate('document.hasFocus() === true');
    check('N6.1', focusOk && stClean.settings.completedPolicy === 'background' && stClean.settings.soundMode === 'system', 'the leader tab is in the foreground, policy=background, soundMode=system', `hasFocus=${String(focusOk)} hidden=${String(await page2.evaluate('document.hidden'))}`);

    // Pin the foreground idle threshold to 1 s through the documented test hook.
    await page2.evaluate('window.__dshNotify.setTestIdleMs(1000)');
    const gate = await readJson(page2, '({ lastActiveAt: window.__dshNotify.parts.gate.lastActiveAt, now: Date.now(), idleMs: window.__dshNotify.parts.gate.resolveIdleMs(window.__dshNotify.state().settings) })');
    check('N6.2', gate.idleMs === 1000, 'the test idle override pins the gate threshold to 1000 ms (idleAwayMinutes stays a Host-side minutes value)', `idleMs=${String(gate.idleMs)} idleAwayMinutes=${String(stClean.settings.idleAwayMinutes)}`);

    // Idle 1.2 s in the foreground with no input.
    await sleep(1250);
    const idleState = await readJson(page2, '({ away: window.__dshNotify.parts.gate.isAway(1000), idleFor: Date.now() - window.__dshNotify.parts.gate.lastActiveAt, hasFocus: document.hasFocus() })');
    check('N6.3', idleState.away === true && idleState.hasFocus === true && idleState.idleFor >= 1000, 'after 1.2 s of foreground silence the gate reports away (idle >= 1 s)', `away=${String(idleState.away)} idleFor=${String(idleState.idleFor)}ms hasFocus=${String(idleState.hasFocus)}`);

    const beforeIdle = await page2.evaluate('window.__notifySpy.constructed');
    const resIdle = await trigger(page2, { kind: 'completed' });
    const shownIdle = await page2.waitFor(`window.__notifySpy.constructed >= ${beforeIdle + 1}`, { timeoutMs: 5000 });
    const instIdle = await lastInstance(page2);
    const isCompletedTitle = instIdle !== null && (instIdle.title === '回复完成 · 未命名会话' || instIdle.title === 'Reply ready · Untitled session');
    check('N6.4', resIdle.body?.ok === true && shownIdle && isCompletedTitle && instIdle.options.silent === false, 'a completed event after 1.2 s of idle in the foreground IS shown as a notification', `seq=${String(resIdle.body?.seq)} title=${JSON.stringify(instIdle?.title)} silent=${String(instIdle?.options?.silent)} newInstances=${String((await page2.evaluate('window.__notifySpy.constructed')) - beforeIdle)}`);

    // One keydown: activity is recorded, the window stays focused, so the next completed is suppressed.
    await page2.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', text: 'a', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65 });
    await page2.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65 });
    await sleep(60);
    const afterKey = await readJson(page2, '({ lastActiveAt: window.__dshNotify.parts.gate.lastActiveAt, ago: Date.now() - window.__dshNotify.parts.gate.lastActiveAt, away: window.__dshNotify.parts.gate.isAway(1000), hasFocus: document.hasFocus() })');
    check('N6.5', afterKey.ago < 1000 && afterKey.away === false && afterKey.hasFocus === true && afterKey.lastActiveAt > gate.lastActiveAt, 'a keydown refreshes lastActiveAt: the window is focused and no longer counts as away', `ago=${String(afterKey.ago)}ms away=${String(afterKey.away)} lastActiveAt ${String(gate.lastActiveAt)} -> ${String(afterKey.lastActiveAt)}`);

    const beforeActive = await page2.evaluate('window.__notifySpy.constructed');
    const showCountBefore = (await stateOf(page2)).showCount;
    const resActive = await trigger(page2, { kind: 'completed' });
    const seqActive = resActive.body?.seq;
    const consumed = await page2.waitFor(`window.__dshNotify.state().lastEventSeq >= ${seqActive}`, { timeoutMs: 5000 });
    await sleep(200);
    const afterActive = await readJson(page2, `(() => { const s = window.__dshNotify.state(); return { constructed: window.__notifySpy.constructed, showCount: s.showCount, lastSuppressed: s.lastSuppressed }; })()`);
    check('N6.6', consumed && afterActive.constructed === beforeActive && afterActive.showCount === showCountBefore, 'immediately after the keydown the next completed event is suppressed: no new Notification', `seq=${String(seqActive)} constructed ${String(beforeActive)} -> ${String(afterActive.constructed)}`);
    check('N6.7', afterActive.lastSuppressed !== null && afterActive.lastSuppressed.seq === seqActive && afterActive.lastSuppressed.notice === 'completed' && afterActive.lastSuppressed.reason === 'policy-background-active', 'the suppression is recorded with the exact reason (policy-background-active)', `suppressed=${JSON.stringify(afterActive.lastSuppressed)}`);
    await page2.evaluate('window.__dshNotify.setTestIdleMs(null)');
  }

  /* ---------------- zero console errors / exceptions / diagnostics notes */
  {
    const errs2 = page2.consoleErrors.slice();
    const exc2 = page2.exceptions.slice();
    const errs1 = page1.consoleErrors.slice();
    const exc1 = page1.exceptions.slice();
    const notes2 = await readJson(page2, 'window.__dshNotify.notes.slice()');
    check('N7.1', errs2.length === 0 && exc2.length === 0, 'leader tab: zero console errors and zero uncaught exceptions', `consoleErrors=${JSON.stringify(errs2)} exceptions=${JSON.stringify(exc2)}`);
    check('N7.2', errs1.length === 0 && exc1.length === 0, 'first tab (before it closed): zero console errors and zero uncaught exceptions', `consoleErrors=${JSON.stringify(errs1)} exceptions=${JSON.stringify(exc1)}`);
    check('N7.3', notes2.length === 0, 'runtime diagnostics notes are empty (no degraded subsystem)', `notes=${JSON.stringify(notes2)}`);
  }

  /* ---------------- summary */
  const failed = results.filter((r) => !r.ok);
  const passed = results.length - failed.length;
  exitCode = failed.length === 0 ? 0 : 1;
  console.log(`verify-phase2: RESULT ${exitCode === 0 ? 'PASS' : 'FAIL'} (${String(passed)}/${String(results.length)} checks passed)`);
  for (const f of failed) console.error(`verify-phase2: FAILED ${f.id} ${f.label} — ${f.detail}`);
} catch (error) {
  console.error(`verify-phase2: ERROR ${error?.stack ?? error}`);
  exitCode = 1;
} finally {
  await teardown();
}
process.exit(exitCode);
