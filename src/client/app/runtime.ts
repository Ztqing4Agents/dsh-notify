/**
 * Composition root of the dsh-notify browser half.
 *
 * One runtime per host client `apply`:
 *   - fetches settings and the health baseline (bootId + seq) from the Host;
 *   - elects a single Leader per browser profile via `navigator.locks`;
 *   - the Leader alone runs the Long-Poll and constructs `Notification`, fans state out
 *     over `BroadcastChannel('dsh-notify-bus')`;
 *   - every window mirrors the pending count and the settings (no OS app badge: unread
 *     sessions live in the macOS menu bar, not in `navigator.setAppBadge`);
 *   - every window follows the currently viewed session and reports presence.
 *
 * Cold start: the first `bootId`/`seq` from `/health` is the baseline. Events older
 * than the baseline are never shown; only `pendingCount` syncs the derived count.
 *
 * Diagnostics: `runtime.diag` is the observable surface used by the automated gate
 * (see scripts/verify-phase2.mjs) and exposed on `window.__dshNotify`.
 * Test-only overrides (never set in production):
 *   - `globalThis.__DSH_NOTIFY_TEST_IDLE_MS__` positive finite number: idle threshold ms;
 *   - `globalThis.__DSH_NOTIFY_TEST_SESSION__` string: current session override.
 */
import { ApiError, createApi } from '../shared/api.ts';
import { createI18n, detectLocale, navigatorLanguage } from '../shared/i18n.ts';
import {
  cloneSettings,
  defaultSettings,
  isVersionAboveSupported,
  normalizeHealth,
  normalizeSettings,
} from '../shared/validate.ts';
import type {
  DocumentLike,
  FetchLike,
  FormattedNotice,
  HealthResponse,
  HostCtxLike,
  LeaderRole,
  Locale,
  MenubarStatus,
  NavigatorLike,
  NotificationCtor,
  PermissionState,
  PollPhase,
  PresenceReport,
  Settings,
  SettingsPatch,
  StreamEvent,
  TestKind,
  TestOutcome,
  TestResponse,
  TimerApi,
  WindowLike,
} from '../shared/types.ts';
import { createBus } from '../domains/transport/bus.ts';
import type { Bus, ChannelCtor, StateMessage } from '../domains/transport/bus.ts';
import { createLeaderElector } from '../domains/transport/leader.ts';
import type { LeaderElector } from '../domains/transport/leader.ts';
import { createLongPoll } from '../domains/transport/longpoll.ts';
import type { LongPoll, PollStatus } from '../domains/transport/longpoll.ts';
import { createAttentionGate, suppressionReason } from '../domains/delivery/attention-gate.ts';
import type { AttentionGate } from '../domains/delivery/attention-gate.ts';
import { createClickHandler } from '../domains/delivery/click-handler.ts';
import type { ClickHandler } from '../domains/delivery/click-handler.ts';
import { formatNotice } from '../domains/delivery/formatter.ts';
import { createNotifier } from '../domains/delivery/notifier.ts';
import type { Notifier } from '../domains/delivery/notifier.ts';
import { createSessionWatcher } from '../domains/delivery/session-watcher.ts';
import type { SessionWatcher } from '../domains/delivery/session-watcher.ts';

/** Global key of the idle-threshold test override (milliseconds). */
export const TEST_IDLE_MS_KEY = '__DSH_NOTIFY_TEST_IDLE_MS__';

/** Global key of the current-session test override. */
export const TEST_SESSION_KEY = '__DSH_NOTIFY_TEST_SESSION__';

/** Global key of the diagnostics object exposed on the page. */
export const DEBUG_GLOBAL = '__dshNotify';

/** Global key of the live translator shared with the settings components. */
const DEBUG_I18N_KEY = '__dshNotifyI18n';

/** Stable `compatHint` value: a newer-than-supported Host with repeated malformed events. */
export const COMPAT_HINT_UNKNOWN_HOST = 'unknown-host';

/** Consecutive structural anomalies required before the unknown-host hint is shown. */
export const COMPAT_MALFORMED_THRESHOLD = 3;

/** The runtime instance of this page (shared by the slot components mounted in app/index.tsx). */
export interface RuntimeHolder {
  current: AppRuntime | null;
}

/** Process-wide holder so slot components can reach the runtime created by `apply`. */
export const runtimeHolder: RuntimeHolder = { current: null };

