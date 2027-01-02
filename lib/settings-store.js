/**
 * Settings store for `$DSH_HOME/dsh-notify/settings.json`.
 *
 *   - strict schema validation (schemaVersion 1) with explicit error messages;
 *   - defaults merge: missing keys take the schema default, partial updates
 *     (`POST /settings`) are validated against the merged result;
 *   - atomic write: every save runs under the per-key write lock and writes a
 *     private temp file next to the target, then renames it over the target;
 *   - `dshHome` is injectable so tests never touch a real `~/.dsh`.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import {
  COMPLETED_POLICIES,
  DEFAULT_SETTINGS,
  EVENT_SWITCH_KEYS,
  IDLE_AWAY_MAX_MINUTES,
  MAX_MUTED_SESSION_IDS,
  MAX_SESSION_ID_LENGTH,
  MENUBAR_LEFT_CLICK_VALUES,
  SCHEMA_VERSION,
  SETTINGS_FILE_NAME,
  STATE_DIR_NAME,
} from './shared/constants.js';
import { RouteError, routeError } from './shared/errors.js';
import { createWriteLock, writeFileAtomic } from './shared/write-lock.js';

/** Lock key used by the settings store. */
export const SETTINGS_LOCK_KEY = 'dsh-notify:settings';

/**
 * Keys earlier builds persisted that this schema no longer knows. They are stripped
 * silently from a legacy `settings.json` and from `POST /settings` patches, so an old
 * config or an old client keeps working; every other unknown key is still rejected.
 */
export const DEPRECATED_KEYS = new Set(['soundMode', 'badgeEnabled']);

/**
 * One validated settings document (schemaVersion 1).
 * @typedef {object} Settings
 * @property {1} schemaVersion
 * @property {boolean} enabled
 * @property {{approval: boolean, choice: boolean, input: boolean, failed: boolean, completed: boolean, burst: boolean}} events
 * @property {'background'|'other-session'|'always'|'never'} completedPolicy
 * @property {number} idleAwayMinutes
 * @property {boolean} keepOnReturn
 * @property {boolean} privacyMode
 * @property {boolean} muteSubagents
 * @property {boolean} muteEnabled
 * @property {string[]} mutedSessionIds
 * @property {boolean} menubarEnabled
 * @property {'open-app'|'open-menu'} menubarLeftClick
 * @property {boolean} menubarShowCount
 */

/**
 * A looser settings view used while validating and by read-only consumers.
 * @typedef {object} SettingsLike
 * @property {boolean} [enabled]
 * @property {Record<string, unknown>} [events]
 * @property {boolean} [muteSubagents]
 * @property {boolean} [muteEnabled]
 * @property {string[]} [mutedSessionIds]
 * @property {unknown} [completedPolicy]
 * @property {unknown} [idleAwayMinutes]
 * @property {unknown} [keepOnReturn]
 * @property {unknown} [privacyMode]
 * @property {unknown} [menubarEnabled]
 * @property {unknown} [menubarLeftClick]
 * @property {unknown} [menubarShowCount]
 */

/**
 * A settings object as stored or patched (fields not yet validated).
 * @typedef {Record<string, unknown>} SettingsRecord
 */

/**
 * Resolve the DSH home directory: explicit config, then `$DSH_HOME`, then `~/.dsh`.
 * @param {{dshHome?: unknown}} [config] - plugin config.
 * @param {NodeJS.ProcessEnv} [env] - environment (injectable for tests).
 * @returns {string} absolute DSH home path.
 */
export function resolveDshHome(config, env = process.env) {
  const configured = typeof config?.dshHome === 'string' ? config.dshHome.trim() : '';
  if (configured !== '') return configured;
  const fromEnv = typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : '';
  if (fromEnv !== '') return fromEnv;
  return join(homedir(), '.dsh');
}

/**
 * Build a fresh deep clone of the schema defaults.
 * @returns {Settings} default settings.
 */
export function defaultSettings() {
  return {
    ...DEFAULT_SETTINGS,
    events: { approval: true, choice: true, input: true, failed: true, completed: true, burst: true },
    mutedSessionIds: [],
  };
}

