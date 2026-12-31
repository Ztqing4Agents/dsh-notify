/**
 * Unread session ledger behind the macOS menu-bar badge.
 *
 * One entry per session id: `Map<sessionId, { sessionId, title, kind, updatedAt }>`.
 *
 * Entry rules (enforced by `index.js` before calling `markUnread`):
 *   - a notice that was already filtered by the Host settings (master switch, per-kind
 *     switch, muted session, muted subagent) never reaches the ledger;
 *   - a notice for the session the user is actively viewing right now (a focused window
 *     reports it as `activeSessionId`) never reaches the ledger either.
 *
 * Kind priority: `approval` / `choice` / `input` / `failed` outrank `completed`, so a
 * low-priority update never overwrites a higher-priority pending kind of the same session
 * (only `updatedAt` moves). The rank order is `KIND_RANK` below.
 *
 * Clearing rules:
 *   - blocking kinds (`approval` / `choice` / `input`) are removed when the pending item
 *     is settled, the turn ends, the session is disposed, a window returns to the
 *     session, or the session is muted — unless a `completed` / `failed` entry is also
 *     attached to that session, in which case that attached outcome becomes the unread
 *     kind and stays until focus (see `clearPending` / `clearOnReturn`);
 *   - `completed` / `failed` clear when a focused window reports that session as its
 *     active session (`clearOnFocus`), when the session is muted, when the master switch
 *     is turned off, or via `clearAll` (the menu bar's "mark all read");
 *   - the menu bar's own "open a session" action clears the whole entry of that session.
 *
 * The ledger is pure Node ESM with no third-party dependency and an injectable clock;
 * it never performs I/O and never throws on bad input.
 */

/**
 * @typedef {'approval'|'choice'|'input'|'completed'|'failed'} UnreadKind
 */

/**
 * @typedef {object} UnreadEntry
 * @property {string} sessionId
 * @property {string} title - display title ('' when unknown)
 * @property {UnreadKind} kind
 * @property {boolean} [finished] - true when the entry is a `completed` / `failed` outcome:
 *   either its own notice, or the attached outcome of a blocking kind that settled.
 * @property {boolean} hasPending - true while the blocking kinds (approval / choice / input) are unread
 * @property {'completed'|'failed'|undefined} [attached] - finished outcome received while a blocking item was pending
 * @property {number} updatedAt - epoch milliseconds
 */

/**
 * @typedef {object} SnapshotItem
 * @property {string} sessionId
 * @property {string} title
 * @property {UnreadKind} kind
 * @property {number} updatedAt
 */

/**
 * @typedef {object} UnreadSnapshot
 * @property {number} count - total number of unread sessions (not capped)
 * @property {SnapshotItem[]} items - at most `UNREAD_LIST_MAX` items, newest first
 */

/** Kinds ranked higher than `completed`; a lower-ranked kind never overwrites a higher one. */
const KIND_RANK = Object.freeze({ approval: 4, choice: 3, input: 2, failed: 1, completed: 0 });

/** Blocking kinds: the session is waiting for the user. */
const BLOCKING_KINDS = Object.freeze(['approval', 'choice', 'input']);

/** Kinds whose entry survives until the user focuses the session. */
const FINISHED_KINDS = Object.freeze(['completed', 'failed']);

/**
 * Whether a value is one of the five notice kinds.
 * @param {unknown} kind - candidate.
 * @returns {boolean} true for a known kind.
 */
function isNoticeKind(kind) {
  return typeof kind === 'string' && Object.prototype.hasOwnProperty.call(KIND_RANK, kind);
}

/**
 * Priority rank of one kind (higher means more important).
 * @param {UnreadKind} kind - notice kind.
 * @returns {number} rank.
 */
function rankOf(kind) {
  return KIND_RANK[kind] ?? -1;
}

/**
 * Whether a kind is blocking (waiting for the user).
 * @param {UnreadKind} kind - notice kind.
 * @returns {boolean} true for approval / choice / input.
 */
function isBlocking(kind) {
  return BLOCKING_KINDS.includes(kind);
}

/**
 * Whether a kind is a finished outcome (completed / failed).
 * @param {UnreadKind} kind - notice kind.
 * @returns {boolean} true for completed / failed.
 */
function isFinished(kind) {
  return FINISHED_KINDS.includes(kind);
}

/**
 * @typedef {object} UnreadLedgerOptions
 * @property {() => number} [now] - clock (defaults to Date.now).
 * @property {number} [listMax] - maximum items in a snapshot (defaults to UNREAD_LIST_MAX).
 */

