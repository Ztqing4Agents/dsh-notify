/**
 * dsh-notify — Host half.
 *
 * Mounts the `/api/dsh-notify/*` routes (health, settings, Long-Poll events, test,
 * presence, focus assist) and feeds them from the host's core event stream:
 *
 *   - `agents.list()` seeds the SessionTracker at startup (running agents / subagents);
 *   - `agent/created` `{ agent, source, signal? }` re-runs the goal-phase backfill for a
 *     session that becomes live after apply (a session resumed from storage by the host's
 *     auto-resume — its live object cannot appear in the `agents.list()` snapshot taken at
 *     apply time);
 *   - `agent/status` `{ agent, status }` and `agent/disposed` `{ agent }` keep live state;
 *   - `session/event` `(session, event)` drives approval / tool/call / goal/change / turn/end;
 *   - `user-questions/request` `(request, next) => Promise<answer>` is subscribed with
 *     `{ prepend: true, global: true }` as a strictly read-only bypass: it always returns
 *     `next()`'s own settlement and never intercepts the answerer chain.
 *
 * `sessionQuery` is read lazily (`ctx.get('sessionQuery')` on first need) because it is
 * not in `inject`; it only enriches notices with session titles and reply snippets, and
 * every failure there degrades to empty strings.
 *
 * Delivery ordering (contract): a `completed` notice is enriched BEFORE it is published,
 * bounded by `ENRICH_TIMEOUT_MS`, so the Long-Poll that the `show` event wakes receives
 * the session title and cleaned reply snippet on its very first wake. High-priority
 * notices (`approval` / `choice` / `input` / `failed`) are published synchronously and
 * never wait for enrichment.
 *
 * Restart backfill: after seeding from `ctx.agents.list()`, the goal phase of every
 * live session is restored from the tail of its own log (up to `GOAL_BACKFILL_LIMIT`
 * events), asynchronously and bounded by `GOAL_BACKFILL_TIMEOUT_MS`; a session whose
 * goal was `active` keeps intermediate `turn/end (completed)` turns silent after a restart.
 */
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { basename } from 'node:path';

import { withTimeout } from './lib/http.js';
import { createFocusService } from './lib/focus.js';
import { createMenubarController, readLocaleDictionary } from './lib/menubar.js';
import { NoticeQueue, isUnreadAllowed } from './lib/notices.js';
import { createRoutes } from './lib/routes.js';
import { createSettingsStore, resolveDshHome } from './lib/settings-store.js';
import {
  ENRICH_TIMEOUT_MS,
  GOAL_BACKFILL_LIMIT,
  GOAL_BACKFILL_TIMEOUT_MS,
  MAX_MUTED_TITLE_LOOKUPS,
  MUTED_TITLE_CACHE_TTL_MS,
  MUTED_TITLE_CONCURRENCY,
  MUTED_TITLE_TIMEOUT_MS,
  PLUGIN_NAME,
  SESSION_QUERY_READ_MAX,
  SUMMARY_KEY,
  TEST_SESSION_ID,
} from './lib/shared/constants.js';
import { cleanMarkdown, createSessionTitleResolver, readReplySnippet } from './lib/snippet.js';
import { SessionTracker } from './lib/tracker.js';
import { createUnreadLedger } from './lib/unread.js';

/** How many session logs the goal-phase backfill reads at once. */
const BACKFILL_READ_CONCURRENCY = 4;

const require = createRequire(import.meta.url);
const pkg = require('./package.json');
const pkgVersion = typeof pkg.version === 'string' ? pkg.version : '0.0.0';

/** Stable cordis plugin name; also the settings directory name under $DSH_HOME. */
export const name = PLUGIN_NAME;

/** Services that must be up before the routes mount. */
export const inject = ['webServer', 'agents', 'sessions'];

/** @type {WeakSet<object>} */
const appliedContexts = new WeakSet();

/**
 * The subset of the host plugin context this plugin touches.
 * @typedef {object} HostContext
 * @property {{list: () => unknown}} agents - `ctx.agents` (`list(): Agent[]`).
 * @property {object} sessions - `ctx.sessions` (declared in inject; unused directly).
 * @property {{register: (route: object) => () => void}} webServer - host web server.
 * @property {{warn?: (message: string) => void}} [logger] - host logger.
 * @property {(callback: () => (() => void), label?: string) => void} effect - host effect registration (label is diagnostic only).
 * @property {(name: string, listener: (...args: unknown[]) => unknown, options?: {prepend?: boolean, global?: boolean}) => (() => boolean)|void} on - host event subscription.
 * @property {(name: string) => unknown} [get] - optional service lookup.
 * @property {unknown} [sessionQuery] - optional direct session query service.
 * @property {unknown} [workspaceRegistry] - optional direct workspace registry service.
 */

/**
 * Whether this host process runs under the DSH Desktop shell.
 *
 * Verified facts: the Desktop main process spawns `dsh-desktop-host` with
 * `ELECTRON_RUN_AS_NODE=1`, `DSH_CLIENT_VERSION=<desktop version>` and `DSH_PRIMARY_RUNTIME`
 * in the environment, and provides the `sharedTexture` / `desktopFrameReceiver` services.
 * A standalone `dsh web` (how `verify-phase1.mjs` starts the host) has none of those.
 *
 * @param {{get?: (name: string) => unknown}|null|undefined} ctx - host plugin context.
 * @param {NodeJS.ProcessEnv} [env] - environment.
 * @returns {boolean} true when running inside DSH Desktop.
 */