/** Runtime state snapshot for diagnostics. */
export interface RuntimeState {
  ready: boolean;
  role: LeaderRole | 'stopped';
  bootId: string;
  seq: number;
  pendingCount: number;
  /** Derived from `pendingCount` for diagnostics; no OS app-badge call exists. */
  badgeCount: number;
  activeKeys: string[];
  currentSessionKey: string | null;
  settings: Settings;
  lastNotification: FormattedNotice | null;
  lastSuppressed: { seq: number; notice: string; reason: string } | null;
  showCount: number;
  lastEventSeq: number;
  /** Long-poll connection phase of this window (idle when not the Leader). */
  pollPhase: PollPhase;
  /** Notification.permission as observed on this page. */
  permission: PermissionState;
  /** Outcome of the most recent settings-page test trigger (null before any). */
  testOutcome: TestOutcome | null;
  /** Last settings write error code (null when the last write succeeded / none yet). */
  settingsError: string | null;
  /** Active UI locale of this window (follows the host locale service). */
  locale: Locale;
  /** DSH host runtime version reported by /health, or null when unknown. */
  hostVersion: string | null;
  /** Host versions the plugin is verified against (from /health), ascending. */
  supportedHosts: readonly string[];
  /** Unknown-host compatibility hint (`unknown-host`), or null when everything is fine. */
  compatHint: string | null;
  /** Consecutive structural anomalies observed on the wire (reset by a valid event). */
  malformedEvents: number;
  /** macOS menu-bar badge status reported by /health, or null when the Host has none. */
  menubar: MenubarStatus | null;
  /** Best-effort display titles for the muted session ids (/health titles with optimistic fallback). */
  mutedSessionTitles: Record<string, string>;
  /** Best-effort owning workspace names for the muted session ids (from /health). */
  mutedSessionWorkspaces: Record<string, string>;
}

/** Injectable dependencies of the runtime (all optional except `ctx`). */
export interface RuntimeOptions {
  /** Host client context (uiSession, uiWorkspace, locale). */
  ctx: HostCtxLike;
  /** fetch implementation (defaults to the ambient one, resolved per call). */
  fetch?: FetchLike | undefined;
  /** Notification constructor resolver (defaults to the ambient one, resolved per delivery). */
  getNotificationCtor?: (() => NotificationCtor | undefined) | undefined;
  /** navigator-like object (locks, language). */
  navigator?: NavigatorLike | undefined;
  /** BroadcastChannel constructor. */
  Channel?: ChannelCtor | undefined;
  /** window-like object (activity listeners, focus). */
  window?: WindowLike | undefined;
  /** document-like object (hasFocus, visibilitychange). */
  document?: DocumentLike | undefined;
  /** Timer API for backoff waits / request timeouts. */
  timers?: TimerApi | undefined;
  /** Clock injected into the attention gate. */
  now?: (() => number) | undefined;
  /** Explicit locale; otherwise detected from ctx.locale, then navigator.language. */
  locale?: Locale | undefined;
  /** Explicit window identity; otherwise generated once per page and kept in sessionStorage. */
  windowId?: string | undefined;
  /** Test-only idle threshold override in ms (same effect as the global key). */
  testIdleMs?: number | undefined;
  /** Random source for Long-Poll backoff jitter (test seam; defaults to Math.random). */
  random?: (() => number) | undefined;
}

/** The runtime handle returned by `createAppRuntime`. */
export interface AppRuntime {
  /** The diagnostic surface (also exposed on `window.__dshNotify`). */
  readonly diag: RuntimeDiag;
  /** Force a settings refresh (diagnostics). */
  refreshSettings(): Promise<void>;
  /** Re-read GET /health (menubar status, muted titles, pending count) without touching the Long-Poll cursor. */
  refreshHealth(): Promise<void>;
  /** Remember a session title in memory so the settings page shows it before /health resolves. */
  rememberSessionTitle(sessionId: string, title: string): void;
  /** Open one session through the host (`ctx.uiWorkspace.openSession`); never throws. */
  openSession?: ((sessionId: string) => void) | undefined;
  /** Apply a partial settings patch through `POST /settings`; resolves to whether it landed. */
  updateSettings(patch: SettingsPatch): Promise<boolean>;
  /** Fire one synthetic test notice through `POST /test`; resolves to the Host answer or null. */
  triggerTest(kind: TestKind): Promise<TestResponse | null>;
  /** Current cached state snapshot (referentially stable until the next change). */
  getSnapshot(): RuntimeState;
  /** The live translator bound to the active locale. */
  readonly translate: (key: string, params?: Record<string, string | number>) => string;
  /** Subscribe to any runtime state change; returns the unsubscribe function. */
  subscribe(listener: () => void): () => void;
  /** Stop everything. Idempotent. */
  dispose(): void;
}

/** Subsystems exposed for diagnostics and tests. */
export interface RuntimeParts {
  readonly leader: LeaderElector;
  readonly notifier: Notifier;
  readonly gate: AttentionGate;
  readonly watcher: SessionWatcher;
  readonly bus: Bus;
  readonly longPoll: LongPoll | null;
  readonly clickHandler: ClickHandler;
}

