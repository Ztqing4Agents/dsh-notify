#!/usr/bin/env node
/**
 * Phase 3 real-host compatibility suite: boots a real `dsh web --no-open --port 0` from
 * the installed DeepSeek Harness app.asar against an ISOLATED temporary DSH_HOME
 * (`mkdtemp`), with a profile that bundles `@ztqing4agents/dsh-notify` (symlinked to
 * this repository root), opens headless Chrome through the zero-dependency CDP client,
 * and runs the full acceptance gate:
 *
 *   H1  host version: the asar host version equals `--host` (default: developmentHost);
 *   H2  GET /api/dsh-notify/health -> 200 with ok/version/platform/desktop/bootId/seq/
 *       pendingCount/faults/hostVersion/supportedHosts of the right types;
 *   H3  the plugin is active (not disabled): runtime ready + leader, no boot notes, no
 *       plugin-disabled fault, host output free of dsh-notify load errors;
 *   H4  zero console errors / uncaught exceptions across the run;
 *   H5  zero module-table errors (host output + page console) and no diagnostic notes;
 *   H6  route guards: X-Forwarded-For / CF-Connecting-IP -> 403, DELETE -> 405, bad
 *       Origin write -> 403, dsh-app://app and same-origin writes -> 200, /focus -> 200
 *       renderer-only no-op on non-Windows,
 *       /events /presence /test /settings reachable and validated;
 *   H7  GET /settings -> schema-1 document with every default field (incl. events.burst);
 *   H8  the client entry was loaded by the host (window.__dshNotify ready) and the
 *       Notification options carry no icon key (with N1);
 *   H9  Plugins -> `@ztqing4agents/dsh-notify` -> Settings renders completely (7 switches,
 *       3 sound tabs, idle input, muted list, test buttons, 4 diagnostics fields), all
 *       visible; the global Settings dialog sidebar no longer lists a dsh-notify section;
 *   H10 toggling the master switch and privacy mode persists through POST /settings,
 *       survives Page.reload() and re-opening the plugin detail Settings tab; the session
 *       context-menu mute row really renders on a real session row (right-click ->
 *       role=menuitem -> click -> mutedSessionIds persisted to settings.json -> reopen
 *       -> label flips to Unmute -> click -> removed from settings.json);
 *   H11 dark theme: Emulation.setEmulatedMedia prefers-color-scheme: dark -> host sets
 *       body[data-ds-dark-theme]; the plugin config section resolves to --dsw-alias-bg-base
 *       dark, group labels to --dsw-alias-label-primary dark; no visible element inside
 *       the section has a white effective background;
 *   H12 700px viewport: no horizontal overflow / clipped control in the plugin detail;
 *   N1-N6 the Phase 2 delivery gate (icon red line, sound mutex, auto withdraw, click
 *       to open session, single leader + badge sync, on-demand idle gate).
 *
 * Isolation: NEVER touches `~/.dsh`. `DSH_HOME` is a fresh temp dir; the host is
 * spawned detached (own process group) and the whole group is killed on teardown;
 * Chrome runs with a throwaway profile; temp dirs are removed unless `--keep`.
 *
 * Exit codes: 0 PASS, 1 FAIL / usage error, 2 environment missing (no app binary/Chrome).
 *
 * Usage: node scripts/test-compat.mjs [--host <version>] [--keep] [--verbose]
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { launchBrowser } from './cdp.mjs';
import { HOST_ASAR, readAsarJson } from './asar-read.mjs';
import { developmentHost, supportedHosts } from './hosts.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const APP_BIN = process.env.DSH_APP_BIN ?? '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness';
const DSH_BIN = `${HOST_ASAR}/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js`;
const BASE_BUNDLES = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'];
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const PKG_NAME = pkg.name;
const ROUTE = '/api/dsh-notify';

const USAGE = [
  'usage: node scripts/test-compat.mjs [--host <version>] [--keep] [--verbose]',
  `  --host <version>  host version to verify, one of: ${supportedHosts.join(', ')} (default ${developmentHost})`,
  '  --keep            keep the isolated temp DSH_HOME and print its path',
  '  --verbose         print extra diagnostics',
].join('\n');

const argv = process.argv.slice(2);
const KEEP = argv.includes('--keep');
const VERBOSE = argv.includes('--verbose');
let hostArg;
for (let index = 0; index < argv.length; index += 1) {
  const arg = argv[index];
  if (arg === '--keep' || arg === '--verbose') continue;
  if (arg === '--host') {
    hostArg = argv[index + 1];
    index += 1;
    if (hostArg === undefined || hostArg.startsWith('--')) hostArg = '';
    continue;
  }
  console.error(`test-compat: unknown argument ${JSON.stringify(arg)}\n${USAGE}`);
  process.exit(1);
}
if (hostArg !== undefined && !supportedHosts.includes(hostArg)) {
  console.error(`test-compat: --host ${JSON.stringify(hostArg)} is not in supportedHosts (${supportedHosts.join(', ')})\n${USAGE}`);
  process.exit(1);
}
const declaredHost = hostArg ?? developmentHost;

// DSH_BIN lives inside app.asar (an archive, not a real directory), so only the app binary is checked here.
if (!existsSync(APP_BIN)) {
  console.error(`test-compat: SKIP - host not found (APP_BIN=${APP_BIN}, DSH_BIN=${DSH_BIN})`);
  process.exit(2);
}
const CHROME = process.env.CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
if (!existsSync(CHROME)) {
  console.error(`test-compat: SKIP - Chrome not found (CHROME_BIN=${CHROME})`);
  process.exit(2);
}

/* ------------------------------------------------------------------ reporting */

const results = [];
/**
 * Record one assertion.
 * @param {string} id - assertion id (H1.1 ... N6.7).
 * @param {boolean} ok - whether it passed.
 * @param {string} label - human-readable statement.
 * @param {string} [detail] - observed value.
 * @returns {boolean} ok.
 */
function check(id, ok, label, detail = '') {
  results.push({ id, ok, label, detail });
  const line = `${ok ? 'PASS' : 'FAIL'} ${id} ${label}${detail === '' ? '' : ` - ${detail}`}`;
  if (ok) console.log(`test-compat: ${line}`);
  else console.error(`test-compat: ${line}`);
  return ok;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const verbose = (...parts) => {
  if (VERBOSE) console.log('test-compat:   ', ...parts);
};

/* ------------------------------------------------------------------ teardown state */

let home = null;
let host = null;
let browser = null;
let tornDown = false;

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
      console.log(`test-compat: --keep left the isolated DSH_HOME at ${current}`);
    } else {
      try {
        rmSync(current, { recursive: true, force: true });
      } catch (error) {
        console.error(`test-compat: failed to remove temp DSH_HOME ${current}: ${error.message}`);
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

function provisionHome() {
  const created = mkdtempSync(join(tmpdir(), 'dsh-notify-compat-'));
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
 * @returns {Promise<{status: number, headers: Record<string, unknown>, text: string, body: any}>} response.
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

/**
 * Open one tab on the app URL with the spy init script installed. The probe helpers
 * below live on the page under `window.__compat` (test-only, never part of the plugin).
 */
let baseToken = '';
async function openTab(base) {
  const page = await browser.newPage();
  await page.addInitScript(SPY_INIT);
  await page.goto(`${base}/?token=${baseToken}`);
  await page.waitFor('window.__dshNotify && window.__dshNotify.ready === true', { timeoutMs: 30000 });
  return page;
}

async function readJson(page, expression) {
  const text = await page.evaluate(`JSON.stringify(${expression})`);
  return JSON.parse(text);
}

async function stateOf(page) {
  return readJson(page, 'window.__dshNotify.state()');
}

async function lastInstance(page) {
  return readJson(page, `(() => { const s = window.__notifySpy; const n = s.instances[s.instances.length - 1]; return n === undefined ? null : { id: n.id, title: n.title, keys: Object.keys(n.options), options: n.options, iconIn: ('icon' in n.options), closed: n.closed, closeCalls: n.closeCalls, hasOnclick: typeof n.onclick === 'function' }; })()`);
}

/** Click the centre of one element matched by an in-page expression yielding an Element. */
async function cdpClickAt(page, x, y, button = 'left') {
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await sleep(60);
  await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, buttons: button === 'right' ? 2 : 1, clickCount: 1 });
  await sleep(60);
  await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, buttons: 0, clickCount: 1 });
}

/**
 * Scroll an in-page element into view and click its centre with real CDP mouse events.
 * @returns {Promise<{clicked: boolean, x?: number, y?: number}>} click facts.
 */
async function realClick(page, elementExpression) {
  const point = await readJson(page, `(() => {
    const el = (${elementExpression});
    if (!el) return { found: false };
    el.scrollIntoView({ block: 'center', inline: 'nearest' });
    const r = el.getBoundingClientRect();
    return { found: true, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: r.width, h: r.height, vw: window.innerWidth, vh: window.innerHeight };
  })()`);
  if (point.found !== true) return { clicked: false };
  const x = Math.min(Math.max(point.x, 2), point.vw - 2);
  const y = Math.min(Math.max(point.y, 2), point.vh - 2);
  await cdpClickAt(page, x, y);
  return { clicked: true, x, y, w: point.w, h: point.h };
}

