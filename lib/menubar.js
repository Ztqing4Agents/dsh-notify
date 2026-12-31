/**
 * macOS native menu-bar unread badge controller.
 *
 * DSH Desktop 0.4.1-alpha creates an Electron Tray on win32/linux only and exposes no
 * Dock badge or Tray service on darwin, so this plugin ships its own status-bar helper:
 * `assets/menubar-darwin.js` (JavaScript for Automation), launched by the Host with
 * `/usr/bin/osascript -l JavaScript <helper> <view.json> <hostPid>`. It adds an accessory
 * (no Dock tile, no Cmd-Tab entry) status item showing the DSH app icon and the unread
 * session count, with a drop-down listing unread sessions and a few actions.
 *
 * Process model:
 *   - Host -> helper: a JSON view file `$DSH_HOME/dsh-notify/menubar-view.json`, rewritten
 *     atomically (temp file + rename, EPERM/EBUSY retried) at most every `throttleMs`
 *     (200 ms) — only the latest snapshot of the window is ever written. All copy (menu
 *     labels, status text, per-kind labels) is produced here from `locale/{zh,en}.json`
 *     and `settings.privacyMode`; the helper contains no copy of its own.
 *   - helper -> Host: a JSON action file `$DSH_HOME/dsh-notify/menubar-action.json`
 *     written atomically by the helper; the Host polls it with `fs.watchFile` (~150 ms),
 *     consumes each new `id` once and dispatches the action below. The helper also
 *     writes `{"quit": true}` at the end of its own shutdown so a lingering action file
 *     never replays.
 *   - the helper polls the Host pid every 500 ms (`$.kill(hostPid, 0)`) and terminates
 *     itself as soon as the Host is gone (no orphans after a crash or Cmd-Q).
 *
 * Actions:
 *   - `show-app`        open `dsh://open` (raises the main window) with `/usr/bin/open`;
 *   - `open:<sessionId>` open `dsh://open`, then `queue.focusSession(sessionId)` so every
 *                       window switches to that session, and clear the session from the ledger;
 *   - `mark-all-read`   clear the unread ledger;
 *   - `toggle-enabled`  flip `settings.enabled` through the settings store and broadcast
 *                       the `settings` event to the Long-Poll clients.
 *
 * Failure policy: only on darwin with `settings.menubarEnabled === true` is a child
 * started; an unexpected exit is retried with linear backoff and, after `MAX_RETRIES`
 * crashes, the controller gives up (fuse) and records the `menubar_crashed` fault. Every
 * host fact (platform, spawn, filesystem paths, clock, timers, logger) is injectable so
 * unit tests run without a real macOS GUI.
 */
import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync, readFileSync, unwatchFile, watchFile } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DSH_OPEN_URL,
  MENUBAR_ACTION_FILE_NAME,
  MENUBAR_VIEW_FILE_NAME,
  STATE_DIR_NAME,
} from './shared/constants.js';
import { writeFileAtomic } from './shared/write-lock.js';

/** Package root (the directory holding `assets/` and `locale/`). */
const PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

/** Absolute path of the JXA helper shipped in `assets/`. */
export const MENUBAR_HELPER_PATH = join(PACKAGE_ROOT, 'assets', 'menubar-darwin.js');

/** State directory name under `$DSH_HOME` (same directory as `settings.json`). */
export { STATE_DIR_NAME };

/** macOS `osascript` interpreter used to run the JXA helper (absolute system path, not PATH lookup). */
const OSASCRIPT_BIN = '/usr/bin/osascript';

/** macOS `open` tool used for `dsh://open`. */
const OPEN_BIN = '/usr/bin/open';

/** Default view-write throttle, in milliseconds. */
export const VIEW_THROTTLE_MS = 200;

/** How many times a view write is retried when the rename reports EPERM / EBUSY. */
export const VIEW_WRITE_RETRIES = 3;

/** Base delay between view-write retries, in milliseconds (linear: n * base). */
export const VIEW_WRITE_RETRY_MS = 15;

/** Errno codes a concurrent reader/Antivirus/Spotlight scan can raise on rename; retried briefly. */
const RETRYABLE_WRITE_CODES = Object.freeze(['EPERM', 'EBUSY']);

/**
 * Errors marked retryable for the view-write path.
 * @param {unknown} error - caught error.
 * @returns {boolean} true for EPERM / EBUSY.
 */
function isRetryableWriteError(error) {
  const code = typeof error === 'object' && error !== null ? /** @type {{code?: unknown}} */ (error).code : undefined;
  return typeof code === 'string' && RETRYABLE_WRITE_CODES.includes(code);
}