/**
 * @typedef {object} UnreadLedger
 * @property {(input: {sessionId: string, kind: UnreadKind, title?: string}) => boolean} markUnread - record one notice; returns whether the ledger changed.
 * @property {(sessionId: string, title: string) => boolean} updateTitle - fill in a session title learned after the notice was recorded; returns whether anything changed.
 * @property {(sessionId: string, reason?: string) => boolean} clearPending - settle the blocking part of one session; returns whether anything changed.
 * @property {(sessionId: string) => number} clearSession - drop one session completely; returns the resulting count.
 * @property {(sessionId: string) => number} clearOnFocus - focused window reports this session as active; returns the resulting count.
 * @property {(sessionId: string) => boolean} clearFinished - drop only the finished (completed / failed) outcome of one session, keeping an unread blocking part; returns whether anything changed.
 * @property {(sessionId: string) => boolean} clearOnReturn - unfocused return (withdraw `return`): drop the blocking part; returns whether anything changed.
 * @property {(sessionIds: readonly string[]) => boolean} clearByMuted - drop every listed session; returns whether anything changed.
 * @property {(enabled: boolean) => boolean} clearWhenDisabled - drop everything when the master switch turned off; returns whether anything changed.
 * @property {() => number} clearAll - drop every entry; returns the resulting count.
 * @property {(privacyMode?: boolean) => UnreadSnapshot} getSnapshot - snapshot for the menu bar.
 * @property {() => number} count - number of unread sessions.
 * @property {(sessionId: string) => UnreadEntry|undefined} get - defensive copy of one entry.
 * @property {(listener: (snapshot: UnreadSnapshot) => void) => () => void} onChange - subscribe to snapshot changes; returns the unsubscribe function.
 * @property {() => void} dispose - stop notifying listeners (host teardown).
 */

/** Maximum items carried by one snapshot (the menu bar shows up to eight rows). */
export const UNREAD_LIST_MAX = 8;

/**
 * Create the unread ledger.
 *
 * @param {UnreadLedgerOptions} [options] - clock and list cap.
 * @returns {UnreadLedger} the ledger.
 */