/** The diagnostic surface (also exposed on `window.__dshNotify`). */
export interface RuntimeDiag {
  /** Current state snapshot. */
  state(): RuntimeState;
  /** Set / clear the test idle threshold override in ms (null clears it). */
  setTestIdleMs(ms: number | null): void;
  /**
   * Test-only: simulate a session switch through the same invalidation handler the host
   * subscription calls. `null` removes the override and returns to the host observable.
   */
  simulateSessionSwitch(key: string | null): void;
  /** The host context this runtime was created with. */
  readonly ctx: HostCtxLike;
  /** The settings currently in effect. */
  readonly settings: Settings;
  /** Whether the runtime finished its initial handshake. */
  readonly ready: boolean;
  /** Diagnostics collected so far (non-fatal degradations only). */
  readonly notes: readonly string[];
  /** The underlying subsystems (tests / deep diagnostics). */
  readonly parts: RuntimeParts;
}

/** Resolve the ambient navigator, or undefined. */
function ambientNavigator(): NavigatorLike | undefined {
  try {
    return (globalThis as unknown as { navigator?: NavigatorLike }).navigator;
  } catch {
    return undefined;
  }
}

/** Resolve the ambient window, or undefined. */
function ambientWindow(): WindowLike | undefined {
  try {
    return (globalThis as unknown as { window?: WindowLike }).window;
  } catch {
    return undefined;
  }
}

/** Resolve the ambient crypto object, or undefined. */
function ambientCrypto(): { randomUUID?: (() => string) | undefined } | undefined {
  try {
    return (globalThis as unknown as { crypto?: { randomUUID?: () => string } }).crypto;
  } catch {
    return undefined;
  }
}

/** Resolve an ambient storage-like object, or null. */
function ambientStorage(kind: 'localStorage' | 'sessionStorage'): Storage | null {
  try {
    const value = (globalThis as unknown as Record<string, unknown>)[kind];
    return (value as Storage | undefined) ?? null;
  } catch {
    return null;
  }
}

/**
 * Read a string from storage without throwing.
 *
 * @param storage - storage or null.
 * @param key - key.
 * @returns string or null.
 */
function storageGet(storage: Storage | null, key: string): string | null {
  if (storage === null) return null;
  try {
    const value = storage.getItem(key);
    return typeof value === 'string' ? value : null;
  } catch {
    return null;
  }
}

/**
 * Write a string to storage without throwing.
 *
 * @param storage - storage or null.
 * @param key - key.
 * @param value - value.
 * @returns whether the write succeeded.
 */
