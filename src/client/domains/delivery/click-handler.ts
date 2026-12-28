/**
 * Click handler: a clicked notification brings the window forward and opens the
 * matching session in the host UI.
 *
 * The workspace service is read off the host context on every click (property access,
 * not a captured bound method), so a UI-level replacement is honoured and a failing or
 * missing service never escapes as an unhandled error.
 *
 * `/api/dsh-notify/focus` (Windows raise-window assist) is left to Phase 4: this phase
 * only calls `window.focus()` plus `uiWorkspace.openSession(sessionId)`.
 */
import type { HostCtxLike, WindowLike } from '../../shared/types.ts';

/** Injectable dependencies of the click handler. */
export interface ClickHandlerOptions {
  /** Host client context carrying `uiWorkspace`. */
  ctx: HostCtxLike;
  /** Window whose focus() is called; defaults to the ambient window. */
  window?: WindowLike | undefined;
  /** Observer for diagnostics. */
  onDiagnostic?: ((message: string) => void) | undefined;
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
 * Create the click handler.
 *
 * @param options - host context and window.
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
        if (workspace === undefined || workspace === null) return;
        workspace.openSession(sessionId);
      } catch {
        options.onDiagnostic?.('open-session-failed');
      }
    },
  };
}