/**
 * Build a fresh deep clone of a settings object.
 * @template {Settings} T
 * @param {T} settings - settings to clone.
 * @returns {T} clone.
 */
export function cloneSettings(settings) {
  return /** @type {T} */ ({ ...settings, events: { ...settings.events }, mutedSessionIds: [...settings.mutedSessionIds] });
}

/**
 * Whether a value is a plain object (not null, not an array).
 * @param {unknown} value - candidate.
 * @returns {boolean} true for plain objects.
 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Top-level keys the schema knows. */
const KNOWN_KEYS = new Set([
  'schemaVersion', 'enabled', 'events', 'completedPolicy', 'idleAwayMinutes', 'keepOnReturn',
  'privacyMode', 'muteSubagents', 'muteEnabled', 'mutedSessionIds', 'menubarEnabled', 'menubarLeftClick', 'menubarShowCount',
]);

/**
 * Copy a settings-shaped object without the deprecated keys.
 * @param {SettingsRecord} input - stored or patched object.
 * @returns {SettingsRecord} a shallow copy with `DEPRECATED_KEYS` removed.
 */
function stripDeprecated(input) {
  /** @type {SettingsRecord} */
  const out = {};
  for (const [key, value] of Object.entries(input)) {
    if (!DEPRECATED_KEYS.has(key)) out[key] = value;
  }
  return out;
}

/**
 * Validate a complete settings object.
 *
 * @param {unknown} candidate - the full settings document to check.
 * @returns {{ok: true, value: Settings} | {ok: false, path: string, message: string}} result.
 */
export function validateSettings(candidate) {
  /**
   * @param {string} path - field path for the message.
   * @param {string} message - what is wrong.
   * @returns {{ok: false, path: string, message: string}} failure.
   */
  const bad = (path, message) => ({ ok: false, path, message: `${path}: ${message}` });
  if (!isPlainObject(candidate)) return bad('settings', 'must be an object');
  const value = /** @type {Record<string, unknown>} */ (candidate);
  for (const key of Object.keys(value)) {
    if (!KNOWN_KEYS.has(key)) return bad(key, 'unknown setting');
  }
  const record = /** @type {SettingsLike} */ (value);
  if (value.schemaVersion !== SCHEMA_VERSION) return bad('schemaVersion', `must be ${String(SCHEMA_VERSION)}`);
  if (typeof value.enabled !== 'boolean') return bad('enabled', 'must be a boolean');
  if (!isPlainObject(value.events)) return bad('events', 'must be an object');
  const events = /** @type {Record<string, unknown>} */ (value.events);
  for (const key of Object.keys(events)) {
    if (!(/** @type {readonly string[]} */ (EVENT_SWITCH_KEYS)).includes(key)) return bad(`events.${key}`, 'unknown event switch');
  }
  for (const kind of EVENT_SWITCH_KEYS) {
    if (!(kind in events)) return bad(`events.${kind}`, 'is required');
    if (typeof events[kind] !== 'boolean') return bad(`events.${kind}`, 'must be a boolean');
  }
  if (typeof record.completedPolicy !== 'string' || !(/** @type {readonly string[]} */ (COMPLETED_POLICIES)).includes(record.completedPolicy)) {
    return bad('completedPolicy', `must be one of ${COMPLETED_POLICIES.join(', ')}`);
  }
  const idle = value.idleAwayMinutes;
  if (typeof idle !== 'number' || !Number.isInteger(idle) || idle < 0 || idle > IDLE_AWAY_MAX_MINUTES) {
    return bad('idleAwayMinutes', `must be an integer in 0..${String(IDLE_AWAY_MAX_MINUTES)}`);
  }
  if (typeof value.keepOnReturn !== 'boolean') return bad('keepOnReturn', 'must be a boolean');
  if (typeof value.privacyMode !== 'boolean') return bad('privacyMode', 'must be a boolean');
  if (typeof value.menubarEnabled !== 'boolean') return bad('menubarEnabled', 'must be a boolean');
  if (typeof record.menubarLeftClick !== 'string' || !(/** @type {readonly string[]} */ (MENUBAR_LEFT_CLICK_VALUES)).includes(record.menubarLeftClick)) {
    return bad('menubarLeftClick', `must be one of ${MENUBAR_LEFT_CLICK_VALUES.join(', ')}`);
  }
  if (typeof value.menubarShowCount !== 'boolean') return bad('menubarShowCount', 'must be a boolean');
  if (typeof value.muteSubagents !== 'boolean') return bad('muteSubagents', 'must be a boolean');
  if (typeof value.muteEnabled !== 'boolean') return bad('muteEnabled', 'must be a boolean');
  if (!Array.isArray(value.mutedSessionIds)) return bad('mutedSessionIds', 'must be an array');
  if (value.mutedSessionIds.length > MAX_MUTED_SESSION_IDS) {
    return bad('mutedSessionIds', `must hold at most ${String(MAX_MUTED_SESSION_IDS)} entries`);
  }
  const seen = new Set();
  for (let index = 0; index < value.mutedSessionIds.length; index += 1) {
    const entry = value.mutedSessionIds[index];
    if (typeof entry !== 'string' || entry.trim() === '' || entry.length > MAX_SESSION_ID_LENGTH) {
      return bad(`mutedSessionIds[${String(index)}]`, `must be a non-empty string of at most ${String(MAX_SESSION_ID_LENGTH)} characters`);
    }
    if (seen.has(entry)) return bad(`mutedSessionIds[${String(index)}]`, 'duplicate session id');
    seen.add(entry);
  }
  return { ok: true, value: /** @type {Settings} */ (value) };
}