/** Default grace period before a stopping child is killed, in milliseconds. */
export const STOP_GRACE_MS = 1500;

/** Crashes tolerated before the helper is given up on (fuse), with linear backoff. */
export const MAX_RETRIES = 5;

/** Backoff step between crash restarts, in milliseconds (attempt n waits n * step). */
export const RETRY_BACKOFF_MS = 250;

/** Poll interval of the action file, in milliseconds. */
export const ACTION_POLL_MS = 150;

/** Fault code recorded when the helper crashed more than MAX_RETRIES times. */
export const FAULT_MENUBAR_CRASHED = 'menubar_crashed';

/**
 * A spawned child handle subset used here (node:child_process ChildProcess, or a fake).
 * @typedef {object} ChildLike
 * @property {number} [pid]
 * @property {(event: string, listener: (...args: unknown[]) => void) => unknown} [once]
 * @property {(event: string, listener: (...args: unknown[]) => void) => unknown} [on]
 * @property {() => void} [kill]
 * @property {() => void} [unref]
 */

/**
 * Spawn options the controller passes (a subset of node:child_process SpawnOptions).
 * @typedef {{stdio: 'ignore'|'pipe', windowsHide: boolean}} MenubarSpawnOptions
 */

/**
 * Spawn function signature (injectable for tests).
 * @typedef {(command: string, args: readonly string[], options: MenubarSpawnOptions) => ChildLike | null | undefined} SpawnImpl
 */

/**
 * Timer functions (injectable for tests).
 * @typedef {{setTimeout: (fn: () => void, ms: number) => unknown, clearTimeout: (handle: unknown) => void}} TimerApi
 */

/**
 * One menu-bar view snapshot (the JSON written to view.json).
 * @typedef {object} MenubarView
 * @property {number} ts
 * @property {number} count
 * @property {'none'|'some'|'many'} statusKey - which status text the helper shows (`count` 0, 1, 2+)
 * @property {string} countText - badge text (`''`, `' 1'`, `' 7'`, `' 99+'`)
 * @property {{sessionId: string, title: string, kind: string}[]} items - at most 8, newest first
 * @property {boolean} paused - true when the master switch is off
 * @property {boolean} canMarkAll
 * @property {{none: string, some: string, many: string, unknownSession: string, item: string, itemAria: string, markAll: string, openApp: string, pause: string, resume: string, quit: string, kinds: Record<string, string>}} i18n
 */

/**
 * @typedef {object} MenubarLogger
 * @property {(message: string) => void} [warn]
 * @property {(message: string) => void} [note]
 */

/**
 * @typedef {object} MenubarOptions
 * @property {string} dshHome - DSH home (view/action files live under `dshHome/dsh-notify`).
 * @property {string} [platform] - defaults to `process.platform`.
 * @property {string} [locale] - `'zh' | 'en'`, defaults to `'zh'`.
 * @property {boolean} [privacyMode] - when true the view carries no session titles.
 * @property {number} [pid] - host pid passed to the helper (defaults to `process.pid`).
 * @property {boolean} [enabled] - feature switch state (`settings.menubarEnabled`, defaults true).
 * @property {boolean} [masterEnabled] - master switch state (`settings.enabled`, defaults true) — only affects the view's pause label.
 * @property {string} [helperPath] - JXA helper path (defaults to the shipped asset).
 * @property {string} [osascriptPath] - defaults to `'/usr/bin/osascript'`.
 * @property {string} [openPath] - defaults to `'/usr/bin/open'`.
 * @property {SpawnImpl} [spawnImpl] - defaults to node:child_process spawn.
 * @property {import('./unread.js').UnreadLedger} [unreadLedger] - ledger read by `buildView` and cleared by actions.
 * @property {import('./notices.js').NoticeQueue} [queue] - event queue used to publish the `focus` event.
 * @property {(settings: import('./settings-store.js').Settings) => unknown} [broadcastSettings] - broadcasts the settings event after toggle-enabled.
 * @property {() => Promise<import('./settings-store.js').Settings>|import('./settings-store.js').Settings} [toggleEnabled] - flips `settings.enabled` and returns the updated settings.
 * @property {() => Promise<void>|void} [onCleared] - called after the ledger was cleared by an action (re-publish the view).
 * @property {MenubarLogger} [logger] - warning sink.
 * @property {(code: string) => void} [onFault] - recorded when the crash fuse trips (`menubar_crashed`); wired to /health faults.
 * @property {TimerApi} [timers] - timers (defaults to the global ones).
 * @property {{now?: () => number, writeFileAtomic?: (targetPath: string, data: string) => Promise<void>, readFile?: (path: string) => Promise<string>, unlink?: (path: string) => Promise<void>}} [fs] - filesystem seams.
 * @property {{watchFile?: (path: string, options: {interval: number}, listener: (curr: {mtimeMs: number}, prev: {mtimeMs: number}) => void) => void, unwatchFile?: (path: string, listener: (curr: {mtimeMs: number}, prev: {mtimeMs: number}) => void) => void}} [watcher] - action-file watcher (defaults to fs.watchFile).
 * @property {number} [throttleMs] - view write throttle (defaults to VIEW_THROTTLE_MS).
 * @property {number} [writeRetries] - EPERM/EBUSY retries per view write (defaults to VIEW_WRITE_RETRIES).
 * @property {number} [writeRetryMs] - base delay between those retries (defaults to VIEW_WRITE_RETRY_MS).
 * @property {number} [stopGraceMs] - graceful quit grace (defaults to STOP_GRACE_MS).
 * @property {number} [maxRetries] - crash budget (defaults to MAX_RETRIES).
 * @property {number} [retryBackoffMs] - linear backoff step (defaults to RETRY_BACKOFF_MS).
 * @property {number} [actionPollMs] - action poll interval (defaults to ACTION_POLL_MS).
 */

