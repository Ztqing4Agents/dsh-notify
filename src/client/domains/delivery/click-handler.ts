/**
 * Click handler: a clicked notification brings the window forward and opens the
 * matching session in the host UI.
 *
 * The workspace service is read off the host context on every click (property access,
 * not a captured bound method), so a UI-level replacement is honoured and a failing or
 * missing service never escapes as an unhandled error.
 *
 * Focus assist: on Windows, `window.focus()` cannot bring back a minimized or hidden
 * Electron window, so the handler also asks the Host to raise it through
 * `POST /api/dsh-notify/focus` (the Host reuses Electron's single-instance lock).
 * The request is fire-and-forget and every failure (sync throw, rejected promise,
 * HTTP 4xx/5xx, network error) is swallowed into a diagnostic note: zero console
 * errors, zero unhandled rejections on any platform. By default it is issued only when
 * the page reports Windows (`navigator.platform` / `navigator.userAgent`); the
 * `shouldRequestFocus` hook exists for tests and previews.
 */
import type { HostCtxLike, WindowLike } from '../../shared/types.ts';
import { TEST_SESSION_ID } from '../../shared/constants.ts';

/** Injectable dependencies of the click handler. */
export interface ClickHandlerOptions {
  /** Host client context carrying `uiWorkspace`. */
  ctx: HostCtxLike;
  /** Window whose focus() is called; defaults to the ambient window. */
  window?: WindowLike | undefined;
  /** Observer for diagnostics. */
  onDiagnostic?: ((message: string) => void) | undefined;
  /**
   * Ask the Host to raise the main window (runtime passes `() => api.focus()`).
   * Called after `window.focus()` and `uiWorkspace.openSession(sessionId)`.
   */
  requestFocus?: (() => Promise<void> | void) | undefined;
  /** Whether `requestFocus` should be called now; defaults to Windows detection. */
  shouldRequestFocus?: (() => boolean) | undefined;
}

/** Click handler handle. */
export interface ClickHandler {
  /** Handle a click on the notification for one session. Never throws. */
  onClick(sessionId: string): void;
}

/** Resolve the ambient window, or undefined. */
function ambientWindow(): WindowLike | undefined {
  try {
    const win = (globalThis as unknown as { window?: WindowLike }).window;
    return win === undefined ? undefined : win;
  } catch {
    return undefined;
  }
}

/**
 * Whether the current page looks like Windows (navigator.platform / userAgent).
 *
 * @returns true when either string mentions Windows; false otherwise (and on error).
 */
function ambientIsWindows(): boolean {
  try {
    const nav = (globalThis as unknown as { navigator?: { platform?: unknown; userAgent?: unknown } }).navigator;
    const platform = typeof nav?.platform === 'string' ? nav.platform : '';
    const agent = typeof nav?.userAgent === 'string' ? nav.userAgent : '';
    return /win/i.test(platform) || /windows/i.test(agent);
  } catch {
    return false;
  }
}

/**
 * Create the click handler.
 *
 * @param options - host context, window and the optional focus-assist hooks.
 * @returns the click handler.
 */
export function createClickHandler(options: ClickHandlerOptions): ClickHandler {
  return {
    onClick(sessionId: string): void {
      const win = options.window ?? ambientWindow();
      try {
        win?.focus?.();
      } catch {
        options.onDiagnostic?.('window-focus-failed');
      }
      try {
        const workspace = options.ctx.uiWorkspace;
        // A synthetic test notice (`POST /test`) is not a real session: opening it would
        // navigate to an unknown id, so the click only focuses the window.
        if (sessionId !== TEST_SESSION_ID && workspace !== undefined && workspace !== null) workspace.openSession(sessionId);
      } catch {
        options.onDiagnostic?.('open-session-failed');
      }
      try {
        const wanted = options.shouldRequestFocus !== undefined ? options.shouldRequestFocus() : ambientIsWindows();
        if (!wanted || options.requestFocus === undefined) return;
        void Promise.resolve(options.requestFocus()).catch(() => {
          options.onDiagnostic?.('focus-request-failed');
        });
      } catch {
        options.onDiagnostic?.('focus-request-failed');
      }
    },
  };
}
