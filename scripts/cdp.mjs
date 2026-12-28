/**
 * Minimal Chrome DevTools Protocol client (zero dependencies).
 *
 * Launches one headless Chrome with a throwaway profile, reads the DevTools port from
 * `DevToolsActivePort`, and binds one WebSocket per page target (each `newPage()` opens
 * a fresh tab via `PUT /json/new?about:blank`). Enough for the Phase 2 gate: navigate
 * pages, install init scripts (a Notification spy before any page script runs),
 * evaluate expressions, wait for predicates, read console errors / exceptions, bring a
 * page to the front, grant notification permission, and shut everything down.
 *
 * Requires a Node with a global `WebSocket` (Node 22+).
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Default Chrome binary on macOS; override with `CHROME_BIN`. */
export const CHROME = process.env.CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

/**
 * Kill a child together with everything it spawned (the child is started detached).
 *
 * @param {import('node:child_process').ChildProcess} child - the detached child.
 * @param {NodeJS.Signals} [signal] - signal to send.
 * @returns {void}
 */
export function killTree(child, signal = 'SIGKILL') {
  if (child === null || child === undefined || typeof child.pid !== 'number') return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Already reaped.
    }
  }
}

/**
 * Open one WebSocket to a target and wrap the protocol with promise helpers.
 *
 * @param {string} wsUrl - target webSocketDebuggerUrl.
 * @returns {Promise<{send: Function, on: Function, close: Function}>} connection handle.
 */
async function connect(wsUrl) {
  const socket = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', () => reject(new Error('CDP websocket error')), { once: true });
  });
  let nextId = 1;
  const pending = new Map();
  const listeners = new Map();
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.id !== undefined && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(JSON.stringify(message.error)));
      else resolve(message.result);
      return;
    }
    if (message.method !== undefined) {
      for (const handler of listeners.get(message.method) ?? []) handler(message.params);
    }
  });
  /**
   * Send one protocol command.
   * @param {string} method - CDP method.
   * @param {object} [params] - parameters.
   * @returns {Promise<object>} result.
   */
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId;
    nextId += 1;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
  /**
   * Subscribe to one protocol event.
   * @param {string} method - event name.
   * @param {(params: object) => void} handler - callback.
   * @returns {void}
   */
  const on = (method, handler) => {
    if (!listeners.has(method)) listeners.set(method, new Set());
    listeners.get(method).add(handler);
  };
  return { send, on, close: () => { try { socket.close(); } catch { /* already closed */ } } };
}

/**
 * Build one page controller over a target connection.
 *
 * @param {{send: Function, on: Function, close: Function}} conn - connection.
 * @param {string} targetId - target id.
 * @returns {object} page controller.
 */
