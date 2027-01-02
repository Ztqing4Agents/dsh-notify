/**
 * Wire validators and schema defaults for the browser half.
 *
 * Everything arriving over HTTP or BroadcastChannel is untrusted data: these
 * functions narrow `unknown` to the typed contracts, or return null. The defaults
 * mirror the Host schema (lib/shared/constants.js DEFAULT_SETTINGS, schemaVersion 1).
 */
import type {
  CompletedPolicy,
  EventSwitches,
  FocusEvent,
  HealthResponse,
  Locale,
  MenubarStatus,
  MenubarLeftClick,
  NoticeKind,
  Settings,
  SettingsEvent,
  ShowEvent,
  StreamEvent,
  StreamPayload,
  WithdrawEvent,
} from './types.ts';

/** Notice kinds in tracker order. */
export const NOTICE_KINDS: readonly NoticeKind[] = ['approval', 'choice', 'input', 'completed', 'failed'];

/** Keys of `settings.events`: the notice kinds plus the burst summary switch. */
export const EVENT_SWITCH_KEYS: readonly (keyof EventSwitches)[] = [...NOTICE_KINDS, 'burst'];

/** Allowed completed policies. */
export const COMPLETED_POLICIES: readonly CompletedPolicy[] = ['background', 'other-session', 'always', 'never'];

/** Allowed menu-bar left-click behaviours. */
export const MENUBAR_LEFT_CLICK_VALUES: readonly MenubarLeftClick[] = ['open-app', 'open-menu'];

/** Supported locales. */
export const LOCALES: readonly Locale[] = ['zh', 'en'];

/** Maximum muted session ids kept (matches the Host cap). */
export const MAX_MUTED_SESSION_IDS = 200;

/** A fresh copy of the schema defaults. */
export function defaultSettings(): Settings {
  return {
    schemaVersion: 1,
    enabled: true,
    events: { approval: true, choice: true, input: true, failed: true, completed: true, burst: true },
    completedPolicy: 'background',
    idleAwayMinutes: 3,
    keepOnReturn: false,
    privacyMode: false,
    muteSubagents: true,
    muteEnabled: true,
    mutedSessionIds: [],
    menubarEnabled: true,
    menubarLeftClick: 'open-app',
    menubarShowCount: true,
  };
}

/** Whether a value is a plain object (not null, not an array). */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether a value is a supported notice kind. */
function isNoticeKind(value: unknown): value is NoticeKind {
  return typeof value === 'string' && (NOTICE_KINDS as readonly string[]).includes(value);
}

/**
 * Validate and normalize a settings document (schemaVersion 1).
 *
 * @param value - untrusted payload.
 * @returns a fresh Settings object, or null when the payload violates the schema.
 */
export function normalizeSettings(value: unknown): Settings | null {
  if (!isRecord(value)) return null;
  if (value.schemaVersion !== 1) return null;
  if (typeof value.enabled !== 'boolean') return null;
  if (!isRecord(value.events)) return null;
  const eventsRaw = value.events;
  const events: EventSwitches = { approval: false, choice: false, input: false, failed: false, completed: false, burst: false };
  for (const kind of EVENT_SWITCH_KEYS) {
    const flag = eventsRaw[kind];
    if (typeof flag !== 'boolean') return null;
    events[kind] = flag;
  }
  const policy = value.completedPolicy;
  if (typeof policy !== 'string' || !(COMPLETED_POLICIES as readonly string[]).includes(policy)) return null;
  const idle = value.idleAwayMinutes;
  if (typeof idle !== 'number' || !Number.isInteger(idle) || idle < 0 || idle > 60) return null;
  if (typeof value.keepOnReturn !== 'boolean') return null;
  if (typeof value.privacyMode !== 'boolean') return null;
  if (typeof value.muteSubagents !== 'boolean') return null;
  // `muteEnabled` was added after schemaVersion 1 shipped: a Host that predates it may
  // omit the field, which normalizes to the schema default (true). A present field must be boolean.
  if (value.muteEnabled !== undefined && typeof value.muteEnabled !== 'boolean') return null;
  const muteEnabled = value.muteEnabled === undefined ? true : value.muteEnabled;
  // `menubarEnabled` was added after schemaVersion 1 shipped: a Host that predates it may
  // omit the field, which normalizes to the schema default (true). A present field must be boolean.
  if (value.menubarEnabled !== undefined && typeof value.menubarEnabled !== 'boolean') return null;
  const menubarEnabled = value.menubarEnabled === undefined ? true : value.menubarEnabled;
  // Same backward-compatible rule for the two menu-bar options added with the decoupled
  // switches: a missing field takes its schema default, a present one must type-check.
  const leftClickRaw = value.menubarLeftClick;
  if (leftClickRaw !== undefined && (typeof leftClickRaw !== 'string' || !(MENUBAR_LEFT_CLICK_VALUES as readonly string[]).includes(leftClickRaw))) return null;
  const menubarLeftClick = leftClickRaw === undefined ? 'open-app' : leftClickRaw as MenubarLeftClick;
  if (value.menubarShowCount !== undefined && typeof value.menubarShowCount !== 'boolean') return null;
  const menubarShowCount = value.menubarShowCount === undefined ? true : value.menubarShowCount;
  if (!Array.isArray(value.mutedSessionIds)) return null;
  if (!value.mutedSessionIds.every((item): item is string => typeof item === 'string')) return null;
  return {
    schemaVersion: 1,
    enabled: value.enabled,
    events,
    completedPolicy: policy as CompletedPolicy,
    idleAwayMinutes: idle,
    keepOnReturn: value.keepOnReturn,
    privacyMode: value.privacyMode,
    muteSubagents: value.muteSubagents,
    muteEnabled,
    mutedSessionIds: value.mutedSessionIds.slice(0, MAX_MUTED_SESSION_IDS),
    menubarEnabled,
    menubarLeftClick,
    menubarShowCount,
  };
}

