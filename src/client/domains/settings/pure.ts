/**
 * Pure view-model helpers for the settings page: every decision that can be tested
 * without React or a DOM lives here (locale lookup, mute-list toggles, settings-patch
 * construction, idle-preset mapping, reset-to-defaults diffing, diagnostics formatting).
 */
import type { EventSwitches, MenubarLeftClick, MenubarStatus, Settings, SettingsPatch } from '../../shared/types.ts';
import { defaultSettings } from '../../shared/validate.ts';

/** Locale key lookup with an English fallback table injected by the caller. */
export type Lookup = (key: string, params?: Record<string, string | number>) => string;

/** A visible event switch on the settings page. */
export type EventSwitchView = 'approval' | 'question' | 'completed' | 'failed';

/** The four event switches shown in the compact 2x2 grid, in display order. */
export const EVENT_SWITCH_VIEWS: readonly EventSwitchView[] = ['approval', 'question', 'completed', 'failed'];

/**
 * The Host `settings.events` keys one visible switch maps to.
 * `question` is the user-facing switch for both interactive question kinds
 * (`choice` + `input`); the other three map one-to-one. `burst` stays on by default
 * (the 2 s local fold) and has no switch on the page any more.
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

/* ------------------------------------------------------------------ idle threshold */

/** The idle-threshold presets offered as segments, in minutes (0 disables the rule). */
export const IDLE_PRESET_MINUTES: readonly number[] = [0, 1, 3, 5];

/** Locale key of each preset segment. */
const IDLE_PRESET_KEYS: Readonly<Record<number, string>> = {
  0: 'settings.idle.option.0',
  1: 'settings.idle.option.1',
  3: 'settings.idle.option.3',
  5: 'settings.idle.option.5',
};

/** One segment of the idle-threshold control. */
export interface IdleOption {
  /** Segment value: the minutes as a string. */
  value: string;
  /** Minutes the option selects. */
  minutes: number;
  /** Locale key of the segment label. */
  labelKey: string;
}

/**
 * Build the idle-threshold segments for the current stored value. The four presets are
 * always offered; a value persisted by an older build (or a hand-edited file) outside the
 * presets stays selectable as one extra "N minutes" segment, so the control always echoes
 * the real setting and any click converges it to a preset.
 */
export function idleOptions(minutes: number): readonly IdleOption[] {
  const base: IdleOption[] = IDLE_PRESET_MINUTES.map((preset) => ({
    value: String(preset),
    minutes: preset,
    labelKey: IDLE_PRESET_KEYS[preset] ?? 'settings.idle.option.0',
  }));
  if (!Number.isFinite(minutes) || IDLE_PRESET_MINUTES.includes(minutes)) return base;
  return [...base, { value: String(minutes), minutes, labelKey: 'settings.idle.option.custom' }];
}

/** Whether a stored idle value is one of the offered presets. */
export function isIdlePreset(minutes: number): boolean {
  return IDLE_PRESET_MINUTES.includes(minutes);
}

/** Build a settings patch for one idle segment value (returns null when not a valid minutes value). */
export function patchIdleOption(value: string): SettingsPatch | null {
  if (!/^\d{1,2}$/.test(value)) return null;
  const minutes = Number(value);
  if (!Number.isInteger(minutes) || minutes < 0 || minutes > 60) return null;
  return { idleAwayMinutes: minutes };
}

/** Build a settings patch for one visible event switch. */
export function patchEventSwitch(view: EventSwitchView, next: boolean): SettingsPatch {
  return { events: eventSwitchPatch(view, next) };
}

/* ------------------------------------------------------------------ muted sessions */

/** How many leading characters a truncated session id keeps. */
export const SESSION_ID_SHORT_CHARS = 8;

/**
 * Truncate a session id for the muted-session list. Short ids are returned unchanged.
 * @param sessionId - full session id.
 * @returns a stable short label.
 */
export function shortSessionId(sessionId: string): string {
  const trimmed = sessionId.trim();
  if (trimmed.length <= SESSION_ID_SHORT_CHARS) return trimmed;
  return `${trimmed.slice(0, SESSION_ID_SHORT_CHARS)}…`;
}

/** One muted-session row: the visible label and the full id used for tooltips / aria. */
export interface MutedRow {
  sessionId: string;
  label: string;
  /** Full id, or '' when the label already is the title (no tooltip needed). */
  title: string;
  /** Whether the label came from the resolved title map. */
  resolved: boolean;
  /** Owning workspace name from /health, or '' when unknown. */
  workspaceName: string;
}

