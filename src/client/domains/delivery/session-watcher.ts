/**
 * Session watcher: follows the currently viewed session and reports window presence.
 *
 * The host client exposes the current session through
 * `ctx.uiSession.adapter.current` (`getSnapshot().key`, `subscribe(fn)` where `fn` is a
 * zero-argument invalidation callback returning an unsubscribe function). We never poll:
 * the subscription callback re-reads the snapshot and only reacts to real changes.
 *
 * Presence (`focused`, active session) is reported to the Host only when it changes,
 * driven by the session subscription, `window` focus/blur and `visibilitychange`.
 *
 * A test-only override key (`globalThis.__DSH_NOTIFY_TEST_SESSION__`, a string) lets the
 * automated gate simulate a session switch through the very same invalidation handler.
 */
import type { DocumentLike, HostCtxLike, PresenceReport, WindowLike } from '../../shared/types.ts';

/** What is reported to the Host and to diagnostics. */
export interface PresenceState {
  focused: boolean;
  activeSessionId: string | null;
}

/** Injectable dependencies of the session watcher. */
export interface SessionWatcherOptions {
  /** Host client context carrying `uiSession`. */
  ctx: HostCtxLike;
  /** Window that emits focus/blur; defaults to the ambient one. */
  window?: WindowLike | undefined;
  /** Document providing `hasFocus()` and `visibilitychange`; defaults to the ambient one. */
  document?: DocumentLike | undefined;
  /** Window identity sent with every presence report. */
  windowId: string;
  /** Send one presence report (fire-and-forget; failures are the caller's diagnostics). */
  reportPresence(report: PresenceReport): void;
  /** Called when the current session key changes (not on the initial read). */
  onSessionChange?(key: string | null): void;
  /** Called after a presence report was issued (diagnostics). */
  onPresenceReport?(state: PresenceState): void;
  /** Diagnostics sink. */
  onDiagnostic?(message: string): void;
  /** Optional reader override (defaults to the host observable, then the test global). */
  readKey?: (() => string | null) | undefined;
}

/** Session watcher handle. */
export interface SessionWatcher {
  /** Subscribe and attach listeners (idempotent). */
  start(): void;
  /** Unsubscribe and remove listeners (idempotent). */
  dispose(): void;
  /** The invalidation callback: re-read the snapshot and react to a change. */
  refresh(): void;
  /** Current session key (null when the host does not report one). */
  readonly currentKey: string | null;
  /** Whether the uiSession subscription was established. */
  readonly subscribed: boolean;
  /** Whether the unsubscribe function returned by the host was invoked on dispose. */
  readonly unsubscribed: boolean;
  /** Last presence state known to have been reported. */
  readonly lastPresence: PresenceState | null;
}

/**
 * Read the test-only session override, or undefined when none is installed.
 *
 * @returns the override key ('' means "no session"), or undefined.
 */
function testSessionOverride(): string | null | undefined {
  try {
    const value = (globalThis as unknown as { __DSH_NOTIFY_TEST_SESSION__?: unknown }).__DSH_NOTIFY_TEST_SESSION__;
    if (typeof value !== 'string') return undefined;
    return value === '' ? null : value;
  } catch {
    return undefined;
  }
}

/**
 * Read the currently viewed session key from the host observable.
 *
 * @param ctx - host client context.
 * @returns the key, or null when unavailable.
 */
