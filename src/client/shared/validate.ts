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
  HealthResponse,
  Locale,
  NoticeKind,
  Settings,
  SettingsEvent,
  ShowEvent,
  SoundMode,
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

/** Allowed sound modes. */
export const SOUND_MODES: readonly SoundMode[] = ['system', 'off', 'custom'];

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
    soundMode: 'system',
    badgeEnabled: true,
    muteSubagents: true,
    mutedSessionIds: [],
  };
}

/** Whether a value is a plain object (not null, not an array). */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether a value is a supported notice kind. */
export function isNoticeKind(value: unknown): value is NoticeKind {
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
  const sound = value.soundMode;
  if (typeof sound !== 'string' || !(SOUND_MODES as readonly string[]).includes(sound)) return null;
  if (typeof value.badgeEnabled !== 'boolean') return null;
  if (typeof value.muteSubagents !== 'boolean') return null;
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
    soundMode: sound as SoundMode,
    badgeEnabled: value.badgeEnabled,
    muteSubagents: value.muteSubagents,
    mutedSessionIds: value.mutedSessionIds.slice(0, MAX_MUTED_SESSION_IDS),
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
  return null;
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
  return {
    ok: value.ok === true,
    version: typeof value.version === 'string' ? value.version : '',
    platform: typeof value.platform === 'string' ? value.platform : '',
    desktop: value.desktop === true,
    bootId: value.bootId,
    seq: value.seq,
    pendingCount: value.pendingCount,
    faults,
  };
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
