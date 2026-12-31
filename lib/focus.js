/**
 * Focus assist: raise the DeepSeek Harness main window after a notification click.
 *
 * Only Windows Desktop needs help: the renderer's `window.focus()` cannot bring back a
 * minimized or hidden Electron window. The supported route is Electron's own single
 * instance lock: launching a second copy of the Desktop executable makes the running
 * instance emit `second-instance` and restore its main window. The child must NOT
 * inherit `ELECTRON_RUN_AS_NODE` (it would start as plain Node and do nothing), so the
 * environment is copied and the Electron mode switches are removed.
 *
 * No external helper binary (Swift app, PowerShell COM activator, foreign AUMID,
 * dbus-next) is ever spawned: the executable is `process.execPath`, i.e. DeepSeek
 * Harness Desktop itself. Every platform answers a stable, idempotent, non-throwing
 * result:
 *   - win32 + Desktop: spawn detached + unref -> { raised: true, method: 'second-instance' }
 *     (spawn failure -> raised: false, reason: 'spawn-failed', logged as a warning);
 *   - win32 without the Desktop shell: { raised: false, method: 'none', reason: 'not-desktop' };
 *   - darwin: `/usr/bin/open dsh://open` — the DSH Desktop app registers the `dsh` URL
 *     scheme and its `open-url` handler calls show()+focus() on the main window, which
 *     also raises a window hidden by the red close button. The command is a macOS
 *     system tool, not a helper binary (R11 bans swift / powershell / pwsh / osascript /
 *     dbus-next / terminal-notifier, none of which is used here). A spawn failure is
 *     reported as { raised: false, method: 'dsh-url', reason: 'spawn-failed' };
 *   - every other platform: { raised: false, method: 'renderer', reason: 'renderer-only' }.
 */
import { spawn as nodeSpawn } from 'node:child_process';

/** macOS system tool used to open the `dsh://` URL scheme. */
const OPEN_BIN = '/usr/bin/open';

/** `dsh://open` raises the DSH Desktop main window (show + focus). */
const DSH_OPEN_URL = 'dsh://open';

/**
 * Result of one raise attempt.
 * @typedef {object} FocusResult
 * @property {true} ok
 * @property {string} platform - host platform (`process.platform` value).
 * @property {boolean} desktop - whether the host runs under the DSH Desktop shell.
 * @property {boolean} raised - whether a raise action was actually started.
 * @property {'second-instance'|'dsh-url'|'none'|'renderer'} method - strategy used (or skipped).
 * @property {string} [reason] - stable code when `raised` is false.
 */

/**
 * Spawn options this service passes (a subset of `node:child_process` SpawnOptions).
 * @typedef {{env: NodeJS.ProcessEnv, detached: boolean, stdio: 'ignore', windowsHide: boolean}} FocusSpawnOptions
 */

/**
 * Spawn function signature (injectable for tests).
 * @typedef {(command: string, args: readonly string[], options: FocusSpawnOptions) => {unref?: () => void} | null | undefined} SpawnImpl
 */

/**
 * Logger subset used here.
 * @typedef {{warn?: (message: string) => void}} FocusLogger
 */

/**
 * @typedef {object} FocusOptions
 * @property {string} [platform] - defaults to `process.platform`.
 * @property {boolean} [desktop] - whether the host runs under the DSH Desktop shell.
 * @property {string} [execPath] - defaults to `process.execPath`.
 * @property {NodeJS.ProcessEnv} [env] - defaults to `process.env` (never mutated).
 * @property {SpawnImpl} [spawnImpl] - defaults to `node:child_process` spawn.
 * @property {FocusLogger} [logger] - warning sink (defaults to a no-op).
 * @property {string} [openBin] - macOS `open` tool path (defaults to `/usr/bin/open`; tests inject a fake).
 */

/**
 * The focus assist service.
 * @typedef {object} FocusService
 * @property {() => FocusResult} raise - attempt to raise the main window (never throws).
 */

