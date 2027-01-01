/**
 * macOS native menu-bar unread badge controller.
 *
 * DSH Desktop creates an Electron Tray on win32/linux only and exposes no Dock badge or
 * Tray service on darwin, so this plugin ships its own status-bar helper:
 * `assets/menubar-darwin.js` (JavaScript for Automation), launched with
 * `/usr/bin/osascript -l JavaScript <helper> <view.json> <hostPid>`. Accessory status item
 * with a template whale mark + unread count; left click raises DSH, right click opens the menu.
 *
 * Host -> helper: `$DSH_HOME/dsh-notify/menubar-view.json`, atomically rewritten (throttled
 * 200 ms) from `locale/{zh,en}.json` + `settings.privacyMode`. Helper -> Host: one stdout
 * line per action (`{"action":"<key>"}`); stderr truncated to warn. The helper polls the
 * Host pid every 500 ms and exits when it disappears.
 *
 * Actions: `show-app` (`/usr/bin/open dsh://open`), `open:<sessionId>`, `mark-all-read`,
 * `toggle-enabled`. Only darwin + `settings.menubarEnabled` starts a child; unexpected
 * exits back off linearly and fuse after `MAX_RETRIES` (`menubar_crashed`).
 *
 * Stopping a running helper is graceful: `stop()` / `setEnabled(false)` / `dispose()`
 * first rewrite the view as `{ ...view, instanceId, quit: true }`, which makes the JXA
 * helper remove its status item and terminate itself (no ghost icon left in the menu bar);
 * the Host waits for the child's `exit` / `close` and falls back to `SIGTERM` after
 * `quitGraceMs` (default 800 ms, timer unref'd). An exit caused by an intentional stop is
 * never counted as a crash and schedules no retry.
 *
 * Start/stop race: every launch gets a fresh 8-character `instanceId` that travels in both
 * the view file and the helper's third argument. A launch waits for the previous quit view
 * to land, writes its own (non-quit) view FIRST, and only then spawns the helper, so a
 * late `quit: true` can never kill a freshly started helper and an older helper that sees
 * a view addressed to another instance exits by itself (one icon, never two).
 */

