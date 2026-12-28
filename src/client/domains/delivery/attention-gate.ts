/**
 * Attention gate: decides whether a notice should be delivered right now.
 *
 * Activity tracking uses pointerdown / keydown / wheel listeners only; `lastActiveAt`
 * is refreshed at most once per second (write throttle) and the away check is computed
 * on demand at event time. There is no interval and no background timer, so timer
 * throttling in a background Electron window cannot skew the decision.
 *
 * Away rule (blueprint 3.5): not focused, or the idle threshold is enabled and the
 * time since the last recorded activity is at least that threshold.
 *
 * The idle threshold is `settings.idleAwayMinutes` minutes, rounded to milliseconds.
 * A test-only override (a positive finite `idleMsOverride`) exists so the automated
 * gate can pin the foreground idle threshold to one second; production never sets it.
 */
import type { DocumentLike, EventTargetLike, NoticeKind, Settings } from '../../shared/types.ts';

/** Activity event names tracked by the gate. */
export const ACTIVITY_EVENTS = ['pointerdown', 'keydown', 'wheel'] as const;

/** Write throttle for `lastActiveAt`, in milliseconds. */
export const ACTIVITY_THROTTLE_MS = 1000;

/** Milliseconds in one minute. */
export const MS_PER_MINUTE = 60_000;

/** Injectable dependencies of the attention gate. */
export interface AttentionGateOptions {
  /** Target that receives activity events (window). */
  target?: EventTargetLike | undefined;
  /** Document used for `hasFocus()`. */
  document?: DocumentLike | undefined;
  /** Clock, injectable for deterministic tests. */
  now?: (() => number) | undefined;
  /** Write throttle in milliseconds. */
  throttleMs?: number | undefined;
  /**
   * Resolve a test-only idle threshold override in ms; null/undefined means derive
   * from `settings.idleAwayMinutes`. Read on every decision, never cached.
   */
  idleMsOverride?: (() => number | null | undefined) | undefined;
}

/** The attention gate. */
export interface AttentionGate {
  /** Attach DOM listeners (idempotent). */
  start(): void;
  /** Remove all listeners (idempotent). */
  dispose(): void;
  /** Whether the gate is currently listening. */
  readonly listening: boolean;
  /** Timestamp of the last recorded activity (ms). */
  readonly lastActiveAt: number;
  /** Record one activity event now (subject to the write throttle). */
  noteActivity(): void;
  /** Whether the window counts as away for the given idle threshold. */
  isAway(idleMs: number): boolean;
  /** Effective idle threshold in ms: test override, else settings minutes. */
  resolveIdleMs(settings: Settings): number;
  /** Decide whether a notice of one kind may be delivered under current settings. */
  shouldNotify(settings: Settings, notice: NoticeKind, facts?: { sessionId?: string | undefined; key?: string | undefined; subagent?: boolean | undefined }): boolean;
}

/**
 * Decide `completed` delivery by policy.
 *
 * @param settings - current settings.
 * @param away - whether the window counts as away right now.
 * @param isCurrentSession - whether the completed session is the one being viewed.
 * @returns true when the completed notice should be shown.
 */
export function completedAllowed(settings: Settings, away: boolean, isCurrentSession: boolean): boolean {
  switch (settings.completedPolicy) {
    case 'never':
      return false;
    case 'always':
      return true;
    case 'other-session':
      return !isCurrentSession;
    case 'background':
    default:
      return away;
  }
}

/**
 * Create the attention gate.
 *
 * @param options - injectable target / document / clock / threshold override.
 * @returns the gate.
 */