function storageSet(storage: Storage | null, key: string, value: string): boolean {
  if (storage === null) return false;
  try {
    storage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Generate one window identity per page (stable for the page lifetime).
 *
 * @param explicit - explicit id from options.
 * @returns a window id.
 */
function resolveWindowId(explicit: string | undefined): string {
  if (typeof explicit === 'string' && explicit !== '') return explicit;
  const storage = ambientStorage('sessionStorage');
  const cached = storageGet(storage, 'dsh-notify.windowId');
  if (cached !== null && cached !== '') return cached;
  let id: string;
  try {
    const uuid = ambientCrypto()?.randomUUID?.();
    id = typeof uuid === 'string' && uuid !== '' ? uuid : `w-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  } catch {
    id = `w-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }
  storageSet(storage, 'dsh-notify.windowId', id);
  return id;
}

/**
 * Read the host locale, tolerating any exception or missing service.
 *
 * @param ctx - host client context.
 * @returns active locale tag, or undefined.
 */
function hostLocale(ctx: HostCtxLike): string | undefined {
  try {
    const snapshot = ctx.locale?.getLocale?.();
    const active = snapshot?.active;
    return typeof active === 'string' ? active : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Read the idle-threshold test override from `globalThis`, or undefined.
 *
 * @returns positive finite number, or undefined.
 */
function globalTestIdleMs(): number | undefined {
  try {
    const value = (globalThis as unknown as Record<string, unknown>)[TEST_IDLE_MS_KEY];
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Create the runtime and start it.
 *
 * @param options - injectable dependencies.
 * @returns the runtime handle.
 */
export function createAppRuntime(options: RuntimeOptions): AppRuntime {
  const ctx = options.ctx;
  const nav = (): NavigatorLike | undefined => options.navigator ?? ambientNavigator();
  const timers = options.timers;
  const windowId = resolveWindowId(options.windowId);

  const notes: string[] = [];
  const note = (message: string): void => {
    if (notes.length < 200 && !notes.includes(message)) notes.push(message);
  };

  let disposed = false;
  let settings: Settings = defaultSettings();
  let role: LeaderRole | 'stopped' = 'follower';
  let bootId = '';
  let seq = 0;
  let pendingCount = 0;
  let badgeCount = 0;
  let showCount = 0;
  let lastNotification: FormattedNotice | null = null;
  let lastSuppressed: { seq: number; notice: string; reason: string } | null = null;
  let lastEventSeq = 0;
  let ready = false;
  let testIdleOverride: number | null = options.testIdleMs ?? null;
  let longPoll: LongPoll | null = null;
  let pollPhase: PollPhase = 'idle';
  let testOutcome: TestOutcome | null = null;
  let settingsError: string | null = null;
  let cachedSnapshot: RuntimeState | null = null;
  let hostVersion: string | null = null;
  let supportedHosts: readonly string[] = [];
  let compatHint: string | null = null;
  let malformedEvents = 0;
  let menubar: MenubarStatus | null = null;
  let mutedSessionTitles: Record<string, string> = {};
  let mutedSessionWorkspaces: Record<string, string> = {};
  /** In-memory optimistic titles for muted sessions, used only until /health resolves them. */
  const optimisticTitles = new Map<string, string>();
  /** Monotonic /health request sequence: only the latest response may update state. */
  let healthRefreshSeq = 0;
  const listeners = new Set<() => void>();

  let localeTag = options.locale ?? detectLocale(hostLocale(ctx), navigatorLanguage(nav()));
  let t = createI18n(localeTag);

  // Subscribers (the settings page) are UI code: a throwing listener must never break delivery.
  const notifyListeners = (): void => {
    cachedSnapshot = null;
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // isolated: a broken subscriber cannot stop the runtime
      }
    }
  };

  const api = createApi({ fetch: options.fetch, timers });

  const gate = createAttentionGate({
    target: options.window,
    document: options.document,
    now: options.now,
    idleMsOverride: () => testIdleOverride ?? globalTestIdleMs() ?? null,
  });

  const clickHandler = createClickHandler({
    ctx,
    window: options.window,
    onDiagnostic: note,
    requestFocus: () => api.focus(),
  });

  const notifier = createNotifier({
    getNotificationCtor: options.getNotificationCtor,
    onClick: (sessionId) => {
      clickHandler.onClick(sessionId);
    },
    onDiagnostic: note,
  });

  const bus = createBus({ Channel: options.Channel, windowId });

  const publishState = (): void => {
    const message: Omit<StateMessage, 'v' | 'windowId'> = {
      type: 'state',
      role: role === 'stopped' ? 'follower' : role,
      bootId,
      seq,
      pendingCount,
      activeKeys: [...notifier.activeKeys],
      badgeCount,
    };
    bus.post(message);
    notifyListeners();
  };

  /**
   * Derive the diagnostics counter from the pending count. There is no OS app-badge call
   * any more: the macOS menu bar is the only unread surface.
   */
  const syncBadgeCount = (): void => {
    badgeCount = Math.max(0, pendingCount);
  };

  /** Authoritative /health titles take precedence; optimistic titles fill only gaps. */
  const mergedMutedTitles = (): Record<string, string> => {
    const out: Record<string, string> = { ...mutedSessionTitles };
    for (const [id, title] of optimisticTitles) {
      if (settings.mutedSessionIds.includes(id) && (typeof out[id] !== 'string' || out[id] === '')) out[id] = title;
    }
    return out;
  };

  const setSettings = (next: Settings, opts?: { skipHealthRefresh?: boolean }): void => {
    const prevMuted = new Set(settings.mutedSessionIds);
    const prevMuteEnabled = settings.muteEnabled !== false;
    settings = cloneSettings(next);
    const muted = new Set(settings.mutedSessionIds);
    for (const id of [...optimisticTitles.keys()]) {
      if (!muted.has(id)) optimisticTitles.delete(id);
    }
    syncBadgeCount();
    notifyListeners();
    if (opts?.skipHealthRefresh) return;
    // A disabled mute list has nothing to resolve on the Host: skip the pointless /health.
    if (settings.muteEnabled === false) return;
    const reEnabled = prevMuteEnabled === false && settings.muteEnabled === true;
    // Turning muting back on needs one refresh to restore titles and workspace names; a
    // newly muted id needs one only when /health has not resolved its title yet.
    const missingTitle = settings.mutedSessionIds.some((id) => {
      if (!reEnabled && prevMuted.has(id)) return false;
      const title = mutedSessionTitles[id];
      return typeof title !== 'string' || title.trim() === '';
    });
    if (reEnabled || missingTitle) void refreshHealth();
  };

  /** Re-evaluate the unknown-host hint after host facts or the anomaly counter changed. */
  const refreshCompatHint = (): void => {
    if (compatHint !== null) return;
    if (malformedEvents < COMPAT_MALFORMED_THRESHOLD) return;
    if (!isVersionAboveSupported(hostVersion, supportedHosts)) return;
    compatHint = COMPAT_HINT_UNKNOWN_HOST;
    note('unknown-host-compat');
    notifyListeners();
  };

  /**
   * Record consecutive structural anomalies (malformed health / stream envelope /
   * dropped event / settings event). The counter resets on the next valid event.
   */
  const recordMalformed = (count: number): void => {
    malformedEvents += Math.max(1, count);
    refreshCompatHint();
    cachedSnapshot = null;
  };

  /** Merge one validated /health payload into the runtime state (handshake + refresh). */
  const applyHealthSnapshot = (
    health: NonNullable<ReturnType<typeof normalizeHealth>>,
    { syncCursor }: { syncCursor: boolean },
  ): void => {
    if (syncCursor) {
      bootId = health.bootId;
      seq = health.seq;
    }
    pendingCount = health.pendingCount;
    hostVersion = health.hostVersion ?? null;
    supportedHosts = [...(health.supportedHosts ?? [])];
    menubar = health.menubar ?? null;
    mutedSessionTitles = health.mutedSessionTitles ?? {};
    mutedSessionWorkspaces = health.mutedSessionWorkspaces ?? {};
    refreshCompatHint();
    syncBadgeCount();
    publishState();
  };

  /** A structurally valid event arrived: the consecutive-anomaly streak is over. */
  const resetMalformed = (): void => {
    if (malformedEvents === 0) return;
    malformedEvents = 0;
    cachedSnapshot = null;
  };

  const handleShow = (event: Extract<StreamEvent, { kind: 'show' }>, status: PollStatus): void => {
    // Every notice goes through the same client gate: the Host already filters most
    // kinds, but the completed policy depends on this window's focus and idle state,
    // and synthetic /test notices (which bypass host-side filtering) must obey the
    // same rules so the automated gate observes the real suppression path.
    const currentSessionKey = watcher.currentKey;
    // `source === 'test'` marks the synthetic POST /test notices (KEY `dsh-notify-test`).
    const isTest = event.source === 'test';
    const reason: string | null = suppressionReason(gate, settings, event.notice, {
      sessionId: event.sessionId,
      key: event.key,
      subagent: event.subagent,
      currentSessionKey,
      test: isTest,
    });
    if (reason !== null) {
      // The latest event is a suppression: drop any earlier delivery so diagnostics
      // never keep showing a stale green row next to a newer red one.
      lastNotification = null;
      lastSuppressed = { seq: event.seq, notice: event.notice, reason };
      notifyListeners();
      return;
    }
    const formatted = formatNotice(event, settings, t);
    const instance = notifier.show(formatted);
    if (instance === null) {
      const denied = readPermission() === 'denied';
      lastNotification = null;
      lastSuppressed = {
        seq: event.seq,
        notice: event.notice,
        reason: denied ? 'permission-denied' : 'notification-unavailable',
      };
      if (denied) note('notification-denied');
      notifyListeners();
      return;
    }
    showCount += 1;
    // A delivered notice supersedes an older suppression: the diagnostics row must
    // reflect the truly most recent event, not a red row stuck from earlier.
    lastSuppressed = null;
    lastNotification = formatted;
    bus.post({ type: 'notification-shown', key: formatted.key, sessionId: formatted.sessionId, tag: formatted.tag });
    pendingCount = status.pendingCount;
    syncBadgeCount();
    publishState();
  };

  const handleEvent = (event: StreamEvent, status: PollStatus): void => {
    lastEventSeq = Math.max(lastEventSeq, event.seq);
    if (event.kind === 'show') {
      resetMalformed();
      handleShow(event, status);
    } else if (event.kind === 'withdraw') {
      resetMalformed();
      notifier.close(event.key);
      pendingCount = status.pendingCount;
      syncBadgeCount();
      bus.post({ type: 'notification-withdrawn', key: event.key, reason: event.reason });
      publishState();
    } else if (event.kind === 'focus') {
      // The menu bar's "open a session" action: the Host raised the window; this window
      // switches to the requested session through the same handler a notification click
      // uses (focus, openSession, focus assist).
      resetMalformed();
      clickHandler.onClick(event.sessionId);
    } else {
      const next = normalizeSettings(event.settings);
      if (next === null) {
        note('malformed-settings-event');
        recordMalformed(1);
        notifyListeners();
        return;
      }
      resetMalformed();
      setSettings(next);
      bus.post({ type: 'settings', settings: cloneSettings(next) });
      publishState();
    }
  };

  const onBaseline = (status: PollStatus): void => {
    bootId = status.bootId;
    seq = status.seq;
    pendingCount = status.pendingCount;
    syncBadgeCount();
    publishState();
  };

  const onEvents = (events: StreamEvent[], status: PollStatus): void => {
    for (const event of events) handleEvent(event, status);
    seq = status.seq;
    pendingCount = status.pendingCount;
    syncBadgeCount();
    publishState();
  };

  const onStatus = (status: PollStatus): void => {
    const changed = seq !== status.seq || pendingCount !== status.pendingCount;
    seq = status.seq;
    pendingCount = status.pendingCount;
    syncBadgeCount();
    if (changed) notifyListeners();
  };

  /** Notification.permission as observed right now; the diagnostics card reads it through state(). */
  const readPermission = (): PermissionState => {
    try {
      const ctor = options.getNotificationCtor?.() ?? (globalThis as unknown as { Notification?: { permission?: unknown } }).Notification;
      if (ctor === undefined) return 'unsupported';
      const value = ctor.permission;
      if (value === 'granted' || value === 'denied' || value === 'default') return value;
      return 'default';
    } catch {
      return 'unsupported';
    }
  };

  /**
   * Send one presence report, always carrying the window's current locale so the Host can
   * hot-sync the macOS menu bar copy. Failures only land in diagnostics.
   *
   * @param report - focus / active-session facts (locale is attached here).
   */
  const reportPresence = (report: PresenceReport): void => {
    void api.reportPresence({ ...report, locale: localeTag }).then(
      (response) => {
        publishState();
        return response;
      },
      (error: unknown) => {
        if (!disposed) note(`presence-report-failed:${error instanceof ApiError ? error.code : 'network'}`);
      },
    );
  };

  // ---------------------------------------------------------------- session watcher
  const watcher = createSessionWatcher({
    ctx,
    window: options.window,
    document: options.document,
    windowId,
    reportPresence,
    onSessionChange: (key) => {
      // Local path first: returning to the session that has an active notice closes it
      // immediately, without waiting for the Host round trip. The Host's /presence answer
      // also broadcasts a withdraw event; closing twice is harmless.
      if (key !== null && settings.keepOnReturn === false && notifier.activeKeys.includes(key)) {
        notifier.close(key);
        bus.post({ type: 'notification-withdrawn', key, reason: 'local-return' });
        publishState();
      }
    },
    onDiagnostic: note,
  });

  // ---------------------------------------------------------------- bus (Follower side)
  const unsubscribeBus = bus.subscribe((message) => {
    if (disposed) return;
    if (message.type === 'state') {
      if (role === 'leader') return;
      pendingCount = message.pendingCount;
      bootId = message.bootId;
      seq = message.seq;
      syncBadgeCount();
    } else if (message.type === 'notification-withdrawn') {
      if (role === 'leader') return;
      if (notifier.activeKeys.includes(message.key)) notifier.close(message.key);
    } else if (message.type === 'settings') {
      // Every window applies another window's saved settings; own posts carry an
      // identical snapshot, so applying them again is a harmless no-op.
      const next = normalizeSettings(message.settings);
      if (next !== null) setSettings(next);
    }
  });

  // Follow the host locale: the section title thunk is re-read by the host, but the
  // component's own copy needs a new translator and a re-render.
  let unsubscribeLocale: (() => void) | null = null;
  try {
    if (typeof ctx.locale?.subscribe === 'function') {
      const off = ctx.locale.subscribe(() => {
        if (disposed) return;
        const next = detectLocale(hostLocale(ctx), navigatorLanguage(nav()));
        if (next !== localeTag) {
          localeTag = next;
          t = createI18n(next);
          notifyListeners();
          // Hot-sync the macOS menu bar copy right away: repeat the last reported focus /
          // session facts through the same presence path, now carrying the new locale.
          const last = watcher.lastPresence;
          if (last !== null) reportPresence({ windowId, focused: last.focused, activeSessionId: last.activeSessionId });
        }
      });
      if (typeof off === 'function') unsubscribeLocale = off;
    }
  } catch {
    unsubscribeLocale = null;
  }

  // ---------------------------------------------------------------- leader election
  const startPolling = (): void => {
    if (disposed || longPoll !== null) return;
    longPoll = createLongPoll({
      api,
      onBaseline,
      onEvents,
      onStatus,
      onError: (error) => {
        if (!disposed) note(`poll-error:${error instanceof ApiError ? error.code : error instanceof Error ? error.message : 'unknown'}`);
      },
      onPhase: (next) => {
        pollPhase = next;
        notifyListeners();
      },
      ...(options.random !== undefined ? { random: options.random } : {}),
      onMalformed: (kind, count) => {
        if (disposed) return;
        recordMalformed(kind === 'event' ? count : 1);
      },
      timers,
    });
    longPoll.start();
  };

  const leader = createLeaderElector({
    // An explicitly injected navigator without locks means "no locks" (Follower only);
    // otherwise fall back to the ambient navigator.locks of the page.
    locks: options.navigator === undefined ? undefined : (options.navigator.locks ?? null),
    onRole: (next) => {
      if (disposed) return;
      role = next;
      if (next === 'leader') startPolling();
      else {
        longPoll?.dispose();
        longPoll = null;
        pollPhase = 'idle';
      }
      publishState();
    },
    onError: (error) => {
      note(`leader-error:${error instanceof Error ? error.message : 'unknown'}`);
    },
  });

  // ---------------------------------------------------------------- diagnostics global
  const stateOf = (): RuntimeState => ({
    ready,
    role,
    bootId,
    seq,
    pendingCount,
    badgeCount,
    activeKeys: [...notifier.activeKeys],
    currentSessionKey: watcher.currentKey,
    settings: cloneSettings(settings),
    lastNotification,
    lastSuppressed,
    showCount,
    lastEventSeq,
    pollPhase,
    permission: readPermission(),
    testOutcome,
    settingsError,
    locale: localeTag,
    hostVersion,
    supportedHosts: [...supportedHosts],
    compatHint,
    malformedEvents,
    menubar,
    mutedSessionTitles: mergedMutedTitles(),
    mutedSessionWorkspaces,
  });

  const getSnapshot = (): RuntimeState => {
    if (cachedSnapshot === null) cachedSnapshot = stateOf();
    return cachedSnapshot;
  };

  const parts: RuntimeParts = {
    leader,
    notifier,
    gate,
    watcher,
    bus,
    clickHandler,
    get longPoll(): LongPoll | null {
      return longPoll;
    },
  };

  const diag: RuntimeDiag = {
    state: stateOf,
    setTestIdleMs(ms: number | null): void {
      testIdleOverride = typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? ms : null;
    },
    simulateSessionSwitch(key: string | null): void {
      try {
        const scope = globalThis as unknown as Record<string, unknown>;
        if (key === null) delete scope[TEST_SESSION_KEY];
        else scope[TEST_SESSION_KEY] = key;
      } catch {
        // ignore
      }
      watcher.refresh();
    },
    ctx,
    get settings(): Settings {
      return cloneSettings(settings);
    },
    get ready(): boolean {
      return ready;
    },
    get notes(): readonly string[] {
      return notes;
    },
    parts,
  };

  try {
    const scope = globalThis as unknown as Record<string, unknown>;
    scope[DEBUG_GLOBAL] = diag;
    // The settings page and automated gates read the live translator here (bound to the
    // host locale at build/apply time; locale switches refresh it in place).
    scope[DEBUG_I18N_KEY] = (key: string, params?: Record<string, string | number>): string => t(key, params);
  } catch {
    // A frozen global object must not stop delivery.
  }

  // ---------------------------------------------------------------- startup
  gate.start();
  watcher.start();

  // Fast reconnect hints: the browser says the network is back (`online`) or the window
  // regained focus. Both only nudge the Leader's Long-Poll loop while it is waiting in
  // backoff; a Follower has no loop (no-op) and a healthy in-flight request is untouched.
  const wakeTarget = options.window ?? ambientWindow();
  const onWake = (): void => {
    if (disposed) return;
    longPoll?.nudge();
  };
  if (wakeTarget !== undefined) {
    try {
      wakeTarget.addEventListener('online', onWake);
      wakeTarget.addEventListener('focus', onWake);
    } catch {
      // A window that refuses listeners must not stop delivery.
    }
  }

  const handshake = async (): Promise<void> => {
    // Health gives the cursor baseline: whatever happened before this moment is history
    // and is never replayed as banners (only pendingCount syncs the badge).
    try {
      const seq = ++healthRefreshSeq;
      const raw: HealthResponse = await api.health();
      if (disposed || seq !== healthRefreshSeq) return;
      const health = normalizeHealth(raw);
      if (health !== null) {
        applyHealthSnapshot(health, { syncCursor: true });
      } else {
        note('malformed-health');
        recordMalformed(1);
      }
    } catch (error) {
      if (!disposed) note(`health-failed:${error instanceof ApiError ? error.code : 'network'}`);
    }
    try {
      const loaded = await api.getSettings();
      if (disposed) return;
      const normalized = normalizeSettings(loaded);
      if (normalized !== null) setSettings(normalized);
      else {
        note('malformed-settings');
        recordMalformed(1);
      }
    } catch (error) {
      if (!disposed) note(`settings-failed:${error instanceof ApiError ? error.code : 'network'}`);
    }
    if (disposed) return;
    ready = true;
    notifyListeners();
    // The leader elector starts only after the baseline is adopted, so the Long-Poll
    // loop's own /health read adopts the same (or a newer) baseline without replaying
    // any history event.
    leader.start();
    if (disposed) leader.dispose();
  };
  void handshake().catch((error: unknown) => {
    note(`handshake-failed:${error instanceof Error ? error.message : 'unknown'}`);
  });

  /** Re-read GET /health: menubar status, muted titles, pending count; never moves the cursor. */
  const refreshHealth = async (): Promise<void> => {
    try {
      const seq = ++healthRefreshSeq;
      const raw: HealthResponse = await api.health();
      if (disposed || seq !== healthRefreshSeq) return;
      const health = normalizeHealth(raw);
      if (health === null) {
        note('malformed-health');
        return;
      }
      applyHealthSnapshot(health, { syncCursor: false });
    } catch (error) {
      if (!disposed) note(`health-refresh-failed:${error instanceof ApiError ? error.code : 'network'}`);
    }
  };

  return {
    diag,
    refreshHealth,
    rememberSessionTitle(sessionId: string, title: string): void {
      const trimmed = title.trim();
      if (trimmed === '') return;
      optimisticTitles.set(sessionId, trimmed);
      notifyListeners();
    },
    openSession(sessionId: string): void {
      if (typeof sessionId !== 'string' || sessionId.trim() === '') return;
      try {
        const workspace = ctx.uiWorkspace;
        if (workspace !== undefined && workspace !== null) workspace.openSession(sessionId);
      } catch {
        // A failing host navigation must never break the settings page.
      }
    },
    async refreshSettings(): Promise<void> {
      try {
        const loaded = await api.getSettings();
        if (disposed) return;
        const normalized = normalizeSettings(loaded);
        if (normalized !== null) setSettings(normalized);
      } catch (error) {
        note(`settings-failed:${error instanceof ApiError ? error.code : 'network'}`);
      }
    },
    async updateSettings(patch: SettingsPatch): Promise<boolean> {
      try {
        const saved = await api.updateSettings(patch);
        if (disposed) return false;
        const normalized = normalizeSettings(saved);
        if (normalized === null) {
          settingsError = 'malformed-settings';
          note('malformed-settings-response');
          notifyListeners();
          return false;
        }
        settingsError = null;
        setSettings(normalized, { skipHealthRefresh: true });
        // Tell the other windows right away; the Host also broadcasts a settings stream
        // event, which every window applies (applying twice is harmless and idempotent).
        bus.post({ type: 'settings', settings: cloneSettings(normalized) });
        publishState();
        // Muting a session changes the /health title map and the menu-bar state; keep
        // the settings page's diagnostics and muted list in step without a page reload.
        void refreshHealth();
        return true;
      } catch (error) {
        const code = error instanceof ApiError ? error.code : 'network';
        settingsError = code;
        note(`settings-write-failed:${code}`);
        notifyListeners();
        return false;
      }
    },
    async triggerTest(kind: TestKind): Promise<TestResponse | null> {
      try {
        const response = await api.triggerTest({ kind });
        if (disposed) return null;
        testOutcome = { kind, ok: true, seq: response.seq };
        notifyListeners();
        // A test notice may have been written into the menu-bar ledger; re-read health so
        // the diagnostics row shows the new unread count right away.
        void refreshHealth();
        return response;
      } catch (error) {
        const code = error instanceof ApiError ? error.code : 'network';
        testOutcome = { kind, ok: false, error: code };
        note(`test-trigger-failed:${code}`);
        notifyListeners();
        return null;
      }
    },
    getSnapshot,
    get translate(): (key: string, params?: Record<string, string | number>) => string {
      return t;
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      role = 'stopped';
      unsubscribeLocale?.();
      unsubscribeLocale = null;
      if (wakeTarget !== undefined) {
        try {
          wakeTarget.removeEventListener('online', onWake);
          wakeTarget.removeEventListener('focus', onWake);
        } catch {
          // listener already gone
        }
      }
      longPoll?.dispose();
      longPoll = null;
      leader.dispose();
      unsubscribeBus();
      notifyListeners();
      bus.close();
      watcher.dispose();
      gate.dispose();
      notifier.closeAll();
      try {
        const scope = globalThis as unknown as Record<string, unknown>;
        if (scope[DEBUG_GLOBAL] === diag) delete scope[DEBUG_GLOBAL];
        if (scope[DEBUG_I18N_KEY] !== undefined) delete scope[DEBUG_I18N_KEY];
      } catch {
        // ignore
      }
    },
  };
}