function pageOf(conn, targetId) {
  const { send, on } = conn;
  const consoleErrors = [];
  const exceptions = [];
  const initScripts = [];
  on('Runtime.consoleAPICalled', (params) => {
    if (params.type !== 'error') return;
    const text = (params.args ?? []).map((arg) => arg.value ?? arg.description ?? arg.type).join(' ');
    consoleErrors.push(text);
  });
  on('Runtime.exceptionThrown', (params) => {
    const details = params.exceptionDetails ?? {};
    exceptions.push(details.exception?.description ?? details.text ?? 'exception');
  });
  const page = {
    targetId,
    consoleErrors,
    exceptions,
    send,
    on,
    /**
     * Install a script that runs before any page script on every new document.
     * @param {string} source - script body.
     * @returns {Promise<string>} script identifier.
     */
    async addInitScript(source) {
      const { identifier } = await send('Page.addScriptToEvaluateOnNewDocument', { source });
      initScripts.push(identifier);
      return identifier;
    },
    /**
     * Navigate and wait until the document is complete.
     * @param {string} url - target URL.
     * @returns {Promise<void>} resolves after load.
     */
    async goto(url) {
      await send('Page.navigate', { url });
      for (let attempt = 0; attempt < 400; attempt += 1) {
        const { result } = await send('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true });
        if (result.value === 'complete') return;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error('page did not reach readyState complete');
    },
    /**
     * Evaluate an expression in the page (awaits promises).
     * @param {string} expression - JS source.
     * @returns {Promise<unknown>} the value.
     */
    async evaluate(expression) {
      const { result, exceptionDetails } = await send('Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise: true,
        userGesture: true,
      });
      if (exceptionDetails) {
        const detail = exceptionDetails.exception?.description ?? exceptionDetails.text ?? 'evaluate failed';
        throw new Error(detail);
      }
      return result.value;
    },
    /**
     * Poll one boolean expression until it turns true.
     * @param {string} expression - expression yielding a truthy value.
     * @param {{timeoutMs?: number, intervalMs?: number}} [options] - budget and poll step.
     * @returns {Promise<boolean>} true when truthy, false on timeout.
     */
    async waitFor(expression, options = {}) {
      const deadline = Date.now() + (options.timeoutMs ?? 20000);
      const interval = options.intervalMs ?? 100;
      for (;;) {
        let value = false;
        try {
          value = await page.evaluate(`Boolean(${expression})`);
        } catch {
          value = false;
        }
        if (value === true) return true;
        if (Date.now() >= deadline) return false;
        await new Promise((resolve) => setTimeout(resolve, interval));
      }
    },
    /** Bring this tab to the front (activates it and gives it focus). */
    async bringToFront() {
      await send('Page.bringToFront');
    },
    /** Close this tab. */
    async close() {
      try {
        await fetch(`http://127.0.0.1:${page.port}/json/close/${targetId}`);
      } catch {
        // already closed
      }
      conn.close();
    },
  };
  return page;
}

/**
 * Launch headless Chrome and return a browser handle able to open pages.
 *
 * @param {{chrome?: string, args?: string[], width?: number, height?: number}} [options] - binary and flags.
 * @returns {Promise<{newPage: () => Promise<object>, grantNotifications: (origin: string) => Promise<void>, close: () => Promise<void>, port: number, profile: string, child: import('node:child_process').ChildProcess}>} browser handle.
 */
export async function launchBrowser(options = {}) {
  const binary = options.chrome ?? CHROME;
  if (!existsSync(binary)) throw new Error(`Chrome not found: ${binary} (set CHROME_BIN)`);
  const profile = mkdtempSync(join(tmpdir(), 'dsh-notify-chrome-'));
  const child = spawn(binary, [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--hide-scrollbars',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    `--window-size=${options.width ?? 1280},${options.height ?? 800}`,
    ...(options.args ?? []),
    'about:blank',
  ], { stdio: 'ignore', detached: true });

  const portFile = join(profile, 'DevToolsActivePort');
  for (let attempt = 0; attempt < 400 && !existsSync(portFile); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (!existsSync(portFile)) {
    killTree(child);
    throw new Error('Chrome did not open a DevTools port');
  }
  const [portText] = readFileSync(portFile, 'utf8').split('\n');
  const port = Number(portText);
  const browser = {
    port,
    profile,
    child,
    /**
     * Open one fresh tab and return its controller.
     * @returns {Promise<object>} page controller.
     */
    async newPage() {
      const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
      const conn = await connect(target.webSocketDebuggerUrl);
      const page = pageOf(conn, target.id);
      page.port = port;
      await page.send('Page.enable');
      await page.send('Runtime.enable');
      return page;
    },
    /**
     * Grant the notifications permission to one origin.
     * @param {string} origin - e.g. http://127.0.0.1:12345
     * @returns {Promise<void>} resolves when granted.
     */
    async grantNotifications(origin) {
      const probe = await browser.newPage();
      try {
        await probe.send('Browser.grantPermissions', { origin, permissions: ['notifications'] });
      } finally {
        await probe.close();
      }
    },
    /** Close the browser and delete its throwaway profile. */
    async close() {
      try {
        const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
        const ws = new WebSocket(version.webSocketDebuggerUrl);
        await new Promise((resolve) => ws.addEventListener('open', resolve, { once: true }));
        ws.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
        await new Promise((resolve) => setTimeout(resolve, 200));
        try { ws.close(); } catch { /* best effort */ }
      } catch {
        // The kill below is the backstop.
      }
      killTree(child);
      await new Promise((resolve) => setTimeout(resolve, 150));
      try {
        rmSync(profile, { recursive: true, force: true });
      } catch {
        // A leftover temp profile is harmless.
      }
    },
  };
  return browser;
}

/**
 * Backwards-compatible single-page launch: one tab, plain page controller.
 *
 * @param {{chrome?: string, args?: string[], width?: number, height?: number}} [options] - binary and flags.
 * @returns {Promise<object>} page controller with `close()` also closing the browser.
 */
export async function launch(options = {}) {
  const browser = await launchBrowser(options);
  const page = await browser.newPage();
  page.closeBrowser = () => browser.close();
  return page;
}