/** Return a deep copy of settings (keeps runtime snapshots immutable). */
export function cloneSettings(settings: Settings): Settings {
  return { ...settings, events: { ...settings.events }, mutedSessionIds: [...settings.mutedSessionIds] };
}

/** Narrow a `show` event payload. */
function asShowEvent(raw: Record<string, unknown>): ShowEvent | null {
  if (typeof raw.seq !== 'number' || typeof raw.time !== 'number') return null;
  if (typeof raw.key !== 'string' || raw.key === '') return null;
  if (typeof raw.sessionId !== 'string') return null;
  if (!isNoticeKind(raw.notice)) return null;
  if (typeof raw.tag !== 'string') return null;
  const detail = typeof raw.detail === 'string' ? raw.detail : '';
  const sessionTitle = typeof raw.sessionTitle === 'string' ? raw.sessionTitle : '';
  const meta: Record<string, string | number> = {};
  if (isRecord(raw.meta)) {
    for (const [k, v] of Object.entries(raw.meta)) {
      if (typeof v === 'string' || typeof v === 'number') meta[k] = v;
    }
  }
  const event: ShowEvent = {
    seq: raw.seq,
    time: raw.time,
    kind: 'show',
    key: raw.key,
    sessionId: raw.sessionId,
    notice: raw.notice,
    tag: raw.tag,
    detail,
    sessionTitle,
    meta,
  };
  if (raw.subagent === true) event.subagent = true;
  if (typeof raw.parentSession === 'string') event.parentSession = raw.parentSession;
  if (typeof raw.source === 'string') event.source = raw.source;
  return event;
}

/** Narrow a `withdraw` event payload. */
function asWithdrawEvent(raw: Record<string, unknown>): WithdrawEvent | null {
  if (typeof raw.seq !== 'number' || typeof raw.time !== 'number') return null;
  if (typeof raw.key !== 'string' || raw.key === '') return null;
  if (typeof raw.sessionId !== 'string') return null;
  if (typeof raw.tag !== 'string') return null;
  const reason = typeof raw.reason === 'string' ? raw.reason : 'settled';
  return { seq: raw.seq, time: raw.time, kind: 'withdraw', key: raw.key, sessionId: raw.sessionId, tag: raw.tag, reason };
}

/** Narrow a `settings` event payload (settings kept raw; the runtime normalizes it). */
function asSettingsEvent(raw: Record<string, unknown>): SettingsEvent | null {
  if (typeof raw.seq !== 'number' || typeof raw.time !== 'number') return null;
  if (!isRecord(raw.settings)) return null;
  return { seq: raw.seq, time: raw.time, kind: 'settings', settings: raw.settings as unknown as Settings };
}

