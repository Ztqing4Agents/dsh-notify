/**
 * Shared types for the dsh-notify browser half (strict TypeScript).
 *
 * These mirror the Host wire contract (lib/notices.js, lib/routes.js and
 * lib/settings-store.js) one-to-one. The client half never relaxes a Host type.
 */

/** Notification kinds produced by the Host tracker. */
export type NoticeKind = 'approval' | 'choice' | 'input' | 'completed' | 'failed';

/** What to do when a `completed` notice arrives. */
export type CompletedPolicy = 'background' | 'other-session' | 'always' | 'never';

/** What a plain left click on the macOS menu-bar icon does. */
export type MenubarLeftClick = 'open-app' | 'open-menu';

/** Supported UI locales. */
export type Locale = 'zh' | 'en';

/** Per-kind switches inside Settings, plus `burst` (the folded summary of consecutive completions). */
export interface EventSwitches {
  approval: boolean;
  choice: boolean;
  input: boolean;
  failed: boolean;
  completed: boolean;
  burst: boolean;
}

/** Partial settings patch accepted by `POST /settings` (events merge key by key). */
export type SettingsPatch = Partial<Omit<Settings, 'events'>> & { events?: Partial<EventSwitches> };

/** Kinds accepted by `POST /test`. */
export type TestKind = 'approval' | 'completed' | 'failed';

/** Notification permission as observed on the page. */
export type PermissionState = 'granted' | 'denied' | 'default' | 'unsupported';

/** Long-poll connection phase shown in the diagnostics card. */
export type PollPhase = 'idle' | 'polling' | 'connected' | 'reconnecting';

/** Outcome of the most recent test trigger. */
export interface TestOutcome {
  kind: TestKind;
  ok: boolean;
  seq?: number | undefined;
  error?: string | undefined;
}

/** Settings document (schemaVersion 1), identical to the Host schema. */
export interface Settings {
  schemaVersion: 1;
  enabled: boolean;
  events: EventSwitches;
  completedPolicy: CompletedPolicy;
  idleAwayMinutes: number;
  keepOnReturn: boolean;
  privacyMode: boolean;
  muteSubagents: boolean;
  /** Whether the per-session mute list is honoured (default true; the list is kept when off). */
  muteEnabled: boolean;
  mutedSessionIds: string[];
  /** Whether the macOS menu-bar unread badge is on (default true; other platforms ignore it). */
  menubarEnabled: boolean;
  /** Whether a plain left click raises DSH (`open-app`) or pops the unread menu (`open-menu`). */
  menubarLeftClick: MenubarLeftClick;
  /** Whether the icon shows the unread count next to the whale mark (default true). */
  menubarShowCount: boolean;
}

/** A `show` stream event. */
export interface ShowEvent {
  seq: number;
  time: number;
  kind: 'show';
  key: string;
  sessionId: string;
  notice: NoticeKind;
  tag: string;
  detail: string;
  sessionTitle: string;
  subagent?: boolean;
  parentSession?: string;
  source?: string;
  meta: Record<string, string | number>;
}

/** A `withdraw` stream event. */
export interface WithdrawEvent {
  seq: number;
  time: number;
  kind: 'withdraw';
  key: string;
  sessionId: string;
  tag: string;
  reason: string;
}

/** A `settings` stream event. */
export interface SettingsEvent {
  seq: number;
  time: number;
  kind: 'settings';
  settings: Settings;
}

/** A `focus` stream event asking every window to switch to one session. */
export interface FocusEvent {
  seq: number;
  time: number;
  kind: 'focus';
  sessionId: string;
}

/** Every event the Long-Poll stream can carry. */
export type StreamEvent = ShowEvent | WithdrawEvent | SettingsEvent | FocusEvent;

/** Payload of `GET /api/dsh-notify/events`. */
export interface StreamPayload {
  bootId: string;
  seq: number;
  pendingCount: number;
  events: StreamEvent[];
}

/** Payload of `GET /api/dsh-notify/health`. */
export interface HealthResponse {
  ok: boolean;
  version: string;
  platform: string;
  desktop: boolean;
  bootId: string;
  seq: number;
  pendingCount: number;
  faults: string[];
  /** DSH host runtime version reported by the Host, or null when unavailable. */
  hostVersion?: string | null | undefined;
  /** Host versions this plugin is verified against, ascending. */
  supportedHosts?: readonly string[] | undefined;
  /** macOS menu-bar badge status; optional so an older Host without the field still parses. */
  menubar?: MenubarStatus | undefined;
  /** Display titles for the muted session ids (read-only, optional, best effort). */
  mutedSessionTitles?: Record<string, string> | undefined;
  /** Owning workspace names for the muted session ids (read-only, optional, best effort). */
  mutedSessionWorkspaces?: Record<string, string> | undefined;
}

/** Menu-bar badge status reported by `GET /health`. */
export interface MenubarStatus {
  supported: boolean;
  enabled: boolean;
  active: boolean;
  unreadCount: number;
}

