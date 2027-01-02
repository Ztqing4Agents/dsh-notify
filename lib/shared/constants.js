/**
 * Shared constants for the dsh-notify Host half.
 *
 * Everything here is plain data: route paths, queue limits, notice/event kind
 * vocabularies and the settings schema defaults. No module keeps a private copy.
 */

/** Prefix shared by every HTTP route this plugin mounts. */
export const ROUTE_PREFIX = '/api/dsh-notify';

/** Exact route paths, with the leading slash the host web server expects. */
export const ROUTES = Object.freeze({
  health: `${ROUTE_PREFIX}/health`,
  settings: `${ROUTE_PREFIX}/settings`,
  events: `${ROUTE_PREFIX}/events`,
  presence: `${ROUTE_PREFIX}/presence`,
  focus: `${ROUTE_PREFIX}/focus`,
  test: `${ROUTE_PREFIX}/test`,
});

/** Stable cordis plugin name; also the settings directory name under $DSH_HOME. */
export const PLUGIN_NAME = 'dsh-notify';

/**
 * DSH host versions this plugin is verified against, ascending. Single source of
 * truth: `scripts/hosts.mjs` re-exports this list, `check:hosts` validates the
 * package.json host range against it, and `/health` reports it as `supportedHosts`.
 */
export const SUPPORTED_HOSTS = Object.freeze(['0.4.0-rc.1', '0.4.1-alpha.2']);

/** Directory (under $DSH_HOME) that holds this plugin's persisted state. */
export const STATE_DIR_NAME = 'dsh-notify';

/** File name of the persisted settings document. */
export const SETTINGS_FILE_NAME = 'settings.json';

/** Maximum number of events kept in the in-memory ring buffer. */
export const RING_CAPACITY = 100;

/** Prefix of the OS notification tag: `dsh-notify:<sessionId>`. */
export const TAG_PREFIX = 'dsh-notify:';

/** Reserved key/tag suffix for the burst summary notification. */
export const SUMMARY_KEY = 'summary';

/** Fixed session key used by synthetic test notifications (POST /test). */
export const TEST_SESSION_ID = 'dsh-notify-test';

/** Burst-folding window for consecutive `completed` notices, in milliseconds. */
export const BURST_WINDOW_MS = 2000;

/** Long-poll default wait, in seconds (matches the blueprint URL `timeout=25`). */
export const LONG_POLL_DEFAULT_SECONDS = 25;

/** Long-poll maximum wait, in seconds; a larger `timeout` query value is clamped to this. */
export const LONG_POLL_MAX_SECONDS = 25;

/** Maximum accepted JSON request body size, in bytes. */
export const MAX_BODY_BYTES = 65536;

/** Maximum time to wait for a complete request body, in milliseconds. */
export const BODY_READ_TIMEOUT_MS = 10000;

/**
 * Bounded budget for enriching a `completed` notice with the session title and
 * reply snippet before it is published (and wakes Long-Poll waiters). High-priority
 * kinds (approval / choice / input / failed) never wait for enrichment.
 */
export const ENRICH_TIMEOUT_MS = 80;

/** Time budget for each `/health` muted-session title lookup, in milliseconds. */
export const MUTED_TITLE_TIMEOUT_MS = 500;

/** Default bounded concurrency for `/health` muted-session title resolution. */
export const MUTED_TITLE_CONCURRENCY = 4;

/** TTL for positively resolved session titles, in milliseconds. */
export const MUTED_TITLE_CACHE_TTL_MS = 10000;

/** Maximum number of muted session ids `/health` resolves titles for. */
export const MAX_MUTED_TITLE_LOOKUPS = 32;

/** How many trailing session-log events the startup goal-phase backfill scans. */
export const GOAL_BACKFILL_LIMIT = 50000;

/** Upper bound for the whole startup goal-phase backfill; it never blocks plugin apply. */
export const GOAL_BACKFILL_TIMEOUT_MS = 1500;