/**
 * Merge a partial (or full) patch over the current settings.
 *
 * Only the top level of `events` is merged key by key; every other supplied
 * key replaces the current value. Unknown keys and unknown event switches are
 * rejected here with the same messages `validateSettings` uses.
 *
 * @param {Settings} current - current valid settings.
 * @param {unknown} patch - partial or full document.
 * @returns {{ok: true, value: Settings} | {ok: false, path: string, message: string}} merge result.
 */
export function mergeSettings(current, patch) {
  if (!isPlainObject(patch)) return { ok: false, path: 'settings', message: 'settings: body must be a JSON object' };
  const input = stripDeprecated(/** @type {SettingsRecord} */ (patch));
  for (const key of Object.keys(input)) {
    if (!KNOWN_KEYS.has(key)) return { ok: false, path: key, message: `${key}: unknown setting` };
  }
  /** @type {SettingsRecord} */
  const next = /** @type {SettingsRecord} */ (cloneSettings(current));
  if (Object.keys(input).length === 0) {
    // Empty patch is a valid no-op that returns the current settings unchanged.
    return { ok: true, value: cloneSettings(current) };
  }
  for (const key of Object.keys(input)) {
    if (key === 'schemaVersion') {
      if (input.schemaVersion !== SCHEMA_VERSION) {
        return { ok: false, path: 'schemaVersion', message: `schemaVersion: must be ${String(SCHEMA_VERSION)}` };
      }
      continue;
    }
    if (key === 'events') {
      const eventsPatch = input.events;
      if (!isPlainObject(eventsPatch)) return { ok: false, path: 'events', message: 'events: must be an object' };
      const events = /** @type {Record<string, unknown>} */ (next.events);
      for (const [eventKey, eventValue] of Object.entries(/** @type {Record<string, unknown>} */ (eventsPatch))) {
        if (!(/** @type {readonly string[]} */ (EVENT_SWITCH_KEYS)).includes(eventKey)) {
          return { ok: false, path: `events.${eventKey}`, message: `events.${eventKey}: unknown event switch` };
        }
        events[eventKey] = eventValue;
      }
      continue;
    }
    next[key] = input[key];
  }
  return validateSettings(next);
}

/**
 * @typedef {object} SettingsStore
 * @property {string} settingsPath - absolute path of settings.json
 * @property {() => Settings} get - current settings clone
 * @property {(patch: unknown) => Promise<Settings>} update - validate + atomic persist + return updated clone
 * @property {() => string[]} faults - non-fatal conditions observed while loading
 * @property {() => void} _reloadForTests - discard the in-memory cache and reload from disk (tests)
 */