/** Body of `POST /api/dsh-notify/presence`. */
export interface PresenceReport {
  windowId: string;
  focused: boolean;
  activeSessionId: string | null;
  /** Active UI locale of this window (optional; the Host hot-syncs the menu bar copy). */
  locale?: Locale | undefined;
}

/** Response of `POST /api/dsh-notify/presence`. */
export interface PresenceResponse {
  ok: boolean;
  windowId: string;
  focused: boolean;
  activeSessionId: string | null;
  withdrawn: boolean;
}

/** Body of `POST /api/dsh-notify/test`. */
export interface TestTrigger {
  kind: TestKind;
  withdrawAfterMs?: number;
}

/** Response of `POST /api/dsh-notify/test`. */
export interface TestResponse {
  ok: boolean;
  seq: number;
  key: string;
  notice: NoticeKind;
  tag: string;
  withdrawAfterMs: number | null;
}

/** Error envelope returned by every failing route. */
export interface ApiErrorEnvelope {
  ok: false;
  error: {
    code: string;
    message: string;
  };
}

/** A formatted, delivery-ready notice. */
export interface FormattedNotice {
  title: string;
  body: string;
  tag: string;
  silent: boolean;
  sessionId: string;
  key: string;
}

/** The four options passed to the Notification constructor (never `icon`). */
export interface NotificationOptionsLike {
  body: string;
  tag: string;
  renotify: boolean;
  silent: boolean;
}

/** Event handler shape we assign on a notification instance. */
export type NotificationHandler = () => void;

/** The subset of the DOM Notification instance the notifier relies on. */
export interface NotificationLike {
  onclick: NotificationHandler | null;
  onclose: NotificationHandler | null;
  onerror: NotificationHandler | null;
  close(): void;
}

/** Constructor shape of `Notification`, injectable for tests and spies. */
export interface NotificationCtor {
  new (title: string, options: NotificationOptionsLike): NotificationLike;
  readonly permission: string;
}

/** Minimal fetch contract used by the API client. */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Minimal timer contract (injectable so tests drive time deterministically). */
export interface TimerApi {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** Minimal lock request options of the Web Locks API. */
export interface LockRequestOptions {
  mode: 'exclusive';
  signal?: AbortSignal;
}

/** Minimal Web Locks manager contract. */
export interface LockManagerLike {
  request(name: string, options: LockRequestOptions, callback: () => Promise<void>): Promise<void>;
}

/** Leader role inside a same-origin window set. */
export type LeaderRole = 'follower' | 'leader';

/** Runtime role for diagnostics. */
export type RuntimeRole = 'follower' | 'leader' | 'stopped';

/** UI session snapshot (StandardSourceBinding subset). */
export interface UiSessionSnapshot {
  key?: string | undefined;
}

/** Source of the currently viewed session (HostObservable subset). */
export interface UiSessionCurrent {
  getSnapshot(): UiSessionSnapshot | undefined;
  subscribe(fn: () => void): () => void;
}

/** `ctx.uiSession` subset. */
export interface UiSessionLike {
  adapter?: {
    current?: UiSessionCurrent | undefined;
  } | undefined;
}

/** `ctx.uiWorkspace` subset. */
export interface UiWorkspaceLike {
  openSession(sessionId: string): void;
}

/** Minimal view of the host client locale service (`ctx.locale`). */
export interface LocaleServiceLike {
  getLocale?(): { readonly active?: string | undefined } | undefined;
  subscribe?(fn: () => void): (() => void) | undefined;
}

/** Disposer returned by slot registrations and `slots.inject`. */
export type Disposer = () => void;

/** The `ctx.slots` service subset used to mount native UI seats. */
export interface SlotServiceLike {
  inject(name: string, callback: () => Disposer | void): Disposer;
  register(registration: Record<string, unknown>, component: unknown): Disposer;
}

/** The slice of the host client context the runtime reads. */
export interface HostCtxLike {
  uiSession?: UiSessionLike | null | undefined;
  uiWorkspace?: UiWorkspaceLike | null | undefined;
  locale?: LocaleServiceLike | null | undefined;
  slots?: SlotServiceLike | null | undefined;
  effect?: ((callback: () => () => void, label?: string) => void) | undefined;
}

/** Minimal event target for DOM listeners. */
export interface EventTargetLike {
  addEventListener(type: string, listener: (event?: unknown) => void, options?: { capture?: boolean; passive?: boolean }): void;
  removeEventListener(type: string, listener: (event?: unknown) => void, options?: { capture?: boolean } | boolean): void;
}

/** Minimal document contract. */
export interface DocumentLike extends EventTargetLike {
  hasFocus(): boolean;
  readonly visibilityState?: string | undefined;
  readonly hidden?: boolean | undefined;
}

/** Minimal window contract. */
export interface WindowLike extends EventTargetLike {
  focus?(): void;
  readonly document?: DocumentLike | undefined;
}

/** Minimal Web Storage contract. */
export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** Minimal navigator contract (locks, badge, language). */
export interface NavigatorLike {
  readonly locks?: LockManagerLike | undefined;
  readonly language?: string | undefined;
}

/** Minimal crypto contract. */
export interface CryptoLike {
  randomUUID?: (() => string) | undefined;
}