export function readHostSessionKey(ctx: HostCtxLike): string | null {
  try {
    const snapshot = ctx.uiSession?.adapter?.current?.getSnapshot();
    const key = snapshot?.key;
    return typeof key === 'string' && key !== '' ? key : null;
  } catch {
    return null;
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

/** Resolve the ambient document, or undefined. */
function ambientDocument(): DocumentLike | undefined {
  try {
    return (globalThis as unknown as { document?: DocumentLike }).document;
  } catch {
    return undefined;
  }
}

/**
 * Create the session watcher.
 *
 * @param options - host context, window/document, presence sink.
 * @returns the watcher.
 */
export function createSessionWatcher(options: SessionWatcherOptions): SessionWatcher {
  const readKey = (): string | null => {
    if (options.readKey !== undefined) {
      try {
        return options.readKey();
      } catch {
        return null;
      }
    }
    const override = testSessionOverride();
    if (override !== undefined) return override;
    return readHostSessionKey(options.ctx);
  };
  const documentOf = (): DocumentLike | undefined => options.document ?? ambientDocument();
  const windowOf = (): WindowLike | undefined => options.window ?? ambientWindow();

  let started = false;
  let disposed = false;
  let currentKey: string | null = null;
  let subscribed = false;
  let unsubscribed = false;
  let lastPresence: PresenceState | null = null;
  let unsubscribe: (() => void) | null = null;
  let attachedWindow: WindowLike | null = null;
  let attachedDocument: DocumentLike | null = null;

  const focusedNow = (): boolean => {
    const doc = documentOf();
    if (doc === undefined) return true;
    try {
      return doc.hasFocus();
    } catch {
      return true;
    }
  };

  const maybeReport = (): void => {
    if (!started || disposed) return;
    const next: PresenceState = { focused: focusedNow(), activeSessionId: currentKey };
    const prev = lastPresence;
    if (prev !== null && prev.focused === next.focused && prev.activeSessionId === next.activeSessionId) return;
    lastPresence = next;
    try {
      options.reportPresence({ windowId: options.windowId, focused: next.focused, activeSessionId: next.activeSessionId });
      options.onPresenceReport?.(next);
    } catch {
      options.onDiagnostic?.('presence-report-failed');
    }
  };

  const refresh = (): void => {
    if (disposed) return;
    const nextKey = readKey();
    const changed = nextKey !== currentKey;
    const first = !started;
    currentKey = nextKey;
    if (!first && changed) {
      try {
        options.onSessionChange?.(nextKey);
      } catch {
        options.onDiagnostic?.('session-change-handler-failed');
      }
    }
    maybeReport();
  };

  const onPresenceSignal = (): void => {
    maybeReport();
  };

  return {
    get currentKey(): string | null {
      return currentKey;
    },
    get subscribed(): boolean {
      return subscribed;
    },
    get unsubscribed(): boolean {
      return unsubscribed;
    },
    get lastPresence(): PresenceState | null {
      return lastPresence;
    },
    start(): void {
      if (started || disposed) return;
      started = true;
      try {
        const observable = options.ctx.uiSession?.adapter?.current;
        if (observable === undefined || observable === null) {
          options.onDiagnostic?.('uiSession-unavailable');
        } else if (typeof observable.subscribe === 'function') {
          const off = observable.subscribe((): void => {
            refresh();
          });
          if (typeof off === 'function') {
            unsubscribe = off;
            subscribed = true;
          } else {
            options.onDiagnostic?.('uiSession-unsubscribe-missing');
          }
        } else {
          options.onDiagnostic?.('uiSession-subscribe-missing');
        }
      } catch {
        options.onDiagnostic?.('uiSession-subscribe-failed');
      }
      const win = windowOf();
      if (win !== undefined) {
        attachedWindow = win;
        try {
          win.addEventListener('focus', onPresenceSignal);
          win.addEventListener('blur', onPresenceSignal);
        } catch {
          attachedWindow = null;
        }
      }
      const doc = documentOf();
      if (doc !== undefined) {
        attachedDocument = doc;
        try {
          doc.addEventListener('visibilitychange', onPresenceSignal);
        } catch {
          attachedDocument = null;
        }
      }
      // Initial read: records the starting key without firing a change callback,
      // then reports the starting presence once.
      currentKey = readKey();
      maybeReport();
    },
    refresh,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      if (unsubscribe !== null) {
        try {
          unsubscribe();
          unsubscribed = true;
        } catch {
          options.onDiagnostic?.('uiSession-unsubscribe-failed');
        }
        unsubscribe = null;
      }
      if (attachedWindow !== null) {
        try {
          attachedWindow.removeEventListener('focus', onPresenceSignal);
          attachedWindow.removeEventListener('blur', onPresenceSignal);
        } catch {
          // listener already gone
        }
        attachedWindow = null;
      }
      if (attachedDocument !== null) {
        try {
          attachedDocument.removeEventListener('visibilitychange', onPresenceSignal);
        } catch {
          // listener already gone
        }
        attachedDocument = null;
      }
    },
  };
}