/**
 * Host 0.4.0-rc.1 default `readWindowMax` of `ctx.sessionQuery.readEvent` (source
 * `dsh-session-query/src/config.ts`: `SESSION_QUERY_READ_WINDOW_MAX = 50`). `before` and
 * `after` must be integers in `0..readWindowMax`; anything else throws
 * `SESSION_QUERY_INVALID_WINDOW`. The `sessionQuery.readEvent` fallback of the goal-phase
 * backfill therefore reads at most this many trailing events (49 preceding + the target),
 * not the full `GOAL_BACKFILL_LIMIT`; the live `Session.readEvents` path has no such cap.
 * A deployment that configures a smaller `readWindowMax` is handled by retrying with a
 * halved `before` when that error is raised.
 */
export const SESSION_QUERY_READ_MAX = 50;

/** Maximum `withdrawAfterMs` accepted by POST /test. */
export const TEST_WITHDRAW_MAX_MS = 600000;

/** Maximum number of distinct window ids retained by POST /presence. */
export const MAX_PRESENCE_WINDOWS = 64;

/** Maximum number of retained muted session ids. */
export const MAX_MUTED_SESSION_IDS = 200;

/** Maximum length of a single muted session id. */
export const MAX_SESSION_ID_LENGTH = 256;

/** Maximum characters of a notification snippet. */
export const SNIPPET_MAX_CHARS = 80;

/** Notification kinds the tracker produces. */
export const NOTICE_KINDS = Object.freeze(['approval', 'choice', 'input', 'completed', 'failed']);

/**
 * Keys of `settings.events`: one switch per notice kind plus `burst`, the switch of the
 * folded summary notice for consecutive completions (`burst: false` publishes every
 * completion individually instead of folding a burst window into one summary).
 */
export const EVENT_SWITCH_KEYS = Object.freeze([...NOTICE_KINDS, 'burst']);

/** Kinds that wait for the user; used for auto-withdraw and pending counts. */
export const BLOCKING_KINDS = Object.freeze(['approval', 'choice', 'input']);

/** Kinds that are never delayed or burst-folded. */
export const HIGH_PRIORITY_KINDS = Object.freeze(['approval', 'choice', 'input', 'failed']);

/** Event stream kinds carried over Long-Poll. */
export const STREAM_KINDS = Object.freeze(['show', 'withdraw', 'settings', 'focus']);

/** File name (under $DSH_HOME/dsh-notify) of the macOS menu-bar view snapshot. */
export const MENUBAR_VIEW_FILE_NAME = 'menubar-view.json';

/** URL scheme that raises the DSH Desktop main window (opened with /usr/bin/open). */
export const DSH_OPEN_URL = 'dsh://open';

/** Allowed `completedPolicy` values. */
export const COMPLETED_POLICIES = Object.freeze(['background', 'other-session', 'always', 'never']);

/** Allowed `menubarLeftClick` values: raise the DSH window or pop the unread menu. */
export const MENUBAR_LEFT_CLICK_VALUES = Object.freeze(['open-app', 'open-menu']);

/** Maximum `idleAwayMinutes`; 0 disables the foreground idle rule. */
export const IDLE_AWAY_MAX_MINUTES = 60;

/** Current settings schema version. */
export const SCHEMA_VERSION = 1;

/** The exact Origin string a DSH Desktop renderer sends on cross-origin writes. */
export const DSH_APP_ORIGIN = 'dsh-app://app';

/** Schema defaults; every read returns a fresh clone of this shape. */
export const DEFAULT_SETTINGS = Object.freeze({
  schemaVersion: SCHEMA_VERSION,
  enabled: true,
  events: Object.freeze({
    approval: true,
    choice: true,
    input: true,
    failed: true,
    completed: true,
    burst: true,
  }),
  completedPolicy: 'background',
  idleAwayMinutes: 3,
  keepOnReturn: false,
  privacyMode: false,
  muteSubagents: true,
  muteEnabled: true,
  mutedSessionIds: Object.freeze([]),
  menubarEnabled: true,
  menubarLeftClick: 'open-app',
  menubarShowCount: true,
});