/**
 * Build the display rows of the muted-session list, most recent mute first: prefer the
 * resolved session title (`mutedSessionTitles[id]`), fall back to a truncated id with
 * the full id as tooltip, and carry the owning workspace name when /health resolved one.
 * @param ids - muted session ids.
 * @param titles - resolved titles (missing / empty entries fall back to the id).
 * @param workspaces - resolved workspace names (missing / empty entries yield '').
 * @returns one row per id, in reverse stored order.
 */
export function mutedRows(
  ids: readonly string[],
  titles: Readonly<Record<string, string>> | null | undefined,
  workspaces?: Readonly<Record<string, string>> | null | undefined,
): MutedRow[] {
  return [...ids].reverse().map((sessionId) => {
    const resolved = typeof titles?.[sessionId] === 'string' ? (titles[sessionId] ?? '').trim() : '';
    const workspaceName = typeof workspaces?.[sessionId] === 'string' ? (workspaces[sessionId] ?? '').trim() : '';
    if (resolved !== '') return { sessionId, label: resolved, title: '', resolved: true, workspaceName };
    return { sessionId, label: shortSessionId(sessionId), title: sessionId, resolved: false, workspaceName };
  });
}

/* ------------------------------------------------------------------ settings patches */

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

/** Whether the current settings already equal the schema defaults (muted sessions aside). */
export function isDefaultSettings(settings: Settings): boolean {
  return defaultsPatch(settings) === null;
}

/**
 * Build the minimal patch that restores the schema defaults: only the fields that differ
 * are included (an `events` patch carries just the differing switches). The muted-session
 * list is a user data choice rather than a preference, so it is deliberately left alone
 * (it has its own "clear all" control). Returns null when no preference differs from the
 * defaults.
 * @param settings - current settings.
 * @returns the reset patch, or null.
 */
export function defaultsPatch(settings: Settings): SettingsPatch | null {
  const defaults = defaultSettings();
  const patch: Record<string, unknown> = {};
  if (!sameEventSwitches(settings.events, defaults.events)) {
    /** @type {Record<string, boolean>} */
    const events: Record<string, boolean> = {};
    for (const key of Object.keys(defaults.events) as (keyof EventSwitches)[]) {
      if (settings.events[key] !== defaults.events[key]) events[key] = defaults.events[key];
    }
    patch.events = events;
  }
  const scalarKeys: readonly (keyof Settings)[] = [
    'enabled', 'completedPolicy', 'idleAwayMinutes', 'keepOnReturn', 'privacyMode',
    'muteSubagents', 'muteEnabled', 'menubarEnabled', 'menubarLeftClick', 'menubarShowCount',
  ];
  for (const key of scalarKeys) {
    if (settings[key] !== defaults[key]) patch[key] = defaults[key];
  }
  return Object.keys(patch).length === 0 ? null : patch as SettingsPatch;
}

/** Whether two event-switch objects carry the same flags. */
function sameEventSwitches(left: EventSwitches, right: EventSwitches): boolean {
  for (const key of Object.keys(right) as (keyof EventSwitches)[]) {
    if (left[key] !== right[key]) return false;
  }
  return true;
}

/* ------------------------------------------------------------------ locale helpers */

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

/** Locale key of the menu-bar left-click label. */
export function menubarLeftClickLabelKey(value: MenubarLeftClick): string {
  return value === 'open-menu' ? 'settings.menubar.leftClick.openMenu' : 'settings.menubar.leftClick.openApp';
}

/* ------------------------------------------------------------------ diagnostics */

/** Semantic tone of one diagnostics row, rendered as a 6px status dot. */
export type DiagnosticTone = 'ok' | 'error' | 'neutral';

/** One diagnostics row. */
export interface DiagnosticRow {
  /** Stable field key (also the `data-dsh-notify-diag-field` attribute value). */
  field: 'permission' | 'connection' | 'role' | 'last' | 'menubar';
  /** Locale key of the row label. */
  labelKey: string;
  /** Localized value text. */
  value: string;
  /** Status-dot tone. */
  tone: DiagnosticTone;
}

/** The fields of the diagnostics panel, already localized. */
export interface DiagnosticsView {
  /** Ordered rows of the diagnostics panel. */
  rows: DiagnosticRow[];
  permission: string;
  connection: string;
  role: string;
  last: string;
  test: string;
  /** Menu-bar badge status ('' when the Host reports no menubar block / older Host). */
  menubar: string;
}