/**
 * @typedef {object} MenubarStatus
 * @property {boolean} supported - true on darwin
 * @property {boolean} enabled - whether the feature is switched on (settings.menubarEnabled)
 * @property {boolean} active - whether the helper child is running
 * @property {number} unreadCount - current unread session count
 */

/**
 * @typedef {object} MenubarController
 * @property {() => void} start - start the helper when supported + enabled (idempotent).
 * @property {() => Promise<void>} stop - graceful quit (write `{"quit": true}`, wait, then kill).
 * @property {() => Promise<void>} dispose - cleanup: stop watching, clear timers, kill child, settle any in-flight view write.
 * @property {(enabled: boolean) => void} setEnabled - follow the feature switch (start/stop).
 * @property {(options?: {privacyMode?: boolean, locale?: string, enabled?: boolean}) => void} updateConfig - update privacy / locale / master-switch facts.
 * @property {() => void} refresh - re-publish the view (immediate if no throttle window is open).
 * @property {() => MenubarView} buildView - current view snapshot.
 * @property {() => Promise<void>} flush - write any pending view now.
 * @property {(action: unknown) => Promise<void>} handleAction - apply one helper action (also the poll entry).
 * @property {() => Promise<void>} pollAction - read and consume the action file once.
 * @property {() => MenubarStatus} status - health facts for /health.
 */

/** Cached locale dictionaries (read once per locale; the files ship with the package). */
/** @type {Map<string, Record<string, string>>} */
const localeCache = new Map();

/**
 * Read one locale dictionary (`locale/<locale>.json`) from the package root, falling
 * back to `en` and then `zh`, then to an empty map. Reading is cached per locale.
 * @param {string} locale - `zh` or `en`.
 * @returns {Record<string, string>} flat key map.
 */
function readLocaleDictionary(locale) {
  const cached = localeCache.get(locale);
  if (cached !== undefined) return cached;
  /** @type {Record<string, string>} */
  let dict = {};
  for (const candidate of [locale, 'en', 'zh']) {
    try {
      const path = join(PACKAGE_ROOT, 'locale', `${candidate}.json`);
      if (!existsSync(path)) continue;
      const parsed = JSON.parse(readFileSync(path, 'utf8'));
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        dict = /** @type {Record<string, string>} */ (parsed);
        break;
      }
    } catch {
      // try the next candidate
    }
  }
  localeCache.set(locale, dict);
  return dict;
}

/**
 * Build the i18n block of a view from one locale dictionary.
 * @param {Record<string, string>} dict - flat locale dictionary.
 * @returns {MenubarView['i18n']} i18n block.
 */
function buildI18n(dict) {
  /** @type {Record<string, string>} */
  const kinds = {};
  for (const kind of ['approval', 'choice', 'input', 'completed', 'failed']) {
    kinds[kind] = docString(dict, `menubar.kind.${kind}`, kind);
  }
  return {
    none: docString(dict, 'menubar.status.none', ''),
    some: docString(dict, 'menubar.status.some', ''),
    many: docString(dict, 'menubar.status.many', ''),
    unknownSession: docString(dict, 'menubar.unknownSession', ''),
    item: docString(dict, 'menubar.item', '{title}'),
    itemAria: docString(dict, 'menubar.itemAria', '{title}'),
    markAll: docString(dict, 'menubar.markAll', ''),
    openApp: docString(dict, 'menubar.openApp', ''),
    pause: docString(dict, 'menubar.pause', ''),
    resume: docString(dict, 'menubar.resume', ''),
    quit: docString(dict, 'menubar.quit', ''),
    kinds,
  };
}