/**
 * Dismiss the fresh-profile overlays that make the shell inert: the preview notice
 * ("继续" / "Continue") and the first-run onboarding dialog (close button). Nothing is
 * persisted outside the isolated home.
 */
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

/**
 * Open Plugins -> `@ztqing4agents/dsh-notify` -> Settings tab.
 *
 * The global Settings dialog is opened first so H9.7 can assert that its left
 * navigation no longer lists the plugin, then dismissed before navigating to
 * the plugin detail page.
 */
async function openNotificationsSettings(page) {
  await dismissOverlays(page);
  // 1. Inspect the global Settings dialog sidebar (the retired settings.section seat).
  const globalOpened = await page.evaluate(`(() => {
    const dialog = document.querySelector('[data-shortcut-modal="settings"]');
    if (dialog !== null) return 'already-open';
    const trigger = [...document.querySelectorAll('button[aria-label]')].find((b) => /^(设置|Settings)$/.test((b.getAttribute('aria-label') || '').trim()));
    if (trigger) { trigger.click(); return 'trigger'; }
    const account = [...document.querySelectorAll('button[aria-label]')].find((b) => /账号菜单|Account|account/i.test(b.getAttribute('aria-label') || ''));
    if (account) { account.click(); return 'account'; }
    return 'none';
  })()`);
  await sleep(900);
  if (globalOpened === 'account') {
    const entry = await page.evaluate(`(() => {
      const items = [...document.querySelectorAll('[role="menuitem"]')];
      const b = items.find((x) => /^(设置|Settings)(\\s|$)/.test((x.innerText || '').trim()));
      if (b) { b.click(); return 'clicked'; }
      return 'none:' + items.map((x) => (x.innerText || '').split('\\n')[0]).join('|');
    })()`);
    verbose('account menu settings entry', entry);
  }
  const dialogUp = await page.waitFor('document.querySelector(\'[data-shortcut-modal="settings"]\') !== null', { timeoutMs: 5000 });
  let globalSidebar = { dialogFound: false, labels: [], hasDshNotify: false };
  if (dialogUp) {
    globalSidebar = await page.evaluate(`(() => {
      const dialog = document.querySelector('[data-shortcut-modal="settings"]');
      const nav = dialog ? dialog.querySelector('nav') : null;
      const labels = nav ? [...nav.querySelectorAll('button')].map((b) => (b.innerText || '').trim()).filter(Boolean) : [];
      return { dialogFound: true, labels, hasDshNotify: labels.some((t) => /^(通知|Notifications|dsh-notify)$/i.test(t) || /dsh-notify/i.test(t)) };
    })()`);
    verbose('global settings sidebar', JSON.stringify(globalSidebar));
    await closeSettings(page);
  }

  // 2. Click the Plugins panel row in the left sidebar.
  const pluginsClicked = await page.evaluate(`(() => {
    const buttons = [...document.querySelectorAll('button[aria-label]')];
    const target = buttons.find((b) => /^(插件|Plugins)$/.test((b.getAttribute('aria-label') || '').trim()));
    if (!target) return 'none:' + buttons.map((b) => (b.getAttribute('aria-label') || '').trim()).filter(Boolean).slice(0, 20).join('|');
    target.click();
    return 'clicked';
  })()`);
  verbose('plugins panel click', pluginsClicked);
  const panelUp = await page.waitFor('document.querySelector(\'[data-plugin-panel]\') !== null', { timeoutMs: 8000 });
  if (!panelUp) {
    const navDump = await readJson(page, `({ labels: [...document.querySelectorAll('nav button')].map((b) => (b.getAttribute('aria-label') || b.innerText || '').trim()).filter(Boolean).slice(0, 30), panels: document.querySelectorAll('[data-plugin-panel]').length })`);
    verbose('plugins panel missing', JSON.stringify(navDump));
    return { ok: false, stage: 'plugins-panel', pluginsClicked, globalOpened, globalSidebar, navDump };
  }
  await page.waitFor('document.querySelectorAll(\'[data-plugin-package]\').length > 0', { timeoutMs: 10000 });

  // 3. Open the installed plugin's detail page via its list entry.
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
  if (!detailUp) return { ok: false, stage: 'plugin-detail', pluginsClicked, rowClicked, globalOpened, globalSidebar };

  // 4. Ensure the Settings tab is selected (the host defaults to it).
  const tabClicked = await page.evaluate(`(() => {
    const detail = document.querySelector('[data-plugin-detail="@ztqing4agents/dsh-notify"]');
    const tabs = detail ? [...detail.querySelectorAll('[role="tab"]')] : [];
    const settings = tabs.find((t) => /^(设置|Settings)$/.test((t.innerText || '').trim()));
    if (!settings) return 'none:' + tabs.map((t) => (t.innerText || '').trim()).join('|');
    if (settings.getAttribute('aria-selected') !== 'true') settings.click();
    return 'clicked';
  })()`);
  const sectionUp = await page.waitFor('document.querySelector(\'[data-dsh-notify-settings]\') !== null', { timeoutMs: 8000 });
  if (!sectionUp) return { ok: false, stage: 'section', pluginsClicked, rowClicked, tabClicked, globalOpened, globalSidebar };
  return { ok: true, opened: 'plugin-detail', pluginsClicked, rowClicked, tabClicked, globalOpened, globalSidebar };
}

/** Close the global Settings dialog (Escape). */
async function closeSettings(page) {
  await page.bringToFront();
  await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
  await page.waitFor('document.querySelector(\'[data-shortcut-modal="settings"]\') === null', { timeoutMs: 4000 });
  await sleep(250);
}

/** Raw GET /settings (no cookies needed: the route is anonymous + loopback fenced). */
async function serverSettings(port, origin) {
  const res = await raw(port, 'GET', `${ROUTE}/settings`, { headers: { origin } });
  return { status: res.status, body: res.body };
}

/** Poll GET /settings until predicate(body) is true. */
async function waitServerSettings(port, origin, predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const res = await serverSettings(port, origin);
    last = res.body;
    if (res.status === 200 && predicate(res.body)) return { ok: true, body: res.body };
    await sleep(120);
  }
  return { ok: false, body: last };
}