export function isDesktopHost(ctx, env = process.env) {
  if (typeof env.DSH_CLIENT_VERSION === 'string' && env.DSH_CLIENT_VERSION.trim() !== '') return true;
  if (typeof env.DSH_PRIMARY_RUNTIME === 'string' && env.DSH_PRIMARY_RUNTIME.trim() !== '') return true;
  if (typeof ctx?.get === 'function') {
    try {
      if (ctx.get('sharedTexture') !== undefined) return true;
    } catch {
      // A throwing service lookup is treated as "marker absent".
    }
  }
  return false;
}

/**
 * Read the running DSH host version from the launcher-owned `profileContext` service
 * (`ctx.get('profileContext')?.runtimeVersion`, provided by `dsh web` / Desktop).
 * Every failure path answers `null`: the caller reports that as `hostVersion: null`
 * and the client's unknown-host self-check stays silent (safe default).
 *
 * @param {{get?: (name: string) => unknown}|null|undefined} ctx - host plugin context.
 * @returns {string|null} runtime version, or null when unavailable.
 */
export function readHostVersion(ctx) {
  try {
    if (typeof ctx?.get !== 'function') return null;
    const profile = ctx.get('profileContext');
    if (typeof profile !== 'object' || profile === null) return null;
    const version = /** @type {{runtimeVersion?: unknown}} */ (profile).runtimeVersion;
    return typeof version === 'string' && version.trim() !== '' ? version : null;
  } catch {
    return null;
  }
}

/**
 * Clean plain text for a notice detail without Markdown syntax.
 * @param {unknown} value - raw text.
 * @returns {string} cleaned text.
 */
function plain(value) {
  return cleanMarkdown(value, 200);
}

/**
 * Read the trailing `limit` events of one session's log from the sources the host
 * actually offers (0.4.0-rc.1, verified against app.asar sources):
 *
 *   1. the live `Session` — `session.readEvents(fromSeq, toSeqExclusive?):
 *      Promise<readonly SessionEvent[]>`, reached from the seeded agent's `agent.session`
 *      or `ctx.sessions.get(id)`. `session.seq` is the next event's sequence number
 *      (the log length), so the tail window is `readEvents(max(0, seq - limit), seq)`.
 *      This primary path covers the full `GOAL_BACKFILL_LIMIT` (50,000) events.
 *   2. `ctx.sessionQuery` as a fallback when no live Session is reachable (a persisted-only
 *      session, or a live Session whose `readEvents` failed):
 *      - `listEvents(id): Promise<SessionEventRecord[]>` — ascending records
 *        `{ sessionId, seq, type, time, surface }`; they carry NO `data` and are used only
 *        to locate the tail seq;
 *      - `readEvent({ sessionId, seq, before }): Promise<SessionEventWindow>` — returns
 *        `{ session, inheritedEventCount, target, events, startSeq, endSeq }` where every
 *        entry of `events` is a full cloned `SessionEvent` WITH its `data` (the target event
 *        is the last entry), so a `goal/change` inside the window restores the phase.
 *        `before`/`after` must be integers in `0..readWindowMax` (host default
 *        `SESSION_QUERY_READ_MAX = 50`); out-of-range or non-integer throws
 *        `SESSION_QUERY_INVALID_WINDOW` (`SessionQueryEngine._readWindow`). The fallback
 *        therefore asks for `before = min(limit - 1, SESSION_QUERY_READ_MAX - 1)` (49) and
 *        covers at most the trailing 50 events — NOT 50,000. When the error is raised
 *        anyway (a deployment configured a smaller `readWindowMax`), `before` is halved and
 *        retried down to 0 (the target event alone).
 *
 * Every failure path returns null (treated as "no backfill data"); nothing here throws.
 *
 * @param {{sessions?: {get?: (id: string) => unknown}, agentSessions?: Map<string, unknown>, sessionQuery: () => unknown}} sources - log sources.
 * @param {string} sessionId - session id.
 * @param {number} limit - maximum trailing events to read.
 * @returns {Promise<readonly unknown[]|null>} events in ascending seq order, or null.
 */
