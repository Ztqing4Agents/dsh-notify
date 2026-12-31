/**
 * Pure view-model helpers for the settings page: every decision that can be tested
 * without React or a DOM lives here (locale lookup, mute-list toggles, settings-patch
 * construction, diagnostics formatting).
 */
import type { EventSwitches, MenubarStatus, Settings, SettingsPatch } from '../../shared/types.ts';

/** Locale key lookup with an English fallback table injected by the caller. */
export type Lookup = (key: string, params?: Record<string, string | number>) => string;

/** A visible event switch on the settings page. */
export type EventSwitchView = 'approval' | 'question' | 'completed' | 'failed' | 'burst';

/** The five event switches, in display order. */
export const EVENT_SWITCH_VIEWS: readonly EventSwitchView[] = ['approval', 'question', 'completed', 'failed', 'burst'];

/**
 * The Host `settings.events` keys one visible switch maps to.
 * `question` is the user-facing switch for both interactive question kinds
 * (`choice` + `input`); the other four map one-to-one.
 */
export function eventSwitchKeys(view: EventSwitchView): readonly (keyof EventSwitches)[] {
  if (view === 'question') return ['choice', 'input'];
  return [view];
}

/** Whether a visible switch reads as on: all mapped Host keys are true. */
export function isEventSwitchOn(events: EventSwitches, view: EventSwitchView): boolean {
  return eventSwitchKeys(view).every((key) => events[key]);
}

/** Build the `events` patch for one visible switch (all mapped keys set together). */
export function eventSwitchPatch(view: EventSwitchView, next: boolean): Partial<EventSwitches> {
  const patch: Partial<EventSwitches> = {};
  for (const key of eventSwitchKeys(view)) patch[key] = next;
  return patch;
}

/** Maximum length of one muted session id (mirrors the Host schema). */
export const MAX_SESSION_ID_LENGTH = 256;

/** Maximum number of muted session ids (mirrors the Host schema). */
export const MAX_MUTED_SESSION_IDS = 200;

/**
 * Add one session id to the mute list (trimmed, deduplicated, capped, with an
 * invalid entry ignored). Returns a new array; the input is never mutated.
 */
export function addMutedSession(ids: readonly string[], raw: string): string[] {
  const value = raw.trim();
  if (value === '' || value.length > MAX_SESSION_ID_LENGTH) return [...ids];
  if (ids.includes(value)) return [...ids];
  if (ids.length >= MAX_MUTED_SESSION_IDS) return [...ids];
  return [...ids, value];
}

/** Remove one session id from the mute list. Returns a new array. */
export function removeMutedSession(ids: readonly string[], sessionId: string): string[] {
  return ids.filter((id) => id !== sessionId);
}

/** Toggle one session id in the mute list (used by the session context-menu item). */
export function toggleMutedSession(ids: readonly string[], sessionId: string): string[] {
  if (sessionId.trim() === '') return [...ids];
  return ids.includes(sessionId) ? removeMutedSession(ids, sessionId) : addMutedSession(ids, sessionId);
}

/** Whether a session id is currently muted. */
export function isSessionMuted(ids: readonly string[], sessionId: string): boolean {
  return ids.includes(sessionId);
}

/** Validate the idle-minutes text field: an integer 0..60, or null when invalid. */
export function parseIdleMinutes(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d{1,2}$/.test(trimmed)) return null;
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < 0 || value > 60) return null;
  return value;
}

/** Build a settings patch for one visible event switch. */
export function patchEventSwitch(view: EventSwitchView, next: boolean): SettingsPatch {
  return { events: eventSwitchPatch(view, next) };
}

/** Build a settings patch for the idle threshold (returns null when invalid). */
export function patchIdleMinutes(raw: string): SettingsPatch | null {
  const value = parseIdleMinutes(raw);
  return value === null ? null : { idleAwayMinutes: value };
}

/** A short, display-safe label for a session id (never empty). */
export function sessionLabel(sessionId: string, fallback: string): string {
  const trimmed = sessionId.trim();
  return trimmed === '' ? fallback : trimmed;
}

/** Settings equality by JSON shape (the page skips no-op patches with it). */
export function sameSettingsPatch(settings: Settings, patch: SettingsPatch): boolean {
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'events' && value !== undefined && typeof value === 'object') {
      for (const [eventKey, flag] of Object.entries(value as Record<string, boolean>)) {
        if (settings.events[eventKey as keyof EventSwitches] !== flag) return false;
      }
    } else if (key in settings && (settings as unknown as Record<string, unknown>)[key] !== value) {
      return false;
    }
  }
  return true;
}


