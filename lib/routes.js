/**
 * Assembly of every `/api/dsh-notify/*` route.
 *
 * Each path is registered once with the host as `{ kind: 'exact', path, auth, handler }`:
 * `ctx.webServer.register` throws on a duplicate exact path, so GET and POST on
 * `/settings` are dispatched inside the one handler for that path.
 *
 * `auth` is `'anonymous'` on purpose. Host facts (0.4.0-rc.1, verified on an isolated
 * `dsh web`): routes default to `auth: 'required'` and then need a live Peer (the signed
 * cookie minted from the launch-token URL), answering 401/503 otherwise. Desktop's
 * `dsh-app://app` requests are forwarded by the main process with a private desktop
 * cookie and without `Origin`, and they do carry a Peer — but `auth: 'required'` would
 * also tie this plugin's API to the token provider's browser-login lifetime and break
 * local tools that have no browser session. Authorization is therefore the loopback +
 * Origin fence in `lib/loopback.js`, which every handler runs first, backed by the
 * prepended `webserver/authorize` hook that admits only this plugin's own paths.
 *
 * Guard order per request: loopback/proxy/Host fence → (write methods) Origin check →
 * method check (405 with Allow) → handler. Errors always answer
 * `{ ok: false, error: { code, message } }`.
 */
import {
  LONG_POLL_DEFAULT_SECONDS,
  LONG_POLL_MAX_SECONDS,
  MAX_PRESENCE_WINDOWS,
  ROUTES,
  SUPPORTED_HOSTS,
  TEST_SESSION_ID,
  TEST_WITHDRAW_MAX_MS,
} from './shared/constants.js';
import { RouteError, routeError } from './shared/errors.js';
import { canRespond, readJsonBody, writeJson } from './http.js';
import { checkRequest, isNotifyPath } from './loopback.js';

export { ROUTES };

/** Allowed `kind` values for POST /test. */
const TEST_KINDS = Object.freeze(['approval', 'completed', 'failed']);

/**
 * @typedef {object} RouteDeps
 * @property {string} version - package version reported by /health.
 * @property {string} platform - `process.platform` value.
 * @property {boolean} desktop - whether the host runs under the DSH Desktop shell.
 * @property {string} bootId - boot identity of this host process.
 * @property {import('./notices.js').NoticeQueue} queue - notice queue / event stream.
 * @property {import('./settings-store.js').SettingsStore} settings - persisted settings.
 * @property {(message: string) => void} [warn] - logger sink.
 * @property {(fn: () => void, ms: number) => unknown} [setTimer] - timer used by /test withdrawAfterMs.
 * @property {(handle: unknown) => void} [clearTimer] - timer canceller.
 * @property {number} [bodyTimeoutMs] - request body read timeout (defaults to BODY_READ_TIMEOUT_MS; tests inject a short one).
 * @property {() => string[]} [faults] - extra runtime faults for /health.
 * @property {string|null} [hostVersion] - running DSH host version for /health (`null` when unknown).
 * @property {readonly string[]} [supportedHosts] - host versions this plugin is verified against (defaults to SUPPORTED_HOSTS).
 * @property {import('./focus.js').FocusService} [focus] - focus assist service; when omitted /focus answers a safe `unavailable` result.
 * @property {import('./unread.js').UnreadLedger} [unreadLedger] - unread session ledger read by /health and cleared by presence / settings.
 * @property {() => import('./menubar.js').MenubarStatus} [menubar] - menu-bar status getter reported by /health.
 * @property {() => Promise<Record<string, string>>|Record<string, string>} [resolveSessionTitles] - best-effort titles for the muted session ids (read-only /health field, never throws).
 * @property {() => Promise<Record<string, string>>|Record<string, string>} [resolveSessionWorkspaces] - best-effort workspace names for the muted session ids (read-only /health field, never throws).
 * @property {(updated: import('./settings-store.js').Settings) => void} [onSettingsUpdated] - called after a successful POST /settings (the composition root syncs the ledger and the menu bar).
 * @property {() => string} [testTitle] - display title for the synthetic test unread entry; `index.js` injects the localized copy.
 * @property {(locale: 'zh' | 'en') => void} [onLocaleChange] - called when POST /presence reports a supported locale that differs from the last valid one (the first valid value also fires; `index.js` hot-syncs the menu bar copy).
 */