export function createAttentionGate(options: AttentionGateOptions = {}): AttentionGate {
  const now = options.now ?? ((): number => Date.now());
  const throttleMs = options.throttleMs ?? ACTIVITY_THROTTLE_MS;
  let lastActiveAt = now();
  let listening = false;
  let attachedTarget: EventTargetLike | null = null;
  let doc: DocumentLike | null = null;

  const noteActivity = (): void => {
    const current = now();
    // Write throttle: refresh at most once per throttle window. A burst of events within
    // the window is already covered by the most recent write.
    if (current - lastActiveAt >= throttleMs) lastActiveAt = current;
  };

  const onActivity = (): void => {
    noteActivity();
  };

  const resolveDoc = (): DocumentLike | null => {
    if (options.document !== undefined) return options.document;
    try {
      const ambient = (globalThis as unknown as { document?: DocumentLike }).document;
      return ambient === undefined ? null : ambient;
    } catch {
      return null;
    }
  };

  const resolveTarget = (): EventTargetLike | null => {
    if (options.target !== undefined) return options.target;
    try {
      const ambient = (globalThis as unknown as { window?: EventTargetLike }).window;
      return ambient === undefined ? null : ambient;
    } catch {
      return null;
    }
  };

  const hasFocus = (): boolean => {
    if (doc === null) return true;
    try {
      return doc.hasFocus();
    } catch {
      return true;
    }
  };

  const isAway = (idleMs: number): boolean => {
    if (!hasFocus()) return true;
    if (idleMs > 0 && now() - lastActiveAt >= idleMs) return true;
    return false;
  };

  const resolveIdleMs = (settings: Settings): number => {
    const override = options.idleMsOverride?.();
    if (typeof override === 'number' && Number.isFinite(override) && override > 0) return override;
    const minutes = settings.idleAwayMinutes;
    if (!Number.isFinite(minutes) || minutes <= 0) return 0;
    return Math.round(minutes * MS_PER_MINUTE);
  };

  const shouldNotify = (settings: Settings, notice: NoticeKind, facts: { sessionId?: string | undefined; key?: string | undefined; subagent?: boolean | undefined } = {}): boolean => {
    if (!settings.enabled) return false;
    if (!settings.events[notice]) return false;
    if (facts.sessionId !== undefined && settings.mutedSessionIds.includes(facts.sessionId)) return false;
    if (facts.key !== undefined && settings.mutedSessionIds.includes(facts.key)) return false;
    if (facts.subagent === true && settings.muteSubagents) return false;
    if (notice !== 'completed') return true;
    return completedAllowed(settings, isAway(resolveIdleMs(settings)), false);
  };

  return {
    get listening(): boolean {
      return listening;
    },
    get lastActiveAt(): number {
      return lastActiveAt;
    },
    start(): void {
      if (listening) return;
      attachedTarget = resolveTarget();
      doc = resolveDoc();
      if (attachedTarget === null) return;
      listening = true;
      for (const type of ACTIVITY_EVENTS) {
        attachedTarget.addEventListener(type, onActivity, { capture: true, passive: true });
      }
    },
    dispose(): void {
      if (!listening) return;
      listening = false;
      if (attachedTarget !== null) {
        for (const type of ACTIVITY_EVENTS) {
          attachedTarget.removeEventListener(type, onActivity, { capture: true });
        }
      }
      attachedTarget = null;
      doc = null;
    },
    noteActivity,
    isAway,
    resolveIdleMs,
    shouldNotify,
  };
}

/**
 * Full delivery decision for one notice of any kind, combining settings switches,
 * mute lists, the completed policy and the attention gate.
 *
 * @param gate - attention gate.
 * @param settings - current settings snapshot.
 * @param notice - notice kind.
 * @param facts - session facts of the notice.
 * @returns true when the notice should be delivered now.
 */
export function decideNotice(
  gate: AttentionGate,
  settings: Settings,
  notice: NoticeKind,
  facts: { sessionId: string; key: string; subagent?: boolean | undefined; currentSessionKey?: string | null | undefined },
): boolean {
  return suppressionReason(gate, settings, notice, facts) === null;
}

/**
 * Explain why a notice is suppressed, or return null when it may be delivered.
 *
 * @param gate - attention gate.
 * @param settings - current settings snapshot.
 * @param notice - notice kind.
 * @param facts - session facts of the notice.
 * @returns a stable reason code, or null when allowed.
 */
export function suppressionReason(
  gate: AttentionGate,
  settings: Settings,
  notice: NoticeKind,
  facts: { sessionId: string; key: string; subagent?: boolean | undefined; currentSessionKey?: string | null | undefined },
): string | null {
  if (!settings.enabled) return 'disabled';
  if (!settings.events[notice]) return 'kind-off';
  if (settings.mutedSessionIds.includes(facts.sessionId) || settings.mutedSessionIds.includes(facts.key)) return 'muted';
  if (facts.subagent === true && settings.muteSubagents) return 'subagent-muted';
  if (notice !== 'completed') return null;
  if (settings.completedPolicy === 'never') return 'policy-never';
  const idleMs = gate.resolveIdleMs(settings);
  const away = gate.isAway(idleMs);
  const current = facts.currentSessionKey ?? null;
  const isCurrent = current !== null && (current === facts.sessionId || current === facts.key);
  if (completedAllowed(settings, away, isCurrent)) return null;
  if (settings.completedPolicy === 'other-session') return 'policy-other-session-current';
  return 'policy-background-active';
}