/** Read the persisted settings.json of the isolated home. */
function diskSettings() {
  try {
    return JSON.parse(readFileSync(join(home, 'dsh-notify', 'settings.json'), 'utf8'));
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ main */

let exitCode = 1;

try {
  /* ============================================================ H1 host version */
  const hostPkg = readAsarJson(HOST_ASAR, 'dsh/node_modules/@deepseek-ai/dsh/package.json');
  const asarHostVersion = typeof hostPkg?.version === 'string' ? hostPkg.version : String(hostPkg?.version ?? 'unknown');
  check('H1', asarHostVersion === declaredHost, 'installed app.asar host version equals --host', `asar=${asarHostVersion} declared=${declaredHost}`);
  if (asarHostVersion !== declaredHost) {
    console.error(`test-compat: host version mismatch (asar ${asarHostVersion} !== --host ${declaredHost}); refusing to continue`);
    throw new Error('host version mismatch');
  }

  const provisioned = provisionHome();
  home = provisioned.home;
  console.log(`test-compat: isolated DSH_HOME=${home} (host ${declaredHost}, plugin ${PKG_NAME}@${pkg.version})`);

  host = startHost(home);
  const { base, port, token } = await waitForUrl(host);
  baseToken = token;
  const origin = `http://127.0.0.1:${String(port)}`;
  console.log(`test-compat: host up on 127.0.0.1:${String(port)}`);

  /* ============================================================ H2 /health */
  const health = await raw(port, 'GET', `${ROUTE}/health`, { headers: { origin } });
  const hb = health.body;
  const healthFieldsOk = health.status === 200 && hb?.ok === true
    && typeof hb?.version === 'string' && hb.version === pkg.version
    && typeof hb?.platform === 'string' && hb.platform !== ''
    && typeof hb?.desktop === 'boolean'
    && typeof hb?.bootId === 'string' && hb.bootId !== ''
    && typeof hb?.seq === 'number' && typeof hb?.pendingCount === 'number'
    && Array.isArray(hb?.faults) && hb.faults.every((f) => typeof f === 'string')
    && (hb?.hostVersion === null || typeof hb?.hostVersion === 'string')
    && Array.isArray(hb?.supportedHosts) && hb.supportedHosts.includes(declaredHost);
  check('H2', healthFieldsOk, 'GET /api/dsh-notify/health -> 200 with ok/version/platform/desktop/bootId/seq/pendingCount/faults/hostVersion/supportedHosts', `status=${String(health.status)} version=${String(hb?.version)} platform=${String(hb?.platform)} desktop=${String(hb?.desktop)} hostVersion=${JSON.stringify(hb?.hostVersion)} supportedHosts=${JSON.stringify(hb?.supportedHosts)} bootId=${String(hb?.bootId).slice(0, 8)}... seq=${String(hb?.seq)} faults=[${(hb?.faults ?? []).join(',')}]`);
  const bootId = hb?.bootId;
  const bootSeq = typeof hb?.seq === 'number' ? hb.seq : 0;

  /* ============================================================ H6 route guards (raw HTTP) */
  {
    const o = { origin };
    const xff = await raw(port, 'GET', `${ROUTE}/health`, { headers: { origin, 'x-forwarded-for': '203.0.113.7' } });
    const cf = await raw(port, 'GET', `${ROUTE}/health`, { headers: { origin, 'cf-connecting-ip': '203.0.113.7' } });
    check('H6.1', xff.status === 403 && cf.status === 403, 'proxy headers X-Forwarded-For / CF-Connecting-IP -> 403', `xff=${String(xff.status)} cf=${String(cf.status)}`);
    const del = await raw(port, 'DELETE', `${ROUTE}/health`, { headers: o });
    check('H6.2', del.status === 405 && typeof del.headers.allow === 'string' && del.headers.allow.includes('GET'), 'undeclared method DELETE /health -> 405 with Allow: GET', `status=${String(del.status)} allow=${String(del.headers.allow)}`);
    const badOrigin = await raw(port, 'POST', `${ROUTE}/settings`, { headers: { origin: 'http://evil.example' }, body: { privacyMode: true } });
    check('H6.3', badOrigin.status === 403 && badOrigin.body?.ok === false, 'write with foreign Origin -> 403', `status=${String(badOrigin.status)} code=${String(badOrigin.body?.error?.code)}`);
    const appOrigin = await raw(port, 'POST', `${ROUTE}/settings`, { headers: { origin: 'dsh-app://app' }, body: { keepOnReturn: true } });
    const sameOrigin = await raw(port, 'POST', `${ROUTE}/settings`, { headers: o, body: { keepOnReturn: false } });
    check('H6.4', appOrigin.status === 200 && appOrigin.body?.keepOnReturn === true && sameOrigin.status === 200 && sameOrigin.body?.keepOnReturn === false, 'writes from dsh-app://app and the same origin -> 200 and land', `app=${String(appOrigin.status)} same=${String(sameOrigin.status)}`);
    const focus = await raw(port, 'POST', `${ROUTE}/focus`, { headers: o, body: {} });
    const focusAgain = await raw(port, 'POST', `${ROUTE}/focus`, { headers: o, body: {} });
    const focusOk = process.platform === 'win32'
      ? focus.status === 200 && focus.body?.ok === true && focus.body?.raised === false && focus.body?.desktop === false && focus.body?.method === 'none' && focus.body?.reason === 'not-desktop'
      : focus.status === 200 && focus.body?.ok === true && focus.body?.raised === false && focus.body?.desktop === false && focus.body?.method === 'renderer' && focus.body?.reason === 'renderer-only';
    check('H6.5', focusOk && JSON.stringify(focusAgain.body) === JSON.stringify(focus.body), 'POST /focus -> 200 idempotent no-op (macOS/Linux: raised:false method:renderer reason:renderer-only)', `status=${String(focus.status)} body=${JSON.stringify(focus.body)}`);
    const events = await raw(port, 'GET', `${ROUTE}/events?after=${String(bootSeq)}&boot=${encodeURIComponent(bootId)}&timeout=0`, { headers: o });
    check('H6.6', events.status === 200 && Array.isArray(events.body?.events) && events.body?.bootId === bootId, 'GET /events?after=<seq>&boot=<bootId>&timeout=0 -> 200 empty envelope', `status=${String(events.status)} seq=${String(events.body?.seq)} events=${Array.isArray(events.body?.events) ? events.body.events.length : 'n/a'}`);
    const presence = await raw(port, 'POST', `${ROUTE}/presence`, { headers: o, body: { windowId: 'compat-probe', focused: false, activeSessionId: null } });
    check('H6.7', presence.status === 200 && presence.body?.ok === true, 'POST /presence -> 200 ok', `status=${String(presence.status)} ok=${String(presence.body?.ok)}`);
    const badTest = await raw(port, 'POST', `${ROUTE}/test`, { headers: o, body: { kind: 'nope' } });
    const badSettings = await raw(port, 'POST', `${ROUTE}/settings`, { headers: o, body: { idleAwayMinutes: 999 } });
    check('H6.8', badTest.status === 400 && badSettings.status === 422 && badSettings.body?.error?.code === 'E_INVALID_SETTINGS', 'POST /test bad kind -> 400; POST /settings invalid -> 422 E_INVALID_SETTINGS', `test=${String(badTest.status)} settings=${String(badSettings.status)} code=${String(badSettings.body?.error?.code)}`);
    const noAuth = await raw(port, 'GET', `${ROUTE}/settings`, { headers: { origin } });
    check('H6.9', noAuth.status === 200 && noAuth.body?.schemaVersion === 1, 'anonymous loopback GET /settings -> 200 (host auth token not required)', `status=${String(noAuth.status)} schemaVersion=${String(noAuth.body?.schemaVersion)}`);
  }

  /* ============================================================ H7 settings schema */
  {
    const res = await serverSettings(port, origin);
    const s = res.body ?? {};
    const events = s.events ?? {};
    const expected = {
      schemaVersion: 1, enabled: true, completedPolicy: 'background', idleAwayMinutes: 3, keepOnReturn: false,
      privacyMode: false, soundMode: 'system', badgeEnabled: true, muteSubagents: true,
    };
    const fieldsOk = Object.entries(expected).every(([k, v]) => s[k] === v);
    const eventsOk = ['approval', 'choice', 'input', 'failed', 'completed', 'burst'].every((k) => events[k] === true);
    const mutedOk = Array.isArray(s.mutedSessionIds) && s.mutedSessionIds.length === 0;
    check('H7', res.status === 200 && fieldsOk && eventsOk && mutedOk, 'GET /settings -> schema-1 document with every default field (events incl. burst)', `status=${String(res.status)} fields=${fieldsOk} events=${JSON.stringify(events)} muted=${JSON.stringify(s.mutedSessionIds)}`);
  }

  /* ============================================================ browser + N1–N6 (Phase 2 gate) */
  browser = await launchBrowser();
  await browser.grantNotifications(origin);

  /* ============================================================ page 1 (leader) */
  const page1 = await openTab(`${base}`);
  await page1.bringToFront();
  await page1.waitFor('window.__dshNotify.state().role === "leader"', { timeoutMs: 10000 });
  const s0 = await stateOf(page1);
  const notes0 = await readJson(page1, 'window.__dshNotify.notes.slice()');
  check('N1.0', s0.role === 'leader' && s0.ready === true && notes0.length === 0, 'tab 1 boots the client bundle, becomes leader, zero diagnostics notes', `role=${s0.role} pending=${String(s0.pendingCount)} notes=[${notes0.join(',')}]`);

  /* ============================================================ H3 + H8 client loaded by host */
  {
    const hasDiag = await page1.evaluate('typeof window.__dshNotify === "object" && typeof window.__dshNotify.state === "function" && typeof window.__dshNotify.parts === "object"');
    const healthAfter = await raw(port, 'GET', `${ROUTE}/health`, { headers: { origin } });
    const pluginFault = (healthAfter.body?.faults ?? []).some((f) => /disabled|dsh-notify/i.test(f));
    // `role === 'leader'` is reported as soon as the lock is granted, before the first
    // Long-Poll /health round trip flips pollPhase to 'connected'. Wait for the phase with
    // a bounded budget so H8.1 never races the first health response; the assertion below
    // still requires pollPhase === 'connected'.
    const connected = await page1.waitFor('window.__dshNotify.state().pollPhase === "connected"', { timeoutMs: 10000 });
    const s = await stateOf(page1);
    check('H3', hasDiag === true && s.ready === true && s.role === 'leader' && pluginFault === false && notes0.length === 0, 'plugin client is active (not disabled): runtime ready + leader, no disabled fault, no boot notes', `diag=${String(hasDiag)} ready=${String(s.ready)} role=${String(s.role)} faults=[${(healthAfter.body?.faults ?? []).join(',')}]`);
    check('H8.1', connected === true && s.settings.events.burst === true && s.pollPhase === 'connected' && s.permission === 'granted' && s.locale !== undefined, 'client schema carries events.burst and the runtime diagnostics are live (pollPhase connected, permission granted)', `connected=${String(connected)} burst=${String(s.settings.events.burst)} pollPhase=${String(s.pollPhase)} permission=${String(s.permission)} locale=${String(s.locale)}`);
  }

  /** Trigger one synthetic Host notice from inside the page. */
  async function trigger(page, body) {
    const text = await page.evaluate(`fetch(${JSON.stringify(`${ROUTE}/test`)}, { method: 'POST', headers: { 'content-type': 'application/json' }, body: ${JSON.stringify(JSON.stringify(body))} }).then((r) => r.text())`);
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { parsed = null; }
    return { text, body: parsed };
  }
  async function postSettings(page, patch) {
    const text = await page.evaluate(`fetch(${JSON.stringify(`${ROUTE}/settings`)}, { method: 'POST', headers: { 'content-type': 'application/json' }, body: ${JSON.stringify(JSON.stringify(patch))} }).then((r) => r.text())`);
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { parsed = null; }
    return { text, body: parsed };
  }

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
    check('H8.2', inst !== null && inst.iconIn === false && inst.options.icon === undefined && st.lastNotification !== null, 'the host-loaded client bundle constructs Notification without an icon key (merged with N1.2) and records the delivery', `iconIn=${String(inst?.iconIn)} lastNotification=${st.lastNotification === null ? 'null' : 'present'}`);
  }

  /* ---------------- N2 sound mutex */
  {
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

    await postSettings(page1, { soundMode: 'off' });
    const offLanded = await page1.waitFor('window.__dshNotify.state().settings.soundMode === "off"', { timeoutMs: 5000 });
    before = await page1.evaluate('window.__notifySpy.constructed');
    audioBefore = await readJson(page1, 'window.__audioSpy');
    res = await trigger(page1, { kind: 'failed' });
    await page1.waitFor(`window.__notifySpy.constructed >= ${before + 1}`, { timeoutMs: 5000 });
    inst = await lastInstance(page1);
    audioAfter = await readJson(page1, 'window.__audioSpy');
    check('N2.3', offLanded && res.body?.ok === true && inst.options.silent === true && audioAfter.started === audioBefore.started && audioAfter.contexts === audioBefore.contexts, 'soundMode=off: settings broadcast lands, silent=true and no audio', `silent=${String(inst.options.silent)} audioStarted=${String(audioAfter.started)} contexts=${String(audioAfter.contexts)}`);

    await postSettings(page1, { soundMode: 'custom' });
    const customLanded = await page1.waitFor('window.__dshNotify.state().settings.soundMode === "custom"', { timeoutMs: 5000 });
    before = await page1.evaluate('window.__notifySpy.constructed');
    audioBefore = await readJson(page1, 'window.__audioSpy');
    res = await trigger(page1, { kind: 'failed' });
    await page1.waitFor(`window.__notifySpy.constructed >= ${before + 1}`, { timeoutMs: 5000 });
    inst = await lastInstance(page1);
    audioAfter = await readJson(page1, 'window.__audioSpy');
    check('N2.4', customLanded && res.body?.ok === true && inst.options.silent === true && audioAfter.started === audioBefore.started + 1 && audioAfter.stops === audioBefore.stops + 1 && audioAfter.contexts === audioBefore.contexts + 1, 'soundMode=custom: silent=true and exactly one synthesized chime (one oscillator started and stopped)', `silent=${String(inst.options.silent)} started=${String(audioAfter.started)} stops=${String(audioAfter.stops)} contexts=${String(audioAfter.contexts)}`);

    await postSettings(page1, { soundMode: 'system' });
    await page1.waitFor('window.__dshNotify.state().settings.soundMode === "system"', { timeoutMs: 5000 });
  }

  /* ---------------- N3 auto withdraw */
  {
    let before = await page1.evaluate('window.__notifySpy.constructed');
    const res = await trigger(page1, { kind: 'approval', withdrawAfterMs: 120 });
    await page1.waitFor(`window.__notifySpy.constructed >= ${before + 1}`, { timeoutMs: 5000 });
    const inst = await lastInstance(page1);
    const closedOk = await page1.waitFor(`window.__notifySpy.instances[${inst.id}].closed === true`, { timeoutMs: 5000 });
    const closedInst = await readJson(page1, `(() => { const n = window.__notifySpy.instances[${inst.id}]; return { closed: n.closed, closeCalls: n.closeCalls }; })()`);
    check('N3.1', res.body?.ok === true && closedOk && closedInst.closed === true && closedInst.closeCalls === 1, 'withdraw event (withdrawAfterMs=120) closes the matching notification instance via close()', `seq=${String(res.body?.seq)} closed=${String(closedInst.closed)} closeCalls=${String(closedInst.closeCalls)}`);
    await page1.waitFor('window.__dshNotify.state().pendingCount === 0', { timeoutMs: 5000 });
    const stAfter = await stateOf(page1);
    check('N3.2', stAfter.activeKeys.length === 0 && stAfter.pendingCount === 0 && stAfter.badgeCount === 0, 'after withdraw the active map and the pending badge are empty', `active=${JSON.stringify(stAfter.activeKeys)} pending=${String(stAfter.pendingCount)} badge=${String(stAfter.badgeCount)}`);

    await page1.bringToFront();
    await page1.waitFor('document.hasFocus() === true', { timeoutMs: 5000 });
    before = await page1.evaluate('window.__notifySpy.constructed');
    const res2 = await trigger(page1, { kind: 'approval' });
    await page1.waitFor(`window.__notifySpy.constructed >= ${before + 1}`, { timeoutMs: 5000 });
    const inst2 = await lastInstance(page1);
    const stBefore = await stateOf(page1);
    const subscribed = await page1.evaluate('window.__dshNotify.parts.watcher.subscribed === true');
    const returned = await readJson(page1, `(() => { window.__dshNotify.simulateSessionSwitch('dsh-notify-test'); const n = window.__notifySpy.instances[${inst2.id}]; const s = window.__dshNotify.state(); return { closed: n.closed, closeCalls: n.closeCalls, active: s.activeKeys, current: s.currentSessionKey }; })()`);
    check('N3.3', subscribed === true && JSON.stringify(stBefore.activeKeys) === JSON.stringify(['dsh-notify-test']), 'uiSession subscription is established and the approval notice is active', `subscribed=${String(subscribed)} active=${JSON.stringify(stBefore.activeKeys)}`);
    check('N3.4', returned.closed === true && returned.closeCalls === 1 && returned.active.length === 0 && returned.current === 'dsh-notify-test', 'returning to the viewed session (uiSession invalidation) closes the active notification synchronously - the local path, before any Host round-trip', `closed=${String(returned.closed)} active=${JSON.stringify(returned.active)} current=${String(returned.current)}`);
    await page1.waitFor('window.__dshNotify.state().pendingCount === 0', { timeoutMs: 5000 });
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
    const clicked = await readJson(page1, `(() => { const n = window.__notifySpy.instances[${inst.id}]; try { n.onclick(); return { ok: true }; } catch (e) { return { ok: false, error: String(e) }; } })()`);
    const calls = await readJson(page1, 'window.__openSessionCalls');
    const focusCalls = await page1.evaluate('window.__focusCalls');
    check('N4.1', clicked.ok === true && Array.isArray(calls) && calls.length === 1 && calls[0] === 'dsh-notify-test', 'spied n.onclick() calls ctx.uiWorkspace.openSession(sessionId) with the notice session id', `calls=${JSON.stringify(calls)}`);
    check('N4.2', focusCalls >= 1, 'the click also calls window.focus() to bring the window forward', `focusCalls=${String(focusCalls)}`);
    await page1.evaluate('(() => { try { window.__dshNotify.ctx.uiWorkspace.openSession = window.__openSessionOriginal; } catch (e) {} })()');
    await raw(port, 'POST', `${ROUTE}/presence`, { body: { windowId: 'compat-cleanup', focused: true, activeSessionId: 'dsh-notify-test' }, headers: { origin } });
    await page1.waitFor('window.__dshNotify.state().pendingCount === 0 && window.__dshNotify.state().activeKeys.length === 0', { timeoutMs: 5000 });
  }

  /* ---------------- N5 single leader + badge sync across two tabs */
  const page2 = await openTab(`${base}`);
  await page2.bringToFront();
  const role2 = await page2.waitFor('window.__dshNotify.state().role === "follower"', { timeoutMs: 10000 });
  await page1.bringToFront();
  await page1.waitFor('document.hasFocus() === true', { timeoutMs: 5000 });
  {
    const st1 = await stateOf(page1);
    const st2 = await stateOf(page2);
    check('N5.1', st1.role === 'leader' && st2.role === 'follower' && role2 === true, 'with two tabs open exactly one is leader and the other is a follower (real navigator.locks)', `tab1=${st1.role} tab2=${st2.role}`);
    check('N5.2', (await page2.evaluate('window.__dshNotify.parts.longPoll === null')) === true, 'the follower has no Long-Poll loop', 'tab2 longPoll === null');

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

    await page1.close();
    const tookOver = await page2.waitFor('window.__dshNotify.state().role === "leader"', { timeoutMs: 5000 });
    check('N5.7', tookOver === true, 'closing the leader tab promotes the follower to leader (lock released by the browser)', `tab2 role=${(await stateOf(page2)).role}`);
  }

  /* ---------------- N6 on-demand idle gate (tab 2 is now the leader) */
  {
    await page2.bringToFront();
    await page2.waitFor('document.hasFocus() === true && document.visibilityState === "visible"', { timeoutMs: 5000 });
    const stClean = await stateOf(page2);
    verbose('N6 start state', JSON.stringify({ role: stClean.role, pending: stClean.pendingCount, policy: stClean.settings.completedPolicy, idle: stClean.settings.idleAwayMinutes, sound: stClean.settings.soundMode, active: stClean.activeKeys }));
    const focusOk = await page2.evaluate('document.hasFocus() === true');
    check('N6.1', focusOk && stClean.settings.completedPolicy === 'background' && stClean.settings.soundMode === 'system', 'the leader tab is in the foreground, policy=background, soundMode=system', `hasFocus=${String(focusOk)} hidden=${String(await page2.evaluate('document.hidden'))}`);

    await page2.evaluate('window.__dshNotify.setTestIdleMs(1000)');
    const gate = await readJson(page2, '({ lastActiveAt: window.__dshNotify.parts.gate.lastActiveAt, now: Date.now(), idleMs: window.__dshNotify.parts.gate.resolveIdleMs(window.__dshNotify.state().settings) })');
    check('N6.2', gate.idleMs === 1000, 'the test idle override pins the gate threshold to 1000 ms (idleAwayMinutes stays a Host-side minutes value)', `idleMs=${String(gate.idleMs)} idleAwayMinutes=${String(stClean.settings.idleAwayMinutes)}`);

    await sleep(1250);
    const idleState = await readJson(page2, '({ away: window.__dshNotify.parts.gate.isAway(1000), idleFor: Date.now() - window.__dshNotify.parts.gate.lastActiveAt, hasFocus: document.hasFocus() })');
    check('N6.3', idleState.away === true && idleState.hasFocus === true && idleState.idleFor >= 1000, 'after 1.2 s of foreground silence the gate reports away (idle >= 1 s)', `away=${String(idleState.away)} idleFor=${String(idleState.idleFor)}ms hasFocus=${String(idleState.hasFocus)}`);

    const beforeIdle = await page2.evaluate('window.__notifySpy.constructed');
    const resIdle = await trigger(page2, { kind: 'completed' });
    const shownIdle = await page2.waitFor(`window.__notifySpy.constructed >= ${beforeIdle + 1}`, { timeoutMs: 5000 });
    const instIdle = await lastInstance(page2);
    const isCompletedTitle = instIdle !== null && (instIdle.title === '回复完成 · 未命名会话' || instIdle.title === 'Reply ready · Untitled session');
    check('N6.4', resIdle.body?.ok === true && shownIdle && isCompletedTitle && instIdle.options.silent === false, 'a completed event after 1.2 s of idle in the foreground IS shown as a notification', `seq=${String(resIdle.body?.seq)} title=${JSON.stringify(instIdle?.title)} silent=${String(instIdle?.options?.silent)} newInstances=${String((await page2.evaluate('window.__notifySpy.constructed')) - beforeIdle)}`);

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

  /* ============================================================ H9 Plugins -> dsh-notify -> Settings renders completely */
  await page2.bringToFront();
  await page2.waitFor('document.hasFocus() === true', { timeoutMs: 5000 });
  const open1 = await openNotificationsSettings(page2);
  {
    const facts = await readJson(page2, `(() => {
      const section = document.querySelector('[data-dsh-notify-settings]');
      if (!section) return { found: false, open: ${JSON.stringify(open1)} };
      const visible = (el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden'; };
      const switches = [...section.querySelectorAll('[role="switch"]')].map((el) => ({ label: el.getAttribute('aria-label'), checked: el.getAttribute('aria-checked'), visible: visible(el) }));
      const tablist = section.querySelector('[role="tablist"]');
      const tabs = [...section.querySelectorAll('[role="tab"]')].map((el) => ({ text: (el.innerText || '').trim(), selected: el.getAttribute('aria-selected'), visible: visible(el) }));
      const idle = section.querySelector('input[type="number"]');
      const muted = section.querySelector('[data-dsh-notify-muted-list]');
      const tests = [...section.querySelectorAll('[data-dsh-notify-test]')].map((el) => ({ kind: el.getAttribute('data-dsh-notify-test'), text: (el.innerText || '').trim(), visible: visible(el) }));
      const diag = [...section.querySelectorAll('[data-dsh-notify-diag-field]')].map((el) => ({ field: el.getAttribute('data-dsh-notify-diag-field'), text: (el.innerText || '').trim(), visible: visible(el) }));
      const groupTitles = [...section.querySelectorAll('.ntf_groupTitle')].map((el) => (el.innerText || '').trim());
      const detail = document.querySelector('[data-plugin-detail="@ztqing4agents/dsh-notify"]');
      return {
        found: true, visible: visible(section), groupTitles,
        detailFound: detail !== null,
        switches, hasTablist: tablist !== null, tablistLabel: tablist ? tablist.getAttribute('aria-label') : null, tabs,
        idle: idle ? { value: idle.value, min: idle.min, max: idle.max, label: idle.getAttribute('aria-label'), visible: visible(idle) } : null,
        mutedFound: muted !== null, tests, diag,
        title: section.innerText.slice(0, 120),
      };
    })()`);
    verbose('H9 facts', JSON.stringify(facts));
    const labels = (facts.switches ?? []).map((s) => s.label);
    const requiredLabels = ['审批请求', '选择或输入请求', '回复完成', '任务中断', '多任务合并摘要', '隐私模式', '启用桌面通知'];
    const switchesOk = facts.switches?.length === 7 && facts.switches.every((s) => typeof s.label === 'string' && s.label.trim() !== '' && (s.checked === 'true' || s.checked === 'false') && s.visible)
      && (labels.includes('启用桌面通知') || labels.includes('Enable desktop notifications') || labels.length === 7);
    const expectZh = labels.includes('启用桌面通知');
    const labelsMatchLocale = expectZh ? requiredLabels.every((l) => labels.includes(l)) : ['Approval requests', 'Question or input needed', 'Reply ready', 'Task interrupted', 'Burst summary', 'Privacy mode', 'Enable desktop notifications'].every((l) => labels.includes(l));
    check('H9.1', open1.ok === true && facts.found === true && facts.detailFound === true && facts.visible === true && open1.globalSidebar?.dialogFound === true && open1.globalSidebar?.hasDshNotify === false, 'Plugins -> @ztqing4agents/dsh-notify -> Settings is mounted and visible, and the global Settings dialog sidebar has no dsh-notify section', `plugins=${String(open1.pluginsClicked)} row=${String(open1.rowClicked)} tab=${String(open1.tabClicked)} globalSidebar=${JSON.stringify(open1.globalSidebar?.labels)}`);
    const requiredGroups = expectZh ? ['通知行为', '事件类型', '免打扰与静音', '一键测试', '运行诊断'] : ['Notification behavior', 'Event types', 'Do not disturb and mute', 'Quick tests', 'Diagnostics'];
    const groupsOk = requiredGroups.every((g) => facts.groupTitles?.includes(g));
    check('H9.2', switchesOk && labelsMatchLocale && groupsOk, 'all 7 switches render visibly (master, approval, question, completed, failed, burst, privacy) inside the five inline groups with aria-label + aria-checked', `groups=${JSON.stringify(facts.groupTitles)} count=${String(facts.switches?.length)} labels=[${labels.join(' | ')}]`);
    const tabTexts = (facts.tabs ?? []).map((t) => t.text);
    const tabsOk = facts.hasTablist === true && typeof facts.tablistLabel === 'string' && facts.tablistLabel.trim() !== '' && facts.tabs?.length === 3 && facts.tabs.every((t) => t.visible) && facts.tabs.some((t) => t.selected === 'true');
    check('H9.3', tabsOk, 'sound mode renders as a 3-tab SegmentedControl (tablist with accessible name, one selected tab, all visible)', `label=${JSON.stringify(facts.tablistLabel)} tabs=[${tabTexts.join(' | ')}]`);
    const idleOk = facts.idle !== null && facts.idle !== undefined && facts.idle.value === '3' && facts.idle.min === '0' && facts.idle.max === '60' && typeof facts.idle.label === 'string' && facts.idle.label.trim() !== '' && facts.idle.visible === true;
    check('H9.4', idleOk, 'idle threshold renders as a visible number input (0..60, current 3) with an accessible name', `idle=${JSON.stringify(facts.idle)}`);
    const testsOk = facts.tests?.length === 3 && facts.tests.every((t) => t.visible === true && typeof t.text === 'string' && t.text.trim() !== '') && ['approval', 'completed', 'failed'].every((k) => facts.tests.some((t) => t.kind === k));
    const diagOk = facts.diag?.length === 4 && facts.diag.every((d) => d.visible === true && d.text !== '') && ['permission', 'connection', 'role', 'last'].every((k) => facts.diag.some((d) => d.field === k));
    check('H9.5', testsOk && facts.mutedFound === true, 'muted-sessions list and the three test buttons (approval / completed / failed) render visibly', `tests=[${(facts.tests ?? []).map((t) => t.kind).join(',')}] mutedList=${String(facts.mutedFound)}`);
    check('H9.6', diagOk, 'diagnostics card renders 4 labelled fields (permission, connection, role, last delivery/suppression) with non-empty values', `diag=${JSON.stringify((facts.diag ?? []).map((d) => [d.field, d.text]))}`);
    check('H9.7', open1.globalSidebar?.dialogFound === true && open1.globalSidebar?.hasDshNotify === false, 'the global Settings dialog left sidebar no longer lists a dsh-notify section', `labels=${JSON.stringify(open1.globalSidebar?.labels)}`);
  }

  /* ============================================================ H10 settings persistence (toggle -> reload -> reopen) */
  {
    // Snapshot defaults before toggling: enabled=true, privacyMode=false.
    const swInfo = await page2.evaluate(`(() => {
      const section = document.querySelector('[data-dsh-notify-settings]');
      const sw = [...section.querySelectorAll('[role="switch"]')];
      const enabled = sw.find((el) => /启用桌面通知|Enable desktop notifications/.test(el.getAttribute('aria-label') || ''));
      const privacy = sw.find((el) => /隐私模式|Privacy mode/.test(el.getAttribute('aria-label') || ''));
      if (!enabled || !privacy) return null;
      return { enabledLabel: enabled.getAttribute('aria-label'), enabledChecked: enabled.getAttribute('aria-checked'), privacyLabel: privacy.getAttribute('aria-label'), privacyChecked: privacy.getAttribute('aria-checked') };
    })()`);
    verbose('H10 switches before', JSON.stringify(swInfo));
    const clickSwitch = async (labelRe) => {
      const expr = `[...document.querySelectorAll('[data-dsh-notify-settings] [role="switch"]')].find((el) => /${labelRe}/.test(el.getAttribute('aria-label') || ''))`;
      const res = await realClick(page2, expr);
      if (res.clicked !== true) return false;
      await sleep(120);
      return true;
    };
    const clickedEnabled = await clickSwitch('^(启用桌面通知|Enable desktop notifications)$');
    const savedOff = await waitServerSettings(port, origin, (b) => b.enabled === false);
    const clickedPrivacy = await clickSwitch('^(隐私模式|Privacy mode)$');
    const savedPrivacy = await waitServerSettings(port, origin, (b) => b.enabled === false && b.privacyMode === true);
    check('H10.1', swInfo !== null && swInfo.enabledChecked === 'true' && swInfo.privacyChecked === 'false' && clickedEnabled && clickedPrivacy && savedOff.ok && savedPrivacy.ok, 'clicking the master switch and privacy switch (real mouse) persists enabled=false + privacyMode=true through POST /settings', `clicked=${String(clickedEnabled)}/${String(clickedPrivacy)} server enabled=${String(savedPrivacy.body?.enabled)} privacyMode=${String(savedPrivacy.body?.privacyMode)}`);

    // Reload: a fresh runtime fetches GET /settings and must restore the saved state.
    await page2.goto(`${base}/?token=${encodeURIComponent(baseToken)}`);
    await page2.waitFor('window.__dshNotify && window.__dshNotify.ready === true', { timeoutMs: 30000 });
    await page2.bringToFront();
    await page2.waitFor('window.__dshNotify.state().role === "leader"', { timeoutMs: 10000 });
    await page2.waitFor('window.__dshNotify.state().settings.enabled === false && window.__dshNotify.state().settings.privacyMode === true', { timeoutMs: 5000 });
    const stReloaded = await stateOf(page2);
    check('H10.2', stReloaded.settings.enabled === false && stReloaded.settings.privacyMode === true, 'after Page.reload the runtime restores enabled=false and privacyMode=true from GET /settings', `enabled=${String(stReloaded.settings.enabled)} privacyMode=${String(stReloaded.settings.privacyMode)} role=${String(stReloaded.role)}`);

    // Author a real session so the sidebar lists a non-blank session row with a context menu.
    const created = await page2.evaluate(`(() => { const b = [...document.querySelectorAll('button')].find((x) => x.getAttribute('aria-label') === '新建会话' && (x.innerText || '').trim().length > 0); if (b) { b.click(); return true; } return false; })()`);
    await sleep(1800);
    // Dismiss any onboarding dialogs that might cover the page.
    await page2.evaluate(`(() => { for (const d of [...document.querySelectorAll('[role="dialog"]')]) { const b = [...d.querySelectorAll('button')].find((x) => /关闭|close/i.test(x.getAttribute('aria-label') || '')); if (b) b.click(); } })()`);
    await sleep(400);
    const composer = await readJson(page2, `(() => { const el = document.querySelector('[role="textbox"]'); if (!el) return null; const r = el.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
    if (composer !== null) {
      await cdpClickAt(page2, composer.x, composer.y);
      await sleep(250);
      await page2.send('Input.insertText', { text: 'dsh-notify compat session' });
      await sleep(250);
      await page2.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
      await page2.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
      await sleep(4000);
    }
    const rowsNow = await readJson(page2, `[...document.querySelectorAll('[role="treeitem"][class*="sessionRow"]')].map((e) => ({ text: (e.innerText || '').trim().slice(0, 40), selected: e.getAttribute('aria-selected') }))`);
    verbose('session rows', JSON.stringify(rowsNow));
    const sessionRowFound = rowsNow.length >= 1;

    // Right-click the real session row with real CDP mouse events.
    const rowPoint = await readJson(page2, `(() => { const rows = [...document.querySelectorAll('[role="treeitem"][class*="sessionRow"]')].filter((e) => (e.innerText || '').trim().length > 0); const row = rows[0]; if (!row) return null; row.scrollIntoView({ block: 'center' }); const r = row.getBoundingClientRect(); return { x: Math.round(r.left + Math.min(r.width / 2, 70)), y: Math.round(r.top + r.height / 2), text: (row.innerText || '').trim().slice(0, 30) }; })()`);
    let menuFacts = null;
    if (rowPoint !== null) {
      await page2.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rowPoint.x, y: rowPoint.y });
      await sleep(150);
      await page2.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rowPoint.x, y: rowPoint.y, button: 'right', buttons: 2, clickCount: 1 });
      await sleep(120);
      await page2.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rowPoint.x, y: rowPoint.y, button: 'right', buttons: 0, clickCount: 1 });
      await page2.waitFor('document.querySelector(\'[role="menuitem"][data-dsh-notify-mute-item]\') !== null', { timeoutMs: 5000 });
      await sleep(200);
      menuFacts = await readJson(page2, `(() => { const el = document.querySelector('[role="menuitem"][data-dsh-notify-mute-item]'); if (!el) return { found: false, items: [...document.querySelectorAll('[role="menuitem"]')].map((x) => (x.innerText || '').trim().slice(0, 20)) }; const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return { found: true, sessionId: el.getAttribute('data-dsh-notify-mute-item'), label: (el.innerText || '').trim(), aria: el.getAttribute('aria-label'), muted: el.getAttribute('data-muted'), tag: el.tagName, type: el.getAttribute('type'), visible: r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden', hitSelf: top === el || el.contains(top), x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), menuCount: document.querySelectorAll('[role="menu"]').length, itemCount: document.querySelectorAll('[role="menuitem"]').length }; })()`);
    }
    verbose('H10 menu facts', JSON.stringify(menuFacts));
    const muteId = menuFacts?.found === true ? menuFacts.sessionId : null;
    const muteLabelOk = menuFacts?.found === true && (menuFacts.label === '静音此会话' || menuFacts.label === 'Mute this session');
    const rowOk = sessionRowFound && muteId !== null && typeof muteId === 'string' && muteId.startsWith('session-') && menuFacts.tag === 'BUTTON' && menuFacts.type === 'button' && menuFacts.visible === true && menuFacts.muted === 'false' && muteLabelOk && typeof menuFacts.aria === 'string' && menuFacts.aria.length > 0;
    check('H10.3', rowOk, 'right-clicking a real session row opens the host menu with a real rendered role=menuitem mute button (data-muted=false, label "Mute this session")', `row=${JSON.stringify(rowPoint?.text)} menuItems=${String(menuFacts?.itemCount)} muteId=${String(muteId)} label=${JSON.stringify(menuFacts?.label)} aria=${JSON.stringify(menuFacts?.aria)} hitSelf=${String(menuFacts?.hitSelf)}`);
    if (menuFacts?.found === true) {
      await cdpClickAt(page2, menuFacts.x, menuFacts.y);
    }
    const savedMuted = await waitServerSettings(port, origin, (b) => Array.isArray(b.mutedSessionIds) && muteId !== null && b.mutedSessionIds.includes(muteId));
    const disk1 = diskSettings();
    const menuClosed = await page2.waitFor('document.querySelector(\'[role="menu"]\') === null', { timeoutMs: 3000 });
    check('H10.4', savedMuted.ok && disk1 !== null && Array.isArray(disk1.mutedSessionIds) && disk1.mutedSessionIds.includes(muteId) && menuClosed === true, 'clicking the mute row persists mutedSessionIds=[<sessionId>] on the Host (GET /settings and $DSH_HOME/dsh-notify/settings.json) and dismisses the menu', `muted=${JSON.stringify(savedMuted.body?.mutedSessionIds)} disk=${JSON.stringify(disk1?.mutedSessionIds)} menuClosed=${String(menuClosed)}`);

    // Re-open the same context menu: the label must now read Unmute.
    await sleep(300);
    if (rowPoint !== null) {
      await page2.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rowPoint.x, y: rowPoint.y });
      await sleep(150);
      await page2.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rowPoint.x, y: rowPoint.y, button: 'right', buttons: 2, clickCount: 1 });
      await sleep(120);
      await page2.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rowPoint.x, y: rowPoint.y, button: 'right', buttons: 0, clickCount: 1 });
      await page2.waitFor('document.querySelector(\'[role="menuitem"][data-dsh-notify-mute-item][data-muted="true"]\') !== null', { timeoutMs: 5000 });
      await sleep(200);
    }
    const menu2 = await readJson(page2, `(() => { const el = document.querySelector('[role="menuitem"][data-dsh-notify-mute-item]'); if (!el) return null; const r = el.getBoundingClientRect(); return { label: (el.innerText || '').trim(), aria: el.getAttribute('aria-label'), muted: el.getAttribute('data-muted'), visible: r.width > 0 && r.height > 0, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), sessionId: el.getAttribute('data-dsh-notify-mute-item') }; })()`);
    const unmuteLabelOk = menu2 !== null && (menu2.label === '取消静音此会话' || menu2.label === 'Unmute this session') && menu2.muted === 'true' && menu2.visible === true && menu2.sessionId === muteId;
    check('H10.5', unmuteLabelOk, 're-opening the context menu shows the row in its muted state: label flips to "Unmute this session" (data-muted=true)', `label=${JSON.stringify(menu2?.label)} aria=${JSON.stringify(menu2?.aria)} muted=${String(menu2?.muted)}`);
    if (menu2 !== null) await cdpClickAt(page2, menu2.x, menu2.y);
    const savedUnmuted = await waitServerSettings(port, origin, (b) => Array.isArray(b.mutedSessionIds) && muteId !== null && !b.mutedSessionIds.includes(muteId));
    await sleep(250);
    const disk2 = diskSettings();
    check('H10.6', savedUnmuted.ok && disk2 !== null && Array.isArray(disk2.mutedSessionIds) && !disk2.mutedSessionIds.includes(muteId), 'clicking the unmute row removes the session id again (GET /settings and settings.json)', `muted=${JSON.stringify(savedUnmuted.body?.mutedSessionIds)} disk=${JSON.stringify(disk2?.mutedSessionIds)}`);

    // Reopen the plugin detail Settings tab after the reload: both switches still show the persisted state.
    const open2 = await openNotificationsSettings(page2);
    const persisted = await readJson(page2, `(() => { const sw = [...document.querySelectorAll('[data-dsh-notify-settings] [role="switch"]')]; const pick = (re) => { const el = sw.find((x) => re.test(x.getAttribute('aria-label') || '')); return el ? el.getAttribute('aria-checked') : null; }; return { enabled: pick(/^(启用桌面通知|Enable desktop notifications)$/), privacy: pick(/^(隐私模式|Privacy mode)$/) }; })()`);
    check('H10.7', open2.ok === true && persisted.enabled === 'false' && persisted.privacy === 'true', 'after the reload, re-opening the plugin detail Settings tab shows the persisted switch states (master off, privacy on)', `opened=${String(open2.ok)} enabled=${String(persisted.enabled)} privacy=${String(persisted.privacy)}`);
    // Turn the master switch back on so the diagnostics stay meaningful for the dark/narrow checks.
    const reenabled = await clickSwitch('^(启用桌面通知|Enable desktop notifications)$');
    await waitServerSettings(port, origin, (b) => b.enabled === true && b.privacyMode === true);
    verbose('H10 re-enable', String(reenabled));
  }

  /* ============================================================ H11 dark theme */
  {
    await page2.bringToFront();
    await page2.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
    const darkAttr = await page2.waitFor('document.body.hasAttribute("data-ds-dark-theme")', { timeoutMs: 6000 });
    await sleep(500);
    const theme = await readJson(page2, `(() => {
      const parse = (color) => { const m = /^rgba?\\(([^)]+)\\)$/.exec(color); if (!m) return null; const p = m[1].split(',').map((x) => parseFloat(x.trim())); return { r: p[0], g: p[1], b: p[2], a: p[3] === undefined ? 1 : p[3] }; };
      const lum = (c) => c === null ? 999 : 0.299 * c.r + 0.587 * c.g + 0.114 * c.b;
      const composite = (top, bottom) => { const a = top.a + bottom.a * (1 - top.a); if (a === 0) return { r: 0, g: 0, b: 0, a: 0 }; return { r: (top.r * top.a + bottom.r * bottom.a * (1 - top.a)) / a, g: (top.g * top.a + bottom.g * bottom.a * (1 - top.a)) / a, b: (top.b * top.a + bottom.b * bottom.a * (1 - top.a)) / a, a }; };
      const probe = document.createElement('div');
      probe.style.cssText = 'position:fixed;left:-9999px;top:-9999px;width:1px;height:1px;';
      document.body.appendChild(probe);
      const readVar = (name, prop) => { probe.style[prop] = 'var(' + name + ')'; return getComputedStyle(probe)[prop]; };
      const base = readVar('--dsw-alias-bg-base', 'backgroundColor');
      const secondary = readVar('--dsw-alias-label-secondary', 'color');
      const label = readVar('--dsw-alias-label-primary', 'color');
      const brandProbe = readVar('--dsw-alias-brand-primary', 'color');
      const switchTrackProbe = readVar('--dsw-alias-border-l3', 'backgroundColor');
      probe.remove();
      const baseRgb = parse(base), labelRgb = parse(label), secondaryRgb = parse(secondary);
      const near = (a, b) => a !== null && b !== null && Math.abs(a.r - b.r) <= 1 && Math.abs(a.g - b.g) <= 1 && Math.abs(a.b - b.b) <= 1;
      const section = document.querySelector('[data-dsh-notify-settings]');
      if (!section) return { found: false, base, label, darkAttr: document.body.hasAttribute('data-ds-dark-theme') };
      const effective = (el) => { const layers = []; let n = el; while (n !== null && n.nodeType === 1) { const c = parse(getComputedStyle(n).backgroundColor); if (c !== null && c.a > 0) { layers.push(c); if (c.a >= 0.999) break; } n = n.parentElement; } let out = baseRgb; for (let i = layers.length - 1; i >= 0; i -= 1) out = composite(layers[i], out); return out; };
      const css = (c) => c === null ? null : 'rgb(' + Math.round(c.r) + ', ' + Math.round(c.g) + ', ' + Math.round(c.b) + ')';
      const secStyle = getComputedStyle(section);
      const textEls = [...section.querySelectorAll('.ntf_groupTitle, .ntf_label, .ntf_diagValue')].slice(0, 12).map((el) => ({ color: getComputedStyle(el).color, matchesLabel: near(parse(getComputedStyle(el).color), labelRgb) || near(parse(getComputedStyle(el).color), secondaryRgb) }));
      // Every visible own descendant (except the host Switch primitive, checked below):
      // the effective background composited up the ancestor chain must be dark, and no
      // element may paint its own near-white background. A switch track is allowed to be
      // light because the host primitive paints the CHECKED track with the brand token
      // (--dsw-alias-brand-primary resolves to rgb(249,250,251) in dark); that is why the
      // switches are verified separately against the host tokens.
      const visible = (el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden'; };
      const brand = brandProbe;
      const brandRgb = parse(brand);
      const switchTrack = switchTrackProbe;
      const switchTrackRgb = parse(switchTrack);
      const switches = [...section.querySelectorAll('[role="switch"]')].map((el) => { const own = parse(getComputedStyle(el).backgroundColor); const checked = el.getAttribute('aria-checked') === 'true'; return { label: el.getAttribute('aria-label'), checked, own: getComputedStyle(el).backgroundColor, hostToken: checked ? near(own, brandRgb) : near(own, switchTrackRgb) }; });
      const offenders = [];
      let checkedEls = 0;
      for (const el of [section, ...section.querySelectorAll('*')]) {
        if (el.closest('[role="switch"]') !== null) continue;
        if (!visible(el)) continue;
        checkedEls += 1;
        const eb = effective(el);
        const own = parse(getComputedStyle(el).backgroundColor);
        if (lum(eb) > 128 || (own !== null && own.a > 0.5 && lum(own) > 200)) offenders.push({ tag: el.tagName, cls: (el.className || '').toString().slice(0, 30), eff: css(eb), own: getComputedStyle(el).backgroundColor });
      }
      return {
        found: true, darkAttr: document.body.hasAttribute('data-ds-dark-theme'), colorScheme: document.documentElement.style.colorScheme,
        base, baseRgb, label, labelRgb, baseLum: lum(baseRgb),
        sectionBg: secStyle.backgroundColor, sectionColor: secStyle.color, sectionBgMatchesBase: near(parse(secStyle.backgroundColor), baseRgb), sectionColorMatchesLabel: near(parse(secStyle.color), labelRgb),
        brand, switchTrack, switches, textEls, checkedEls, offenders: offenders.slice(0, 6), offenderCount: offenders.length,
        panelBg: getComputedStyle(section.closest('[data-plugin-panel]') || section).backgroundColor,
      };
    })()`);
    verbose('H11 theme', JSON.stringify({ base: theme.base, label: theme.label, baseLum: theme.baseLum, sectionBg: theme.sectionBg, sectionColor: theme.sectionColor, offenders: theme.offenderCount }));
    const darkVarsOk = theme.found === true && theme.darkAttr === true && theme.baseLum < 128;
    check('H11.1', darkVarsOk, 'prefers-color-scheme: dark -> host sets body[data-ds-dark-theme]; --dsw-alias-bg-base resolves to a dark value', `darkAttr=${String(theme.darkAttr)} bg-base=${String(theme.base)} label-primary=${String(theme.label)}`);
    check('H11.2', theme.sectionBgMatchesBase === true && theme.sectionColorMatchesLabel === true && theme.textEls.length >= 5, 'section background equals the dark --dsw-alias-bg-base, text equals --dsw-alias-label-primary', `sectionBg=${String(theme.sectionBg)} sectionColor=${String(theme.sectionColor)} textChecked=${String(theme.textEls?.length)}`);
    const switchesOnTokens = Array.isArray(theme.switches) && theme.switches.length === 7 && theme.switches.every((sw) => sw.hostToken === true);
    check('H11.3', theme.checkedEls > 50 && theme.offenderCount === 0 && theme.textEls.every((t) => t.matchesLabel === true) && switchesOnTokens, 'no panel/group/control inside the section paints a white/near-white background (switch tracks follow the host brand token); every group title/label/value uses the dark label-primary or label-secondary token', `checkedEls=${String(theme.checkedEls)} offenders=${String(theme.offenderCount)} switchTracks=${String(theme.switches?.length)} onHostTokens=${String(switchesOnTokens)} brand=${String(theme.brand)}${theme.offenderCount > 0 ? ' ' + JSON.stringify(theme.offenders) : ''}`);
    await page2.send('Emulation.setEmulatedMedia', { features: [] });
    await page2.waitFor('document.body.hasAttribute("data-ds-dark-theme") === false', { timeoutMs: 4000 });
  }

  /* ============================================================ H12 700px narrow viewport */
  {
    await page2.bringToFront();
    await page2.send('Emulation.setDeviceMetricsOverride', { width: 700, height: 900, deviceScaleFactor: 1, mobile: false });
    await sleep(700);
    const narrow = await readJson(page2, `(() => {
      const vw = window.innerWidth;
      const panel = document.querySelector('[data-plugin-panel]');
      const section = document.querySelector('[data-dsh-notify-settings]');
      if (!panel || !section) return { found: false, vw };
      const sel = '[role="switch"], [role="tab"], input, [data-dsh-notify-test], button, .ntf_group, .ntf_row, .ntf_mutedItem, .ntf_addRow, .ntf_actions, .ntf_diagValue';
      const els = [...section.querySelectorAll(sel)];
      const clipped = [];
      let maxRight = 0;
      for (const el of els) {
        const r = el.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) continue;
        maxRight = Math.max(maxRight, r.right);
        if (r.right > Math.min(vw, panel.getBoundingClientRect().right) + 1 || r.left < -1 || el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflow !== 'visible') {
          clipped.push({ tag: el.tagName, cls: (el.className || '').toString().slice(0, 30), text: (el.innerText || '').trim().slice(0, 20), right: Math.round(r.right), left: Math.round(r.left), sw: el.scrollWidth, cw: el.clientWidth });
        }
      }
      const dr = panel.getBoundingClientRect();
      const sr = section.getBoundingClientRect();
      return {
        found: true, vw, dialog: { left: Math.round(dr.left), right: Math.round(dr.right), width: Math.round(dr.width), scrollWidth: panel.scrollWidth, clientWidth: panel.clientWidth },
        section: { left: Math.round(sr.left), right: Math.round(sr.right), width: Math.round(sr.width), scrollWidth: section.scrollWidth, clientWidth: section.clientWidth },
        controls: els.length, maxRight: Math.round(maxRight), clipped: clipped.slice(0, 8), clippedCount: clipped.length,
        docScrollWidth: document.documentElement.scrollWidth, bodyScrollWidth: document.body.scrollWidth,
      };
    })()`);
    verbose('H12 narrow', JSON.stringify(narrow));
    const sectionFits = narrow.found === true && narrow.section.scrollWidth <= narrow.section.clientWidth + 1 && narrow.section.right <= narrow.vw + 1 && narrow.section.left >= -1;
    const dialogFits = narrow.found === true && narrow.dialog.right <= narrow.vw + 1 && narrow.dialog.left >= -1;
    const controlsFit = narrow.found === true && narrow.controls >= 15 && narrow.clippedCount === 0 && narrow.maxRight <= narrow.vw + 1;
    check('H12.1', sectionFits && dialogFits, 'at 700px the plugin detail panel and the Notifications section fit the viewport (no horizontal overflow)', `vw=${String(narrow.vw)} panel=[${String(narrow.dialog?.left)}, ${String(narrow.dialog?.right)}] section=${String(narrow.section?.scrollWidth)}/${String(narrow.section?.clientWidth)}`);
    check('H12.2', controlsFit, 'every control inside the section (switches, tabs, inputs, buttons, groups, rows) stays within the viewport with no clipped scrollWidth', `controls=${String(narrow.controls)} maxRight=${String(narrow.maxRight)} clipped=${String(narrow.clippedCount)}${narrow.clippedCount > 0 ? ' ' + JSON.stringify(narrow.clipped) : ''}`);
    await page2.send('Emulation.clearDeviceMetricsOverride');
    await sleep(300);
  }

  /* ============================================================ H4 / H5 console, exceptions, module table, notes */
  {
    const errs2 = page2.consoleErrors.slice();
    const exc2 = page2.exceptions.slice();
    const errs1 = page1.consoleErrors.slice();
    const exc1 = page1.exceptions.slice();
    const notes2 = await readJson(page2, 'window.__dshNotify.notes.slice()');
    const out = host.output();
    const modulePatterns = [
      /cannot get property "[^"]+" without inject/,
      /client-modules: require\("[^"]+"\) missed the module table/,
      /client-modules: cannot resolve "[^"]+"/,
      /loaded without registering "[^"]+" via __ModuleLoader__\.load/,
      /module table error/i,
      /ModuleLoader[^\n]{0,40}(error|failed|missing)/i,
    ];
    const hostModuleHits = modulePatterns.filter((p) => p.test(out)).map((p) => p.source.slice(0, 40));
    const consoleModuleHits = [...errs1, ...errs2].filter((line) => modulePatterns.some((p) => p.test(line)));
    const hostPluginErrors = out.split('\n').filter((line) => /dsh-notify/i.test(line) && /(error|failed|disabled|reject|cannot)/i.test(line) && !/options\.events|dsh-notify\/settings\.json/i.test(line)).slice(0, 3);
    check('H4', errs2.length === 0 && exc2.length === 0 && errs1.length === 0 && exc1.length === 0, 'zero console errors and zero uncaught exceptions across both tabs', `tab2 errors=${JSON.stringify(errs2)} exceptions=${JSON.stringify(exc2)} | tab1 errors=${JSON.stringify(errs1)} exceptions=${JSON.stringify(exc1)}`);
    check('H5', hostModuleHits.length === 0 && consoleModuleHits.length === 0 && notes2.length === 0, 'zero module-table errors (host output + console) and zero runtime diagnostics notes', `hostHits=${JSON.stringify(hostModuleHits)} consoleHits=${JSON.stringify(consoleModuleHits)} notes=${JSON.stringify(notes2)}`);
    verbose('host plugin error lines', JSON.stringify(hostPluginErrors));
  }

  /* ---------------- summary */
  const failed = results.filter((r) => !r.ok);
  const passed = results.length - failed.length;
  exitCode = failed.length === 0 ? 0 : 1;
  console.log(`test-compat: RESULT ${exitCode === 0 ? 'PASS' : 'FAIL'} (${String(passed)}/${String(results.length)} checks passed)`);
  for (const f of failed) console.error(`test-compat: FAILED ${f.id} ${f.label} — ${f.detail}`);
} catch (error) {
  console.error(`test-compat: ERROR ${error?.stack ?? error}`);
  exitCode = 1;
} finally {
  await teardown();
}
process.exit(exitCode);