import { spawn as nodeSpawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { DSH_OPEN_URL, MENUBAR_VIEW_FILE_NAME, STATE_DIR_NAME, TEST_SESSION_ID } from './shared/constants.js';
import { writeFileAtomic } from './shared/write-lock.js';

const PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const MENUBAR_HELPER_PATH = join(PACKAGE_ROOT, 'assets', 'menubar-darwin.js');
export { STATE_DIR_NAME };
const OSASCRIPT_BIN = '/usr/bin/osascript';
const OPEN_BIN = '/usr/bin/open';
export const VIEW_THROTTLE_MS = 200;
export const QUIT_GRACE_MS = 800;
export const MAX_RETRIES = 5;
export const RETRY_BACKOFF_MS = 250;
export const FAULT_MENUBAR_CRASHED = 'menubar_crashed';
const STABLE_RUN_MS = 30000;
const STDERR_LOG_MAX = 2000;
/** @typedef {{pid?: number, stdout?: object|null, stderr?: object|null, on?: (event: string, listener: (...args: unknown[]) => void) => unknown, once?: (event: string, listener: (...args: unknown[]) => void) => unknown, kill?: (signal?: NodeJS.Signals) => boolean|void}} ChildLike */
/** @typedef {{stdio: 'ignore' | ['ignore', 'pipe', 'pipe'], windowsHide: boolean}} MenubarSpawnOptions */
/** @typedef {(command: string, args: readonly string[], options: MenubarSpawnOptions) => ChildLike | null | undefined} SpawnImpl */
/** @typedef {{setTimeout: (fn: () => void, ms: number) => unknown, clearTimeout: (handle: unknown) => void}} TimerApi */
/** @typedef {{ts: number, count: number, statusKey: 'none'|'some'|'many', countText: string, items: {sessionId: string, title: string, kind: string}[], paused: boolean, leftClick: 'open-app'|'open-menu', showCount: boolean, canMarkAll: boolean, instanceId?: string, i18n: {none: string, some: string, many: string, unknownSession: string, item: string, markAll: string, openApp: string, pause: string, resume: string, pausedSuffix: string, kinds: Record<string, string>}}} MenubarView */
/** @typedef {{warn?: (message: string) => void, note?: (message: string) => void}} MenubarLogger */
/** @typedef {{dshHome: string, platform?: string, locale?: string, privacyMode?: boolean, pid?: number, enabled?: boolean, masterEnabled?: boolean, leftClick?: 'open-app'|'open-menu', showCount?: boolean, helperPath?: string, osascriptPath?: string, openPath?: string, spawnImpl?: SpawnImpl, unreadLedger?: import('./unread.js').UnreadLedger, queue?: import('./notices.js').NoticeQueue, broadcastSettings?: (updated: import('./settings-store.js').Settings) => unknown, toggleEnabled?: () => Promise<import('./settings-store.js').Settings>|import('./settings-store.js').Settings, onCleared?: () => Promise<void>|void, logger?: MenubarLogger, onFault?: (code: string) => void, timers?: TimerApi, fs?: {now?: () => number, writeFileAtomic?: (targetPath: string, data: string) => Promise<void>}, throttleMs?: number, quitGraceMs?: number, maxRetries?: number, retryBackoffMs?: number}} MenubarOptions */
/** @typedef {{supported: boolean, enabled: boolean, active: boolean, unreadCount: number}} MenubarStatus */
/** @typedef {{start: () => void, stop: () => Promise<void>, dispose: () => Promise<void>, setEnabled: (enabled: boolean) => void, updateConfig: (options?: {privacyMode?: boolean, locale?: string, enabled?: boolean, leftClick?: 'open-app'|'open-menu', showCount?: boolean}) => void, refresh: () => void, buildView: () => MenubarView, flush: () => Promise<void>, handleAction: (action: unknown) => Promise<void>, status: () => MenubarStatus}} MenubarController */
/** @type {Map<string, Record<string, string>>} */
const localeCache = new Map();

/** @param {string} locale @returns {Record<string, string>} */
export function readLocaleDictionary(locale) {
  const cached = localeCache.get(locale);
  if (cached !== undefined) return cached;
  /** @type {Record<string, string>} */
  let dict = {};
  for (const candidate of [locale, 'en', 'zh']) {
    try {
      const path = join(PACKAGE_ROOT, 'locale', `${candidate}.json`);
      const parsed = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
      // The parsed object also carries the nested `meta` block; every reader goes through
      // `docString`, which only accepts string leaves, so non-string fields are ignored.
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) { dict = /** @type {Record<string, string>} */ (parsed); break; }
    } catch { /* next candidate */ }
  }
  localeCache.set(locale, dict);
  return dict;
}
/** @param {Record<string, string>} dict @param {string} key @param {string} fallback @returns {string} */
function docString(dict, key, fallback) {
  const value = dict[key];
  return typeof value === 'string' && value !== '' ? value : fallback;
}
/**
 * @param {{count: number, items: {sessionId: string, title: string, kind: string}[]}} snapshot
 * @param {{privacyMode: boolean, locale: string, enabled: boolean, leftClick?: 'open-app'|'open-menu', showCount?: boolean, now: () => number}} facts
 * @returns {MenubarView}
 */