/**
 * @typedef {object} RouteRuntime
 * @property {{kind: 'exact', path: string, auth: string, handler: (request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) => Promise<void>}[]} routes
 * @property {() => void} dispose - abort hanging long-polls and clear timers.
 * @property {(request: unknown, policy: unknown) => {kind: 'allow'}|undefined} authorizeHook - the prepended `webserver/authorize` listener.
 * @property {(sessionId: string) => boolean} isViewingSession - whether a focused window currently reports this session as its active session.
 */

/**
 * Build the full route table and its runtime cleanup.
 *
 * @param {RouteDeps} deps - resolved host dependencies.
 * @returns {RouteRuntime} routes plus cleanup.
 */
export function createRoutes(deps) {
  const warn = typeof deps.warn === 'function' ? deps.warn : () => {};
  const setTimer = typeof deps.setTimer === 'function'
    ? deps.setTimer
    : (/** @type {() => void} */ fn, /** @type {number} */ ms) => setTimeout(fn, ms);
  const clearTimer = typeof deps.clearTimer === 'function'
    ? deps.clearTimer
    : (/** @type {unknown} */ handle) => clearTimeout(/** @type {ReturnType<typeof setTimeout>} */ (handle));
  /** @type {Set<AbortController>} */
  const pendingPolls = new Set();
  /** @type {Set<unknown>} */
  const timers = new Set();
  /** @type {Map<string, {windowId: string, focused: boolean, activeSessionId: string|null, updatedAt: number}>} */
  const presence = new Map();
  /** Last supported locale reported by POST /presence, or null before the first valid one. */
  /** @type {'zh'|'en'|null} */
  let lastPresenceLocale = null;
  let disposed = false;

  /**
   * Safe `/focus` answer when no focus service was injected (or it threw).
   * @returns {import('./focus.js').FocusResult} an idempotent no-op result.
   */
  const unavailableFocus = () => ({
    ok: true,
    platform: deps.platform,
    desktop: deps.desktop,
    raised: false,
    method: 'none',
    reason: 'unavailable',
  });

  /** @type {Map<string, {name: string, method: 'GET'|'POST', mutating: boolean, run: (request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse, url: URL) => Promise<void>|void}[]>} */
  const table = new Map();

  /**
   * Register one method handler on a path in the internal table.
   * The host web server allows exactly one exact route per path (`register` throws on a
   * duplicate path), so methods sharing a path are answered by one registered handler.
   *
   * @param {{name: string, path: string, method: 'GET'|'POST', mutating: boolean, run: (request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse, url: URL) => Promise<void>|void}} spec - the method handler.
   * @returns {void}
   */
  function route(spec) {
    const list = table.get(spec.path) ?? [];
    list.push(spec);
    table.set(spec.path, list);
  }

  /**
   * Build the single registered handler for one path: shared guard (loopback/proxy/Host fence,
   * then write-route Origin check), method dispatch with 405 + Allow, unified failure policy, log line.
   * @param {string} path - exact route path.
   * @returns {(request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) => Promise<void>} the handler.
   */
  function buildHandler(path) {
    const specs = table.get(path) ?? [];
    return async (request, response) => {
      // Origin is only meaningful for writes: a GET from a foreign page is harmless here.
      const isWriteMethod = request.method === 'POST' || request.method === 'PUT' || request.method === 'PATCH' || request.method === 'DELETE';
      const decision = checkRequest(request, { mutating: isWriteMethod });
      if (!decision.ok) {
        writeJson(response, 403, { ok: false, error: { code: decision.code, message: decision.message } });
        return;
      }
      const spec = specs.find((item) => item.method === request.method);
      if (spec === undefined) {
        const allowed = specs.map((item) => item.method).join(', ');
        response.setHeader('allow', allowed);
        writeJson(response, 405, { ok: false, error: { code: 'E_METHOD_NOT_ALLOWED', message: `method not allowed: ${String(request.method)}` } });
        return;
      }
      try {
        const url = new URL(request.url ?? '/', 'http://localhost');
        await spec.run(request, response, url);
      } catch (error) {
        if (!canRespond(response)) return;
        if (error instanceof RouteError) {
          if (error.code === 'E_INTERNAL') warn(`[dsh-notify] ${spec.name} failed: ${error.message}`);
          writeJson(response, error.status, { ok: false, error: { code: error.code, message: error.message } });
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        warn(`[dsh-notify] ${spec.name} unexpected failure: ${message}`);
        writeJson(response, 500, { ok: false, error: { code: 'E_INTERNAL', message } });
      }
    };
  }

  /**
   * Read a JSON object body; anything but a plain object is a 400.
   * @param {import('node:http').IncomingMessage} request - node request.
   * @returns {Promise<Record<string, unknown>>} the body object.
   */
  async function readObject(request) {
    const parsed = await readJsonBody(request, deps.bodyTimeoutMs === undefined ? {} : { timeoutMs: deps.bodyTimeoutMs });
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw routeError('E_BAD_REQUEST', 'body must be a JSON object');
    }
    return /** @type {Record<string, unknown>} */ (parsed);
  }

  /* ---------------------------------------------------------------- GET /health */
  route({
    name: 'health',
    path: ROUTES.health,
    method: 'GET',
    mutating: false,
    run: async (_request, response) => {
      /** @type {string[]} */
      const faults = [...deps.settings.faults(), ...(deps.faults === undefined ? [] : deps.faults())];
      const supportedHosts = deps.supportedHosts ?? SUPPORTED_HOSTS;
      const menubar = typeof deps.menubar === 'function'
        ? deps.menubar()
        : { supported: deps.platform === 'darwin', enabled: false, active: false, unreadCount: deps.unreadLedger === undefined ? 0 : deps.unreadLedger.count() };
      let mutedSessionTitles = {};
      if (typeof deps.resolveSessionTitles === 'function') {
        try {
          const resolved = await deps.resolveSessionTitles();
          if (typeof resolved === 'object' && resolved !== null && !Array.isArray(resolved)) mutedSessionTitles = resolved;
        } catch {
          // Best-effort enrichment: a failing title lookup never breaks /health.
        }
      }
      let mutedSessionWorkspaces = {};
      if (typeof deps.resolveSessionWorkspaces === 'function') {
        try {
          const resolved = await deps.resolveSessionWorkspaces();
          if (typeof resolved === 'object' && resolved !== null && !Array.isArray(resolved)) mutedSessionWorkspaces = resolved;
        } catch {
          // Best-effort enrichment: a failing workspace lookup never breaks /health.
        }
      }
      writeJson(response, 200, {
        ok: true,
        version: deps.version,
        platform: deps.platform,
        desktop: deps.desktop,
        bootId: deps.bootId,
        seq: deps.queue.currentSeq,
        pendingCount: deps.queue.pendingCount,
        faults,
        hostVersion: deps.hostVersion ?? null,
        supportedHosts: [...supportedHosts],
        menubar,
        ...(Object.keys(mutedSessionTitles).length > 0 ? { mutedSessionTitles } : {}),
        ...(Object.keys(mutedSessionWorkspaces).length > 0 ? { mutedSessionWorkspaces } : {}),
      });
    },
  });

  /* ---------------------------------------------------------- GET/POST /settings */
  route({
    name: 'settings.get',
    path: ROUTES.settings,
    method: 'GET',
    mutating: false,
    run: (_request, response) => {
      writeJson(response, 200, deps.settings.get());
    },
  });
  route({
    name: 'settings.post',
    path: ROUTES.settings,
    method: 'POST',
    mutating: true,
    run: async (request, response) => {
      const body = await readObject(request);
      const updated = await deps.settings.update(body);
      if (typeof deps.onSettingsUpdated === 'function') {
        try {
          deps.onSettingsUpdated(updated);
        } catch (error) {
          warn(`[dsh-notify] settings hook failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      deps.queue.broadcastSettings(updated);
      writeJson(response, 200, updated);
    },
  });

  /* ---------------------------------------------------------------- GET /events */
  route({
    name: 'events',
    path: ROUTES.events,
    method: 'GET',
    mutating: false,
    run: async (request, response, url) => {
      const rawAfter = url.searchParams.get('after');
      const rawTimeout = url.searchParams.get('timeout');
      const rawBoot = url.searchParams.get('boot');
      let after = 0;
      if (rawAfter !== null && rawAfter !== '') {
        if (!/^\d{1,15}$/.test(rawAfter)) throw routeError('E_BAD_QUERY', 'after must be a non-negative integer');
        after = Number(rawAfter);
      }
      let timeoutSeconds = LONG_POLL_DEFAULT_SECONDS;
      if (rawTimeout !== null && rawTimeout !== '') {
        if (!/^\d{1,6}$/.test(rawTimeout)) throw routeError('E_BAD_QUERY', 'timeout must be a non-negative integer number of seconds');
        timeoutSeconds = Math.min(Number(rawTimeout), LONG_POLL_MAX_SECONDS);
      }
      // A supplied bootId that differs from the current one is a cold start: hand back
      // the current baseline cursor and never replay the previous boot's ring contents.
      // An absent `boot` is treated as a same-boot client that only knows `after`.
      if (rawBoot !== null && rawBoot !== '' && rawBoot !== deps.queue.bootId) {
        writeJson(response, 200, { bootId: deps.queue.bootId, seq: deps.queue.currentSeq, pendingCount: deps.queue.pendingCount, events: [] });
        return;
      }
      if (disposed) {
        writeJson(response, 200, { bootId: deps.queue.bootId, seq: deps.queue.currentSeq, pendingCount: deps.queue.pendingCount, events: [] });
        return;
      }
      const controller = new AbortController();
      pendingPolls.add(controller);
      const onClose = () => {
        if (!response.writableEnded) controller.abort();
      };
      response.once('close', onClose);
      try {
        const payload = await deps.queue.waitForEvents({ after, timeoutMs: timeoutSeconds * 1000, signal: controller.signal });
        if (payload === null || controller.signal.aborted || !canRespond(response)) return;
        writeJson(response, 200, payload);
      } finally {
        response.off('close', onClose);
        pendingPolls.delete(controller);
      }
    },
  });

  /* ----------------------------------------------------------------- POST /test */
  route({
    name: 'test',
    path: ROUTES.test,
    method: 'POST',
    mutating: true,
    run: async (request, response) => {
      const body = await readObject(request);
      const kind = body.kind;
      if (typeof kind !== 'string' || !TEST_KINDS.includes(kind)) {
        throw routeError('E_BAD_REQUEST', `kind must be one of ${TEST_KINDS.join(', ')}`);
      }
      let withdrawAfterMs = null;
      if (body.withdrawAfterMs !== undefined && body.withdrawAfterMs !== null) {
        const value = body.withdrawAfterMs;
        if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > TEST_WITHDRAW_MAX_MS) {
          throw routeError('E_BAD_REQUEST', `withdrawAfterMs must be an integer in 0..${String(TEST_WITHDRAW_MAX_MS)}`);
        }
        withdrawAfterMs = value;
      }
      // The localized test title is resolved BEFORE publishing: the desktop notice itself
      // carries it as the session title (so the banner and the diagnostics "last delivery"
      // row read "<kind> · 测试通知"), and the unread ledger entry reuses the same copy.
      const rawTitle = typeof deps.testTitle === 'function' ? deps.testTitle() : '';
      const title = typeof rawTitle === 'string' ? rawTitle : '';
      const event = deps.queue.show({
        sessionId: TEST_SESSION_ID,
        kind: /** @type {'approval'|'completed'|'failed'} */ (kind),
        detail: '',
        ...(title !== '' ? { sessionTitle: title } : {}),
        source: 'test',
        meta: { test: 'true' },
        test: true,
      });
      if (event === null) throw routeError('E_INTERNAL', 'test notice was not published');
      // A synthetic test notice is a real menu-bar entry too: when the menu-bar switch is on,
      // record it as an unread session with a localized display title (never a bare id or
      // "untitled"), so the menu bar count and list reflect the test right away.
      if (deps.unreadLedger !== undefined && deps.settings.get().menubarEnabled !== false) {
        try {
          deps.unreadLedger.markUnread({
            sessionId: TEST_SESSION_ID,
            kind: /** @type {'approval'|'completed'|'failed'} */ (kind),
            title,
          });
        } catch (error) {
          warn(`[dsh-notify] test: unread ledger mark failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (withdrawAfterMs !== null) {
        const handle = setTimer(() => {
          timers.delete(handle);
          deps.queue.withdraw(TEST_SESSION_ID, 'test-timeout');
          // The banner timeout also settles the test entry in the menu-bar ledger.
          try { deps.unreadLedger?.clearOnFocus?.(TEST_SESSION_ID); } catch { /* best-effort */ }
        }, withdrawAfterMs);
        timers.add(handle);
      }
      writeJson(response, 200, { ok: true, seq: event.seq, key: event.key, notice: event.notice, tag: event.tag, withdrawAfterMs });
    },
  });

  /* -------------------------------------------------------------- POST /presence */
  route({
    name: 'presence',
    path: ROUTES.presence,
    method: 'POST',
    mutating: true,
    run: async (request, response) => {
      const body = await readObject(request);
      const windowId = body.windowId === undefined ? 'default' : body.windowId;
      if (typeof windowId !== 'string' || windowId === '' || windowId.length > 128) {
        throw routeError('E_BAD_REQUEST', 'windowId must be a non-empty string of at most 128 characters');
      }
      const focused = body.focused === undefined ? false : body.focused;
      if (typeof focused !== 'boolean') throw routeError('E_BAD_REQUEST', 'focused must be a boolean');
      const activeSessionId = body.activeSessionId === undefined ? null : body.activeSessionId;
      if (activeSessionId !== null && typeof activeSessionId !== 'string') {
        throw routeError('E_BAD_REQUEST', 'activeSessionId must be a string or null');
      }
      if (activeSessionId !== null && activeSessionId.length > 256) {
        throw routeError('E_BAD_REQUEST', 'activeSessionId is too long');
      }
      // Optional locale hint: only 'zh' / 'en' are meaningful; anything else (or a missing
      // field) is ignored silently so older clients keep working. A valid value different
      // from the last valid one — including the first one — triggers the locale hook.
      const reportedLocale = body.locale;
      if ((reportedLocale === 'zh' || reportedLocale === 'en') && reportedLocale !== lastPresenceLocale) {
        lastPresenceLocale = reportedLocale;
        if (typeof deps.onLocaleChange === 'function') {
          try {
            deps.onLocaleChange(reportedLocale);
          } catch (error) {
            warn(`[dsh-notify] presence locale hook failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
      if (!presence.has(windowId) && presence.size >= MAX_PRESENCE_WINDOWS) {
        const oldest = presence.keys().next().value;
        if (oldest !== undefined) presence.delete(oldest);
      }
      presence.set(windowId, { windowId, focused, activeSessionId, updatedAt: Date.now() });
      // Returning to the session that has an active notice withdraws it, unless the
      // user asked to keep notifications after returning.
      let withdrawn = false;
      if (focused && activeSessionId !== null && deps.settings.get().keepOnReturn === false) {
        withdrawn = deps.queue.withdraw(activeSessionId, 'return') !== null;
      }
      // A focused window reporting its active session clears that session from the unread
      // ledger. With keepOnReturn === false the withdraw above also settled the blocking
      // part, so the whole entry is cleared; with keepOnReturn === true a blocking entry
      // keeps its pending part (the banner is still waiting) — the focused report clears
      // the finished outcome only, i.e. `clearOnFocus` when nothing is blocking.
      if (focused && activeSessionId !== null && deps.unreadLedger !== undefined) {
        const bannerSettled = withdrawn || deps.settings.get().keepOnReturn !== true;
        const entry = deps.unreadLedger.get(activeSessionId);
        if (bannerSettled) {
          // The banner was withdrawn (or keepOnReturn is off): the whole session entry clears.
          deps.unreadLedger.clearOnFocus(activeSessionId);
        } else if (entry !== undefined && entry.hasPending) {
          // keepOnReturn keeps the blocking banner unread; a finished outcome attached to
          // the same session is still marked read by looking at it.
          deps.unreadLedger.clearFinished(activeSessionId);
        } else if (entry !== undefined) {
          // A finished outcome was seen: the entry clears.
          deps.unreadLedger.clearOnFocus(activeSessionId);
        }
      }
      writeJson(response, 200, { ok: true, windowId, focused, activeSessionId, withdrawn });
    },
  });

  /* ----------------------------------------------------------------- POST /focus */
  route({
    name: 'focus',
    path: ROUTES.focus,
    method: 'POST',
    mutating: true,
    run: async (request, response) => {
      // Drain any body so a keep-alive connection stays usable before answering.
      await readJsonBody(request).catch(() => null);
      let result;
      if (deps.focus !== undefined && typeof deps.focus.raise === 'function') {
        try {
          result = deps.focus.raise();
        } catch (error) {
          warn(`[dsh-notify] focus assist failed: ${error instanceof Error ? error.message : String(error)}`);
          result = unavailableFocus();
        }
      } else {
        result = unavailableFocus();
      }
      writeJson(response, 200, result);
    },
  });

  // One host registration per exact path; GET and POST on /settings share one handler.
  const routes = [...table.keys()].map((path) => ({
    kind: /** @type {const} */ ('exact'),
    path,
    auth: 'anonymous',
    handler: buildHandler(path),
  }));

  /**
   * Prepended `webserver/authorize` listener (see `lib/loopback.js` for why):
   * admit this plugin's own `anonymous` routes so the host's same-authority Origin
   * fence does not reject the `dsh-app://app` shell origin before our guard runs.
   * The route handler still enforces the complete loopback/proxy/Origin fence.
   *
   * @param {unknown} request - WebAuthRequest `{ headers, method, url: URL, transport: 'http'|'upgrade', ... }`.
   * @param {unknown} policy - resolved route policy (`'anonymous'|'required'|'deny'`).
   * @returns {{kind: 'allow'}|undefined} admission decision for our paths.
   */
  function authorizeHook(request, policy) {
    if (typeof request !== 'object' || request === null) return undefined;
    if (policy !== 'anonymous') return undefined;
    const facts = /** @type {{url?: URL|string, transport?: string}} */ (request);
    if (facts.transport !== undefined && facts.transport !== 'http') return undefined;
    let pathname = '';
    if (facts.url instanceof URL) pathname = facts.url.pathname;
    else if (typeof facts.url === 'string') {
      try {
        pathname = new URL(facts.url, 'http://x').pathname;
      } catch {
        return undefined;
      }
    }
    if (!isNotifyPath(pathname)) return undefined;
    return { kind: 'allow' };
  }

  return {
    routes,
    authorizeHook,
    isViewingSession: (sessionId) => {
      if (typeof sessionId !== 'string' || sessionId === '') return false;
      for (const window of presence.values()) {
        if (window.focused && window.activeSessionId === sessionId) return true;
      }
      return false;
    },
    dispose: () => {
      disposed = true;
      for (const controller of [...pendingPolls]) controller.abort();
      pendingPolls.clear();
      for (const handle of [...timers]) clearTimer(handle);
      timers.clear();
      presence.clear();
    },
  };
}