/**
 * Environment switches removed from the child: with `ELECTRON_RUN_AS_NODE` set, the
 * Desktop executable would run as plain Node instead of starting a second Electron
 * instance, so the single-instance lock would never fire. `ELECTRON_NO_ATTACH_CONSOLE`
 * is dropped so the short-lived second instance is free to attach a console if needed.
 */
const STRIPPED_ENV_KEYS = Object.freeze(['ELECTRON_RUN_AS_NODE', 'ELECTRON_NO_ATTACH_CONSOLE']);

/**
 * Create the focus assist service. All host facts are injectable for unit tests.
 *
 * @param {FocusOptions} [options] - injectable host facts.
 * @returns {FocusService} the service.
 */
export function createFocusService(options = {}) {
  const platform = typeof options.platform === 'string' ? options.platform : process.platform;
  const desktop = options.desktop === true;
  const execPath = typeof options.execPath === 'string' ? options.execPath : process.execPath;
  const env = options.env ?? process.env;
  const openBin = typeof options.openBin === 'string' && options.openBin !== '' ? options.openBin : OPEN_BIN;
  /** @type {SpawnImpl} */
  const defaultSpawn = (command, args, spawnOptions) => nodeSpawn(command, [...args], spawnOptions);
  const spawnImpl = options.spawnImpl ?? defaultSpawn;
  const logger = options.logger ?? {};
  /**
   * Log one warning without ever letting the logger take focus assist down.
   * @param {string} message - warning text.
   * @returns {void}
   */
  const warn = (message) => {
    try {
      logger.warn?.(message);
    } catch {
      // Logging is best-effort.
    }
  };

  /**
   * Build one result object.
   * @param {boolean} raised - whether a raise action was started.
   * @param {'second-instance'|'dsh-url'|'none'|'renderer'} method - strategy used (or skipped).
   * @param {string} [reason] - stable code when `raised` is false.
   * @returns {FocusResult} the result.
   */
  const result = (raised, method, reason) => {
    /** @type {FocusResult} */
    const value = { ok: true, platform, desktop, raised, method };
    if (reason !== undefined) value.reason = reason;
    return value;
  };

  /**
   * macOS: open `dsh://open` with the system `open` tool so DSH Desktop raises its main
   * window (show + focus, including a window hidden by the red close button).
   * @returns {FocusResult} the result.
   */
  const raiseDarwin = () => {
    try {
      const child = spawnImpl(openBin, [DSH_OPEN_URL], { env, detached: true, stdio: 'ignore', windowsHide: false });
      if (child === null || child === undefined || typeof child.unref !== 'function') {
        warn('[dsh-notify] focus assist: open dsh:// spawn returned no child handle');
        return result(false, 'dsh-url', 'spawn-failed');
      }
      child.unref();
    } catch (error) {
      warn(`[dsh-notify] focus assist: open dsh:// spawn failed: ${error instanceof Error ? error.message : String(error)}`);
      return result(false, 'dsh-url', 'spawn-failed');
    }
    return result(true, 'dsh-url');
  };

  return {
    raise() {
      if (platform === 'darwin') return raiseDarwin();
      if (platform !== 'win32') return result(false, 'renderer', 'renderer-only');
      if (!desktop) return result(false, 'none', 'not-desktop');
      /** @type {NodeJS.ProcessEnv} */
      const childEnv = { ...env };
      for (const key of STRIPPED_ENV_KEYS) delete childEnv[key];
      try {
        const child = spawnImpl(execPath, [], { env: childEnv, detached: true, stdio: 'ignore', windowsHide: true });
        if (child === null || child === undefined || typeof child.unref !== 'function') {
          warn('[dsh-notify] focus assist: second-instance spawn returned no child handle');
          return result(false, 'second-instance', 'spawn-failed');
        }
        child.unref();
      } catch (error) {
        warn(`[dsh-notify] focus assist: second-instance spawn failed: ${error instanceof Error ? error.message : String(error)}`);
        return result(false, 'second-instance', 'spawn-failed');
      }
      return result(true, 'second-instance');
    },
  };
}
