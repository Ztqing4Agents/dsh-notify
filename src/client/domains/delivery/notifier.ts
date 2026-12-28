/**
 * Native notification delivery.
 *
 * Constructs `Notification` with exactly four options: body, tag, renotify, silent.
 * No icon field is ever passed: the OS renders the host app's own icon and groups the
 * notification under DeepSeek Harness.
 *
 * The active map keyed by notice key strongly references shown instances (prevents GC
 * dropping a live notification); `onclose` / `onerror` delete the entry only when the
 * map still points at that instance, so a stale instance's late close callback cannot
 * evict its replacement. The constructor is resolved on every show, so a test spy
 * installed on `window.Notification` intercepts delivery.
 */
import type { FormattedNotice, NotificationCtor, NotificationLike } from '../../shared/types.ts';

/** Click a shown notification: reopen the matching session. */
export type NoticeClickHandler = (sessionId: string) => void;

/** Injectable dependencies of the notifier. */
export interface NotifierOptions {
  /** Resolve the Notification constructor dynamically (defaults to the ambient one). */
  getNotificationCtor?: (() => NotificationCtor | undefined) | undefined;
  /** Invoked when a shown notification is clicked. */
  onClick: NoticeClickHandler;
  /** Optional observer for diagnostics (permission state, failures). */
  onDiagnostic?: ((message: string) => void) | undefined;
}

/** Notifier handle. */
export interface Notifier {
  /** Show (or replace the shown notification with) a formatted notice. */
  show(formatted: FormattedNotice): NotificationLike | null;
  /** Close one active notification by key. */
  close(key: string): void;
  /** Close every active notification (withdraw / dispose). */
  closeAll(): void;
  /** Keys of the notifications currently held. */
  readonly activeKeys: readonly string[];
  /** Number of active notifications. */
  readonly activeCount: number;
}

/** Resolve the ambient Notification constructor, or undefined. */
function ambientNotification(): NotificationCtor | undefined {
  try {
    const candidate = (globalThis as unknown as { Notification?: NotificationCtor }).Notification;
    return candidate === undefined ? undefined : candidate;
  } catch {
    return undefined;
  }
}

/**
 * Create the notifier.
 *
 * @param options - constructor resolver and click handler.
 * @returns the notifier.
 */
export function createNotifier(options: NotifierOptions): Notifier {
  const active = new Map<string, NotificationLike>();
  const ctorOf = options.getNotificationCtor ?? ambientNotification;
  const diagnose = (message: string): void => {
    options.onDiagnostic?.(message);
  };

  const closeKey = (key: string): void => {
    const existing = active.get(key);
    if (existing === undefined) return;
    active.delete(key);
    try {
      existing.close();
    } catch {
      // Closing an already-dismissed notification is harmless.
    }
  };

  return {
    get activeKeys(): readonly string[] {
      return [...active.keys()];
    },
    get activeCount(): number {
      return active.size;
    },
    show(formatted: FormattedNotice): NotificationLike | null {
      const Ctor = ctorOf();
      if (Ctor === undefined) {
        diagnose('notification-unsupported');
        return null;
      }
      let permission = 'default';
      try {
        permission = Ctor.permission;
      } catch {
        permission = 'default';
      }
      if (permission === 'denied') {
        diagnose('notification-denied');
        return null;
      }
      let instance: NotificationLike;
      try {
        // The options object must contain exactly these four keys. No icon, ever.
        instance = new Ctor(formatted.title, {
          body: formatted.body,
          tag: formatted.tag,
          renotify: true,
          silent: formatted.silent,
        });
      } catch {
        diagnose('notification-construct-failed');
        return null;
      }
      // Replace any previous instance for the same key. Its late onclose must not evict
      // the new instance: handlers compare identity before deleting.
      const previous = active.get(formatted.key);
      if (previous !== undefined && previous !== instance) {
        try {
          previous.close();
        } catch {
          // ignore stale-instance close failures
        }
      }
      active.set(formatted.key, instance);
      try {
        instance.onclick = (): void => {
          options.onClick(formatted.sessionId);
        };
        instance.onclose = (): void => {
          if (active.get(formatted.key) === instance) active.delete(formatted.key);
        };
        instance.onerror = (): void => {
          if (active.get(formatted.key) === instance) active.delete(formatted.key);
        };
      } catch {
        diagnose('notification-handler-failed');
      }
      return instance;
    },
    close(key: string): void {
      closeKey(key);
    },
    closeAll(): void {
      for (const key of [...active.keys()]) closeKey(key);
    },
  };
}