async function readTrailingLog(sources, sessionId, limit) {
  /** @type {{readEvents?: (fromSeq?: number, toSeqExclusive?: number) => Promise<unknown>, seq?: unknown}|undefined} */
  let session = /** @type {{readEvents?: (fromSeq?: number, toSeqExclusive?: number) => Promise<unknown>, seq?: unknown}|undefined} */ (sources.agentSessions?.get(sessionId));
  if (session === undefined && typeof sources.sessions?.get === 'function') {
    try {
      session = /** @type {{readEvents?: (fromSeq?: number, toSeqExclusive?: number) => Promise<unknown>, seq?: unknown}|undefined} */ (sources.sessions.get(sessionId) ?? undefined);
    } catch {
      session = undefined;
    }
  }
  if (session !== undefined && session !== null && typeof session.readEvents === 'function') {
    try {
      if (typeof session.seq === 'number' && Number.isFinite(session.seq)) {
        const end = session.seq;
        const events = await session.readEvents(Math.max(0, end - limit), end);
        if (Array.isArray(events)) return events.slice(-limit);
      } else {
        const all = await session.readEvents();
        if (Array.isArray(all)) return all.slice(-limit);
      }
    } catch {
      // The live read failed (detached session, store error): try the query fallback.
    }
  }
  const query = sources.sessionQuery();
  if (query === null || typeof query !== 'object') return null;
  const reader = /** @type {{readEvent?: (request: {sessionId: string, seq: number, before?: number}) => Promise<{events?: unknown}>, listEvents?: (id: string) => Promise<unknown[]>}} */ (query);
  if (typeof reader.readEvent !== 'function' || typeof reader.listEvents !== 'function') return null;
  /** @type {unknown[]} */
  let records;
  try {
    records = await reader.listEvents(sessionId);
  } catch {
    return null;
  }
  if (!Array.isArray(records) || records.length === 0) return null;
  const last = records[records.length - 1];
  const lastSeq = typeof last === 'object' && last !== null ? /** @type {{seq?: unknown}} */ (last).seq : undefined;
  if (typeof lastSeq !== 'number' || !Number.isInteger(lastSeq) || lastSeq < 0) return null;
  // `before` must stay inside the host's readWindowMax: start at the documented maximum
  // trailing window (49 preceding events + the target = 50) and halve on the host's
  // SESSION_QUERY_INVALID_WINDOW error until the deployment's configured cap accepts it.
  let before = Math.max(0, Math.min(Math.floor(limit) - 1, SESSION_QUERY_READ_MAX - 1));
  for (;;) {
    try {
      const window = await reader.readEvent({ sessionId, seq: lastSeq, before });
      const events = typeof window === 'object' && window !== null && Array.isArray(window.events) ? window.events : null;
      return events === null ? null : events.slice(-limit);
    } catch (error) {
      const code = typeof error === 'object' && error !== null ? /** @type {{code?: unknown}} */ (error).code : undefined;
      if (code === 'SESSION_QUERY_INVALID_WINDOW' && before > 0) {
        before = before === 1 ? 0 : Math.floor(before / 2);
        continue;
      }
      return null;
    }
  }
}

/**
 * Mount the dsh-notify Host plugin.
 *
 * @param {HostContext} ctx - host plugin context carrying webServer / agents / sessions / logger / effect / on.
 * @param {{dshHome?: string}} [config] - plugin config.
 * @param {{enrichTimeoutMs?: number, mutedTitleTimeoutMs?: number, mutedTitleConcurrency?: number, goalBackfillLimit?: number, goalBackfillTimeoutMs?: number, bodyTimeoutMs?: number, focus?: import('./lib/focus.js').FocusService, platform?: string, menubar?: {spawnImpl?: import('./lib/menubar.js').SpawnImpl, helperPath?: string, osascriptPath?: string, openPath?: string, throttleMs?: number, quitGraceMs?: number, maxRetries?: number, retryBackoffMs?: number}}} [options] - internal test seam (timings, focus service, platform, menubar spawn overrides); the host never passes it.
 * @returns {void}
 */