/** Format a notice kind through the locale (unknown kinds fall back to a neutral label). */
export function kindLabel(kind: string, t: Lookup): string {
  const key = `settings.kind.${kind}`;
  const text = t(key);
  return text === key ? t('settings.kind.unknown') : text;
}

/** Format a suppression reason through the locale (unknown reasons carry the raw code). */
export function reasonLabel(reason: string, t: Lookup): string {
  const key = `settings.reason.${reason}`;
  const text = t(key);
  return text === key ? t('settings.reason.unknown', { reason }) : text;
}

/** The fields of the diagnostics card, already localized. */
export interface DiagnosticsView {
  permission: string;
  connection: string;
  role: string;
  last: string;
  test: string;
  error: string;
  /** Gentle unknown-host compatibility hint ('' when the host looks supported). */
  compat: string;
  /** Menu-bar badge status ('' when the Host reports no menubar block / older Host). */
  menubar: string;
}

/** The subset of the runtime state the diagnostics card reads. */
export interface DiagnosticsInput {
  permission: 'granted' | 'denied' | 'default' | 'unsupported';
  pollPhase: 'idle' | 'polling' | 'connected' | 'reconnecting';
  role: 'leader' | 'follower' | 'stopped';
  settings: Settings;
  lastNotification: { title: string; body: string } | null;
  lastSuppressed: { seq: number; notice: string; reason: string } | null;
  testOutcome: { kind: string; ok: boolean; seq?: number | undefined; error?: string | undefined } | null;
  settingsError: string | null;
  /** Runtime `compatHint` (`unknown-host` only after a newer host + repeated anomalies). */
  compatHint?: string | null | undefined;
  /** Menu-bar status from /health (undefined / null when the Host has no menubar block). */
  menubar?: MenubarStatus | null | undefined;
}

/**
 * Build the localized diagnostics card. The card never shows a notification body: with
 * `privacyMode` on it also hides the session title of the last delivered notice, so no
 * reply text or session name can leak through diagnostics.
 */
export function describeDiagnostics(state: DiagnosticsInput, t: Lookup): DiagnosticsView {
  let last: string;
  if (state.lastSuppressed !== null) {
    last = t('settings.diag.last.suppressed', {
      kind: kindLabel(state.lastSuppressed.notice, t),
      reason: reasonLabel(state.lastSuppressed.reason, t),
    });
  } else if (state.lastNotification !== null) {
    last = state.settings.privacyMode
      ? t('settings.diag.last.privacy')
      : t('settings.diag.last.shown', { title: state.lastNotification.title });
  } else {
    last = t('settings.diag.last.none');
  }
  let test: string;
  if (state.testOutcome === null) {
    test = t('settings.test.none');
  } else if (state.testOutcome.ok) {
    test = t('settings.test.sent', { kind: kindLabel(state.testOutcome.kind, t), seq: state.testOutcome.seq ?? 0 });
  } else {
    test = t('settings.test.error', { code: state.testOutcome.error ?? 'unknown' });
  }
  return {
    permission: t(`settings.diag.permission.${state.permission}`),
    connection: t(`settings.diag.phase.${state.pollPhase}`),
    role: t(`settings.diag.role.${state.role}`),
    last,
    test,
    error: state.settingsError === null ? '' : t('settings.diag.settingsError', { code: state.settingsError }),
    compat: state.compatHint === 'unknown-host' ? t('settings.diag.compat.unknownHost') : '',
    menubar: menubarLabel(state.menubar, t),
  };
}

/**
 * Localized menu-bar status line for the diagnostics card: '' when the Host reports no
 * menubar block (older Host), the unsupported / disabled labels, or the running state
 * with the unread session count.
 */
function menubarLabel(menubar: MenubarStatus | null | undefined, t: Lookup): string {
  if (menubar === undefined || menubar === null) return '';
  if (!menubar.supported) return t('settings.diag.menubar.unsupported');
  if (!menubar.enabled) return t('settings.diag.menubar.disabled');
  const key = menubar.active ? 'settings.diag.menubar.unread' : 'settings.diag.menubar.idle';
  return t(key, { count: menubar.unreadCount });
}