/** The subset of the runtime state the diagnostics panel reads. */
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

/** Status-dot tone of the notification permission row. */
function permissionTone(permission: DiagnosticsInput['permission']): DiagnosticTone {
  if (permission === 'granted') return 'ok';
  if (permission === 'denied') return 'error';
  return 'neutral';
}

/** Status-dot tone of the long-poll connection row. */
function connectionTone(phase: DiagnosticsInput['pollPhase']): DiagnosticTone {
  if (phase === 'connected') return 'ok';
  if (phase === 'reconnecting') return 'error';
  return 'neutral';
}

/** Status-dot tone of the menu-bar row. */
function menubarTone(menubar: MenubarStatus | null | undefined): DiagnosticTone {
  if (menubar === undefined || menubar === null) return 'neutral';
  if (!menubar.supported || !menubar.enabled) return 'neutral';
  return menubar.active ? 'ok' : 'neutral';
}

/**
 * Build the localized diagnostics panel. The panel never shows a notification body: with
 * `privacyMode` on it also hides the session title of the last delivered notice, so no
 * reply text or session name can leak through diagnostics.
 */
export function describeDiagnostics(state: DiagnosticsInput, t: Lookup): DiagnosticsView {
  let last: string;
  let lastTone: DiagnosticTone = 'neutral';
  if (state.lastSuppressed !== null) {
    last = t('settings.diag.last.suppressed', {
      kind: kindLabel(state.lastSuppressed.notice, t),
      reason: reasonLabel(state.lastSuppressed.reason, t),
    });
    lastTone = 'error';
  } else if (state.lastNotification !== null) {
    last = state.settings.privacyMode
      ? t('settings.diag.last.privacy')
      : t('settings.diag.last.shown', { title: state.lastNotification.title });
    lastTone = 'ok';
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
  const permission = t(`settings.diag.permission.${state.permission}`);
  const connection = t(`settings.diag.phase.${state.pollPhase}`);
  const role = t(`settings.diag.role.${state.role}`);
  const menubar = menubarLabel(state.menubar, t);
  const rows: DiagnosticRow[] = [
    { field: 'permission', labelKey: 'settings.diag.permission', value: permission, tone: permissionTone(state.permission) },
    { field: 'connection', labelKey: 'settings.diag.connection', value: connection, tone: connectionTone(state.pollPhase) },
    { field: 'role', labelKey: 'settings.diag.role', value: role, tone: 'neutral' },
    { field: 'last', labelKey: 'settings.diag.last', value: last, tone: lastTone },
  ];
  // Without a menubar block from /health (older Host or before the first health read) the
  // row would be a lone neutral dot next to an empty label, so it is omitted entirely.
  if (state.menubar !== undefined && state.menubar !== null) {
    rows.push({ field: 'menubar', labelKey: 'settings.diag.menubar', value: menubar, tone: menubarTone(state.menubar) });
  }
  return {
    rows,
    permission,
    connection,
    role,
    last,
    test,
    menubar,
  };
}

/* ------------------------------------------------------------------ channels */

/**
 * Whether the desktop popup channel is on (the settings-page test buttons need at least
 * one channel; the menu-bar badge counts only when the Host reports it as supported).
 * @param settings - current settings snapshot.
 * @param menubar - menubar status from /health, or null.
 * @returns true when a synthetic test notice should be allowed to run.
 */
export function hasEnabledChannel(settings: Settings, menubar: MenubarStatus | null | undefined): boolean {
  if (settings.enabled) return true;
  if (!settings.menubarEnabled) return false;
  // The menu-bar switch is only meaningful where the Host reports a menu bar; a Host
  // without the block (older Host) or an unsupported platform has no second channel.
  return menubar !== undefined && menubar !== null ? menubar.supported === true : true;
}

/**
 * Whether every alert channel is off: desktop popups are off and the menu-bar badge is
 * off (or unsupported on this platform). Used by the muted rules-card note.
 * @param settings - current settings snapshot.
 * @param menubar - menubar status from /health, or null.
 * @returns true when no channel can deliver.
 */
export function allChannelsOff(settings: Settings, menubar: MenubarStatus | null | undefined): boolean {
  return !hasEnabledChannel(settings, menubar);
}

/* ------------------------------------------------------------------ banners */

/** One conditionally rendered top banner. */
export interface BannerMessage {
  /** Stable id, also used as `data-dsh-notify-banner`. */
  id: 'permission-denied' | 'unknown-host' | 'settings-error';
  /** Localized message text. */
  text: string;
  /** Severity: error conditions use the error state token, hints the neutral one. */
  tone: 'error' | 'neutral';
}

/** The subset of the runtime state the top banner reads. */
export interface BannerInput {
  permission: DiagnosticsInput['permission'];
  compatHint?: string | null | undefined;
  settingsError: string | null;
}

/**
 * Build the top anomaly banners. Healthy state returns an empty list, so the banner
 * region renders nothing at all (zero placeholder).
 * @param state - diagnostic facts of the runtime snapshot.
 * @param t - translator.
 * @returns the banners to render, in priority order.
 */
export function describeBanners(state: BannerInput, t: Lookup): BannerMessage[] {
  const banners: BannerMessage[] = [];
  if (state.permission === 'denied') {
    banners.push({ id: 'permission-denied', text: t('settings.banner.permissionDenied'), tone: 'error' });
  }
  if (state.settingsError !== null) {
    banners.push({ id: 'settings-error', text: t('settings.banner.settingsError', { code: state.settingsError }), tone: 'error' });
  }
  if (state.compatHint === 'unknown-host') {
    banners.push({ id: 'unknown-host', text: t('settings.banner.unknownHost'), tone: 'neutral' });
  }
  return banners;
}

/**
 * Localized menu-bar status line for the diagnostics panel: '' when the Host reports no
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

/* ------------------------------------------------------------------ summary line */

/**
 * Whether the current environment looks like macOS, used only while /health has not
 * answered yet. A browser is judged by `navigator.platform` / `navigator.userAgent`
 * (`/mac/i`); a runtime without a browser navigator (SSR / Node tests, whose navigator
 * reports a `Node.js/...` user agent) keeps the menu-bar card visible as before.
 * @returns true when the menu-bar card should be kept until /health answers.
 */
export function looksLikeMacPlatform(): boolean {
  try {
    const nav = (globalThis as { navigator?: { platform?: unknown; userAgent?: unknown } }).navigator;
    if (nav === undefined || nav === null) return true;
    const platform = typeof nav.platform === 'string' ? nav.platform : '';
    const userAgent = typeof nav.userAgent === 'string' ? nav.userAgent : '';
    // SSR / Node test runtimes expose a Node.js user agent: keep the pre-existing behavior.
    if (/^Node\.js\//.test(userAgent)) return true;
    const haystack = `${platform} ${userAgent}`;
    if (haystack.trim() === '') return true;
    return /mac/i.test(haystack);
  } catch {
    return true;
  }
}

/**
 * Whether the menu-bar card is shown: hidden when /health reports an unsupported platform;
 * a Host without the menubar block (older Host) keeps the card visible. While /health has
 * not answered (`null` / `undefined`) the optional `isMacHint` decides, otherwise the
 * platform is guessed from the browser navigator so a non-macOS page never flashes the
 * card for a frame.
 * @param menubar - menubar status from /health, or null.
 * @param isMacHint - explicit platform hint used only while `menubar` is absent.
 * @returns true when the card renders.
 */
export function showMenubarCard(menubar: MenubarStatus | null | undefined, isMacHint?: boolean): boolean {
  if (menubar !== undefined && menubar !== null) return menubar.supported !== false;
  if (typeof isMacHint === 'boolean') return isMacHint;
  return looksLikeMacPlatform();
}

/**
 * Build the compact status summary (`view === 'summary'`): desktop notifications plus,
 * on a platform that supports it, the menu-bar badge. Segments are joined with a middle
 * dot by the caller.
 * @param settings - current settings.
 * @param menubar - menubar status from /health, or null.
 * @param t - translator.
 * @param isMacHint - explicit platform hint used only while `menubar` is absent.
 * @returns localized status segments.
 */
export function summaryParts(settings: Settings, menubar: MenubarStatus | null | undefined, t: Lookup, isMacHint?: boolean): string[] {
  const parts = [t(settings.enabled ? 'settings.summary.desktopOn' : 'settings.summary.desktopOff')];
  if (showMenubarCard(menubar, isMacHint)) parts.push(t(settings.menubarEnabled ? 'settings.summary.menubarOn' : 'settings.summary.menubarOff'));
  return parts;
}