/** Narrow a `focus` event payload (menu-bar "open a session" action). */
function asFocusEvent(raw: Record<string, unknown>): FocusEvent | null {
  if (typeof raw.seq !== 'number' || typeof raw.time !== 'number') return null;
  if (typeof raw.sessionId !== 'string' || raw.sessionId === '') return null;
  return { seq: raw.seq, time: raw.time, kind: 'focus', sessionId: raw.sessionId };
}

/**
 * Narrow the optional `/health` `menubar` block. A missing or malformed block yields
 * undefined so an older Host stays parseable and the diagnostics card shows nothing.
 *
 * @param value - untrusted payload field.
 * @returns typed menubar status, or undefined.
 */
function asMenubarStatus(value: unknown): MenubarStatus | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.supported !== 'boolean' || typeof value.enabled !== 'boolean' || typeof value.active !== 'boolean') return undefined;
  if (typeof value.unreadCount !== 'number' || !Number.isFinite(value.unreadCount) || value.unreadCount < 0) return undefined;
  return { supported: value.supported, enabled: value.enabled, active: value.active, unreadCount: value.unreadCount };
}

/**
 * Validate one stream event carrying a sequence number.
 *
 * @param value - untrusted payload.
 * @returns typed event, or null when malformed.
 */
export function asStreamEvent(value: unknown): StreamEvent | null {
  if (!isRecord(value)) return null;
  const seq = value.seq;
  const time = value.time;
  if (typeof seq !== 'number' || !Number.isFinite(seq) || seq <= 0) return null;
  if (typeof time !== 'number' || !Number.isFinite(time)) return null;
  if (value.kind === 'show') return asShowEvent(value);
  if (value.kind === 'withdraw') return asWithdrawEvent(value);
  if (value.kind === 'settings') return asSettingsEvent(value);
  if (value.kind === 'focus') return asFocusEvent(value);
  return null;
}

/**
 * Narrow one optional `/health` name map (`mutedSessionTitles` / `mutedSessionWorkspaces`):
 * an id -> non-empty string record. Non-object payloads and non-string / empty values
 * are dropped.
 *
 * @param value - untrusted payload field.
 * @returns the cleaned map (possibly empty).
 */
function asNameMap(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isRecord(value)) return out;
  // The map is untrusted: only non-empty string names under non-empty ids survive.
  for (const [id, name] of Object.entries(value)) {
    if (id === '' || typeof name !== 'string' || name.trim() === '') continue;
    out[id] = name;
  }
  return out;
}

/**
 * Validate and normalize a `GET /health` payload.
 *
 * @param value - untrusted payload.
 * @returns typed health response, or null when malformed.
 */
export function normalizeHealth(value: unknown): HealthResponse | null {
  if (!isRecord(value)) return null;
  if (typeof value.bootId !== 'string' || value.bootId === '') return null;
  if (typeof value.seq !== 'number' || !Number.isFinite(value.seq) || value.seq < 0) return null;
  if (typeof value.pendingCount !== 'number' || !Number.isFinite(value.pendingCount) || value.pendingCount < 0) return null;
  const faults = Array.isArray(value.faults) ? value.faults.filter((item): item is string => typeof item === 'string') : [];
  // The host-version fields are optional so an older Host (or a test fake) without
  // them still parses: missing hostVersion means "unknown" and never triggers the
  // unknown-host hint; missing supportedHosts means an empty list.
  const hostVersion = typeof value.hostVersion === 'string' && value.hostVersion.trim() !== '' ? value.hostVersion : null;
  const supportedHosts = Array.isArray(value.supportedHosts)
    ? value.supportedHosts.filter((item): item is string => typeof item === 'string')
    : [];
  const menubar = asMenubarStatus(value.menubar);
  const mutedSessionTitles = asNameMap(value.mutedSessionTitles);
  const mutedSessionWorkspaces = asNameMap(value.mutedSessionWorkspaces);
  return {
    ok: value.ok === true,
    version: typeof value.version === 'string' ? value.version : '',
    platform: typeof value.platform === 'string' ? value.platform : '',
    desktop: value.desktop === true,
    bootId: value.bootId,
    seq: value.seq,
    pendingCount: value.pendingCount,
    faults,
    hostVersion,
    supportedHosts,
    ...(menubar !== undefined ? { menubar } : {}),
    mutedSessionTitles,
    mutedSessionWorkspaces,
  };
}