export function apply(ctx, config, options) {
  if (appliedContexts.has(ctx)) return;
  appliedContexts.add(ctx);
  const host = /** @type {HostContext} */ (ctx);

  const dshHome = resolveDshHome(config);
  const bootId = randomUUID();
  const platform = typeof options?.platform === 'string' && options.platform !== '' ? options.platform : process.platform;
  const settings = createSettingsStore({ dshHome });
  /** @type {(message: string) => void} */
  const warn = (message) => {
    try {
      host.logger?.warn?.(message);
    } catch {
      // Logging must never take the plugin down.
    }
  };

  /** @type {ReturnType<typeof createRoutes>|null} */
  let runtime = null;
  /** @type {NoticeQueue} */
  const queue = new NoticeQueue({ bootId, getSettings: () => settings.get() });
  /**
   * Unread session ledger backing the macOS menu-bar badge.
   * @type {import('./lib/unread.js').UnreadLedger}
   */
  const unreadLedger = createUnreadLedger();

  /**
   * Locale for the menu-bar copy: the host's active locale (same source the client uses:
   * `ctx.locale.getLocale()?.active`), then the environment, then `zh`.
   * @returns {'zh'|'en'} resolved locale.
   */
  const resolveMenubarLocale = () => {
    try {
      const fromGet = typeof host.get === 'function' ? host.get('locale') : undefined;
      const localeService = fromGet !== undefined ? fromGet : /** @type {{locale?: unknown}} */ (host).locale;
      const getLocale = typeof localeService === 'object' && localeService !== null ? /** @type {{getLocale?: () => {active?: unknown}|undefined}} */ (localeService).getLocale : undefined;
      const snapshot = typeof getLocale === 'function' ? getLocale() : undefined;
      const active = typeof snapshot === 'object' && snapshot !== null ? snapshot.active : undefined;
      if (typeof active === 'string' && /^en/i.test(active)) return /** @type {const} */ ('en');
      if (typeof active === 'string' && /^zh/i.test(active)) return /** @type {const} */ ('zh');
    } catch {
      // fall through to the environment
    }
    const envLocale = String(process.env.LC_ALL || process.env.LANG || '');
    return /^en/i.test(envLocale) ? 'en' : 'zh';
  };

  /**
   * Lazily resolve `ctx.sessionQuery` (not injected: the routes work without it).
   * @returns {unknown} the service, or undefined.
   */
  const sessionQuery = () => {
    try {
      if (typeof host.get === 'function') return host.get('sessionQuery');
      return host.sessionQuery;
    } catch {
      return undefined;
    }
  };

  /**
   * Lazily resolve the host `workspaceRegistry` service (optional: a host without it
   * simply yields no workspace names). Prefers `host.get('workspaceRegistry')` and falls
   * back to the direct `host.workspaceRegistry` property.
   * @returns {unknown} the service, or undefined.
   */
  const workspaceRegistry = () => {
    try {
      if (typeof host.get === 'function') {
        const viaGet = host.get('workspaceRegistry');
        if (viaGet !== undefined && viaGet !== null) return viaGet;
      }
      return host.workspaceRegistry;
    } catch {
      return undefined;
    }
  };

  /**
   * Resolve display titles for the currently muted session ids (read-only /health field
   * `mutedSessionTitles`). Best effort: a short TTL cache avoids hitting `sessionQuery` on
   * every /health call, a failed or empty lookup simply omits the id, and nothing throws.
   * @returns {Promise<Record<string, string>>} id -> title for the ids that resolved.
   */
  const resolveSessionTitles = async () => {
    const current = settings.get();
    if (current.muteEnabled === false) return {};
    const ids = current.mutedSessionIds ?? [];
    if (ids.length === 0) return {};
    return titleResolver.resolveMany(ids.slice(0, MAX_MUTED_TITLE_LOOKUPS), {
      timeoutMs: deps.mutedTitleTimeoutMs,
      concurrency: deps.mutedTitleConcurrency,
    });
  };

  /**
   * Resolve the owning workspace display name for each muted session id (read-only
   * /health field `mutedSessionWorkspaces`). Pure in-memory lookup through the host
   * workspace registry: the workspace title wins, an untitled workspace falls back to
   * the basename of its main directory, and a missing service / unknown id / throwing
   * call is skipped silently. Muting disabled yields no lookups at all.
   * @returns {Record<string, string>} session id -> workspace name for the ids that resolved.
   */
  const resolveSessionWorkspaces = () => {
    const current = settings.get();
    if (current.muteEnabled === false) return {};
    const ids = current.mutedSessionIds ?? [];
    if (ids.length === 0) return {};
    const registry = workspaceRegistry();
    if (typeof registry !== 'object' || registry === null) return {};
    const resolve = /** @type {{resolveBySession?: (sessionId: string) => unknown}} */ (registry).resolveBySession;
    if (typeof resolve !== 'function') return {};
    const environments = /** @type {{environments?: {mainDirectory?: (environmentId: unknown) => unknown}}} */ (registry).environments;
    /** @type {Record<string, string>} */
    const out = {};
    for (const id of ids.slice(0, MAX_MUTED_TITLE_LOOKUPS)) {
      try {
        const workspace = resolve.call(registry, id);
        if (typeof workspace !== 'object' || workspace === null) continue;
        const record = /** @type {{title?: unknown, defaultEnvironmentId?: unknown}} */ (workspace);
        const title = typeof record.title === 'string' ? record.title.trim() : '';
        if (title !== '') {
          out[id] = title;
          continue;
        }
        const mainDirectory = environments?.mainDirectory;
        if (typeof mainDirectory !== 'function') continue;
        const directory = mainDirectory.call(environments, record.defaultEnvironmentId);
        if (typeof directory !== 'string') continue;
        const name = basename(directory);
        if (name !== '') out[id] = name;
      } catch {
        // Best-effort enrichment: skip an id whose workspace lookup fails.
      }
    }
    return out;
  };

  /** Shared title resolver for enrichment, unread-title backfill and /health. */
  const titleResolver = createSessionTitleResolver({
    getSessionQuery: sessionQuery,
    ttlMs: MUTED_TITLE_CACHE_TTL_MS,
    maxEntries: MAX_MUTED_TITLE_LOOKUPS * 4,
    defaultConcurrency: MUTED_TITLE_CONCURRENCY,
  });

  /**
   * Read the session title and reply snippet for a completed notice.
   * Always resolves (never rejects): a missing sessionQuery or a failing reader yields
   * empty strings, which the caller treats as "no enrichment".
   * @param {string} sessionId - session id.
   * @returns {Promise<{sessionTitle?: string, detail?: string}>} patch fields that are non-empty.
   */
  const readEnrichment = async (sessionId) => {
    const query = sessionQuery();
    if (query === undefined || query === null) return {};
    const [titleResult, snippetResult] = await Promise.allSettled([
      titleResolver.read(sessionId, { timeoutMs: deps.enrichTimeoutMs }),
      readReplySnippet(query, sessionId),
    ]);
    /** @type {{sessionTitle?: string, detail?: string}} */
    const patch = {};
    if (titleResult.status === 'fulfilled' && titleResult.value !== '') patch.sessionTitle = titleResult.value;
    if (snippetResult.status === 'fulfilled' && snippetResult.value !== '') patch.detail = snippetResult.value;
    return patch;
  };

  /**
   * Per-session generation of tracker effects, bumped at emit time (synchronously).
   * A `completed` notice whose enrichment is awaited compares its generation afterwards:
   * if any newer effect for the same session was emitted meanwhile (an approval, a
   * withdraw, another turn), the delayed notice is stale and is dropped instead of
   * superseding the newer state (single-notice-per-session invariant).
   * @type {Map<string, number>}
   */
  const effectGeneration = new Map();
  let effectCounter = 0;

  /**
   * Publish one tracker effect through the NoticeQueue.
   * - `withdraw`: forwarded immediately;
   * - `completed` (turn-end or goal-complete, not synthetic test, not folded summary): the
   *   session title and reply snippet are read first with a bounded budget, so the
   *   published event — and therefore the first Long-Poll wake — already carries them.
   *   When the budget expires the notice is published unenriched (detail stays empty or
   *   keeps the tracker's own detail; Phase 2 formats the title-only form). If a newer
   *   effect for the same session was emitted while waiting, this stale notice is dropped;
   * - every other kind (approval / choice / input / failed, withdraws): published
   *   synchronously without waiting for any async work.
   *
   * @param {import('./lib/tracker.js').TrackerEffect} effect - tracker output.
   * @param {number} generation - this effect's generation for its session.
   * @returns {Promise<void>} resolves once the effect was handed to the queue (never rejects).
   */
  const deliver = async (effect, generation) => {
    if (effect.type === 'withdraw') {
      queue.withdraw(effect.sessionId, effect.reason);
      // A settled blocking notice (decided / answered / aborted / turn-end / disposed)
      // clears the pending part of the unread entry; a completed / failed outcome already
      // attached to the session stays unread until a focused window reports the session.
      unreadLedger.clearPending(effect.sessionId);
      return;
    }
    const kind = effect.kind;
    if (kind === undefined) return;
    // Whether the ledger accepts this notice is decided BEFORE any enrichment wait, from
    // the settings and the presence table at notice time (a later focus must not
    // retroactively mark it read; an earlier filter must not be bypassed). The ledger is
    // decoupled from the desktop-popup master switch: it follows `menubarEnabled` only.
    const unreadAllowed = effect.sessionId !== TEST_SESSION_ID
      && isUnreadAllowed(settings.get(), { sessionId: effect.sessionId, kind, subagent: effect.subagent === true })
      && !isViewingSession(effect.sessionId);
    const detail = plain(effect.detail ?? '');
    const needsEnrichment = kind === 'completed'
      && (effect.source === 'turn-end' || effect.source === 'goal')
      && effect.sessionId !== TEST_SESSION_ID
      && !disposed;
    /** @type {{sessionTitle?: string, detail?: string}} */
    let enrichment = {};
    if (needsEnrichment) {
      try {
        // Pre-work is kicked off immediately; the race starts at the same tick, so the
        // budget is a hard upper bound on how long this notice (and its waiters) wait.
        const work = readEnrichment(effect.sessionId);
        const outcome = await withTimeout(work, deps.enrichTimeoutMs);
        if (!outcome.timedOut) enrichment = outcome.value;
      } catch {
        enrichment = {};
      }
    }
    if (disposed) return;
    if (needsEnrichment && effectGeneration.get(effect.sessionId) !== generation) return;
    queue.show({
      sessionId: effect.sessionId,
      kind,
      detail: enrichment.detail !== undefined && enrichment.detail !== '' ? enrichment.detail : detail,
      ...(enrichment.sessionTitle !== undefined ? { sessionTitle: enrichment.sessionTitle } : {}),
      subagent: effect.subagent === true,
      ...(effect.parentSession !== undefined ? { parentSession: effect.parentSession } : {}),
      source: effect.source,
      meta: effect.meta,
    });
    if (unreadAllowed) {
      unreadLedger.markUnread({
        sessionId: effect.sessionId,
        kind,
        title: enrichment.sessionTitle !== undefined ? enrichment.sessionTitle : '',
      });
      // High-priority kinds are published synchronously without enrichment, so their
      // unread entry starts with no title (the menu bar would show "untitled"). Fill it
      // in once the session query answers, bounded like the completed enrichment and
      // never delaying the notice.
      if (enrichment.sessionTitle === undefined && !disposed) {
        void titleResolver.read(effect.sessionId, { timeoutMs: deps.enrichTimeoutMs }).then(
          (title) => {
            if (!disposed && title !== '') unreadLedger.updateTitle(effect.sessionId, title);
          },
        ).catch(() => undefined);
      }
    }
  };

  /** Test-facing tunables: enrichment and backfill budgets. */
  const deps = {
    enrichTimeoutMs: ENRICH_TIMEOUT_MS,
    mutedTitleTimeoutMs: MUTED_TITLE_TIMEOUT_MS,
    mutedTitleConcurrency: MUTED_TITLE_CONCURRENCY,
    goalBackfillLimit: GOAL_BACKFILL_LIMIT,
    goalBackfillTimeoutMs: GOAL_BACKFILL_TIMEOUT_MS,
  };
  /** @type {string[]} */
  const faults = [];
  let disposed = false;

  /**
   * Presence-backed "is the user looking at this session right now" hook for the ledger
   * (satisfied by the route runtime's `isViewingSession`, which reads its presence table).
   * Before the routes exist nothing is being viewed.
   * @param {string} sessionId - session id.
   * @returns {boolean} true when a focused window currently has the session active.
   */
  const isViewingSession = (sessionId) => (runtime === null ? false : runtime.isViewingSession(sessionId));

  /**
   * Public test hook: apply host-shaped tunables (never present in the host config).
   * @param {{enrichTimeoutMs?: number, mutedTitleTimeoutMs?: number, mutedTitleConcurrency?: number, goalBackfillLimit?: number, goalBackfillTimeoutMs?: number}} [overrides] - tunables.
   * @returns {void}
   */
  const configure = (overrides = {}) => {
    if (typeof overrides.enrichTimeoutMs === 'number' && overrides.enrichTimeoutMs >= 0) deps.enrichTimeoutMs = overrides.enrichTimeoutMs;
    if (typeof overrides.mutedTitleTimeoutMs === 'number' && overrides.mutedTitleTimeoutMs >= 0) deps.mutedTitleTimeoutMs = overrides.mutedTitleTimeoutMs;
    if (typeof overrides.mutedTitleConcurrency === 'number' && overrides.mutedTitleConcurrency > 0) deps.mutedTitleConcurrency = overrides.mutedTitleConcurrency;
    if (typeof overrides.goalBackfillLimit === 'number' && overrides.goalBackfillLimit > 0) deps.goalBackfillLimit = overrides.goalBackfillLimit;
    if (typeof overrides.goalBackfillTimeoutMs === 'number' && overrides.goalBackfillTimeoutMs >= 0) deps.goalBackfillTimeoutMs = overrides.goalBackfillTimeoutMs;
  };
  // `apply(ctx, config, options)`: the third argument is an internal test seam; the host
  // only ever passes (ctx, config).
  if (typeof options === 'object' && options !== null) configure(options);

  /** @type {SessionTracker} */
  const tracker = new SessionTracker({
    emit: (effect) => {
      // `emit` is synchronous by contract; the delivery (which may await a bounded
      // enrichment for `completed`) runs on its own and re-queues nothing.
      effectCounter += 1;
      const generation = effectCounter;
      effectGeneration.set(effect.sessionId, generation);
      if (effect.type === 'show' && effect.sessionId === SUMMARY_KEY) effectGeneration.delete(effect.sessionId);
      void deliver(effect, generation).catch(() => undefined);
    },
  });

  /** @type {Map<string, unknown>} */
  const agentSessions = new Map();
  try {
    const liveAgents = host.agents.list();
    tracker.seed(liveAgents);
    if (Array.isArray(liveAgents)) {
      for (const agent of liveAgents) {
        if (typeof agent !== 'object' || agent === null) continue;
        const record = /** @type {{id?: unknown, session?: unknown}} */ (agent);
        if (typeof record.id === 'string' && record.id !== '' && record.session !== undefined) agentSessions.set(record.id, record.session);
      }
    }
  } catch (error) {
    warn(`[dsh-notify] tracker seed failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  // Restart backfill (blueprint 3.1): a Goal that was `active` when the previous host
  // process ended must keep silencing its intermediate completed turns. The phase lives
  // only in the session log, so the tail of each top-level session's log is scanned for
  // the last `goal/change`:
  //   - live Session (`readEvents`): up to `goalBackfillLimit` (50,000) trailing events;
  //   - `sessionQuery.readEvent` fallback: at most the host's read window (`SESSION_QUERY_READ_MAX` = 50).
  // The pass runs on the next macrotask, after apply returned and the routes are mounted,
  // and every read is bounded by `goalBackfillTimeoutMs`; a timed-out or failed session
  // stays unmarked so a later `agent/created` for it retries.
  /** @type {ReturnType<typeof setTimeout>|undefined} */
  let backfillTimer;
  /** Sessions whose log was read successfully (restored, or definitively no goal/change in the window). */
  /** @type {Set<string>} */
  const backfilled = new Set();
  /** In-flight attempt token per session; a late result from a superseded/timed-out attempt is ignored. */
  /** @type {Map<string, number>} */
  const backfillAttempts = new Map();
  let backfillToken = 0;
  /** Sessions for which a live `session/event` `goal/change` has been observed (live state wins over backfill). */
  /** @type {Set<string>} */
  const liveGoalSessions = new Set();

  /**
   * Record one deduplicated fault code for /health.
   * @param {string} code - fault code (`goal_backfill_timeout` | `goal_backfill_unreadable`).
   * @returns {void}
   */
  const noteFault = (code) => {
    if (!faults.includes(code)) faults.push(code);
  };

  /**
   * Restore the goal phase of specific sessions from their logs.
   *
   * Each session's log read is bounded by `goalBackfillTimeoutMs` (the timer wraps only
   * the read; a read that settles after the budget is ignored and never reaches the
   * tracker). Reads run through a small pool so a large set of slow logs cannot pile up.
   * A session is marked done only after its log was read successfully — restored, or
   * definitively no `goal/change` in the scanned window. A timed-out or unreadable attempt
   * releases its slot and records a fault, so a later opportunity (another `agent/created`
   * for the same id) retries it.
   *
   * @param {string[]} ids - session ids (already tracked).
   * @param {{sessions: {get?: (id: string) => unknown}, agentSessions: Map<string, unknown>, sessionQuery: () => unknown}} sources - log sources.
   * @returns {Promise<void>} resolves when every attempted session settled or timed out.
   */
  const restoreSessions = async (ids, sources) => {
    const pending = ids.filter((id) => !backfilled.has(id) && !backfillAttempts.has(id));
    if (pending.length === 0) return;
    let next = 0;
    const worker = async () => {
      for (;;) {
        if (disposed) return;
        const index = next;
        next += 1;
        if (index >= pending.length) return;
        const sessionId = pending[index];
        backfillToken += 1;
        const attempt = backfillToken;
        backfillAttempts.set(sessionId, attempt);
        // `readTrailingLog` never throws by contract; `withTimeout` returns after at most
        // the budget. A defensive catch routes any unexpected rejection to "unreadable".
        let outcome;
        try {
          outcome = await withTimeout(readTrailingLog(sources, sessionId, deps.goalBackfillLimit), deps.goalBackfillTimeoutMs);
        } catch {
          outcome = { timedOut: /** @type {const} */ (false), value: null };
        }
        if (backfillAttempts.get(sessionId) !== attempt) continue;
        backfillAttempts.delete(sessionId);
        if (outcome.timedOut) {
          noteFault('goal_backfill_timeout');
          continue;
        }
        const events = outcome.value;
        if (!Array.isArray(events)) {
          noteFault('goal_backfill_unreadable');
          continue;
        }
        backfilled.add(sessionId);
        // Apply the already-read events (no further I/O). If a live `goal/change` for this
        // session was observed at any point (before the read started or while it was in
        // flight), the live state machine is authoritative and the log snapshot — which
        // predates the live event — must not overwrite it.
        if (!liveGoalSessions.has(sessionId)) {
          tracker.restoreGoalPhases([sessionId], { readLog: () => events }, { limit: deps.goalBackfillLimit });
        }
      }
    };
    const width = Math.min(BACKFILL_READ_CONCURRENCY, pending.length);
    await Promise.all(Array.from({ length: width }, () => worker()));
  };

  const backfillGoalPhases = async () => {
    if (disposed) return;
    const ids = tracker.snapshot().sessions.filter((session) => !session.subagent).map((session) => session.id);
    if (ids.length === 0) return;
    const sources = {
      sessions: /** @type {{get?: (id: string) => unknown}} */ (host.sessions),
      agentSessions,
      sessionQuery,
    };
    await restoreSessions(ids, sources);
  };
  const backfillPass = new Promise((resolve) => {
    backfillTimer = setTimeout(() => {
      void backfillGoalPhases().catch(() => undefined).then(() => resolve(undefined));
    }, 0);
  });

  /** The running startup backfill pass (tests await it; the host ignores it). */
  const ready = backfillPass;

  const desktop = isDesktopHost(host);
  const focus = createFocusService({
    platform,
    desktop,
    execPath: process.execPath,
    env: process.env,
    logger: { warn },
  });

  /** @type {import('./lib/menubar.js').MenubarController|null} */
  let menubar = null;
  /**
   * Active menu-bar copy locale: starts from the host locale and follows `POST /presence`
   * reports (`onLocaleChange`) so the menu bar hot-switches with the DSH UI language.
   * @type {'zh'|'en'}
   */
  let menubarLocale = resolveMenubarLocale();
  /**
   * Menubar status for /health (listener-oriented: the `menubar` field is a JSON value).
   * The controller is created lazily right after the routes because it needs the queue
   * and the ledger; `/health` reads through this getter.
   * @returns {import('./lib/menubar.js').MenubarStatus} status.
   */
  const menubarStatus = () => (menubar === null ? {
    supported: platform === 'darwin',
    enabled: settings.get().menubarEnabled !== false,
    active: false,
    unreadCount: unreadLedger.count(),
  } : menubar.status());

  /**
   * Localized display title for the synthetic test unread entry: same dictionary the
   * menu bar reads, falling back to the English copy when a locale file is unavailable.
   * @returns {string} the title, or '' when no dictionary carries one.
   */
  const testTitle = () => {
    const dict = readLocaleDictionary(menubarLocale);
    const value = dict['menubar.testTitle'];
    return typeof value === 'string' && value !== '' ? value : '';
  };

  runtime = createRoutes({
    version: pkgVersion,
    platform,
    desktop,
    bootId,
    queue,
    settings,
    warn,
    faults: () => [...faults],
    hostVersion: readHostVersion(host),
    focus: options?.focus ?? focus,
    unreadLedger,
    menubar: menubarStatus,
    resolveSessionTitles,
    resolveSessionWorkspaces,
    testTitle,
    onLocaleChange: (next) => {
      menubarLocale = next;
      menubar?.updateConfig({ locale: next });
    },
    onSettingsUpdated: (updated) => {
      syncMenubarFromSettings(updated);
    },
    ...(typeof options?.bodyTimeoutMs === 'number' ? { bodyTimeoutMs: options.bodyTimeoutMs } : {}),
  });

  /**
   * Re-apply the settings-driven parts of the menu bar after a settings write (from
   * POST /settings or the menu bar's own toggle): mute list clearing, menu-bar enable
   * clearing, privacy / master-switch view facts, and start/stop following
   * `menubarEnabled`. The desktop-popup switch `enabled` never clears the ledger.
   * @param {import('./lib/settings-store.js').Settings} updated - the persisted settings.
   * @returns {void}
   */
  function syncMenubarFromSettings(updated) {
    unreadLedger.clearByMuted(updated.muteEnabled !== false ? (updated.mutedSessionIds ?? []) : []);
    unreadLedger.clearWhenDisabled(updated.menubarEnabled);
    if (menubar === null) return;
    menubar.setEnabled(updated.menubarEnabled !== false);
    menubar.updateConfig({
      privacyMode: updated.privacyMode === true,
      enabled: updated.enabled !== false,
      leftClick: updated.menubarLeftClick === 'open-menu' ? 'open-menu' : 'open-app',
      showCount: updated.menubarShowCount !== false,
    });
  }

  const menubarOptions = options?.menubar ?? {};
  // Explicit opt-out for isolated host scripts: skip the menu-bar helper without
  // altering the persisted `menubarEnabled` default (settings stay the single source).
  if (process.env.DSH_NOTIFY_NO_MENUBAR !== '1') {
    menubar = createMenubarController({
      dshHome,
      platform,
      locale: menubarLocale,
      privacyMode: settings.get().privacyMode === true,
      masterEnabled: settings.get().enabled !== false,
      enabled: settings.get().menubarEnabled !== false,
      leftClick: settings.get().menubarLeftClick === 'open-menu' ? 'open-menu' : 'open-app',
      showCount: settings.get().menubarShowCount !== false,
      ...(menubarOptions.spawnImpl !== undefined ? { spawnImpl: menubarOptions.spawnImpl } : {}),
      ...(menubarOptions.helperPath !== undefined ? { helperPath: menubarOptions.helperPath } : {}),
      ...(menubarOptions.osascriptPath !== undefined ? { osascriptPath: menubarOptions.osascriptPath } : {}),
      ...(menubarOptions.openPath !== undefined ? { openPath: menubarOptions.openPath } : {}),
      ...(menubarOptions.throttleMs !== undefined ? { throttleMs: menubarOptions.throttleMs } : {}),
      ...(menubarOptions.quitGraceMs !== undefined ? { quitGraceMs: menubarOptions.quitGraceMs } : {}),
      ...(menubarOptions.maxRetries !== undefined ? { maxRetries: menubarOptions.maxRetries } : {}),
      ...(menubarOptions.retryBackoffMs !== undefined ? { retryBackoffMs: menubarOptions.retryBackoffMs } : {}),
      unreadLedger,
      queue,
      toggleEnabled: async () => {
        const current = settings.get();
        const updated = await settings.update({ enabled: !(current.enabled !== false) });
        // Same post-write sync as POST /settings: the popup master switch only flips the
        // view's pause label / the pause item; the unread ledger stays untouched.
        syncMenubarFromSettings(updated);
        return updated;
      },
      broadcastSettings: (updated) => {
        queue.broadcastSettings(/** @type {Record<string, unknown>} */ (/** @type {unknown} */ (updated)));
      },
      onCleared: () => {
        // publish the emptier view right away (the ledger onChange subscription does too)
        menubar?.refresh();
      },
      logger: { warn },
      onFault: (code) => noteFault(code),
    });
  }
  const offUnreadView = unreadLedger.onChange(() => {
    menubar?.refresh();
  });
  menubar?.start();

  host.effect(() => {
    /** @type {(() => unknown)[]} */
    const disposers = [];
    try {
      const offAuthorize = host.on('webserver/authorize', runtime.authorizeHook, { prepend: true });
      if (typeof offAuthorize === 'function') disposers.push(offAuthorize);
      const offStatus = host.on('agent/status', (payload) => tracker.handleAgentStatus(payload));
      if (typeof offStatus === 'function') disposers.push(offStatus);
      const offDisposed = host.on('agent/disposed', (payload) => tracker.handleAgentDisposed(payload));
      if (typeof offDisposed === 'function') disposers.push(offDisposed);
      // A session that becomes live after apply (e.g. resumed from storage by the host's
      // auto-resume) was not in the agents.list() snapshot: backfill its goal phase from
      // its log as soon as it is created, bounded like the startup pass.
      const offCreated = host.on('agent/created', (payload) => {
        if (disposed || typeof payload !== 'object' || payload === null) return;
        const agent = /** @type {{agent?: {id?: unknown, session?: unknown, status?: unknown}}} */ (payload).agent;
        if (agent === undefined || agent === null || typeof agent.id !== 'string' || agent.id === '') return;
        // Register the session and its running state; no notice is produced here.
        tracker.seed([agent]);
        if (agent.session !== undefined) agentSessions.set(agent.id, agent.session);
        // A session that was already scanned (or is being scanned right now) is skipped;
        // one whose earlier attempt timed out or failed is retried here, under the same
        // `goalBackfillTimeoutMs` bound and the same fault codes as the startup pass.
        const sources = {
          sessions: /** @type {{get?: (id: string) => unknown}} */ (host.sessions),
          agentSessions,
          sessionQuery,
        };
        void restoreSessions([agent.id], sources).catch(() => undefined);
      });
      if (typeof offCreated === 'function') disposers.push(offCreated);
      const offEvent = host.on('session/event', (session, event) => {
        if (typeof event === 'object' && event !== null && /** @type {{type?: unknown}} */ (event).type === 'goal/change') {
          const id = typeof session === 'object' && session !== null ? /** @type {{id?: unknown}} */ (session).id : undefined;
          if (typeof id === 'string' && id !== '') liveGoalSessions.add(id);
        }
        tracker.handleSessionEvent(session, event);
      });
      if (typeof offEvent === 'function') disposers.push(offEvent);
      // Strictly read-only bypass: returns next()'s own settlement, unchanged.
      const offQuestions = host.on('user-questions/request', (request, next) => tracker.handleUserQuestionRequest(request, /** @type {() => Promise<unknown>} */ (next)), { prepend: true, global: true });
      if (typeof offQuestions === 'function') disposers.push(offQuestions);
      for (const route of runtime.routes) {
        const disposeRoute = host.webServer.register(route);
        if (typeof disposeRoute === 'function') disposers.push(disposeRoute);
      }
    } catch (error) {
      try {
        for (const dispose of disposers) dispose();
      } finally {
        offUnreadView();
        const menubarFlush = menubar?.dispose() ?? Promise.resolve();
        runtime?.dispose();
        queue.dispose();
        unreadLedger.dispose();
        appliedContexts.delete(ctx);
        // The route registration failed: settle the menu bar teardown before rethrowing
        // is not possible synchronously; the promise is left to settle on its own.
        void menubarFlush;
      }
      throw error;
    }
    return () => {
      disposed = true;
      if (backfillTimer !== undefined) clearTimeout(backfillTimer);
      try {
        for (const dispose of disposers) dispose();
        offUnreadView();
        // The menu bar hands back its in-flight view write (including the graceful-quit
        // view) so teardown (tests freeing the state directory, host shutdown) never races
        // the atomic rename; the helper's exit is guarded by an unref'd grace timer, so the
        // host never blocks on it and every other step is synchronous.
        const menubarFlush = menubar?.dispose() ?? Promise.resolve();
        runtime?.dispose();
        queue.dispose();
        unreadLedger.dispose();
        return menubarFlush;
      } finally {
        appliedContexts.delete(ctx);
      }
    };
  }, 'dsh-notify: routes');

  // Expose the readiness promise on the context for tests: the plugin itself never
  // reads it, and the host ignores unknown context properties.
  /** @type {Record<string, unknown>} */ (ctx)['__dshNotifyReady'] = ready;
}

export default { name, inject, apply };