/**
 * Read one locale string, falling back to a provided default.
 * @param {Record<string, string>} dict - locale dictionary.
 * @param {string} key - locale key.
 * @param {string} fallback - default when missing.
 * @returns {string} text.
 */
function docString(dict, key, fallback) {
  const value = dict[key];
  return typeof value === 'string' && value !== '' ? value : fallback;
}

/**
 * Build the view snapshot from the ledger + settings facts (pure).
 * @param {{count: number, items: {sessionId: string, title: string, kind: string}[]}} snapshot - ledger snapshot.
 * @param {{privacyMode: boolean, locale: string, enabled: boolean, now: () => number}} facts - view facts.
 * @returns {MenubarView} view.
 */
export function buildMenubarView(snapshot, facts) {
  const count = typeof snapshot?.count === 'number' && snapshot.count >= 0 ? snapshot.count : 0;
  const rawItems = Array.isArray(snapshot?.items) ? snapshot.items : [];
  const items = rawItems.slice(0, 8).map((item) => ({
    sessionId: String(item.sessionId),
    title: facts.privacyMode ? '' : String(item.title ?? ''),
    kind: String(item.kind ?? 'completed'),
  }));
  /** @type {'none'|'some'|'many'} */
  const statusKey = count === 0 ? 'none' : count === 1 ? 'some' : 'many';
  const countText = count > 99 ? ' 99+' : count > 0 ? ` ${count}` : '';
  return {
    ts: facts.now(),
    count,
    statusKey,
    countText,
    items,
    paused: facts.enabled === false,
    canMarkAll: count > 0,
    i18n: buildI18n(readLocaleDictionary(facts.locale)),
  };
}

/**
 * Normalize one parsed action payload into a known action string.
 * @param {unknown} raw - parsed JSON.
 * @returns {string|null} normalized action, or null when unknown.
 */
export function normalizeAction(raw) {
  if (typeof raw !== 'object' || raw === null) return null;
  const record = /** @type {Record<string, unknown>} */ (raw);
  const action = record.action;
  if (typeof action !== 'string' || action === '') return null;
  if (action === 'show-app' || action === 'mark-all-read' || action === 'toggle-enabled') return action;
  if (action.startsWith('open:')) {
    const sessionId = action.slice('open:'.length);
    return sessionId === '' ? null : `open:${sessionId}`;
  }
  return null;
}

/**
 * Create the menu-bar controller. Nothing is spawned until `start()` (or `setEnabled(true)`).
 *
 * @param {MenubarOptions} options - resolved host facts (all injectable).
 * @returns {MenubarController} controller.
 */
