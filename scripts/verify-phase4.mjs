#!/usr/bin/env node
/**
 * Phase 4 fault-injection verification: boots a real `dsh web --no-open --port 0` from
 * the installed DeepSeek Harness app.asar against an ISOLATED temporary DSH_HOME
 * (`mkdtemp`), with a profile that bundles `@ztqing4agents/dsh-notify` (symlinked to
 * this repository root), opens headless Chrome through the zero-dependency CDP client,
 * injects a Notification spy BEFORE any page script runs, and
 * drives the self-healing paths end to end:
 *
 *   A  host restart self-heal: two approvals are delivered, the isolated host is killed
 *      and restarted ON THE SAME PORT over the same DSH_HOME, two history events are
 *      created on the new host before the page's baseline, and the untouched page
 *      automatically reconnects: bootId flips to the new one, the two pre-baseline
 *      history events are NOT replayed (cold-start baseline), and the next fresh event
 *      is delivered normally.
 *   B  permission denied degradation: Notification.permission = 'denied' -> events are
 *      processed without constructing a Notification, lastSuppressed.reason is
 *      'permission-denied', state().permission === 'denied', zero console errors /
 *      uncaught exceptions, and the settings diagnostics card shows the friendly
 *      not-authorized copy; restoring permission makes notifications flow again.
 *   C  leader failover: two real tabs (navigator.locks); closing the leader promotes the
 *      follower in < 1000 ms, it starts polling and delivers the next event.
 *   D  unknown-host self-check: the real 0.4.0-rc.1 host reports hostVersion
 *      0.4.0-rc.1, never sets compatHint and the diagnostics card has no compat element;
 *      a tab whose /health is fulfilled with hostVersion 0.5.0 and whose first three
 *      /events responses carry malformed events flips compatHint to 'unknown-host' and
 *      the diagnostics card renders the gentle hint.
 *   E  /focus: POST /api/dsh-notify/focus answers 200 { ok, raised:true,
 *      method:'dsh-url' } idempotently on macOS (lib/focus.js spawns
 *      /usr/bin/open dsh://open; a spawn failure reports raised:false,
 *      method:'dsh-url', reason:'spawn-failed'); on win32 it answers
 *      raised:false, method:'none', reason:'not-desktop' and on other platforms
 *      raised:false, method:'renderer', reason:'renderer-only'. A spied
 *      onclick on the synthetic test notice calls window.focus() only (never
 *      uiWorkspace.openSession) and (with a Windows-like navigator) POSTs /focus,
 *      whose simulated 501 is swallowed silently.
 *
 * Isolation: NEVER touches `~/.dsh`. `DSH_HOME` is a fresh temp dir; the host is
 * spawned detached (own process group) and the whole group is killed on teardown;
 * Chrome runs with a throwaway profile; temp dirs are removed unless `--keep`.
 *
 * Exit codes: 0 PASS, 1 FAIL / usage error, 2 environment missing (no app binary/Chrome).
 *
 * Usage: node scripts/verify-phase4.mjs [--keep] [--verbose]
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { launchBrowser } from './cdp.mjs';
import { HOST_ASAR } from './asar-read.mjs';
import { developmentHost, supportedHosts } from './hosts.mjs';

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
  console.error(`verify-phase4: unknown argument(s): ${unknown.join(' ')}`);
  process.exit(1);
}
if (!existsSync(APP_BIN)) {
  console.error(`verify-phase4: SKIP - host not found (APP_BIN=${APP_BIN}, DSH_BIN=${DSH_BIN})`);
  process.exit(2);
}
const CHROME = process.env.CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
if (!existsSync(CHROME)) {
  console.error(`verify-phase4: SKIP - Chrome not found (CHROME_BIN=${CHROME})`);
  process.exit(2);
}

/* ------------------------------------------------------------------ reporting */

const results = [];
/**
 * Record one assertion.
 * @param {string} id - assertion id (A1 ... E3).
 * @param {boolean} ok - whether it passed.
 * @param {string} label - human-readable statement.
 * @param {string} [detail] - observed value.
 * @returns {boolean} ok.
 */
