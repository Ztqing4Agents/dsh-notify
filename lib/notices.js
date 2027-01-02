/**
 * NoticeQueue — pure scheduling, de-duplication, burst folding, auto-withdraw
 * and the Long-Poll event ring.
 *
 * Rules (blueprint 3.2, with the burst window pinned to 2 s by the Phase 1
 * contract):
 *   - one notice per session: `key = sessionId`, `tag = dsh-notify:<sessionId>`;
 *   - `completed` opens a burst window: the first completes immediately, later
 *     completions inside the window are folded into one summary notice published
 *     when the window closes (`key = 'summary'`, `tag = 'dsh-notify:summary'`,
 *     `meta.summaryCount = N`);
 *   - `approval` / `choice` / `input` / `failed` are never delayed or merged;
 *   - `withdraw(sessionId)` closes the active notice for that key and emits a
 *     `withdraw` stream event;
 *   - the stream is a ring buffer of the last 100 events; `seq` is strictly
 *     increasing within one `bootId`.
 *
 * Every clock and timer is injectable, so tests drive the 2 s window with a
 * fake clock instead of sleeping.
 */
import {
  BLOCKING_KINDS,
  BURST_WINDOW_MS,
  NOTICE_KINDS,
  RING_CAPACITY,
  SUMMARY_KEY,
  TAG_PREFIX,
} from './shared/constants.js';

/**
 * @typedef {'approval'|'choice'|'input'|'completed'|'failed'} NoticeKind
 */

/**
 * @typedef {object} ShowInput
 * @property {string} sessionId
 * @property {NoticeKind} kind
 * @property {string} [detail]
 * @property {string} [sessionTitle] - display title of the session, when the host query could supply it.
 * @property {boolean} [subagent]
 * @property {string} [parentSession]
 * @property {string} [source]
 * @property {Record<string, string>} [meta]
 * @property {boolean} [test] - synthetic /test notice: bypasses settings and burst folding.
 */

/**
 * @typedef {object} ShowEvent
 * @property {number} seq
 * @property {number} time
 * @property {'show'} kind
 * @property {string} key
 * @property {string} sessionId
 * @property {NoticeKind} notice
 * @property {string} tag
 * @property {string} detail
 * @property {string} sessionTitle
 * @property {boolean} [subagent]
 * @property {string} [parentSession]
 * @property {string} [source]
 * @property {Record<string, string|number>} meta
 */

/**
 * @typedef {object} WithdrawEvent
 * @property {number} seq
 * @property {number} time
 * @property {'withdraw'} kind
 * @property {string} key
 * @property {string} sessionId
 * @property {string} tag
 * @property {string} reason
 */

/**
 * @typedef {object} SettingsEvent
 * @property {number} seq
 * @property {number} time
 * @property {'settings'} kind
 * @property {object} settings
 */

/**
 * A `focus` event asks every window to switch to one session (the menu bar's
 * "open a session" action; the Host raises the window itself).
 * @typedef {object} FocusEvent
 * @property {number} seq
 * @property {number} time
 * @property {'focus'} kind
 * @property {string} sessionId
 */

/** @typedef {ShowEvent | WithdrawEvent | SettingsEvent | FocusEvent} StreamEvent */

/**
 * @typedef {object} StreamPayload
 * @property {string} bootId
 * @property {number} seq
 * @property {number} pendingCount
 * @property {StreamEvent[]} events
 */

/**
 * Whether a notice is allowed by the current settings.
 *   - master switch `enabled`;
 *   - per-kind switch `events[kind]`;
 *   - `muteSubagents` + notice.subagent;
 *   - `mutedSessionIds` contains the session id.
 * @param {import('./settings-store.js').SettingsLike} settings - validated settings object.
 * @param {{sessionId: string, kind: NoticeKind, subagent?: boolean}} notice - notice facts.
 * @returns {boolean} true when the notice should be emitted.
 */