/** A parsed semantic version: numeric core plus dot-separated prerelease identifiers. */
export interface ParsedVersion {
  core: [number, number, number];
  pre: string[];
}

/** `major.minor.patch[-prerelease][+build]` (a leading `v` is tolerated). */
const VERSION_PATTERN = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

/**
 * Parse a semantic version string.
 *
 * @param value - version text.
 * @returns the parsed version, or null when the text is not a semantic version.
 */
export function parseVersion(value: string): ParsedVersion | null {
  const match = VERSION_PATTERN.exec(value.trim());
  if (match === null) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) return null;
  const pre = match[4] === undefined ? [] : match[4].split('.').filter((part) => part !== '');
  return { core: [major, minor, patch], pre };
}

/** Compare two prerelease identifiers (numeric identifiers compare numerically). */
function compareIdentifiers(a: string, b: string): number {
  const aNumeric = /^\d+$/.test(a);
  const bNumeric = /^\d+$/.test(b);
  if (aNumeric && bNumeric) return Number(a) - Number(b);
  if (aNumeric) return -1;
  if (bNumeric) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Compare two parsed semantic versions (semver precedence: a release ranks above any
 * of its prereleases; prerelease identifiers compare numerically, then lexically,
 * and a shorter identifier list ranks lower when it is a prefix of the longer one).
 *
 * @param a - first version.
 * @param b - second version.
 * @returns negative when a < b, 0 when equal, positive when a > b.
 */
function compareVersions(a: ParsedVersion, b: ParsedVersion): number {
  for (let index = 0; index < 3; index += 1) {
    const av = a.core[index] ?? 0;
    const bv = b.core[index] ?? 0;
    if (av !== bv) return av - bv;
  }
  if (a.pre.length === 0 && b.pre.length === 0) return 0;
  if (a.pre.length === 0) return 1;
  if (b.pre.length === 0) return -1;
  const length = Math.min(a.pre.length, b.pre.length);
  for (let index = 0; index < length; index += 1) {
    const order = compareIdentifiers(a.pre[index] ?? '', b.pre[index] ?? '');
    if (order !== 0) return order;
  }
  return a.pre.length - b.pre.length;
}

/**
 * Whether the reported host version is a valid semantic version strictly above the
 * highest version this plugin supports. Equal or lower versions (including the
 * verified baseline `0.4.0-rc.1`), a missing/invalid host version, or an empty
 * supported list all answer false, so the unknown-host hint never fires by accident.
 *
 * @param hostVersion - `hostVersion` reported by `/health` (null when unknown).
 * @param supportedHosts - `supportedHosts` reported by `/health`.
 * @returns true only when hostVersion is strictly above every supported version.
 */
export function isVersionAboveSupported(hostVersion: string | null | undefined, supportedHosts: readonly string[]): boolean {
  if (typeof hostVersion !== 'string' || hostVersion.trim() === '') return false;
  const host = parseVersion(hostVersion);
  if (host === null) return false;
  let highest: ParsedVersion | null = null;
  for (const entry of supportedHosts) {
    if (typeof entry !== 'string') continue;
    const parsed = parseVersion(entry);
    if (parsed === null) continue;
    if (highest === null || compareVersions(parsed, highest) > 0) highest = parsed;
  }
  if (highest === null) return false;
  return compareVersions(host, highest) > 0;
}

/**
 * Validate and normalize a `GET /events` payload: the envelope must be well formed and
 * every event is narrowed (malformed events are dropped, never delivered).
 *
 * @param value - untrusted payload.
 * @returns typed payload, or null when the envelope is malformed.
 */
export function normalizeStreamPayload(value: unknown): StreamPayload | null {
  if (!isRecord(value)) return null;
  if (typeof value.bootId !== 'string' || value.bootId === '') return null;
  if (typeof value.seq !== 'number' || !Number.isFinite(value.seq) || value.seq < 0) return null;
  if (typeof value.pendingCount !== 'number' || !Number.isFinite(value.pendingCount) || value.pendingCount < 0) return null;
  if (!Array.isArray(value.events)) return null;
  const events: StreamEvent[] = [];
  for (const raw of value.events) {
    const event = asStreamEvent(raw);
    if (event !== null) events.push(event);
  }
  return { bootId: value.bootId, seq: value.seq, pendingCount: value.pendingCount, events };
}