export function buildMenubarView(snapshot, facts) {
  const count = typeof snapshot?.count === 'number' && snapshot.count >= 0 ? snapshot.count : 0;
  const rawItems = Array.isArray(snapshot?.items) ? snapshot.items : [];
  const items = rawItems.slice(0, 8).map((item) => ({
    sessionId: String(item.sessionId),
    title: facts.privacyMode ? '' : String(item.title ?? ''),
    kind: String(item.kind ?? 'completed'),
  }));
  const dict = readLocaleDictionary(facts.locale);
  /** @type {Record<string, string>} */
  const kinds = {};
  for (const kind of ['approval', 'choice', 'input', 'completed', 'failed']) kinds[kind] = docString(dict, `menubar.kind.${kind}`, kind);
  const showCount = facts.showCount !== false;
  const leftClick = facts.leftClick === 'open-menu' ? 'open-menu' : 'open-app';
  return {
    ts: facts.now(), count, statusKey: count === 0 ? 'none' : count === 1 ? 'some' : 'many',
    countText: !showCount ? '' : count > 99 ? ' 99+' : count > 0 ? ` ${count}` : '', items,
    paused: facts.enabled === false, leftClick, showCount, canMarkAll: count > 0, i18n: buildI18n(dict, kinds),
  };
}
/**
 * @param {Record<string, string>} dict
 * @param {Record<string, string>} kinds
 * @returns {MenubarView['i18n']}
 */
function buildI18n(dict, kinds) {
  /** @type {Record<string, string>} */
  const out = {};
  const table = [
    ['none', 'menubar.status.none', ''], ['some', 'menubar.status.some', ''], ['many', 'menubar.status.many', ''],
    ['unknownSession', 'menubar.unknownSession', ''], ['item', 'menubar.item', '{title}'],
    ['markAll', 'menubar.markAll', ''],
    ['openApp', 'menubar.openApp', ''], ['pause', 'menubar.pause', ''], ['resume', 'menubar.resume', ''],
    ['pausedSuffix', 'menubar.pausedSuffix', ''],
  ];
  for (const [key, localeKey, fallback] of table) out[key] = docString(dict, localeKey, fallback);
  return /** @type {MenubarView['i18n']} */ ({ ...out, kinds });
}
/** @param {unknown} raw @returns {string|null} */
export function normalizeAction(raw) {
  const action = typeof raw === 'object' && raw !== null ? /** @type {Record<string, unknown>} */ (raw).action : undefined;
  if (typeof action !== 'string' || action === '') return null;
  if (action === 'show-app' || action === 'mark-all-read' || action === 'toggle-enabled') return action;
  return action.startsWith('open:') && action.length > 5 ? action : null;
}
/**
 * @param {MenubarOptions} options - resolved host facts (all injectable).
 * @returns {MenubarController}
 */