export function isNoticeAllowed(settings, notice) {
  if (typeof settings !== 'object' || settings === null) return true;
  if (settings.enabled === false) return false;
  return isKindAllowed(settings, notice);
}

/**
 * Whether the unread ledger accepts a notice. Same per-kind / mute rules as
 * `isNoticeAllowed`, but the master switch `enabled` (desktop popups) is NOT consulted:
 * the ledger follows `menubarEnabled` alone, so turning popups off keeps the menu-bar
 * badge counting.
 * @param {import('./settings-store.js').SettingsLike} settings - validated settings object.
 * @param {{sessionId: string, kind: NoticeKind, subagent?: boolean}} notice - notice facts.
 * @returns {boolean} true when the ledger should record the notice.
 */
export function isUnreadAllowed(settings, notice) {
  if (typeof settings !== 'object' || settings === null) return true;
  if (settings.menubarEnabled === false) return false;
  return isKindAllowed(settings, notice);
}

/**
 * Per-kind / per-session gates shared by `isNoticeAllowed` and `isUnreadAllowed`.
 * @param {import('./settings-store.js').SettingsLike} settings - validated settings object.
 * @param {{sessionId: string, kind: NoticeKind, subagent?: boolean}} notice - notice facts.
 * @returns {boolean} true when the kind and session are not filtered out.
 */
function isKindAllowed(settings, notice) {
  const events = typeof settings.events === 'object' && settings.events !== null ? settings.events : {};
  if (events[notice.kind] === false) return false;
  if (notice.subagent === true && settings.muteSubagents !== false) return false;
  if (settings.muteEnabled !== false && Array.isArray(settings.mutedSessionIds) && settings.mutedSessionIds.includes(notice.sessionId)) return false;
  return true;
}

/**
 * Default timer that never keeps the Node process alive by itself.
 * @param {() => void} fn - callback.
 * @param {number} ms - delay.
 * @returns {ReturnType<typeof setTimeout>} timer handle.
 */
function defaultSetTimer(fn, ms) {
  const timer = setTimeout(fn, ms);
  if (typeof timer.unref === 'function') timer.unref();
  return timer;
}

/**
 * The notice queue and event stream.
 */
export class NoticeQueue {
  /** @type {string} */
  #bootId;
  /** @type {number} */
  #seq = 0;
  /** @type {StreamEvent[]} */
  #ring = [];
  /** @type {number} */
  #capacity;
  /** @type {() => number} */
  #now;
  /** @type {(fn: () => void, ms: number) => unknown} */
  #setTimer;
  /** @type {(handle: unknown) => void} */
  #clearTimer;
  /** @type {number} */
  #burstWindowMs;
  /** @type {(() => import('./settings-store.js').SettingsLike)|undefined} */
  #getSettings;
  /** @type {Map<string, ShowEvent>} */
  #active = new Map();
  /** @type {{timer: unknown, sessions: Set<string>} | null} */
  #burst = null;
  /** @type {Set<{after: number, resolve: (value: StreamPayload|null) => void, timer: unknown, signal: AbortSignal|undefined, onAbort: (() => void)|undefined}>} */
  #waiters = new Set();

  /**
   * @param {{bootId: string, now?: () => number, setTimer?: (fn: () => void, ms: number) => unknown, clearTimer?: (handle: unknown) => void, capacity?: number, burstWindowMs?: number, getSettings?: () => import('./settings-store.js').SettingsLike}} options - queue configuration.
   */
  constructor(options) {
    if (typeof options?.bootId !== 'string' || options.bootId === '') throw new TypeError('NoticeQueue requires a non-empty bootId');
    this.#bootId = options.bootId;
    this.#now = typeof options.now === 'function' ? options.now : () => Date.now();
    this.#setTimer = typeof options.setTimer === 'function' ? options.setTimer : defaultSetTimer;
    this.#clearTimer = typeof options.clearTimer === 'function' ? options.clearTimer : (handle) => clearTimeout(/** @type {ReturnType<typeof setTimeout>} */ (handle));
    this.#capacity = Number.isInteger(options.capacity) && Number(options.capacity) > 0 ? Number(options.capacity) : RING_CAPACITY;
    this.#burstWindowMs = typeof options.burstWindowMs === 'number' && options.burstWindowMs >= 0 ? options.burstWindowMs : BURST_WINDOW_MS;
    this.#getSettings = typeof options.getSettings === 'function' ? options.getSettings : undefined;
  }