export function createUnreadLedger(options = {}) {
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const listMax = Number.isInteger(options.listMax) && Number(options.listMax) > 0 ? Number(options.listMax) : UNREAD_LIST_MAX;
  /** @type {Map<string, UnreadEntry>} */
  const entries = new Map();
  /** @type {Set<(snapshot: UnreadSnapshot) => void>} */
  const listeners = new Set();
  let disposed = false;

  /**
   * Build one snapshot (pure view; no listener notification).
   * @param {boolean} privacyMode - when true, titles are blanked.
   * @returns {UnreadSnapshot} snapshot.
   */
  const snapshotOf = (privacyMode) => {
    const all = [...entries.values()].sort((a, b) => b.updatedAt - a.updatedAt || (a.sessionId < b.sessionId ? 1 : -1));
    /** @type {SnapshotItem[]} */
    const items = [];
    for (const entry of all.slice(0, listMax)) {
      items.push({
        sessionId: entry.sessionId,
        title: privacyMode ? '' : entry.title,
        kind: entry.kind,
        updatedAt: entry.updatedAt,
      });
    }
    return { count: entries.size, items };
  };

  /**
   * Notify every listener when a mutation actually changed the ledger.
   * Throwing listeners are isolated; snapshots carry no titles (privacy-safe: the menu
   * bar receives titled snapshots from its own `getSnapshot(privacyMode)` read).
   * @param {boolean} changed - whether the mutation changed the ledger.
   * @returns {void}
   */
  const emit = (changed) => {
    if (!changed || disposed) return;
    const view = snapshotOf(true);
    for (const listener of [...listeners]) {
      try {
        listener(view);
      } catch {
        // isolated: a broken subscriber cannot break the ledger
      }
    }
  };

  /**
   * Remove one session id.
   * @param {string} sessionId - session id.
   * @returns {boolean} true when an entry was removed.
   */
  const drop = (sessionId) => entries.delete(sessionId);

  /**
   * Drop the blocking part of one session: when the entry is a blocking kind it becomes
   * a finished outcome (kept until a focused window reports the session, and listed as
   * `completed`), unless the notice that settled it already recorded a `failed` outcome.
   * An entry that is already a finished outcome is left untouched.
   *
   * @param {string} sessionId - session id.
   * @param {UnreadKind} [settledAs] - outcome kind to retag to (defaults to `completed`).
   * @returns {boolean} whether the ledger changed.
   */
  const settleBlocking = (sessionId, settledAs) => {
    const entry = entries.get(sessionId);
    if (entry === undefined || !entry.hasPending) return false;
    if (entry.attached === undefined) {
      // No completed/failed notice arrived while the blocking item was pending: the
      // session is no longer unread at all. Deleting the entry (instead of retagging it
      // to `completed`) avoids a ghost unread for a request that was settled unseen.
      entries.delete(sessionId);
      return true;
    }
    entry.hasPending = false;
    entry.kind = entry.attached;
    entry.attached = undefined;
    entry.finished = true;
    return true;
  };

  return {
    markUnread(input) {
      if (typeof input !== 'object' || input === null) return false;
      const sessionId = input.sessionId;
      const kind = input.kind;
      if (typeof sessionId !== 'string' || sessionId === '' || !isNoticeKind(kind)) return false;
      const title = typeof input.title === 'string' ? input.title : '';
      const existing = entries.get(sessionId);
      const updatedAt = now();
      if (existing === undefined) {
        entries.set(sessionId, {
          sessionId,
          title,
          kind: /** @type {UnreadKind} */ (kind),
          finished: isFinished(kind),
          hasPending: isBlocking(kind),
          updatedAt,
        });
        emit(true);
        return true;
      }
      if (title !== '') existing.title = title;
      existing.updatedAt = updatedAt;
      if (isBlocking(kind)) {
        // A new pending item supersedes any finished outcome already attached to the
        // session and raises the kind to the higher-ranked one.
        if (rankOf(kind) > rankOf(existing.kind) || existing.finished) existing.kind = /** @type {UnreadKind} */ (kind);
        existing.hasPending = true;
        existing.finished = false;
        existing.attached = undefined;
        emit(true);
        return true;
      }
      // A finished outcome. Next to an unread pending item it is attached without taking
      // over the pending kind (the item still needs the user) but is remembered so the
      // settled entry shows the higher-ranked outcome; otherwise a higher-ranked kind
      // (e.g. `failed` arriving after `completed`) replaces a lower one.
      if (existing.hasPending) {
        const previous = existing.attached;
        const outcome = /** @type {'completed'|'failed'} */ (kind);
        if (previous !== undefined && rankOf(previous) >= rankOf(outcome)) return false;
        existing.attached = outcome;
        emit(true);
        return true;
      }
      if (rankOf(kind) > rankOf(existing.kind)) existing.kind = /** @type {UnreadKind} */ (kind);
      existing.finished = true;
      emit(true);
      return true;
    },

    updateTitle(sessionId, title) {
      const entry = entries.get(sessionId);
      if (entry === undefined) return false;
      if (typeof title !== 'string' || title === '' || entry.title === title) return false;
      entry.title = title;
      emit(true);
      return true;
    },

    clearPending(sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return false;
      const changed = settleBlocking(sessionId);
      emit(changed);
      return changed;
    },

    clearOnReturn(sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return false;
      const changed = settleBlocking(sessionId);
      emit(changed);
      return changed;
    },

    clearSession(sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return entries.size;
      const changed = drop(sessionId);
      emit(changed);
      return entries.size;
    },

    clearOnFocus(sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return entries.size;
      const changed = drop(sessionId);
      emit(changed);
      return entries.size;
    },

    clearFinished(sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return false;
      const entry = entries.get(sessionId);
      if (entry === undefined || entry.hasPending) return false;
      const changed = drop(sessionId);
      emit(changed);
      return changed;
    },

    clearByMuted(sessionIds) {
      if (!Array.isArray(sessionIds) || sessionIds.length === 0) return false;
      let changed = false;
      for (const sessionId of sessionIds) {
        if (typeof sessionId === 'string' && drop(sessionId)) changed = true;
      }
      emit(changed);
      return changed;
    },

    clearWhenDisabled(enabled) {
      if (enabled !== false || entries.size === 0) return false;
      entries.clear();
      emit(true);
      return true;
    },

    clearAll() {
      const changed = entries.size > 0;
      entries.clear();
      emit(changed);
      return entries.size;
    },

    getSnapshot(privacyMode = false) {
      return snapshotOf(privacyMode === true);
    },

    count() {
      return entries.size;
    },

    get(sessionId) {
      const entry = entries.get(sessionId);
      return entry === undefined ? undefined : { ...entry };
    },

    onChange(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    /** Stop notifying listeners (host teardown); the ledger data itself stays readable. */
    dispose() {
      disposed = true;
      listeners.clear();
    },
  };
}