export function createMenubarController(options) {
  const dshHome = options.dshHome;
  const platform = typeof options.platform === 'string' ? options.platform : process.platform;
  const helperPath = typeof options.helperPath === 'string' && options.helperPath !== '' ? options.helperPath : MENUBAR_HELPER_PATH;
  const osascriptPath = typeof options.osascriptPath === 'string' && options.osascriptPath !== '' ? options.osascriptPath : OSASCRIPT_BIN;
  const openPath = typeof options.openPath === 'string' && options.openPath !== '' ? options.openPath : OPEN_BIN;
  const spawnImpl = options.spawnImpl ?? ((command, args, spawnOptions) => nodeSpawn(command, [...args], spawnOptions));
  const logger = options.logger ?? {};
  const timers = options.timers ?? {
    setTimeout: (fn, ms) => {
      const handle = setTimeout(fn, ms);
      if (typeof handle.unref === 'function') handle.unref();
      return handle;
    },
    clearTimeout: (handle) => clearTimeout(/** @type {ReturnType<typeof setTimeout>} */ (handle)),
  };
  const now = options.fs?.now ?? (() => Date.now());
  const writeAtomic = options.fs?.writeFileAtomic ?? ((targetPath, data) => writeFileAtomic(targetPath, data));
  const readText = options.fs?.readFile ?? ((path) => readFile(path, 'utf8'));
  const watchFileImpl = options.watcher?.watchFile ?? ((path, opts, listener) => watchFile(path, opts, /** @type {(curr: import('node:fs').Stats, prev: import('node:fs').Stats) => void} */ (listener)));
  const unwatchFileImpl = options.watcher?.unwatchFile ?? ((path, listener) => unwatchFile(path, /** @type {(curr: import('node:fs').Stats, prev: import('node:fs').Stats) => void} */ (listener)));
  const throttleMs = typeof options.throttleMs === 'number' && options.throttleMs >= 0 ? options.throttleMs : VIEW_THROTTLE_MS;
  const writeRetries = typeof options.writeRetries === 'number' && Number.isInteger(options.writeRetries) && options.writeRetries >= 0 ? options.writeRetries : VIEW_WRITE_RETRIES;
  const writeRetryMs = typeof options.writeRetryMs === 'number' && options.writeRetryMs >= 0 ? options.writeRetryMs : VIEW_WRITE_RETRY_MS;
  const stopGraceMs = typeof options.stopGraceMs === 'number' && options.stopGraceMs >= 0 ? options.stopGraceMs : STOP_GRACE_MS;
  const maxRetries = typeof options.maxRetries === 'number' && options.maxRetries >= 0 ? options.maxRetries : MAX_RETRIES;
  const retryBackoffMs = typeof options.retryBackoffMs === 'number' && options.retryBackoffMs >= 0 ? options.retryBackoffMs : RETRY_BACKOFF_MS;
  const actionPollMs = typeof options.actionPollMs === 'number' && options.actionPollMs >= 0 ? options.actionPollMs : ACTION_POLL_MS;
  const pid = typeof options.pid === 'number' && Number.isInteger(options.pid) && options.pid > 0 ? options.pid : process.pid;
  const stateDir = join(dshHome, STATE_DIR_NAME);
  const viewPath = join(stateDir, MENUBAR_VIEW_FILE_NAME);
  const actionPath = join(stateDir, MENUBAR_ACTION_FILE_NAME);

  let featureEnabled = options.enabled !== false;
  let privacyMode = options.privacyMode === true;
  let locale = typeof options.locale === 'string' && options.locale !== '' ? options.locale : 'zh';
  // The master switch (settings.enabled) only affects the view's pause label; the
  // SettingsSnapshot passed to the controller carries it separately.
  let masterEnabled = options.masterEnabled !== false;

  /** @type {ChildLike|null} */
  let child = null;
  let active = false;
  let disposed = false;
  let crashCount = 0;
  let fused = false;
  /** True between a stop request and the child's exit (or the kill fallback). */
  let stopping = false;
  /** @type {unknown} */
  let retryTimer = null;
  /** @type {unknown} */
  let stopTimer = null;
  /** @type {(() => void)[]} */
  let stopWaiters = [];
  /** @type {Promise<void>|null} */
  let stopPromise = null;
  /** @type {unknown} */
  let viewTimer = null;
  let lastWrite = -Infinity;
  let pendingView = false;
  let writing = false;
  /** The write currently in flight (flush() awaits it), or null. */
  /** @type {Promise<void>|null} */
  let writeInFlight = null;
  let watching = false;
  let lastActionId = '';
  let pollInFlight = false;

  /**
   * Warn through the logger without letting it throw.
   * @param {string} message - warning text.
   * @returns {void}
   */
  const warn = (message) => {
    try {
      logger.warn?.(message);
    } catch {
      // logging is best-effort
    }
  };

  /**
   * Note a non-fatal event through the logger without letting it throw.
   * @param {string} message - note text.
   * @returns {void}
   */
  const note = (message) => {
    try {
      (logger.note ?? logger.warn)?.(message);
    } catch {
      // logging is best-effort
    }
  };

  /**
   * Read the ledger snapshot through the injected provider.
   * @returns {{count: number, items: {sessionId: string, title: string, kind: string, updatedAt: number}[]}} snapshot.
   */
  const readSnapshot = () => {
    try {
      const snapshot = options.unreadLedger?.getSnapshot(privacyMode);
      if (snapshot !== undefined && snapshot !== null && typeof snapshot === 'object') return snapshot;
    } catch {
      // fall through to the empty snapshot
    }
    return { count: 0, items: [] };
  };

  /**
   * Current view snapshot.
   * @returns {MenubarView} view.
   */
  const buildView = () => buildMenubarView(readSnapshot(), {
    privacyMode,
    locale,
    enabled: masterEnabled,
    now,
  });

  /**
   * Write one view payload atomically, retrying briefly when the rename reports EPERM or
   * EBUSY (a concurrent reader, Spotlight or a virus scanner holding the target). Each
   * retry re-runs the whole temp-file + rename sequence with a fresh temp name; after
   * `writeRetries` retries the failure is returned to the caller to warn about.
   * @param {string} data - JSON text to write.
   * @returns {Promise<void>} resolves after the rename committed, or rejects with the last error.
   */
  const writeViewWithRetry = async (data) => {
    let attempt = 0;
    for (;;) {
      try {
        await writeAtomic(viewPath, data);
        return;
      } catch (error) {
        if (!isRetryableWriteError(error) || attempt >= writeRetries) throw error;
        attempt += 1;
        await new Promise((resolve) => {
          timers.setTimeout(() => resolve(undefined), attempt * writeRetryMs);
        });
      }
    }
  };

  /**
   * Write the current view atomically. Serialized: one write at a time, one pending retry.
   * The rename is retried on EPERM/EBUSY (`writeViewWithRetry`); a write that still fails
   * is logged and left for the next refresh, never thrown.
   * @returns {Promise<void>} resolves when the write finished (or failed and was logged).
   */
  const writeViewNow = () => {
    if (disposed) return writeInFlight ?? Promise.resolve();
    if (writing) {
      pendingView = true;
      return writeInFlight ?? Promise.resolve();
    }
    writing = true;
    writeInFlight = (async () => {
      try {
        const view = buildView();
        await writeViewWithRetry(`${JSON.stringify(view)}\n`);
        lastWrite = now();
      } catch (error) {
        note(`[dsh-notify] menubar: view write failed: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        writing = false;
        writeInFlight = null;
        if (pendingView) {
          pendingView = false;
          scheduleView(0);
        }
      }
    })();
    return writeInFlight;
  };

  /**
   * Schedule one view write, throttled to at most one write per `throttleMs`.
   * @param {number} [delay] - explicit delay (0 = as soon as possible within the throttle).
   * @returns {void}
   */
  const scheduleView = (delay) => {
    if (disposed) return;
    if (viewTimer !== null) {
      pendingView = true;
      return;
    }
    const elapsed = now() - lastWrite;
    const wait = typeof delay === 'number' ? delay : Math.max(0, throttleMs - elapsed);
    viewTimer = timers.setTimeout(() => {
      viewTimer = null;
      if (disposed) return;
      if (now() - lastWrite < throttleMs) {
        scheduleView();
        return;
      }
      void writeViewNow();
    }, wait);
  };

  /** The listener registered with watchFile (unwatchFile needs the same reference). */
  /** @type {((curr: {mtimeMs: number}, prev: {mtimeMs: number}) => void)|null} */
  let watchListener = null;

  /**
   * Start watching the action file (fs.watchFile polling).
   * @returns {void}
   */
  const startWatching = () => {
    if (watching || disposed) return;
    watching = true;
    watchListener = () => {
      void pollAction();
    };
    try {
      watchFileImpl(actionPath, { interval: actionPollMs }, watchListener);
    } catch (error) {
      watching = false;
      watchListener = null;
      warn(`[dsh-notify] menubar: action watch failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  /**
   * Stop watching the action file.
   * @returns {void}
   */
  const stopWatching = () => {
    if (!watching) return;
    watching = false;
    const listener = watchListener;
    watchListener = null;
    if (listener === null) return;
    try {
      unwatchFileImpl(actionPath, listener);
    } catch {
      // ignore
    }
  };

  /**
   * Clear every timer held by the controller.
   * @returns {void}
   */
  const clearTimers = () => {
    if (viewTimer !== null) {
      timers.clearTimeout(viewTimer);
      viewTimer = null;
    }
    if (retryTimer !== null) {
      timers.clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (stopTimer !== null) {
      timers.clearTimeout(stopTimer);
      stopTimer = null;
    }
  };

  /**
   * Start the helper child (only on darwin with the feature enabled and not fused).
   * @returns {boolean} true when a child is running.
   */
  const spawnChild = () => {
    if (disposed || platform !== 'darwin' || !featureEnabled || fused) return false;
    if (child !== null) return true;
    const args = ['-l', 'JavaScript', helperPath, viewPath, String(pid)];
    let spawned;
    try {
      spawned = spawnImpl(osascriptPath, args, { stdio: 'ignore', windowsHide: false });
    } catch (error) {
      warn(`[dsh-notify] menubar: spawn failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
    if (spawned === null || spawned === undefined) {
      warn('[dsh-notify] menubar: spawn returned no child handle');
      return false;
    }
    child = spawned;
    active = true;
    stopping = false;
    const current = spawned;
    /** @param {number|null} code @param {string|null} signal */
    const onExit = (code, signal) => {
      if (child !== current) return;
      child = null;
      active = false;
      if (stopping || disposed || code === 0) {
        // An exit we asked for (quit file / kill) or a clean exit (code 0) is not a crash.
        stopping = false;
        settleStop();
        return;
      }
      if (retryTimer !== null) return;
      if (crashCount >= maxRetries) {
        fused = true;
        warn(`[dsh-notify] menubar: helper crashed ${String(crashCount)} times; giving up`);
        try {
          options.onFault?.(FAULT_MENUBAR_CRASHED);
        } catch {
          // logging is best-effort
        }
        return;
      }
      crashCount += 1;
      const delay = crashCount * retryBackoffMs;
      warn(`[dsh-notify] menubar: helper exited (code ${String(code ?? 'null')}, signal ${String(signal ?? 'null')}); retrying in ${String(delay)}ms`);
      retryTimer = timers.setTimeout(() => {
        retryTimer = null;
        if (disposed || !featureEnabled || fused) return;
        void writeViewNow().then(() => {
          spawnChild();
        });
      }, delay);
    };
    try {
      if (typeof spawned.on === 'function') {
        spawned.on('exit', (...args2) => {
          const [first, second] = args2;
          onExit(typeof first === 'number' ? first : null, typeof second === 'string' ? second : null);
        });
      }
      if (typeof spawned.once === 'function') {
        spawned.once('error', (error) => {
          warn(`[dsh-notify] menubar: child error: ${error instanceof Error ? error.message : String(error)}`);
        });
      }
    } catch (error) {
      warn(`[dsh-notify] menubar: child events failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    startWatching();
    void writeViewNow();
    return true;
  };

  /**
   * Resolve every pending stop waiter.
   * @returns {void}
   */
  const settleStop = () => {
    const waiters = stopWaiters;
    stopWaiters = [];
    for (const waiter of waiters) waiter();
    if (stopTimer !== null) {
      timers.clearTimeout(stopTimer);
      stopTimer = null;
    }
  };

  /**
   * Gracefully stop the child: write `{"quit": true}`, wait for exit up to `stopGraceMs`,
   * then kill it. Synchronous `dispose()` maps to `kill()` immediately (no waiting).
   *
   * @param {{force?: boolean}} [opts] - force = kill immediately (dispose).
   * @returns {Promise<void>} resolves once the child is gone (or the grace period elapsed).
   */
  const stopChild = async (opts = {}) => {
    if (retryTimer !== null) {
      timers.clearTimeout(retryTimer);
      retryTimer = null;
    }
    const running = child;
    if (running === null) return;
    stopping = true;
    if (opts.force === true) {
      try {
        running.kill?.();
      } catch {
        // ignore
      }
      child = null;
      active = false;
      stopping = false;
      settleStop();
      return;
    }
    // Ask the helper to quit through the action file; it terminates on its own.
    void writeActionFile({ quit: true });
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve(undefined);
      };
      stopWaiters.push(done);
      stopTimer = timers.setTimeout(() => {
        stopTimer = null;
        if (child === running && child !== null) {
          try {
            running.kill?.();
          } catch {
            // ignore
          }
          child = null;
          active = false;
        }
        stopping = false;
        settleStop();
      }, stopGraceMs);
    });
  };

  /**
   * Write the action file (host-side writes only carry `quit`).
   * @param {Record<string, unknown>} payload - JSON payload.
   * @returns {Promise<void>} resolves after the write.
   */
  const writeActionFile = async (payload) => {
    try {
      await writeAtomic(actionPath, `${JSON.stringify(payload)}\n`);
    } catch {
      // best-effort: the graceful stop falls back to kill() after the grace period
    }
  };

  /**
   * Read the action file once and dispatch a newly written action.
   * @returns {Promise<void>} resolves after handling.
   */
  const pollAction = async () => {
    if (disposed || pollInFlight) return;
    pollInFlight = true;
    try {
      let text;
      try {
        text = await readText(actionPath);
      } catch {
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        return;
      }
      if (typeof parsed !== 'object' || parsed === null) return;
      const record = /** @type {Record<string, unknown>} */ (parsed);
      const id = typeof record.id === 'string' ? record.id : '';
      if (id !== '' && id === lastActionId) return;
      if (typeof record.quit === 'boolean') {
        if (id !== '') lastActionId = id;
        return;
      }
      const action = normalizeAction(record);
      if (action === null) return;
      if (id !== '') lastActionId = id;
      await handleAction(action);
    } finally {
      pollInFlight = false;
    }
  };

  /**
   * Apply one normalized action.
   * @param {unknown} raw - normalized action string (`show-app`, `open:<id>`, `mark-all-read`, `toggle-enabled`).
   * @returns {Promise<void>} resolves after the action was dispatched.
   */
  const handleAction = async (raw) => {
    const action = normalizeAction(typeof raw === 'string' ? { action: raw } : raw);
    if (action === null) return;
    if (action === 'show-app') {
      openDshUrl();
      return;
    }
    if (action.startsWith('open:')) {
      const sessionId = action.slice('open:'.length);
      openDshUrl();
      try {
        options.queue?.focusSession?.(sessionId);
      } catch (error) {
        warn(`[dsh-notify] menubar: focus event failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      try {
        options.unreadLedger?.clearSession?.(sessionId);
      } catch {
        // ledger clears are best-effort
      }
      refresh();
      return;
    }
    if (action === 'mark-all-read') {
      try {
        options.unreadLedger?.clearAll?.();
      } catch {
        // best-effort
      }
      await options.onCleared?.();
      refresh();
      return;
    }
    if (action === 'toggle-enabled') {
      try {
        const updated = await options.toggleEnabled?.();
        if (updated !== undefined) options.broadcastSettings?.(updated);
      } catch (error) {
        warn(`[dsh-notify] menubar: toggle-enabled failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      refresh();
    }
  };

  /** Whether the `open dsh://open` call may be attempted on this platform. */
  const openDshUrl = () => {
    try {
      const spawned = spawnImpl(openPath, [DSH_OPEN_URL], { stdio: 'ignore', windowsHide: false });
      if (spawned !== null && spawned !== undefined) {
        try {
          spawned.unref?.();
        } catch {
          // ignore
        }
        return true;
      }
    } catch (error) {
      warn(`[dsh-notify] menubar: open dsh:// failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    return false;
  };

  /**
   * Re-publish the view (throttled).
   * @returns {void}
   */
  const refresh = () => {
    if (disposed || !featureEnabled || platform !== 'darwin' || fused) return;
    if (child === null) return;
    scheduleView();
  };

  /**
   * Start the helper when supported and enabled (idempotent).
   * @returns {void}
   */
  const start = () => {
    if (disposed || platform !== 'darwin' || !featureEnabled) return;
    if (!existsSyncHelper()) {
      warn(`[dsh-notify] menubar: helper not found at ${helperPath}`);
      return;
    }
    if (!spawnChild()) return;
  };

  /**
   * Whether the helper asset exists (injectable stat through a trivial import).
   * @returns {boolean} true when the file exists.
   */
  const existsSyncHelper = () => {
    try {
      return existsSync(helperPath);
    } catch {
      return false;
    }
  };

  /**
   * Follow the feature switch: start when turning on, stop when turning off.
   * @param {boolean} enabled - new feature flag.
   * @returns {void}
   */
  const setEnabled = (enabled) => {
    const next = enabled !== false;
    if (next === featureEnabled) return;
    featureEnabled = next;
    if (next) start();
    else void stopChild();
  };

  /**
   * Update the view/config facts and refresh (throttled).
   * @param {{privacyMode?: boolean, locale?: string, enabled?: boolean}} [patch] - new facts.
   * @returns {void}
   */
  const updateConfig = (patch = {}) => {
    if (typeof patch.privacyMode === 'boolean') privacyMode = patch.privacyMode;
    if (typeof patch.locale === 'string' && patch.locale !== '') locale = patch.locale;
    if (typeof patch.enabled === 'boolean') masterEnabled = patch.enabled;
    refresh();
  };

  return {
    start,
    setEnabled,
    updateConfig,
    refresh,
    buildView,
    handleAction: async (raw) => handleAction(raw),
    pollAction,
    status() {
      return {
        supported: platform === 'darwin',
        enabled: featureEnabled,
        active: active && child !== null,
        unreadCount: readSnapshot().count,
      };
    },
    async flush() {
      if (viewTimer !== null) {
        timers.clearTimeout(viewTimer);
        viewTimer = null;
      }
      if (disposed) return;
      await writeViewNow();
    },
    async stop() {
      if (stopPromise !== null) return stopPromise;
      stopPromise = (async () => {
        await stopChild();
        stopWatching();
        if (viewTimer !== null) {
          timers.clearTimeout(viewTimer);
          viewTimer = null;
        }
      })();
      try {
        await stopPromise;
      } finally {
        stopPromise = null;
      }
    },
    dispose() {
      if (disposed) return writeInFlight ?? Promise.resolve();
      disposed = true;
      clearTimers();
      stopWatching();
      const running = child;
      if (running !== null) {
        try {
          running.kill?.();
        } catch {
          // ignore
        }
      }
      child = null;
      active = false;
      stopping = false;
      settleStop();
      // An in-flight view write has already started its fs operations: hand back its
      // promise so a caller freeing the state directory (tests, host teardown) can wait.
      return writeInFlight ?? Promise.resolve();
    },
  };
}