/**
 * Create the settings store.
 *
 * @param {{dshHome: string, lock?: {withLock: <T>(key: string, run: () => Promise<T> | T) => Promise<T>}, fsOps?: {write?: (tmpPath: string, data: string) => Promise<void>, rename?: (from: string, to: string) => Promise<void>, unlink?: (path: string) => Promise<void>}}} options - resolved home, optional shared lock (defaults to a private one).
 * @returns {SettingsStore} the store.
 */
export function createSettingsStore(options) {
  if (typeof options?.dshHome !== 'string' || options.dshHome === '') throw new TypeError('createSettingsStore requires a dshHome');
  const settingsPath = join(options.dshHome, STATE_DIR_NAME, SETTINGS_FILE_NAME);
  const lock = options.lock ?? createWriteLock();
  /** @type {string[]} */
  const faults = [];
  /** @type {Settings} */
  let current = defaultSettings();

  // Load synchronously once: a missing file is the normal first-run state;
  // an unreadable or invalid file falls back to defaults and is reported.
  try {
    const raw = readFileSync(settingsPath, 'utf8');
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      faults.push('settings_corrupt_json');
      parsed = null;
    }
    if (parsed !== null) {
      const merged = isPlainObject(parsed) ? mergeDefaults(parsed) : null;
      if (merged !== null) current = merged;
      else faults.push('settings_invalid_schema');
    }
  } catch (error) {
    const code = /** @type {{code?: string}} */ (error)?.code;
    if (code !== 'ENOENT') faults.push('settings_unreadable');
  }

  /**
   * Merge a parsed file over the defaults. A file written by an older build may lack
   * keys added later, so every known top-level key and every event switch is required
   * to type-check against the merged defaults; invalid values make the whole file
   * fall back to defaults (reported through `faults`).
   * @param {Record<string, unknown>} parsed - parsed JSON object.
   * @returns {Settings|null} valid settings, or null when the file is invalid.
   */
  function mergeDefaults(parsed) {
    const candidate = /** @type {SettingsRecord} */ ({ ...defaultSettings(), ...stripDeprecated(parsed) });
    const events = isPlainObject(parsed.events) ? /** @type {Record<string, unknown>} */ (parsed.events) : null;
    if (parsed.events !== undefined && events === null) return null;
    candidate.events = { ...defaultSettings().events, ...(events ?? {}) };
    const merged = validateSettings(candidate);
    return merged.ok ? merged.value : null;
  }

  /**
   * Persist one settings document atomically and make it current.
   * @param {Settings} next - validated settings.
   * @returns {Promise<void>} resolves after the rename committed.
   */
  async function persist(next) {
    const body = `${JSON.stringify(next, null, 2)}\n`;
    try {
      await writeFileAtomic(settingsPath, body, options.fsOps === undefined ? {} : { ops: options.fsOps });
    } catch (error) {
      throw routeError('E_SETTINGS_IO', `failed to write settings: ${error instanceof Error ? error.message : String(error)}`);
    }
    current = next;
  }

  return {
    settingsPath,
    get: () => cloneSettings(current),
    /**
     * Apply a partial or full settings patch and persist it atomically.
     * @param {unknown} patch - request body.
     * @returns {Promise<Settings>} the updated settings clone.
     * @throws {RouteError} `E_INVALID_SETTINGS` (422) on schema violations, `E_SETTINGS_IO` (500) on write failure.
     */
    update: async (patch) => {
      return lock.withLock(SETTINGS_LOCK_KEY, async () => {
        const merged = mergeSettings(current, patch);
        if (!merged.ok) throw routeError('E_INVALID_SETTINGS', merged.message, 422);
        await persist(merged.value);
        return cloneSettings(current);
      });
    },
    faults: () => [...faults],
    /** Reset the in-memory cache (used by tests to simulate a restart). */
    _reloadForTests: () => {
      faults.length = 0;
      current = defaultSettings();
      try {
        const raw = readFileSync(settingsPath, 'utf8');
        const parsed = JSON.parse(raw);
        const merged = isPlainObject(parsed) ? mergeDefaults(parsed) : null;
        if (merged !== null) current = merged;
      } catch (error) {
        if (/** @type {{code?: string}} */ (error)?.code !== 'ENOENT') faults.push('settings_unreadable');
      }
    },
  };
}

export { RouteError };