function check(id, ok, label, detail = '') {
  results.push({ id, ok, label, detail });
  const line = `${ok ? 'PASS' : 'FAIL'} ${id} ${label}${detail === '' ? '' : ` - ${detail}`}`;
  if (ok) console.log(`verify-phase4: ${line}`);
  else console.error(`verify-phase4: ${line}`);
  return ok;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const verbose = (...parts) => {
  if (VERBOSE) console.log('verify-phase4:   ', ...parts);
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
  if (instance === null || instance === undefined || instance.exited()) return;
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
      console.log(`verify-phase4: --keep left the isolated DSH_HOME at ${current}`);
    } else {
      try {
        rmSync(current, { recursive: true, force: true });
      } catch (error) {
        console.error(`verify-phase4: failed to remove temp DSH_HOME ${current}: ${error.message}`);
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
  const created = mkdtempSync(join(tmpdir(), 'dsh-notify-phase4-'));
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
 * Start the host with `dsh web --no-open --port <port>` in its own process group.
 * @param {string} homeDir - isolated DSH_HOME.
 * @param {number} port - 0 for ephemeral, or a fixed port to reuse across a restart.
 * @returns {{child: import('node:child_process').ChildProcess, output: () => string, exited: () => boolean}} host handle.
 */
function startHost(homeDir, port = 0) {
  const child = spawn(APP_BIN, [DSH_BIN, 'web', '--no-open', '--port', String(port)], {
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
 * Wait until nothing listens on the loopback port any more (connection refused).
 * @param {number} port - loopback port.
 * @param {number} [timeoutMs] - budget.
 * @returns {Promise<boolean>} true when the port is free.
 */
async function waitPortReleased(port, timeoutMs = 10000) {
  const net = await import('node:net');
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const free = await new Promise((resolve) => {
      const socket = net.connect({ host: '127.0.0.1', port });
      let settled = false;
      const done = (value) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        resolve(value);
      };
      socket.once('connect', () => done(false));
      socket.once('error', () => done(true));
      socket.setTimeout(500, () => done(true));
    });
    if (free) return true;
    if (Date.now() > deadline) return false;
    await sleep(100);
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
 * Native `Notification` with a recording spy.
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

})();
`;

let baseToken = '';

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

/** Trigger one synthetic Host notice from inside the page (same-origin fetch). */
async function trigger(page, body) {
  const text = await page.evaluate(`fetch(${JSON.stringify(`${ROUTE}/test`)}, { method: 'POST', headers: { 'content-type': 'application/json' }, body: ${JSON.stringify(JSON.stringify(body))} }).then((r) => r.text())`);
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
  return readJson(page, `(() => { const s = window.__notifySpy; const n = s.instances[s.instances.length - 1]; return n === undefined ? null : { id: n.id, title: n.title, keys: Object.keys(n.options), options: n.options, closed: n.closed, hasOnclick: typeof n.onclick === 'function' }; })()`);
}

/** Dismiss the fresh-profile overlays that make the shell inert. */
async function dismissOverlays(page) {
  for (let round = 0; round < 3; round += 1) {
    const dismissed = await page.evaluate(`(() => {
      let n = 0;
      for (const b of [...document.querySelectorAll('button')]) {
        const text = (b.innerText || '').trim();
        if (/^(继续|Continue)$/.test(text)) { b.click(); n += 1; }
      }
      for (const d of [...document.querySelectorAll('[role="dialog"]')]) {
        if (d.hasAttribute('data-shortcut-modal')) continue;
        const close = [...d.querySelectorAll('button')].find((x) => /关闭|close/i.test(x.getAttribute('aria-label') || ''));
        if (close) { close.click(); n += 1; }
      }
      return n;
    })()`);
    if (dismissed === 0) break;
    await sleep(500);
  }
  await sleep(250);
}

/** Open Plugins -> `@ztqing4agents/dsh-notify` -> Settings tab. */
async function openNotificationsSettings(page) {
  await dismissOverlays(page);
  const pluginsClicked = await page.evaluate(`(() => {
    const buttons = [...document.querySelectorAll('button[aria-label]')];
    const target = buttons.find((b) => /^(插件|Plugins)$/.test((b.getAttribute('aria-label') || '').trim()));
    if (!target) return 'none:' + buttons.map((b) => (b.getAttribute('aria-label') || '').trim()).filter(Boolean).slice(0, 20).join('|');
    target.click();
    return 'clicked';
  })()`);
  const panelUp = await page.waitFor('document.querySelector(\'[data-plugin-panel]\') !== null', { timeoutMs: 8000 });
  if (!panelUp) return { ok: false, stage: 'plugins-panel', pluginsClicked };
  await page.waitFor('document.querySelectorAll(\'[data-plugin-package]\').length > 0', { timeoutMs: 10000 });
  const rowClicked = await page.evaluate(`(() => {
    const exact = document.querySelector('[data-plugin-package="@ztqing4agents/dsh-notify"]');
    if (!exact) return 'no-exact:' + [...document.querySelectorAll('[data-plugin-package]')].map((x) => x.getAttribute('data-plugin-package')).slice(0, 12).join('|');
    const btn = exact.querySelector('button[aria-label]');
    if (btn) { btn.click(); return 'clicked-button'; }
    const row = exact.closest('[role="button"], button, li, [data-plugin-package]');
    if (row && typeof row.click === 'function') row.click();
    else exact.click();
    return 'clicked-row';
  })()`);
  verbose('plugin row click', rowClicked);
  const detailUp = await page.waitFor('document.querySelector(\'[data-plugin-detail="@ztqing4agents/dsh-notify"]\') !== null', { timeoutMs: 8000 });
  if (!detailUp) return { ok: false, stage: 'plugin-detail', pluginsClicked, rowClicked };
  const tabClicked = await page.evaluate(`(() => {
    const detail = document.querySelector('[data-plugin-detail="@ztqing4agents/dsh-notify"]');
    const tabs = detail ? [...detail.querySelectorAll('[role="tab"]')] : [];
    const settings = tabs.find((t) => /^(设置|Settings)$/.test((t.innerText || '').trim()));
    if (!settings) return 'none:' + tabs.map((t) => (t.innerText || '').trim()).join('|');
    if (settings.getAttribute('aria-selected') !== 'true') settings.click();
    return 'clicked';
  })()`);
  const sectionUp = await page.waitFor('document.querySelector(\'[data-dsh-notify-settings]\') !== null', { timeoutMs: 8000 });
  if (!sectionUp) return { ok: false, stage: 'section', pluginsClicked, rowClicked, tabClicked };
  return { ok: true, opened: 'plugin-detail', pluginsClicked, rowClicked, tabClicked };
}

/** Close the plugin detail settings view (Escape). */
async function closeSettings(page) {
  await page.bringToFront();
  await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
  await sleep(250);
}

/**
 * Expand the developer panel (the diagnostics rows sit behind the "developer mode"
 * switch, collapsed by default).
 * @param {object} page - CDP page controller.
 * @returns {Promise<boolean>} whether the panel is open.
 */
async function openDeveloperPanel(page) {
  const already = await page.evaluate('document.querySelector(\'[data-dsh-notify-developer]\') !== null');
  if (already === true) return true;
  const clicked = await page.evaluate(`(() => {
    const section = document.querySelector('[data-dsh-notify-settings]');
    if (!section) return false;
    const sw = [...section.querySelectorAll('[role="switch"]')].find((el) => /开发者模式|Developer mode/.test(el.getAttribute('aria-label') || ''));
    if (!sw) return false;
    sw.click();
    return true;
  })()`);
  if (clicked !== true) return false;
  await sleep(200);
  return page.evaluate('document.querySelector(\'[data-dsh-notify-developer]\') !== null');
}

/**
 * Read the diagnostics facts from the open settings section (the developer panel is
 * expanded first; the unknown-host hint is now a top banner, not a diagnostics row).
 * @param {object} page - CDP page controller.
 * @returns {Promise<object>} facts.
 */
async function readDiagFacts(page) {
  const expanded = await openDeveloperPanel(page);
  return readJson(page, `(() => {
    const section = document.querySelector('[data-dsh-notify-settings]');
    if (!section) return { found: false, expanded: ${String(expanded)} };
    const visible = (el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden'; };
    const cardTitles = [...section.querySelectorAll('.ntf_cardTitle')].map((el) => (el.innerText || '').trim());
    const permission = section.querySelector('[data-dsh-notify-diag-field="permission"]');
    const compat = section.querySelector('[data-dsh-notify-banner="unknown-host"]');
    const denied = section.querySelector('[data-dsh-notify-banner="permission-denied"]');
    const bannerFacts = (el) => el ? { text: (el.innerText || '').trim(), visible: visible(el), role: el.getAttribute('role'), tag: el.tagName } : null;
    return {
      found: true,
      expanded: ${String(expanded)},
      cardTitles,
      permission: permission ? { text: (permission.innerText || '').trim(), visible: visible(permission) } : null,
      compat: bannerFacts(compat),
      denied: bannerFacts(denied),
    };
  })()`);
}

/* ------------------------------------------------------------------ main */

let exitCode = 1;
let base = '';
let origin = '';
let port = 0;

try {
  const provisioned = provisionHome();
  home = provisioned.home;
  console.log(`verify-phase4: isolated DSH_HOME=${home} (host baseline ${developmentHost}, plugin ${PKG_NAME}@${pkg.version})`);

  host = startHost(home, 0);
  const first = await waitForUrl(host);
  port = first.port;
  base = first.base;
  baseToken = first.token;
  origin = `http://127.0.0.1:${String(port)}`;
  console.log(`verify-phase4: host up on 127.0.0.1:${String(port)}`);

  /* ============================================================ A: host restart self-heal */
  const healthA = await raw(port, 'GET', `${ROUTE}/health`, { headers: { origin } });
  const hbA = healthA.body ?? {};
  check('A0', healthA.status === 200 && hbA.ok === true && hbA.hostVersion === developmentHost && Array.isArray(hbA.supportedHosts) && hbA.supportedHosts.includes(developmentHost),
    'isolated host /health reports hostVersion 0.4.0-rc.1 and supportedHosts', `status=${String(healthA.status)} hostVersion=${JSON.stringify(hbA.hostVersion)} supportedHosts=${JSON.stringify(hbA.supportedHosts)}`);
  const bootIdA = hbA.bootId;

  browser = await launchBrowser();
  await browser.grantNotifications(origin);

  const page1 = await openTab(base);
  await page1.bringToFront();
  await page1.waitFor('window.__dshNotify.state().role === "leader" && window.__dshNotify.state().pollPhase === "connected"', { timeoutMs: 15000 });
  {
    const st = await stateOf(page1);
    const notes = await readJson(page1, 'window.__dshNotify.notes.slice()');
    check('A1', st.ready === true && st.role === 'leader' && st.bootId === bootIdA && st.hostVersion === developmentHost && notes.length === 0,
      'page 1 boots, becomes leader, adopts the host baseline and hostVersion', `role=${st.role} bootId=${String(st.bootId).slice(0, 8)} hostVersion=${JSON.stringify(st.hostVersion)} notes=[${notes.join(',')}]`);
    const r1 = await trigger(page1, { kind: 'approval' });
    const r2 = await trigger(page1, { kind: 'approval' });
    const shown = await page1.waitFor('window.__notifySpy.constructed === 2', { timeoutMs: 5000 });
    const before = await stateOf(page1);
    check('A1b', r1.body?.ok === true && r2.body?.ok === true && shown && before.showCount === 2 && before.lastEventSeq === r2.body?.seq,
      'two approvals are delivered before the restart (2 Notifications, showCount 2)', `seqs=${String(r1.body?.seq)},${String(r2.body?.seq)} showCount=${String(before.showCount)} lastEventSeq=${String(before.lastEventSeq)}`);
  }

  // Pause the plugin's /events requests on page 1 so the retry after the restart is held
  // until we have created history on the new host. The rest of the page keeps its network.
  let heldRequestId = null;
  let releaseEvents = false;
  let pausedEvents = 0;
  page1.on('Fetch.requestPaused', (params) => {
    if (!releaseEvents && params.request.url.includes('/api/dsh-notify/events')) {
      pausedEvents += 1;
      heldRequestId = params.requestId;
      return;
    }
    page1.send('Fetch.continueRequest', { requestId: params.requestId }).catch(() => {});
  });
  await page1.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/dsh-notify/events*', requestStage: 'Request' }] });

  const beforeRestart = await stateOf(page1);
  await stopHost(host);
  host = null;
  const portFree = await waitPortReleased(port);
  // The in-flight Long-Poll fails when the old host dies; the next retry hits the paused
  // Fetch request. Wait until that retry is held before starting the replacement host.
  for (let i = 0; i < 200 && heldRequestId === null; i += 1) await sleep(25);

  let samePort = true;
  let restarted;
  try {
    host = startHost(home, port);
    restarted = await waitForUrl(host, 60000);
  } catch (error) {
    verbose('same-port restart failed:', error?.message ?? error);
    samePort = false;
    host = startHost(home, 0);
    restarted = await waitForUrl(host);
  }
  const healthB = await raw(restarted.port, 'GET', `${ROUTE}/health`, { headers: { origin: `http://127.0.0.1:${String(restarted.port)}` } });
  const hbB = healthB.body ?? {};
  const bootIdB = hbB.bootId;
  check('A2', samePort && restarted.port === port && portFree && typeof bootIdB === 'string' && bootIdB !== '' && bootIdB !== bootIdA,
    'the isolated host restarts on the SAME port over the same DSH_HOME with a fresh bootId', `samePort=${String(samePort)} port ${String(port)} -> ${String(restarted.port)} portFree=${String(portFree)} bootId ${String(bootIdA).slice(0, 8)} -> ${String(bootIdB).slice(0, 8)}`);

  if (samePort) {
    // Create two history events on the NEW host before the page's baseline is adopted.
    const h1 = await raw(port, 'POST', `${ROUTE}/test`, { headers: { origin }, body: { kind: 'approval' } });
    const h2 = await raw(port, 'POST', `${ROUTE}/test`, { headers: { origin }, body: { kind: 'approval' } });
    verbose('history events on the new host', String(h1.body?.seq), String(h2.body?.seq));
    releaseEvents = true;
    const held = heldRequestId;
    if (held !== null) await page1.send('Fetch.continueRequest', { requestId: held });
    const reconnected = await page1.waitFor(`window.__dshNotify.state().bootId === ${JSON.stringify(bootIdB)} && window.__dshNotify.state().pollPhase === "connected"`, { timeoutMs: 15000 });
    await sleep(600);
    const after = await stateOf(page1);
    const constructed = await page1.evaluate('window.__notifySpy.constructed');
    check('A3', reconnected === true && after.role === 'leader' && after.bootId === bootIdB,
      'the untouched page detects the new bootId, reconnects automatically and stays leader (no reload)', `reconnected=${String(reconnected)} role=${after.role} bootId=${String(after.bootId).slice(0, 8)} seq=${String(after.seq)} pollPhase=${after.pollPhase}`);
    check('A4', after.showCount === 2 && constructed === 2 && after.seq === h2.body?.seq && after.lastEventSeq === beforeRestart.lastEventSeq,
      'the two pre-baseline history events on the new host are NOT replayed: showCount stays 2 and seq adopts the new baseline', `showCount=${String(after.showCount)} constructed=${String(constructed)} seq=${String(after.seq)} lastEventSeq ${String(beforeRestart.lastEventSeq)} -> ${String(after.lastEventSeq)}`);
    const fresh = await trigger(page1, { kind: 'approval' });
    const freshShown = await page1.waitFor('window.__notifySpy.constructed === 3', { timeoutMs: 5000 });
    const stFresh = await stateOf(page1);
    check('A5', fresh.body?.ok === true && freshShown && stFresh.showCount === 3 && stFresh.lastEventSeq === fresh.body?.seq && stFresh.bootId === bootIdB,
      'a fresh event after the baseline is delivered normally by the reconnected leader', `seq=${String(fresh.body?.seq)} showCount=${String(stFresh.showCount)} bootId=${String(stFresh.bootId).slice(0, 8)}`);
    await page1.send('Fetch.disable');
  } else {
    // Degraded path: the replacement host got a new ephemeral port, so the page has to be
    // re-opened on the new URL (the runtime itself cannot follow a port change).
    port = restarted.port;
    base = restarted.base;
    baseToken = restarted.token;
    origin = `http://127.0.0.1:${String(port)}`;
    releaseEvents = true;
    await page1.goto(`${base}/?token=${baseToken}`);
    await page1.waitFor('window.__dshNotify && window.__dshNotify.ready === true', { timeoutMs: 30000 });
    await page1.waitFor('window.__dshNotify.state().role === "leader" && window.__dshNotify.state().pollPhase === "connected"', { timeoutMs: 15000 });
    await page1.send('Fetch.disable').catch(() => {});
    const after = await stateOf(page1);
    const constructed = await page1.evaluate('window.__notifySpy.constructed');
    check('A3', after.role === 'leader' && after.bootId === bootIdB, 'DEGRADED: the page was re-opened on the new URL and adopted the new bootId', `role=${after.role} bootId=${String(after.bootId).slice(0, 8)}`);
    check('A4', after.showCount === 0 && constructed === 0, 'DEGRADED: a fresh page runtime shows nothing from the old host history', `showCount=${String(after.showCount)} constructed=${String(constructed)}`);
    const fresh = await trigger(page1, { kind: 'approval' });
    const freshShown = await page1.waitFor('window.__notifySpy.constructed === 1', { timeoutMs: 5000 });
    check('A5', fresh.body?.ok === true && freshShown, 'DEGRADED: a fresh event is delivered normally', `seq=${String(fresh.body?.seq)}`);
  }
  await page1.close();

  /* ============================================================ B: permission denied degradation */
  const pageB = await openTab(base);
  await pageB.bringToFront();
  await pageB.waitFor('window.__dshNotify.state().role === "leader" && window.__dshNotify.state().pollPhase === "connected"', { timeoutMs: 15000 });
  let deniedFacts;
  {
    const before = await stateOf(pageB);
    const constructedBefore = await pageB.evaluate('window.__notifySpy.constructed');
    const set = await pageB.evaluate(`(() => {
      try {
        window.__permissionDescriptor = Object.getOwnPropertyDescriptor(window.Notification, 'permission');
        Object.defineProperty(window.Notification, 'permission', { configurable: true, get: () => 'denied' });
        return window.Notification.permission;
      } catch (e) { return 'ERR ' + e.message; }
    })()`);
    const t1 = await trigger(pageB, { kind: 'approval' });
    const processed1 = await pageB.waitFor(`window.__dshNotify.state().lastEventSeq >= ${Number(t1.body?.seq)}`, { timeoutMs: 5000 });
    const t2 = await trigger(pageB, { kind: 'failed' });
    const processed2 = await pageB.waitFor(`window.__dshNotify.state().lastEventSeq >= ${Number(t2.body?.seq)}`, { timeoutMs: 5000 });
    await sleep(150);
    const st = await stateOf(pageB);
    const constructed = await pageB.evaluate('window.__notifySpy.constructed');
    const notes = await readJson(pageB, 'window.__dshNotify.notes.slice()');
    deniedFacts = { set, processed1, processed2, st, constructed, constructedBefore, notes };
    check('B1', set === 'denied' && processed1 && processed2 && st.permission === 'denied' && st.showCount === before.showCount && constructed === constructedBefore,
      'Notification.permission = denied: events are processed with zero new Notifications and state().permission === denied', `permission=${String(set)} processed=${String(processed1 && processed2)} showCount=${String(st.showCount)} constructed=${String(constructedBefore)}->${String(constructed)}`);
    check('B2', st.lastSuppressed !== null && st.lastSuppressed.reason === 'permission-denied' && st.lastSuppressed.notice === 'failed' && st.lastSuppressed.seq === t2.body?.seq && notes.includes('notification-denied'),
      'the suppression is recorded as permission-denied (not a generic unavailable reason) and noted as notification-denied', `lastSuppressed=${JSON.stringify(st.lastSuppressed)} notes=[${notes.join(',')}]`);

    const opened = await openNotificationsSettings(pageB);
    const facts = await readDiagFacts(pageB);
    const zh = (facts.cardTitles ?? []).includes('提醒规则');
    const deniedCopy = facts.permission?.text === (zh ? '未授权' : 'Not authorized');
    const bannerCopy = facts.denied !== null && (facts.denied.text.includes('通知权限') || facts.denied.text.includes('Notification permission'));
    check('B3', opened.ok === true && facts.found === true && facts.permission?.visible === true && deniedCopy && bannerCopy && facts.compat === null,
      'a denied permission shows the top banner, the diagnostics row shows the friendly not-authorized copy (未授权 / Not authorized), and no compat banner appears', `cards=${JSON.stringify(facts.cardTitles)} permission=${JSON.stringify(facts.permission?.text)} banner=${JSON.stringify(facts.denied?.text)} compat=${JSON.stringify(facts.compat)}`);
    await closeSettings(pageB);

    // Restore the permission: notifications flow again.
    await pageB.evaluate(`(() => { if (window.__permissionDescriptor !== undefined) Object.defineProperty(window.Notification, 'permission', window.__permissionDescriptor); else delete window.Notification.permission; return window.Notification.permission; })()`);
    const t3 = await trigger(pageB, { kind: 'approval' });
    const shownAgain = await pageB.waitFor(`window.__notifySpy.constructed === ${Number(constructedBefore) + 1}`, { timeoutMs: 5000 });
    const stAgain = await stateOf(pageB);
    check('B4', shownAgain && stAgain.permission === 'granted' && stAgain.showCount === before.showCount + 1 && stAgain.lastEventSeq === t3.body?.seq,
      'restoring permission lets notifications flow again (recovery)', `permission=${String(stAgain.permission)} showCount=${String(stAgain.showCount)} constructed=${String(await pageB.evaluate('window.__notifySpy.constructed'))}`);
  }

  /* ============================================================ C: leader failover */
  const pageC = await openTab(base);
  await pageC.bringToFront();
  const followerReady = await pageC.waitFor('window.__dshNotify.state().role === "follower"', { timeoutMs: 10000 });
  {
    const stFollower = await stateOf(pageC);
    const noLoop = await pageC.evaluate('window.__dshNotify.parts.longPoll === null');
    const stLeader = await stateOf(pageB);
    check('C1', followerReady && stLeader.role === 'leader' && stFollower.role === 'follower' && noLoop === true,
      'two real tabs: one leader, one follower with no Long-Poll loop', `leader=${stLeader.role} follower=${stFollower.role} followerNoLoop=${String(noLoop)}`);

    // Arm a tight in-page watcher that records when the follower becomes leader.
    await pageC.evaluate(`(() => {
      window.__leaderAt = 0;
      window.__leaderWatch = setInterval(() => {
        try {
          if (window.__dshNotify.state().role === 'leader') {
            window.__leaderAt = Date.now();
            clearInterval(window.__leaderWatch);
          }
        } catch (e) {}
      }, 5);
      return true;
    })()`);
    const t0 = Date.now();
    await pageB.close();
    const becameLeader = await pageC.waitFor('window.__dshNotify.state().role === "leader"', { timeoutMs: 5000 });
    const roleAt = await pageC.evaluate('window.__leaderAt');
    const took = typeof roleAt === 'number' && roleAt > 0 ? roleAt - t0 : Number.POSITIVE_INFINITY;
    const connected = await pageC.waitFor('window.__dshNotify.state().pollPhase === "connected" && window.__dshNotify.parts.longPoll !== null', { timeoutMs: 5000 });
    const stC = await stateOf(pageC);
    check('C2', becameLeader && connected && Number.isFinite(took) && took < 1000 && stC.pollPhase === 'connected',
      'closing the leader tab promotes the follower to leader in < 1000 ms and it starts polling', `took=${String(took)}ms role=${stC.role} pollPhase=${stC.pollPhase} longPoll=${String(await pageC.evaluate('window.__dshNotify.parts.longPoll !== null'))}`);

    const constructedBefore = await pageC.evaluate('window.__notifySpy.constructed');
    const res = await trigger(pageC, { kind: 'approval' });
    const shown = await pageC.waitFor(`window.__notifySpy.constructed === ${Number(constructedBefore) + 1}`, { timeoutMs: 5000 });
    const inst = await lastInstance(pageC);
    const stAfter = await stateOf(pageC);
    check('C3', res.body?.ok === true && shown && inst?.hasOnclick === true && stAfter.lastEventSeq === res.body?.seq && stAfter.role === 'leader',
      'the promoted leader delivers the next event as a real Notification', `seq=${String(res.body?.seq)} constructed=${String(constructedBefore)}->${String(await pageC.evaluate('window.__notifySpy.constructed'))} title=${JSON.stringify(inst?.title)}`);
  }

  /* ============================================================ D: unknown-host self-check */
  {
    const st = await stateOf(pageC);
    check('D1', st.hostVersion === developmentHost && Array.isArray(st.supportedHosts) && st.supportedHosts.includes(developmentHost) && st.compatHint === null && st.malformedEvents === 0,
      'the real 0.4.0-rc.1 host: hostVersion === supported, compatHint null, malformedEvents 0', `hostVersion=${JSON.stringify(st.hostVersion)} supportedHosts=${JSON.stringify(st.supportedHosts)} compatHint=${JSON.stringify(st.compatHint)} malformedEvents=${String(st.malformedEvents)}`);
    const opened = await openNotificationsSettings(pageC);
    const facts = await readDiagFacts(pageC);
    check('D2', opened.ok === true && facts.found === true && facts.expanded === true && facts.compat === null && facts.permission !== null && facts.permission.text !== '',
      'the developer panel expands on the real host and renders no unknown-host banner (no false positive)', `expanded=${String(facts.expanded)} cards=${JSON.stringify(facts.cardTitles)} compat=${JSON.stringify(facts.compat)} permission=${JSON.stringify(facts.permission?.text)}`);
    await closeSettings(pageC);
  }
  await pageC.close();

  // Simulated newer host: /health reports hostVersion 0.5.0 (supported: 0.4.0-rc.1) and the
  // first three /events responses carry one malformed event each; everything else is the
  // real isolated host.
  const pageD = await browser.newPage();
  await pageD.addInitScript(SPY_INIT);
  const fakeBoot = 'verify-phase4-unknown-host';
  let eventsServed = 0;
  let healthServed = 0;
  let focusMode = false;
  let failFocus = true;
  let focusRequests = 0;
  pageD.on('Fetch.requestPaused', (params) => {
    const url = params.request.url;
    const fulfill = (payload, responseCode = 200) => pageD.send('Fetch.fulfillRequest', {
      requestId: params.requestId,
      responseCode,
      responseHeaders: [{ name: 'content-type', value: 'application/json' }, { name: 'cache-control', value: 'no-store' }],
      body: Buffer.from(JSON.stringify(payload)).toString('base64'),
    }).catch(() => {});
    if (url.includes('/api/dsh-notify/health')) {
      healthServed += 1;
      fulfill({ ok: true, version: pkg.version, platform: process.platform, desktop: false, bootId: fakeBoot, seq: 0, pendingCount: 0, faults: [], hostVersion: '0.5.0', supportedHosts: [developmentHost] });
      return;
    }
    if (url.includes('/api/dsh-notify/events')) {
      eventsServed += 1;
      if (eventsServed <= 3) {
        fulfill({ bootId: fakeBoot, seq: 0, pendingCount: 0, events: [{ bogus: true }] });
        return;
      }
    }
    if (url.includes('/api/dsh-notify/focus') && focusMode) {
      focusRequests += 1;
      if (failFocus) {
        fulfill({ ok: false, error: { code: 'E_NOT_IMPLEMENTED', message: 'simulated legacy host' } }, 501);
        return;
      }
    }
    pageD.send('Fetch.continueRequest', { requestId: params.requestId }).catch(() => {});
  });
  await pageD.send('Fetch.enable', { patterns: [
    { urlPattern: '*/api/dsh-notify/health*', requestStage: 'Request' },
    { urlPattern: '*/api/dsh-notify/events*', requestStage: 'Request' },
  ] });
  await pageD.goto(`${base}/?token=${baseToken}`);
  await pageD.waitFor('window.__dshNotify && window.__dshNotify.ready === true', { timeoutMs: 30000 });
  await pageD.bringToFront();
  {
    const hinted = await pageD.waitFor('window.__dshNotify.state().compatHint === "unknown-host"', { timeoutMs: 20000 });
    const st = await stateOf(pageD);
    check('D3', hinted === true && st.hostVersion === '0.5.0' && Array.isArray(st.supportedHosts) && st.supportedHosts.includes(developmentHost) && st.malformedEvents >= 3 && eventsServed >= 3,
      'newer host (0.5.0) + 3 consecutive malformed events flips compatHint to unknown-host', `compatHint=${JSON.stringify(st.compatHint)} hostVersion=${JSON.stringify(st.hostVersion)} malformedEvents=${String(st.malformedEvents)} eventsServed=${String(eventsServed)} healthServed=${String(healthServed)} role=${st.role}`);
    const opened = await openNotificationsSettings(pageD);
    const facts = await readDiagFacts(pageD);
    const hintOk = facts.compat !== null && facts.compat.visible === true && facts.compat.role === 'status'
      && (facts.compat.text.includes('较新的 DSH 宿主版本') || facts.compat.text.includes('A newer DSH host version'));
    check('D4', opened.ok === true && facts.found === true && hintOk && !facts.compat.text.includes('settings.'),
      'the top banner renders the gentle unknown-host compatibility hint', `cards=${JSON.stringify(facts.cardTitles)} compat=${JSON.stringify(facts.compat?.text)} role=${String(facts.compat?.role)}`);
    await closeSettings(pageD);
  }
  await pageD.send('Fetch.disable');

  /* ============================================================ E: /focus + ClickHandler */
  {
    const focusText = await pageD.evaluate(`(async () => {
      const call = () => fetch('/api/dsh-notify/focus', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
      const a = await call();
      const b = await call();
      return JSON.stringify({ a, b });
    })()`);
    const focusFacts = JSON.parse(focusText);
    const fa = focusFacts.a;
    const fb = focusFacts.b;
    // Platform contract of lib/focus.js: darwin raises through `open dsh://open`
    // (method:'dsh-url'; raised:true unless the spawn failed), linux/freebsd stay
    // renderer-only, and win32 without the Desktop shell answers not-desktop.
    const focusExpect = process.platform === 'darwin'
      ? (fa.body?.method === 'dsh-url' && (fa.body?.raised === true || (fa.body?.raised === false && fa.body?.reason === 'spawn-failed')))
      : process.platform === 'win32'
        ? (fa.body?.raised === false && fa.body?.method === 'none' && fa.body?.reason === 'not-desktop')
        : (fa.body?.raised === false && fa.body?.method === 'renderer' && fa.body?.reason === 'renderer-only');
    const focusOk = fa.status === 200 && fa.body?.ok === true && fa.body?.platform === process.platform && fa.body?.desktop === false && focusExpect;
    const focusExpectLabel = process.platform === 'darwin'
      ? "method:'dsh-url' (raised:true, or raised:false with reason:'spawn-failed')"
      : process.platform === 'win32'
        ? '{ ok, raised:false, method:none, reason:not-desktop }'
        : "{ ok, raised:false, method:'renderer', reason:'renderer-only' }";
    check('E1', focusOk && JSON.stringify(fb.body) === JSON.stringify(fa.body),
      `POST /focus answers 200 ${focusExpectLabel} idempotently on this platform`, `status=${String(fa.status)} body=${JSON.stringify(fa.body)} again=${JSON.stringify(fb.body)}`);

    // ClickHandler: simulate a Windows renderer and a legacy Host answering 501 to /focus.
    focusMode = true;
    await pageD.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/dsh-notify/focus*', requestStage: 'Request' }] });
    await pageD.evaluate(`(() => {
      try {
        Object.defineProperty(navigator, 'platform', { configurable: true, get: () => 'Win32' });
      } catch (e) {}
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
    const constructedBefore = await pageD.evaluate('window.__notifySpy.constructed');
    const res = await trigger(pageD, { kind: 'approval' });
    const shown = await pageD.waitFor(`window.__notifySpy.constructed === ${Number(constructedBefore) + 1}`, { timeoutMs: 5000 });
    const inst = await lastInstance(pageD);
    const clicked = await readJson(pageD, `(() => { const n = window.__notifySpy.instances[${Number(inst?.id ?? -1)}]; try { n.onclick(); return { ok: true }; } catch (e) { return { ok: false, error: String(e) }; } })()`);
    for (let i = 0; i < 40 && focusRequests === 0; i += 1) await sleep(25);
    await sleep(200);
    const calls = await readJson(pageD, 'window.__openSessionCalls');
    const focusCalls = await pageD.evaluate('window.__focusCalls');
    const notes = await readJson(pageD, 'window.__dshNotify.notes.slice()');
    const exceptions = pageD.exceptions.slice();
    check('E2', res.body?.ok === true && shown && clicked.ok === true && Array.isArray(calls) && calls.length === 0 && focusCalls >= 1,
      'spied onclick() on the synthetic test notice calls window.focus() and never uiWorkspace.openSession(sessionId), with zero exceptions', `calls=${JSON.stringify(calls)} focusCalls=${String(focusCalls)} clicked=${JSON.stringify(clicked)}`);
    check('E3', focusRequests >= 1 && notes.includes('focus-request-failed') && exceptions.length === 0,
      'with a Windows-like navigator the click handler POSTs /focus and swallows the simulated 501 silently (diagnostic note only, no uncaught exception)', `focusRequests=${String(focusRequests)} notes=[${notes.join(',')}] exceptions=${JSON.stringify(exceptions)}`);
    await pageD.send('Fetch.disable');
  }

  /* ============================================================ zero console errors / exceptions */
  {
    const pages = [
      ['page1 (restart self-heal)', page1],
      ['pageB (permission denied)', pageB],
      ['pageC (leader failover + real host)', pageC],
      ['pageD (unknown host + /focus)', pageD],
    ];
    for (const [label, page] of pages) {
      const errs = page.consoleErrors.slice();
      const exc = page.exceptions.slice();
      check(`Z-${label.split(' ')[0]}`, errs.length === 0 && exc.length === 0, `${label}: zero console errors and zero uncaught exceptions`, `consoleErrors=${JSON.stringify(errs)} exceptions=${JSON.stringify(exc)}`);
    }
  }

  /* ---------------- summary */
  const failed = results.filter((r) => !r.ok);
  const passed = results.length - failed.length;
  exitCode = failed.length === 0 ? 0 : 1;
  console.log(`verify-phase4: RESULT ${exitCode === 0 ? 'PASS' : 'FAIL'} (${String(passed)}/${String(results.length)} checks passed)`);
  for (const f of failed) console.error(`verify-phase4: FAILED ${f.id} ${f.label} — ${f.detail}`);
} catch (error) {
  console.error(`verify-phase4: ERROR ${error?.stack ?? error}`);
  exitCode = 1;
} finally {
  await teardown();
}
process.exit(exitCode);