export function createMenubarController(options) {
  const platform = typeof options.platform === 'string' ? options.platform : process.platform;
  const helperPath = options.helperPath || MENUBAR_HELPER_PATH;
  const osascriptPath = options.osascriptPath || OSASCRIPT_BIN;
  const openPath = options.openPath || OPEN_BIN;
  const spawnImpl = options.spawnImpl ?? ((command, args, spawnOptions) => nodeSpawn(command, [...args], spawnOptions));
  const logger = options.logger ?? {};
  const timers = options.timers ?? {
    setTimeout: (fn, ms) => { const handle = setTimeout(fn, ms); handle.unref?.(); return handle; },
    clearTimeout: (handle) => clearTimeout(/** @type {ReturnType<typeof setTimeout>} */ (handle)),
  };
  const now = options.fs?.now ?? (() => Date.now());
  const writeAtomic = options.fs?.writeFileAtomic ?? ((targetPath, data) => writeFileAtomic(targetPath, data));
  const throttleMs = options.throttleMs ?? VIEW_THROTTLE_MS;
  const quitGraceMs = typeof options.quitGraceMs === 'number' && Number.isFinite(options.quitGraceMs) && options.quitGraceMs >= 0 ? options.quitGraceMs : QUIT_GRACE_MS;
  const maxRetries = options.maxRetries ?? MAX_RETRIES;
  const retryBackoffMs = options.retryBackoffMs ?? RETRY_BACKOFF_MS;
  const pid = typeof options.pid === 'number' && Number.isInteger(options.pid) && options.pid > 0 ? options.pid : process.pid;
  const viewPath = join(options.dshHome, STATE_DIR_NAME, MENUBAR_VIEW_FILE_NAME);

  let featureEnabled = options.enabled !== false;
  let privacyMode = options.privacyMode === true;
  let locale = typeof options.locale === 'string' && options.locale !== '' ? options.locale : 'zh';
  let masterEnabled = options.masterEnabled !== false;
  /** @type {'open-app'|'open-menu'} */
  let leftClick = options.leftClick === 'open-menu' ? 'open-menu' : 'open-app';
  let showCount = options.showCount !== false;
  /** @type {ChildLike|null} */
  let child = null;
  let disposed = false;
  let quitting = false;
  /** Identity of the helper instance the current view addresses (fresh on every launch). */
  let instanceId = '';
  /** A serialized launch is in flight (view write, then spawn). */
  let starting = false;
  /** A launch was requested while another one was still in flight. */
  let pendingStart = false;
  /** Bumped whenever a launch is invalidated (stop / disable / dispose), aborting it. */
  let startGeneration = 0;
  let crashCount = 0;
  let fused = false;
  /** @type {unknown} */
  let retryTimer = null;
  /** @type {unknown} */
  let viewTimer = null;
  let lastWrite = -Infinity;
  let pendingView = false;
  let writing = false;
  /** @type {Promise<void>|null} */
  let writeInFlight = null;
  /** The in-flight quit-view write of the most recent graceful stop, or null. */
  /** @type {Promise<void>|null} */
  let quitWrite = null;
  /** The serialized launch promise, or null. */
  /** @type {Promise<void>|null} */
  let startPromise = null;

  /** @param {unknown} error @returns {string} */
  const errText = (error) => error instanceof Error ? error.message : String(error);
  /** @param {string} message */
  const warn = (message) => { try { logger.warn?.(message); } catch { /* best-effort */ } };
  /** @param {string} message */
  const note = (message) => { try { (logger.note ?? logger.warn)?.(message); } catch { /* best-effort */ } };

  const readSnapshot = () => {
    try {
      const snapshot = options.unreadLedger?.getSnapshot(privacyMode);
      if (snapshot !== undefined && snapshot !== null && typeof snapshot === 'object') return snapshot;
    } catch { /* empty */ }
    return { count: 0, items: [] };
  };

  const buildView = () => ({ ...buildMenubarView(readSnapshot(), { privacyMode, locale, enabled: masterEnabled, leftClick, showCount, now }), instanceId });
  const writeViewNow = () => {
    if (disposed || quitting) return writeInFlight ?? Promise.resolve();
    if (writing) { pendingView = true; return writeInFlight ?? Promise.resolve(); }
    writing = true;
    writeInFlight = (async () => {
      try {
        await writeAtomic(viewPath, `${JSON.stringify(buildView())}\n`);
        lastWrite = now();
      } catch (error) {
        note(`[dsh-notify] menubar: view write failed: ${errText(error)}`);
      } finally {
        writing = false;
        writeInFlight = null;
        if (pendingView) { pendingView = false; scheduleView(0); }
      }
    })();
    return writeInFlight;
  };
  /** @param {number} [delay] */
  const scheduleView = (delay) => {
    if (disposed || quitting) return;
    if (viewTimer !== null) return void (pendingView = true);
    const wait = typeof delay === 'number' ? delay : Math.max(0, throttleMs - (now() - lastWrite));
    viewTimer = timers.setTimeout(() => {
      viewTimer = null;
      if (disposed) return;
      if (now() - lastWrite < throttleMs) return void scheduleView();
      void writeViewNow();
    }, wait);
  };

  const openDshUrl = () => {
    try {
      const spawned = spawnImpl(openPath, [DSH_OPEN_URL], { stdio: 'ignore', windowsHide: false });
      if (spawned === null || spawned === undefined) return false;
      try { /** @type {{unref?: () => void, once?: (event: string, listener: () => void) => unknown}} */ (spawned).unref?.(); } catch { /* ignore */ }
      try { spawned.once?.('error', () => {}); } catch { /* ignore */ }
      return true;
    } catch (error) { warn(`[dsh-notify] menubar: open dsh:// failed: ${errText(error)}`); }
    return false;
  };

  const refresh = () => {
    if (disposed || !featureEnabled || platform !== 'darwin' || fused || child === null) return;
    scheduleView();
  };

  /** @param {unknown} raw @returns {Promise<void>} */
  const handleAction = async (raw) => {
    const action = normalizeAction(typeof raw === 'string' ? { action: raw } : raw);
    if (action === null) return;
    if (action === 'show-app') {
      openDshUrl();
      // A synthetic test entry is not a real session: the status-button click settles it
      // (clear the ledger entry, notify the Host, publish the emptied view). Real unread
      // sessions stay governed by the window focus report (`activeSessionId`).
      let cleared = false;
      try {
        if (options.unreadLedger?.get?.(TEST_SESSION_ID) !== undefined) {
          options.unreadLedger?.clearOnFocus?.(TEST_SESSION_ID);
          cleared = true;
        }
      } catch { /* best-effort */ }
      if (cleared) {
        await options.onCleared?.();
        refresh();
      }
      return;
    }
    if (action.startsWith('open:')) {
      const sessionId = action.slice(5);
      openDshUrl();
      if (sessionId === TEST_SESSION_ID) {
        // A synthetic test entry is not a real session: never broadcast a focus event
        // (the client would try to open a session id that does not exist); just settle it.
        try { options.unreadLedger?.clearOnFocus?.(sessionId); } catch { /* best-effort */ }
        await options.onCleared?.();
        return void refresh();
      }
      try { options.queue?.focusSession?.(sessionId); } catch (error) { warn(`[dsh-notify] menubar: focus event failed: ${errText(error)}`); }
      try { options.unreadLedger?.clearSession?.(sessionId); } catch { /* best-effort */ }
      return void refresh();
    }
    if (action === 'mark-all-read') {
      try { options.unreadLedger?.clearAll?.(); } catch { /* best-effort */ }
      await options.onCleared?.();
      return void refresh();
    }
    try {
      const updated = await options.toggleEnabled?.();
      if (updated !== undefined) options.broadcastSettings?.(updated);
    } catch (error) { warn(`[dsh-notify] menubar: toggle-enabled failed: ${errText(error)}`); }
    refresh();
  };

  /** @param {string} line */
  const handleStdoutLine = (line) => {
    const text = line.trim();
    if (text === '') return;
    let parsed;
    try { parsed = JSON.parse(text); } catch { return; }
    const action = normalizeAction(parsed);
    if (action !== null) void handleAction(action);
  };

  /**
   * Wait for a helper to exit after it was asked to quit; after `quitGraceMs` fall back to
   * `SIGTERM`. The grace timer is unref'd so a quitting helper never keeps the Host alive.
   * @param {ChildLike} running - the child that was asked to quit.
   * @returns {Promise<void>} resolves on `exit` / `close` or once the SIGTERM fallback ran.
   */
  const waitForChildExit = (running) => new Promise((resolve) => {
    let settled = false;
    /** @type {unknown} */
    let timer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer !== null) timers.clearTimeout(timer);
      timer = null;
      resolve();
    };
    try {
      running.on?.('exit', finish);
      running.on?.('close', finish);
    } catch { /* listeners are best-effort */ }
    timer = timers.setTimeout(() => {
      timer = null;
      // The helper did not honour the quit view: fall back to SIGTERM.
      try { running.kill?.('SIGTERM'); } catch { /* ignore */ }
      finish();
    }, quitGraceMs);
    try { /** @type {{unref?: () => void}} */ (timer)?.unref?.(); } catch { /* ignore */ }
  });

  /**
   * Stop the running helper gracefully: detach it from `child` first (so its exit is never
   * counted as a crash and schedules no retry), ask it to quit through the view file, and
   * wait for its exit with the SIGTERM grace fallback.
   * @returns {{written: Promise<void>, exited: Promise<void>|null}} the quit-view write, and
   *   the exit wait (null when no helper was running).
   */
  const stopChild = () => {
    if (retryTimer !== null) { timers.clearTimeout(retryTimer); retryTimer = null; }
    // Invalidate any launch that is still waiting to write its view / spawn.
    startGeneration += 1;
    pendingStart = false;
    const running = child;
    if (running === null) return { written: quitWrite ?? Promise.resolve(), exited: null };
    child = null;
    quitting = true;
    clearViewTimer();
    const stoppingId = instanceId;
    const exited = waitForChildExit(running);
    quitWrite = (async () => {
      // Let an in-flight normal view write finish first so the quit view is the last word.
      try { if (writeInFlight !== null) await writeInFlight; } catch { /* ignore */ }
      try {
        // Keep the stopped instance's identity: a helper that has already been replaced must
        // not honour this quit view, only the one it was written for.
        await writeAtomic(viewPath, `${JSON.stringify({ ...buildView(), instanceId: stoppingId, quit: true })}\n`);
      } catch (error) {
        note(`[dsh-notify] menubar: quit view write failed: ${errText(error)}`);
      }
    })();
    return { written: quitWrite, exited };
  };

  const spawnChild = () => {
    if (disposed || platform !== 'darwin' || !featureEnabled || fused) return false;
    if (child !== null) return true;
    const args = ['-l', 'JavaScript', helperPath, viewPath, String(pid), instanceId];
    let spawned;
    try { spawned = spawnImpl(osascriptPath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: false }); } catch (error) { warn(`[dsh-notify] menubar: spawn failed: ${errText(error)}`); return false; }
    if (spawned === null || spawned === undefined) { warn('[dsh-notify] menubar: spawn returned no child handle'); return false; }
    child = spawned;
    quitting = false;
    const current = spawned;
    const spawnedAt = now();
    /** @param {number|null} code @param {string|null} signal */
    const onExit = (code, signal) => {
      if (child !== current) return;
      child = null;
      if (code === 0 || retryTimer !== null) return;
      // A helper that ran for a long time and then died once is not a crash loop: reset
      // the streak so a rare exit after days of stable running never fuses the feature.
      if (now() - spawnedAt >= STABLE_RUN_MS) crashCount = 0;
      if (crashCount >= maxRetries) {
        fused = true;
        warn(`[dsh-notify] menubar: helper crashed ${String(crashCount)} times; giving up`);
        try { options.onFault?.(FAULT_MENUBAR_CRASHED); } catch { /* best-effort */ }
        return;
      }
      crashCount += 1;
      const delay = crashCount * retryBackoffMs;
      warn(`[dsh-notify] menubar: helper exited (code ${String(code ?? 'null')}, signal ${String(signal ?? 'null')}); retrying in ${String(delay)}ms`);
      retryTimer = timers.setTimeout(() => {
        retryTimer = null;
        if (!disposed && featureEnabled && !fused) void launchChild();
      }, delay);
    };
    /** @param {() => void} fn */
    const guard = (fn) => { try { fn(); } catch (error) { warn(`[dsh-notify] menubar: ${errText(error)}`); } };
    guard(() => {
      current.on?.('exit', (...args2) => { const [first, second] = args2; onExit(typeof first === 'number' ? first : null, typeof second === 'string' ? second : null); });
      current.once?.('error', (error) => { warn(`[dsh-notify] menubar: child error: ${errText(error)}`); });
    });
    guard(() => { if (current.stdout != null) createInterface({ input: /** @type {import('node:stream').Readable} */ (current.stdout) }).on('line', handleStdoutLine); });
    guard(() => {
      /** @type {import('node:stream').Readable|undefined} */ (current.stderr)?.on('data', (chunk) => {
        const text = String(chunk);
        warn(`[dsh-notify] menubar: helper stderr: ${text.length > STDERR_LOG_MAX ? text.slice(0, STDERR_LOG_MAX) : text}`);
      });
    });
    return true;
  };

  /**
   * Start a fresh helper instance: new identity, wait for any in-flight view write (a quit
   * view from the previous instance included), write the fresh non-quit view, then spawn.
   * Serialized and cancellable: a request while a launch is in flight is remembered and
   * re-run afterwards, and a disable / dispose / fuse during the wait aborts the spawn.
   * @returns {Promise<void>} resolves once this attempt settled.
   */
  const launchChild = () => {
    if (disposed || platform !== 'darwin' || !featureEnabled || fused) return Promise.resolve();
    if (child !== null) return Promise.resolve();
    if (starting) { pendingStart = true; return startPromise ?? Promise.resolve(); }
    starting = true;
    pendingStart = false;
    const generation = ++startGeneration;
    const attempt = (async () => {
      try {
        const nextId = randomUUID().slice(0, 8);
        quitting = false;
        // Let the previous quit view (and any normal view write) land first: the fresh view
        // must be the last word on disk before the new helper reads it.
        try { if (quitWrite !== null) await quitWrite; } catch { /* ignore */ }
        try { if (writeInFlight !== null) await writeInFlight; } catch { /* ignore */ }
        if (disposed || !featureEnabled || fused || generation !== startGeneration) return;
        instanceId = nextId;
        await writeViewNow();
        if (disposed || !featureEnabled || fused || generation !== startGeneration) return;
        if (spawnChild()) {
          // The ledger may have changed while the launch was waiting (its refresh calls were
          // ignored with no child to address): publish the current state right away.
          refresh();
        }
      } finally {
        starting = false;
        startPromise = null;
        if (pendingStart) { pendingStart = false; void launchChild(); }
      }
    })();
    startPromise = attempt;
    return attempt;
  };

  const start = () => {
    if (disposed || platform !== 'darwin' || !featureEnabled || fused) return;
    let exists = false;
    try { exists = existsSync(helperPath); } catch { /* missing */ }
    if (!exists) return void warn(`[dsh-notify] menubar: helper not found at ${helperPath}`);
    void launchChild();
  };

  /** @param {boolean} enabled */
  const setEnabled = (enabled) => {
    const next = enabled !== false;
    if (next === featureEnabled) return;
    featureEnabled = next;
    if (next) {
      // Turning the switch off and on again is the user's recovery path from a crash fuse.
      fused = false;
      crashCount = 0;
      start();
    } else stopChild();
  };
  /** @param {{privacyMode?: boolean, locale?: string, enabled?: boolean, leftClick?: 'open-app'|'open-menu', showCount?: boolean}} [patch] */
  const updateConfig = (patch = {}) => {
    if (typeof patch.privacyMode === 'boolean') privacyMode = patch.privacyMode;
    if (typeof patch.locale === 'string' && patch.locale !== '') locale = patch.locale;
    if (typeof patch.enabled === 'boolean') masterEnabled = patch.enabled;
    if (patch.leftClick === 'open-app' || patch.leftClick === 'open-menu') leftClick = patch.leftClick;
    if (typeof patch.showCount === 'boolean') showCount = patch.showCount;
    refresh();
  };

  const clearViewTimer = () => { if (viewTimer !== null) { timers.clearTimeout(viewTimer); viewTimer = null; } };

  return {
    start, setEnabled, updateConfig, refresh, buildView,
    handleAction: async (raw) => handleAction(raw),
    // `starting` counts as active: a launch is writing its fresh view and is about to spawn,
    // so an immediately following GET /health must not report "not running".
    status: () => ({ supported: platform === 'darwin', enabled: featureEnabled, active: child !== null || (starting && !quitting && !disposed), unreadCount: readSnapshot().count }),
    async flush() { clearViewTimer(); if (!disposed) await writeViewNow(); },
    async stop() {
      const { written, exited } = stopChild();
      clearViewTimer();
      await written;
      if (exited !== null) await exited;
    },
    dispose() {
      if (disposed) return quitWrite ?? writeInFlight ?? Promise.resolve();
      disposed = true;
      clearViewTimer();
      // The returned promise settles once the quit view landed; the child's exit is guarded
      // by the unref'd grace timer so teardown never blocks the Host process.
      const { written } = stopChild();
      return Promise.all([writeInFlight ?? Promise.resolve(), written]).then(() => undefined);
    },
  };
}
