/**
 * In-process test harness for the Host routes: starts the plugin on an ephemeral
 * `127.0.0.1:0` socket with a fake cordis-like context, and returns the base URL,
 * the host context and a dispose function.
 *
 * Nothing here touches `~/.dsh`: every test that needs a DSH home passes a
 * `mkdtemp` directory.
 */
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { apply } from '../../index.js';

/**
 * Minimal ChildLike stand-in for the macOS menu-bar helper: never launches a real
 * process, never emits exit/error and ignores kill/unref.
 * @returns {import('../../lib/menubar.js').ChildLike} inert child handle.
 */
export function createNoopMenubarSpawn() {
  return {
    pid: 1,
    on() { return this; },
    once() { return this; },
    kill() { return true; },
    unref() {},
  };
}

/**
 * Default `options.menubar` isolation for `apply()` callers that bypass `startRoutes()`.
 * @returns {{spawnImpl: () => import('../../lib/menubar.js').ChildLike, quitGraceMs: number}} default menubar options.
 */
export function isolatedMenubarOptions() {
  return {
    spawnImpl: createNoopMenubarSpawn,
    quitGraceMs: 10,
  };
}

/**
 * Build a fake host context recording registrations and subscriptions.
 * @param {{agents?: {list: () => unknown}, version?: string}} [options] - seed agents.
 * @returns {{ctx: object, routes: Map<string, Function>, listeners: Map<string, Function[]>, cleanups: Function[], registered: object[]}} fake host.
 */
export function fakeHost(options = {}) {
  /** @type {Map<string, Function>} */
  const routes = new Map();
  /** @type {Map<string, Function[]>} */
  const listeners = new Map();
  /** @type {Function[]} */
  const cleanups = [];
  /** @type {object[]} */
  const registered = [];
  const ctx = {
    logger: { warn: () => {} },
    agents: { list: () => options.agents?.list?.() ?? [] },
    sessions: {},
    webServer: {
      register: (route) => {
        registered.push(route);
        routes.set(route.path, route.handler);
        return () => {
          routes.delete(route.path);
          const at = registered.indexOf(route);
          if (at !== -1) registered.splice(at, 1);
        };
      },
    },
    on: (name, listener) => {
      const list = listeners.get(name) ?? [];
      list.push(listener);
      listeners.set(name, list);
      return () => {
        const at = list.indexOf(listener);
        if (at !== -1) list.splice(at, 1);
        return true;
      };
    },
    effect: (callback) => {
      const cleanup = callback();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
      return cleanup;
    },
  };
  return { ctx, routes, listeners, cleanups, registered };
}

/**
 * Start the plugin on an ephemeral loopback port.
 * @param {{dshHome?: string, agents?: {list: () => unknown}, fake?: ReturnType<typeof fakeHost>, platform?: string, timing?: {enrichTimeoutMs?: number, mutedTitleTimeoutMs?: number, mutedTitleConcurrency?: number, goalBackfillLimit?: number, goalBackfillTimeoutMs?: number, bodyTimeoutMs?: number}, focus?: import('../../lib/focus.js').FocusService, menubar?: Record<string, unknown>}} [options] - harness options (platform overrides `process.platform` through the plugin's internal test seam; the host never passes it).
 * @returns {Promise<{base: string, port: number, host: ReturnType<typeof fakeHost>, dispose: () => Promise<void>, dshHome: string, ownedHome: boolean, ready: Promise<void>}>} harness.
 */
export async function startRoutes(options = {}) {
  let dshHome = options.dshHome;
  let ownedHome = false;
  if (dshHome === undefined) {
    dshHome = await mkdtemp(join(tmpdir(), 'dsh-notify-test-'));
    ownedHome = true;
  }
  const host = options.fake ?? fakeHost(options);
  const applyOptions = {
    ...(options.timing ?? {}),
    ...(options.focus !== undefined ? { focus: options.focus } : {}),
    menubar: {
      ...isolatedMenubarOptions(),
      ...(options.menubar ?? {}),
    },
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
  };
  apply(host.ctx, { dshHome }, applyOptions);
  /** Resolves once the plugin's startup goal-phase backfill pass finished (or was skipped). */
  const ready = /** @type {Promise<void>|undefined} */ (/** @type {Record<string, unknown>} */ (host.ctx)['__dshNotifyReady']) ?? Promise.resolve();
  /** @type {Map<string, Function>} */
  const table = host.routes;
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://x').pathname;
    const handler = table.get(pathname);
    if (handler === undefined) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: { code: 'E_NOT_FOUND', message: 'not found' } }));
      return;
    }
    Promise.resolve(handler(req, res)).catch((error) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: { code: 'E_INTERNAL', message: String(error?.message ?? error) } }));
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(undefined));
  });
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return {
    base: `http://127.0.0.1:${port}`,
    port,
    host,
    dshHome,
    ownedHome,
    ready,
    dispose: async () => {
      /** @type {unknown[]} */
      const pending = [];
      for (const cleanup of [...host.cleanups].reverse()) {
        try {
          // A disposer may return its cleanup promise (the menu bar hands back an
          // in-flight view write); collect them so the temp home is not removed mid-write.
          const result = cleanup();
          if (result !== null && typeof result === 'object' && typeof /** @type {{then?: unknown}} */ (result).then === 'function') pending.push(result);
        } catch {
          // continue disposing the rest
        }
      }
      await Promise.allSettled(pending);
      await new Promise((resolve) => server.close(() => resolve(undefined)));
      server.closeAllConnections?.();
      if (ownedHome) await rm(dshHome, { recursive: true, force: true });
    },
  };
}

/**
 * Small HTTP helper returning status, headers and parsed JSON body.
 * @param {string} base - base URL.
 * @param {string} method - HTTP method.
 * @param {string} path - path with query.
 * @param {{headers?: Record<string, string>, body?: unknown, rawBody?: string, timeoutMs?: number}} [options] - request options.
 * @returns {Promise<{status: number, headers: import('node:http').IncomingHttpHeaders, body: any, text: string, ms: number}>} response.
 */
export async function call(base, method, path, options = {}) {
  const started = Date.now();
  const headers = { ...(options.headers ?? {}) };
  let payload;
  if (options.rawBody !== undefined) {
    payload = options.rawBody;
  } else if (options.body !== undefined) {
    payload = JSON.stringify(options.body);
    if (headers['content-type'] === undefined) headers['content-type'] = 'application/json';
  }
  const response = await fetch(`${base}${path}`, {
    method,
    headers,
    body: payload,
    signal: AbortSignal.timeout(options.timeoutMs ?? 5000),
  });
  const text = await response.text();
  let body = null;
  try {
    body = text === '' ? null : JSON.parse(text);
  } catch {
    body = null;
  }
  return { status: response.status, headers: Object.fromEntries(response.headers.entries()), body, text, ms: Date.now() - started };
}

/**
 * Wait for a condition to become true (bounded polling for async enrichments).
 * @param {() => boolean|Promise<boolean>} predicate - condition; may be async.
 * @param {number} [timeoutMs] - budget.
 * @returns {Promise<boolean>} whether the condition held within the budget.
 */
export async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let held = false;
    try {
      held = await predicate();
    } catch {
      held = false;
    }
    if (held) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