  /** Current boot identity. */
  get bootId() {
    return this.#bootId;
  }

  /** Highest published sequence number. */
  get currentSeq() {
    return this.#seq;
  }

  /** Number of active blocking notices (approval / choice / input) awaiting the user. */
  get pendingCount() {
    let count = 0;
    for (const notice of this.#active.values()) {
      if ((/** @type {readonly string[]} */ (BLOCKING_KINDS)).includes(notice.notice)) count += 1;
    }
    return count;
  }

  /** Number of events currently held in the ring. */
  get ringSize() {
    return this.#ring.length;
  }

  /** Snapshot of active notices keyed by `key` (tests/diagnostics). */
  activeNotices() {
    return [...this.#active.values()].map((notice) => ({ ...notice }));
  }

  /**
   * Emit one `show` notice.
   * @param {ShowInput} input - notice facts.
   * @returns {ShowEvent|null} the published event, or null when suppressed/folded.
   */
  show(input) {
    const kind = input.kind;
    if (!NOTICE_KINDS.includes(kind)) throw new TypeError(`unknown notice kind: ${String(kind)}`);
    if (typeof input.sessionId !== 'string' || input.sessionId === '') throw new TypeError('show requires a non-empty sessionId');
    const subagent = input.subagent === true;
    let burstEnabled = true;
    if (input.test !== true && this.#getSettings !== undefined) {
      const settings = this.#getSettings();
      if (!isNoticeAllowed(settings, { sessionId: input.sessionId, kind, subagent })) return null;
      // `events.burst` governs the folded summary notice only: when it is off every
      // completion is published on its own (no window, no summary, nothing dropped).
      const events = typeof settings?.events === 'object' && settings.events !== null ? settings.events : {};
      burstEnabled = /** @type {Record<string, unknown>} */ (events).burst !== false;
    }
    if (kind === 'completed' && input.test !== true && burstEnabled) {
      if (this.#burst !== null) {
        this.#burst.sessions.add(input.sessionId);
        return null;
      }
      this.#openBurst();
    }
    return this.#publishShow(input.sessionId, input, kind);
  }

  /**
   * Publish one `show` stream event and make it the active notice for its key.
   * @param {string} key - notice key.
   * @param {ShowInput} input - notice facts.
   * @param {NoticeKind} kind - notice kind.
   * @param {{extraMeta?: Record<string, string|number>, detail?: string, sessionId?: string}} [override] - summary overrides.
   * @returns {ShowEvent} the published event.
   */
  #publishShow(key, input, kind, override) {
    /** @type {Record<string, string|number>} */
    const meta = { ...(input.meta ?? {}), ...(override?.extraMeta ?? {}) };
    /** @type {ShowEvent} */
    const event = {
      seq: 0,
      time: 0,
      kind: 'show',
      key,
      sessionId: override?.sessionId ?? key,
      notice: kind,
      tag: `${TAG_PREFIX}${key}`,
      detail: override?.detail ?? input.detail ?? '',
      sessionTitle: input.sessionTitle ?? '',
      meta,
    };
    if (input.subagent === true) event.subagent = true;
    if (input.parentSession !== undefined) event.parentSession = input.parentSession;
    if (input.source !== undefined && input.source !== '') event.source = input.source;
    // Register the active notice before waking waiters so their payload's
    // pendingCount already includes this blocking notice.
    const published = /** @type {ShowEvent} */ (this.#publish(event));
    this.#active.set(key, published);
    this.#wake();
    return published;
  }

  /**
   * Open the burst window for consecutive completions.
   * @returns {void}
   */
  #openBurst() {
    /** @type {{timer: unknown, sessions: Set<string>}} */
    const burst = { timer: null, sessions: new Set() };
    this.#burst = burst;
    burst.timer = this.#setTimer(() => {
      if (this.#burst !== burst) return;
      this.#burst = null;
      const count = burst.sessions.size;
      if (count === 0) return;
      const first = burst.sessions.values().next().value;
      this.#publishShow(SUMMARY_KEY, {
        sessionId: /** @type {string} */ (first),
        kind: 'completed',
        detail: '',
        sessionTitle: '',
        source: 'burst',
        meta: { summaryCount: String(count) },
      }, 'completed', { extraMeta: { summaryCount: String(count) }, sessionId: /** @type {string} */ (first) });
    }, this.#burstWindowMs);
  }

  /**
   * Close the active notice for a session (if any) and emit a `withdraw`.
   * @param {string} sessionId - the notice key to withdraw.
   * @param {string} [reason] - why it was withdrawn.
   * @returns {WithdrawEvent|null} the published event, or null when nothing was active.
   */
  withdraw(sessionId, reason) {
    if (!this.#active.has(sessionId)) return null;
    this.#active.delete(sessionId);
    /** @type {WithdrawEvent} */
    const event = {
      seq: 0,
      time: 0,
      kind: 'withdraw',
      key: sessionId,
      sessionId,
      tag: `${TAG_PREFIX}${sessionId}`,
      reason: reason ?? 'settled',
    };
    const published = /** @type {WithdrawEvent} */ (this.#publish(event));
    this.#wake();
    return published;
  }

  /**
   * Broadcast a settings change to every Long-Poll client.
   * @param {Record<string, unknown>} settings - the updated settings document.
   * @returns {SettingsEvent} the published event.
   */
  broadcastSettings(settings) {
    /** @type {SettingsEvent} */
    const event = { seq: 0, time: 0, kind: 'settings', settings };
    const published = /** @type {SettingsEvent} */ (this.#publish(event));
    this.#wake();
    return published;
  }

  /**
   * Ask every window to switch to one session (menu-bar "open a session" action).
   * @param {string} sessionId - non-empty session id.
   * @returns {FocusEvent} the published event.
   */
  focusSession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') throw new TypeError('focusSession requires a non-empty sessionId');
    /** @type {FocusEvent} */
    const event = { seq: 0, time: 0, kind: 'focus', sessionId };
    const published = /** @type {FocusEvent} */ (this.#publish(event));
    this.#wake();
    return published;
  }

  /**
   * Append one event to the ring: assign `seq` and `time`, evict the oldest beyond capacity.
   * Does not wake waiters; the caller registers derived state first and then calls `#wake()`.
   * @param {Omit<ShowEvent, 'seq'|'time'>|Omit<WithdrawEvent, 'seq'|'time'>|Omit<SettingsEvent, 'seq'|'time'>|Omit<FocusEvent, 'seq'|'time'>} event - event body.
   * @returns {StreamEvent} the event with `seq` and `time` assigned.
   */
  #publish(event) {
    this.#seq += 1;
    const full = /** @type {StreamEvent} */ ({ ...event, seq: this.#seq, time: this.#now() });
    this.#ring.push(full);
    if (this.#ring.length > this.#capacity) this.#ring.splice(0, this.#ring.length - this.#capacity);
    return full;
  }

  /**
   * Events strictly after one cursor.
   * @param {number} after - last seen seq.
   * @returns {StreamEvent[]} buffered events with `seq > after`.
   */
  eventsSince(after) {
    return this.#ring.filter((event) => event.seq > after);
  }

  /**
   * Build one Long-Poll payload.
   * @param {StreamEvent[]} events - events to include.
   * @returns {StreamPayload} payload.
   */
  #payload(events) {
    return { bootId: this.#bootId, seq: this.#seq, pendingCount: this.pendingCount, events };
  }

  /**
   * Resolve every waiter that now has events available.
   * @returns {void}
   */
  #wake() {
    for (const waiter of [...this.#waiters]) {
      const events = this.eventsSince(waiter.after);
      if (events.length === 0) continue;
      this.#finish(waiter, this.#payload(events));
    }
  }

  /**
   * Remove one waiter and settle its promise once.
   * @param {{after: number, resolve: (value: StreamPayload|null) => void, timer: unknown, signal: AbortSignal|undefined, onAbort: (() => void)|undefined}} waiter - waiter record.
   * @param {StreamPayload|null} value - payload, or null when aborted.
   * @returns {void}
   */
  #finish(waiter, value) {
    if (!this.#waiters.delete(waiter)) return;
    this.#clearTimer(waiter.timer);
    if (waiter.signal !== undefined && waiter.onAbort !== undefined) waiter.signal.removeEventListener('abort', waiter.onAbort);
    waiter.resolve(value);
  }

  /**
   * Wait for events after a cursor, or until the timeout elapses.
   *
   * Immediate return when the ring already holds events after `after`.
   * Otherwise the returned promise settles when a new event is published
   * (`events` non-empty), when `timeoutMs` elapses (`events: []`), or resolves
   * to `null` when `signal` aborts (client disconnected: waiter removed).
   *
   * @param {{after: number, timeoutMs: number, signal?: AbortSignal}} request - cursor, wait budget and cancellation.
   * @returns {Promise<StreamPayload|null>} the payload, or null when aborted.
   */
  waitForEvents(request) {
    const cursor = request.after > this.#seq ? this.#seq : request.after;
    const immediate = this.eventsSince(cursor);
    if (immediate.length > 0) return Promise.resolve(this.#payload(immediate));
    if (!(request.timeoutMs > 0)) return Promise.resolve(this.#payload([]));
    return new Promise((resolve) => {
      /** @type {{after: number, resolve: (value: StreamPayload|null) => void, timer: unknown, signal: AbortSignal|undefined, onAbort: (() => void)|undefined}} */
      const waiter = { after: cursor, resolve, timer: null, signal: request.signal, onAbort: undefined };
      waiter.timer = this.#setTimer(() => {
        this.#finish(waiter, this.#payload([]));
      }, request.timeoutMs);
      this.#waiters.add(waiter);
      if (request.signal !== undefined) {
        const onAbort = () => this.#finish(waiter, null);
        waiter.onAbort = onAbort;
        if (request.signal.aborted) {
          this.#finish(waiter, null);
          return;
        }
        request.signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  /**
   * Best-effort amendment of an already-published `show` event still held in the ring
   * (used to attach a session title / reply snippet once `sessionQuery` resolves).
   * Only `sessionTitle` and `detail` can change; an event already evicted from the ring
   * is silently left as published.
   *
   * @param {number} seq - sequence number of the event to amend.
   * @param {{sessionTitle?: string, detail?: string}} patch - fields to update.
   * @returns {boolean} true when the event was found and amended.
   */
  amend(seq, patch) {
    const event = this.#ring.find((item) => item.seq === seq);
    if (event === undefined || event.kind !== 'show') return false;
    if (typeof patch.sessionTitle === 'string' && patch.sessionTitle !== '') event.sessionTitle = patch.sessionTitle;
    if (typeof patch.detail === 'string' && patch.detail !== '') event.detail = patch.detail;
    const active = this.#active.get(event.key);
    if (active !== undefined && active.seq === seq) this.#active.set(event.key, event);
    return true;
  }

  /** Number of pending Long-Poll waiters (tests/diagnostics). */
  get waiterCount() {
    return this.#waiters.size;
  }

  /** Whether a burst window is currently open (tests). */
  get burstOpen() {
    return this.#burst !== null;
  }

  /**
   * Cancel timers and resolve waiters with null (host teardown).
   * @returns {void}
   */
  dispose() {
    if (this.#burst !== null) {
      this.#clearTimer(this.#burst.timer);
      this.#burst = null;
    }
    for (const waiter of [...this.#waiters]) this.#finish(waiter, null);
  }
}
