/**
 * Host-authoritative session state machine (pure, no host runtime imports).
 *
 * Every payload shape below was read from the installed host sources in
 * `app.asar` (0.4.0-rc.1) — see the comments on each handler:
 *   - `dsh-agent/src/runtime-types.ts`   `agent/status`, `agent/disposed`
 *   - `dsh-session/src/types.ts`         `SessionEventMap`, `TurnEndReasonMap`, `SessionHeader`
 *   - `dsh-user-approval/src/types.ts`   `approval/asked`, `approval/decided`
 *   - `dsh-goal/src/domain.ts`           `goal/change` (`GoalChangeMeta`)
 *   - `dsh-user-questions/src/types.ts`  `user-questions/request`
 *   - `dsh-tool-ask-user/src/index.ts`   `ask_user_question` arguments
 *
 * The tracker never talks to the host directly. It emits `TrackerEffect`
 * values (`show` / `withdraw`) to the injected `emit` sink, which `index.js`
 * forwards to the NoticeQueue. That keeps it L1-testable with plain objects.
 */

/** @typedef {'approval'|'choice'|'input'|'completed'|'failed'} NoticeKind */
/** @typedef {'active'|'paused'|'blocked'|'complete'|null} GoalPhase */

/**
 * One state-machine output.
 * @typedef {object} TrackerEffect
 * @property {'show'|'withdraw'} type
 * @property {string} sessionId
 * @property {NoticeKind} [kind] - present on `show`.
 * @property {string} [detail] - short plain-text detail (tool+reason, question, error message).
 * @property {boolean} [subagent] - true when the session is a subagent child.
 * @property {string} [parentSession] - parent session id of a subagent.
 * @property {string} [source] - which host event produced the notice: approval|tool-call|user-questions|turn-end.
 * @property {Record<string, string>} [meta] - structured extras (toolName, questionId, errorCode, ...).
 * @property {string} [reason] - present on `withdraw`: decided|settled|aborted|answered|disposed|turn-end|replaced.
 */

/**
 * @typedef {object} SessionState
 * @property {string} id
 * @property {'idle'|'running'|undefined} status
 * @property {boolean} subagent
 * @property {string|undefined} parentSession
 * @property {GoalPhase} goalPhase
 * @property {boolean} goalFailureEmitted
 * @property {boolean} suppressNextCompleted
 * @property {Map<string, NoticeKind>} pending - tokens of unsettled blocking notices in this session.
 * @property {string|undefined} pendingToolCallId - callId of the pending `ask_user_question` call, if any.
 */

/** Maximum length of the plain-text `detail` field. */
const MAX_DETAIL_CHARS = 200;

/**
 * Collapse whitespace and bound the length of a plain-text detail.
 * @param {unknown} value - candidate text.
 * @param {number} [maxChars] - maximum length.
 * @returns {string} sanitized single-line text.
 */
export function sanitizeDetail(value, maxChars = MAX_DETAIL_CHARS) {
  if (typeof value !== 'string') return '';
  const collapsed = value.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(0, maxChars - 1))}…`;
}

/**
 * Read the session id and header off an Agent-like value defensively.
 * Real shape (`dsh-agent`): `Agent { id: SessionId; status: AgentStatus; session: Session { id, header } }`.
 * @param {unknown} agent - agent candidate.
 * @returns {{id: string, header: Record<string, unknown>, status: 'idle'|'running'|undefined}|null} extracted facts.
 */
function agentFacts(agent) {
  if (typeof agent !== 'object' || agent === null) return null;
  const record = /** @type {Record<string, unknown>} */ (agent);
  const session = typeof record.session === 'object' && record.session !== null ? /** @type {Record<string, unknown>} */ (record.session) : {};
  const headerSource = typeof session.header === 'object' && session.header !== null ? session.header : record.header;
  const header = typeof headerSource === 'object' && headerSource !== null ? /** @type {Record<string, unknown>} */ (headerSource) : {};
  const id = typeof record.id === 'string' && record.id !== '' ? record.id : (typeof session.id === 'string' ? session.id : (typeof header.id === 'string' ? header.id : ''));
  const rawStatus = record.status;
  const status = rawStatus === 'running' || rawStatus === 'idle' ? rawStatus : undefined;
  return { id, header, status };
}

/**
 * Whether a SessionHeader marks a subagent child.
 * `SessionHeader { origin?: 'subagent'|'side'|'rewind'; delegationDepth?: number; parentSession?: SessionId }`.
 * @param {Record<string, unknown>} header - session header.
 * @returns {boolean} true for subagent children.
 */
export function isSubagentHeader(header) {
  if (header.origin === 'subagent') return true;
  const depth = header.delegationDepth;
  return typeof depth === 'number' && Number.isFinite(depth) && depth > 0;
}

/**
 * Classify an `ask_user_question` tool call from its raw arguments JSON.
 *
 * Real arguments (`dsh-tool-ask-user/src/index.ts`): `{ questions: [{ id, question, header?, options?: [{ label, description? }], multi_select? }] }`
 * (timed variant adds `timeout?: number`). A question with `options`, or a payload
 * mentioning `plan-review`, is a choice; anything else asks for free input.
 *
 * @param {unknown} rawArguments - the `tool/call` `data.arguments` string.
 * @returns {{kind: 'choice'|'input', question: string} } classification; never throws.
 */
export function classifyAskUserQuestion(rawArguments) {
  let parsed = null;
  if (typeof rawArguments === 'string') {
    try {
      const value = JSON.parse(rawArguments);
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) parsed = /** @type {Record<string, unknown>} */ (value);
    } catch {
      parsed = null;
    }
  }
  const rawText = typeof rawArguments === 'string' ? rawArguments : '';
  const questions = parsed !== null && Array.isArray(parsed.questions) ? parsed.questions : [];
  let hasOptions = false;
  let question = '';
  let header = '';
  for (const item of questions) {
    if (typeof item !== 'object' || item === null) continue;
    const record = /** @type {Record<string, unknown>} */ (item);
    if (Array.isArray(record.options) && record.options.length > 0) hasOptions = true;
    if (question === '' && typeof record.question === 'string') question = record.question;
    if (header === '' && typeof record.header === 'string') header = record.header;
  }
  const mentionsPlanReview = rawText.includes('plan-review') || rawText.includes('planReview');
  const kind = hasOptions || mentionsPlanReview ? 'choice' : 'input';
  const detailSource = question !== '' ? question : (header !== '' ? header : (rawText.length > 0 && parsed === null ? rawText : ''));
  return { kind, question: sanitizeDetail(detailSource) };
}

/**
 * Read the goal phase continuation from a `goal/change` event payload.
 * `GoalChangeMeta` is either a snapshot change `{ kind:'goal/change', version:1, operation, goal:{ id, revision, objective, phase, ... }, roundsStarted, createdAt, updatedAt }`
 * or a clear tombstone `{ kind:'goal/change', version:1, operation:'clear', cleared:{ id, revision }, clearedAt }`.
 * @param {unknown} data - `event.data`.
 * @returns {{phase: GoalPhase, operation: string, objective: string, blockedReason: string}} phase facts.
 */
function readGoalChange(data) {
  if (typeof data !== 'object' || data === null) return { phase: null, operation: '', objective: '', blockedReason: '' };
  const change = /** @type {Record<string, unknown>} */ (data);
  const operation = typeof change.operation === 'string' ? change.operation : '';
  if (operation === 'clear') return { phase: null, operation, objective: '', blockedReason: '' };
  const goal = typeof change.goal === 'object' && change.goal !== null ? /** @type {Record<string, unknown>} */ (change.goal) : null;
  const rawPhase = goal !== null ? goal.phase : undefined;
  /** @type {GoalPhase} */
  const phase = rawPhase === 'active' || rawPhase === 'paused' || rawPhase === 'blocked' || rawPhase === 'complete' ? rawPhase : null;
  const objective = goal !== null && typeof goal.objective === 'string' ? goal.objective : '';
  let blockedReason = '';
  if (goal !== null && typeof goal.blockedReason === 'object' && goal.blockedReason !== null) {
    const reason = /** @type {Record<string, unknown>} */ (goal.blockedReason);
    if (typeof reason.message === 'string') blockedReason = reason.message;
  }
  return { phase, operation, objective, blockedReason };
}

/**
 * The session tracker.
 */
export class SessionTracker {
  /** @type {Map<string, SessionState>} */
  #sessions = new Map();
  /** @type {Map<string, Set<string>>} */
  #runningChildren = new Map();
  /** @type {(effect: TrackerEffect) => void} */
  #emit;
  /** @type {() => number} */
  #now;

  /**
   * @param {{emit?: (effect: TrackerEffect) => void, now?: () => number}} [options] - sink and clock.
   */
  constructor(options = {}) {
    this.#emit = typeof options.emit === 'function' ? options.emit : () => {};
    this.#now = typeof options.now === 'function' ? options.now : () => Date.now();
  }

  /** Number of unsettled blocking notices across all sessions. */
  get pendingCount() {
    let count = 0;
    for (const state of this.#sessions.values()) count += state.pending.size;
    return count;
  }

  /**
   * Register (or refresh) one session state from an Agent-like value.
   * @param {unknown} agent - agent candidate.
   * @returns {SessionState|null} the state, or null when the agent carries no id.
   */
  #trackAgent(agent) {
    const facts = agentFacts(agent);
    if (facts === null || facts.id === '') return null;
    let state = this.#sessions.get(facts.id);
    if (state === undefined) {
      state = {
        id: facts.id,
        status: undefined,
        subagent: false,
        parentSession: undefined,
        goalPhase: null,
        goalFailureEmitted: false,
        suppressNextCompleted: false,
        pending: new Map(),
        pendingToolCallId: undefined,
      };
      this.#sessions.set(facts.id, state);
    }
    const subagent = isSubagentHeader(facts.header);
    state.subagent = subagent;
    state.parentSession = typeof facts.header.parentSession === 'string' && facts.header.parentSession !== '' ? facts.header.parentSession : undefined;
    return state;
  }

  /**
   * Seed from `ctx.agents.list()` at startup.
   * Real shape: `Agent[]`; each `Agent` has `id`, `status` ('idle'|'running'), `session.header`.
   * Running subagents are counted as direct children of their `header.parentSession`.
   * @param {unknown} agents - the array returned by `ctx.agents.list()`.
   * @returns {void}
   */
  seed(agents) {
    if (!Array.isArray(agents)) return;
    for (const agent of agents) {
      const state = this.#trackAgent(agent);
      if (state === null) continue;
      const facts = agentFacts(agent);
      if (facts !== null && facts.status !== undefined) {
        this.handleAgentStatus({ agent, status: facts.status });
      }
    }
  }

  /**
   * Restore the goal phase of one already-tracked session from a scanned log
   * (the startup backfill after a host restart). Only the last `goal/change` wins.
   *
   * `events` are full `SessionEvent`s (`{ type, seq, time, data }`, as returned by
   * `session.readEvents(fromSeq, toSeqExclusive)` or `sessionQuery.readEvent(...).events`).
   * Lightweight `SessionEventRecord`s from `sessionQuery.listEvents(id)` carry no `data`
   * and are ignored here; the live Session readEvents path is the primary source.
   * The last `goal/change` by ascending `seq` wins.
   *
   * @param {string} sessionId - session whose tracker state is updated.
   * @param {readonly unknown[]} events - log events (full events or records).
   * @returns {'restored'|'no-goal'|'unknown-session'} whether a goal/change was found and applied.
   */
  restoreGoalPhase(sessionId, events) {
    const state = this.#sessions.get(sessionId);
    if (state === undefined) return 'unknown-session';
    /** @type {{seq: number, data: unknown} | null} */
    let last = null;
    for (const item of Array.isArray(events) ? events : []) {
      if (typeof item !== 'object' || item === null) continue;
      const record = /** @type {Record<string, unknown>} */ (item);
      if (record.type !== 'goal/change' || !('data' in record)) continue;
      const seq = typeof record.seq === 'number' ? record.seq : 0;
      if (last === null || seq >= last.seq) last = { seq, data: record.data };
    }
    if (last === null) return 'no-goal';
    const next = readGoalChange(last.data);
    // Restore exactly what the log says the durable phase was (active / paused / blocked /
    // complete / null after a clear tombstone). A goal that had already ended before the
    // restart keeps its recorded phase as history: it is NOT `active`, so the tracker does
    // not silence the next ordinary turn and never re-announces a notice the previous
    // process already delivered for that closing transition.
    state.goalPhase = next.phase;
    state.goalFailureEmitted = false;
    state.suppressNextCompleted = false;
    return 'restored';
  }

  /**
   * Whether the given events contain at least one full `goal/change` event (with `data`).
   * Lightweight `SessionEventRecord`s from `sessionQuery.listEvents` carry no `data`.
   * @param {readonly unknown[]} events - scanned log events.
   * @returns {boolean} true when a restorable goal/change exists.
   */
  static hasGoalChange(events) {
    return Array.isArray(events) && events.some((item) => typeof item === 'object' && item !== null && /** @type {Record<string, unknown>} */ (item).type === 'goal/change' && 'data' in /** @type {Record<string, unknown>} */ (item));
  }

  /**
   * Restore goal phases for the given sessions by scanning each session's own log via
   * injected readers; failures degrade to "no restore" and never throw.
   *
   * Readers (real host shapes, 0.4.0-rc.1):
   *   - primary: the live `Session` reached through `ctx.sessions.get(id)` or the agent's
   *     `session` — `session.readEvents(fromSeq, toSeqExclusive?): Promise<readonly SessionEvent[]>`;
   *   - fallback: `sessionQuery.readEvent({ sessionId, seq, before }): Promise<SessionEventWindow { events }>`
   *     where `before` stays inside the host's `readWindowMax` (see `readTrailingLog` in index.js).
   *
   * A `readLog` result of `null`/non-array means the read failed or timed out: the session's
   * phase is left untouched and it is NOT reported as restored, so the caller may retry it
   * later. A returned array with no `goal/change` is a definitive "no goal in the window"
   * and IS reported in `scanned`.
   *
   * @param {string[]} sessionIds - sessions to restore (already seeded into the tracker).
   * @param {{readLog?: (sessionId: string, limit: number) => Promise<readonly unknown[]|null>|readonly unknown[]|null}} readers - log reader.
   * @param {{limit?: number}} [options] - scan window.
   * @returns {Promise<{restored: Map<string, GoalPhase>, scanned: Set<string>}>} phases for sessions that had a goal/change, and every session whose log was read successfully.
   */
  async restoreGoalPhases(sessionIds, readers, options = {}) {
    const limit = typeof options.limit === 'number' && options.limit > 0 ? options.limit : 50000;
    /** @type {Map<string, GoalPhase>} */
    const restored = new Map();
    /** @type {Set<string>} */
    const scanned = new Set();
    if (typeof readers?.readLog !== 'function') return { restored, scanned };
    for (const sessionId of sessionIds) {
      let events;
      try {
        events = await readers.readLog(sessionId, limit);
      } catch {
        continue;
      }
      if (!Array.isArray(events)) continue;
      scanned.add(sessionId);
      if (!SessionTracker.hasGoalChange(events)) continue;
      if (this.restoreGoalPhase(sessionId, events) === 'restored') {
        const state = this.#sessions.get(sessionId);
        if (state !== undefined) restored.set(sessionId, state.goalPhase);
      }
    }
    return { restored, scanned };
  }

  /**
   * Track one `agent/status` transition. Real event payload: `{ agent: Agent; status: 'idle'|'running' }`.
   * No notification is produced directly; it feeds the "running direct subagent" suppression rule.
   * @param {unknown} payload - `{ agent, status }`.
   * @returns {void}
   */
  handleAgentStatus(payload) {
    if (typeof payload !== 'object' || payload === null) return;
    const record = /** @type {Record<string, unknown>} */ (payload);
    const state = this.#trackAgent(record.agent);
    if (state === null) return;
    const rawStatus = record.status;
    const status = rawStatus === 'running' || rawStatus === 'idle' ? rawStatus : (agentFacts(record.agent)?.status);
    if (status === undefined) return;
    this.#setChildRunning(state, status === 'running');
    state.status = status;
  }

  /**
   * Update the running-children bookkeeping for a subagent state.
   * @param {SessionState} state - the subagent session state.
   * @param {boolean} running - whether it is running now.
   * @returns {void}
   */
  #setChildRunning(state, running) {
    if (!state.subagent) return;
    const parent = state.parentSession;
    if (parent === undefined) return;
    let children = this.#runningChildren.get(parent);
    if (running) {
      if (children === undefined) {
        children = new Set();
        this.#runningChildren.set(parent, children);
      }
      children.add(state.id);
    } else if (children !== undefined) {
      children.delete(state.id);
      if (children.size === 0) this.#runningChildren.delete(parent);
    }
  }

  /**
   * Number of running direct subagent children of a session.
   * @param {string} sessionId - parent session id.
   * @returns {number} running child count.
   */
  runningChildCount(sessionId) {
    return this.#runningChildren.get(sessionId)?.size ?? 0;
  }

  /**
   * Handle `agent/disposed` (`{ agent: Agent }`): settle pending notices and forget the session.
   * @param {unknown} payload - `{ agent }`.
   * @returns {void}
   */
  handleAgentDisposed(payload) {
    if (typeof payload !== 'object' || payload === null) return;
    const record = /** @type {Record<string, unknown>} */ (payload);
    const facts = agentFacts(record.agent);
    if (facts === null || facts.id === '') return;
    const state = this.#sessions.get(facts.id);
    if (state === undefined) return;
    this.#setChildRunning(state, false);
    if (state.pending.size > 0) {
      state.pending.clear();
      this.#emit({ type: 'withdraw', sessionId: state.id, reason: 'disposed' });
    }
    this.#sessions.delete(state.id);
  }

  /**
   * Handle one `session/event` (`(session: Session, event: SessionEvent)`).
   * Dispatches on `event.type`; payload fields follow the host `SessionEventMap`.
   * @param {unknown} session - `Session { id, header }`.
   * @param {unknown} event - `SessionEvent { type, seq, time, data }`.
   * @returns {void}
   */
  handleSessionEvent(session, event) {
    if (typeof session !== 'object' || session === null || typeof event !== 'object' || event === null) return;
    const sessionRecord = /** @type {Record<string, unknown>} */ (session);
    const headerSource = typeof sessionRecord.header === 'object' && sessionRecord.header !== null ? sessionRecord.header : sessionRecord;
    const state = this.#trackAgent({ id: sessionRecord.id, session: { id: sessionRecord.id, header: headerSource } });
    if (state === null) return;
    const record = /** @type {Record<string, unknown>} */ (event);
    const type = typeof record.type === 'string' ? record.type : '';
    const data = record.data;
    switch (type) {
      case 'approval/asked':
        this.#onApprovalAsked(state, data);
        break;
      case 'approval/decided':
        this.#onApprovalDecided(state, data);
        break;
      case 'tool/call':
        this.#onToolCall(state, data);
        break;
      case 'tool/result':
        this.#onToolResult(state, data);
        break;
      case 'goal/change':
        this.#onGoalChange(state, data);
        break;
      case 'turn/end':
        this.handleTurnEnd(sessionRecord, record);
        break;
      default:
        break;
    }
  }

  /**
   * `approval/asked` data: `{ id: ApprovalRequestId; toolName: string; callId?: ToolCallId; reason?: string }`.
   * @param {SessionState} state - session state.
   * @param {unknown} data - event data.
   * @returns {void}
   */
  #onApprovalAsked(state, data) {
    if (typeof data !== 'object' || data === null) return;
    const record = /** @type {Record<string, unknown>} */ (data);
    const id = typeof record.id === 'string' && record.id !== '' ? record.id : `anonymous-${String(this.#now())}`;
    const toolName = typeof record.toolName === 'string' ? record.toolName : '';
    const reason = typeof record.reason === 'string' ? record.reason : '';
    const token = `approval:${id}`;
    state.pending.set(token, 'approval');
    const detail = [toolName, reason].filter((part) => part !== '').join(' · ');
    /** @type {Record<string, string>} */
    const meta = { approvalId: id };
    if (toolName !== '') meta.toolName = toolName;
    if (reason !== '') meta.reason = sanitizeDetail(reason);
    this.#emitShow(state, 'approval', sanitizeDetail(detail), 'approval', meta);
  }

  /**
   * `approval/decided` data: `{ id: ApprovalRequestId; outcome: 'allowed-once'|'rejected'|'cancelled'|'unavailable' }`.
   * @param {SessionState} state - session state.
   * @param {unknown} data - event data.
   * @returns {void}
   */
  #onApprovalDecided(state, data) {
    if (typeof data !== 'object' || data === null) return;
    const record = /** @type {Record<string, unknown>} */ (data);
    const id = typeof record.id === 'string' ? record.id : '';
    this.#settle(state, `approval:${id}`, 'decided');
  }

  /**
   * `tool/call` data: `{ turn: number; step: number; callId: ToolCallId; name: string; arguments: string }`.
   * Only `ask_user_question` produces a notice: choice when a question offers options
   * (or the payload mentions plan-review), input otherwise.
   * @param {SessionState} state - session state.
   * @param {unknown} data - event data.
   * @returns {void}
   */
  #onToolCall(state, data) {
    if (typeof data !== 'object' || data === null) return;
    const record = /** @type {Record<string, unknown>} */ (data);
    if (record.name !== 'ask_user_question') return;
    const callId = typeof record.callId === 'string' && record.callId !== '' ? record.callId : `anonymous-${String(this.#now())}`;
    const classified = classifyAskUserQuestion(record.arguments);
    state.pendingToolCallId = callId;
    state.pending.set(`tool:${callId}`, classified.kind);
    /** @type {Record<string, string>} */
    const meta = { toolName: 'ask_user_question', callId };
    this.#emitShow(state, classified.kind, classified.question, 'tool-call', meta);
  }

  /**
   * `tool/result` data: `{ turn, step, message: ToolResultMessage { toolCallId, ... }, ... }`.
   * Settles a pending `ask_user_question` notice once its result is logged.
   * @param {SessionState} state - session state.
   * @param {unknown} data - event data.
   * @returns {void}
   */
  #onToolResult(state, data) {
    if (typeof data !== 'object' || data === null) return;
    const record = /** @type {Record<string, unknown>} */ (data);
    const message = typeof record.message === 'object' && record.message !== null ? /** @type {Record<string, unknown>} */ (record.message) : null;
    const callId = message !== null && typeof message.toolCallId === 'string' ? message.toolCallId : '';
    if (callId === '') return;
    if (state.pendingToolCallId === callId) state.pendingToolCallId = undefined;
    this.#settle(state, `tool:${callId}`, 'answered');
  }

  /**
   * `goal/change` data: `GoalChangeMeta` (snapshot change or clear tombstone).
   *
   * Rules:
   *   - while the goal stays `active`, nothing is emitted (intermediate rounds are silent);
   *   - leaving `active` for `complete` emits one `completed` notice and swallows the
   *     immediately following `turn/end (completed)` of the same session;
   *   - leaving `active` for `blocked` emits one `failed` notice unless a failure for
   *     this goal was already emitted from the turn that stopped it;
   *   - `paused` / `clear` are user actions and stay silent.
   *
   * @param {SessionState} state - session state.
   * @param {unknown} data - event data.
   * @returns {void}
   */
  #onGoalChange(state, data) {
    const next = readGoalChange(data);
    const previous = state.goalPhase;
    state.goalPhase = next.phase;
    if (next.operation === 'create' || next.operation === 'edit' || next.operation === 'resume') {
      state.goalFailureEmitted = false;
      state.suppressNextCompleted = false;
      return;
    }
    if (previous !== 'active' || next.phase === 'active') return;
    if (next.phase === 'complete') {
      state.suppressNextCompleted = true;
      const detail = next.objective !== '' ? next.objective : 'goal';
      this.#emitShow(state, 'completed', sanitizeDetail(detail), 'goal', { goalPhase: 'complete' });
      return;
    }
    if (next.phase === 'blocked' && !state.goalFailureEmitted) {
      state.goalFailureEmitted = true;
      const detail = next.blockedReason !== '' ? next.blockedReason : 'goal blocked';
      this.#emitShow(state, 'failed', sanitizeDetail(detail), 'goal', { goalPhase: 'blocked' });
    }
  }

  /**
   * Handle `turn/end`: `data = { turn: number; reason: TurnEndReason }`.
   * `TurnEndReasonMap` kinds: completed | aborted | blocked | error | max-tokens | interrupted | forked.
   *
   *   - `completed`: notice unless (goal active) or (subagent session) or (running direct subagent
   *     children) or swallowed by a goal `complete` transition just before it;
   *   - `error` / `max-tokens` / `blocked`: `failed` (subagents included; failures are never muted here);
   *   - `aborted` / `interrupted` / `forked`: silent.
   *
   * @param {Record<string, unknown>} session - `Session { id, header }`.
   * @param {Record<string, unknown>} event - `SessionEvent<'turn/end'>`.
   * @returns {void}
   */
  handleTurnEnd(session, event) {
    const state = this.#trackAgent({ id: session.id, session: { id: session.id, header: session.header ?? session } });
    if (state === null) return;
    const data = typeof event.data === 'object' && event.data !== null ? /** @type {Record<string, unknown>} */ (event.data) : {};
    const reason = typeof data.reason === 'object' && data.reason !== null ? /** @type {Record<string, unknown>} */ (data.reason) : {};
    const kind = typeof reason.kind === 'string' ? reason.kind : '';

    // A closed turn cannot still be waiting for the user: settle whatever was pending.
    if (state.pending.size > 0) {
      state.pending.clear();
      state.pendingToolCallId = undefined;
      this.#emit({ type: 'withdraw', sessionId: state.id, reason: 'turn-end' });
    }

    if (kind === 'completed') {
      if (state.goalPhase === 'active') return;
      if (state.suppressNextCompleted) {
        state.suppressNextCompleted = false;
        return;
      }
      if (state.subagent) return;
      if (this.runningChildCount(state.id) > 0) return;
      this.#emitShow(state, 'completed', '', 'turn-end', {});
      return;
    }

    // Any other turn closure supersedes a pending goal-complete swallow: the flag
    // exists only for the single completed turn that closes the goal-owning turn.
    state.suppressNextCompleted = false;

    if (kind === 'error' || kind === 'max-tokens' || kind === 'blocked') {
      /** @type {Record<string, string>} */
      const meta = { reasonKind: kind };
      let detail = kind;
      if (kind === 'error' && typeof reason.error === 'object' && reason.error !== null) {
        const failure = /** @type {Record<string, unknown>} */ (reason.error);
        if (typeof failure.message === 'string') detail = failure.message;
        if (typeof failure.code === 'string') meta.errorCode = failure.code;
      }
      if (state.goalPhase === 'active') state.goalFailureEmitted = true;
      this.#emitShow(state, 'failed', sanitizeDetail(detail), 'turn-end', meta);
    }
    // aborted / interrupted / forked / unknown kinds are deliberately silent.
  }

  /**
   * Waterfall bypass for `user-questions/request`: `(request: AskUserQuestionRequestEvent, next) => Promise<AskUserQuestionAnswer>`.
   *
   * Real request shape (`dsh-user-questions/src/types.ts`):
   * `{ questions: AskUserQuestionItem[]; agent?: Agent; signal?: AbortSignal; wait?: { callId, timed? } | timeout?: { id } }`
   * where `AskUserQuestionItem { id, question, header?, detail?, options?, multiSelect?, intent? }`.
   *
   * The listener is strictly read-only: it always calls `next()` first and returns its
   * settlement unchanged. A pending `approval` notice is emitted for the request; it is
   * settled (and withdrawn) when the returned promise settles or when `signal` aborts.
   * When the request belongs to an `ask_user_question` tool call whose `choice`/`input`
   * notice is already pending, the request is folded into that notice (no second banner):
   * its token is adopted, so the same settle/abort rules withdraw the pending choice/input.
   *
   * @param {unknown} request - the waterfall request.
   * @param {() => Promise<unknown>} next - the remaining answerer chain.
   * @returns {Promise<unknown>} whatever `next()` settles with, unchanged.
   */
  handleUserQuestionRequest(request, next) {
    const info = this.#readQuestionRequest(request);
    /** @type {string|undefined} */
    let token;
    if (info !== null) {
      const state = info.state;
      this.#trackAgent(info.agent);
      const hasPendingAsk = state.pendingToolCallId !== undefined && state.pending.has(`tool:${state.pendingToolCallId}`);
      if (hasPendingAsk) {
        // Folded into the pending ask_user_question notice: adopt its token so the
        // settle/abort rules below withdraw it together with the tool result.
        token = `tool:${String(state.pendingToolCallId)}`;
      } else {
        token = info.token;
        state.pending.set(token, 'approval');
        const first = info.questions[0];
        const detail = first !== undefined ? sanitizeDetail(first.question) : '';
        /** @type {Record<string, string>} */
        const meta = { source: 'user-questions' };
        if (first !== undefined && first.id !== '') meta.questionId = first.id;
        if (first !== undefined && first.header !== '') meta.header = sanitizeDetail(first.header, 60);
        this.#emitShow(state, 'approval', detail, 'user-questions', meta);
      }
    }
    let pending;
    try {
      pending = next();
    } catch (error) {
      if (token !== undefined && info !== null) this.#settle(info.state, token, 'aborted');
      throw error;
    }
    if (info === null || token === undefined) return pending;
    const state = info.state;
    const settleToken = token;
    if (info.signal !== undefined) {
      if (info.signal.aborted) this.#settle(state, settleToken, 'aborted');
      else info.signal.addEventListener('abort', () => this.#settle(state, settleToken, 'aborted'), { once: true });
    }
    return Promise.resolve(pending).then(
      (value) => {
        this.#settle(state, settleToken, 'answered');
        return value;
      },
      (error) => {
        this.#settle(state, settleToken, 'aborted');
        throw error;
      },
    );
  }

  /**
   * Extract session, questions, signal and pending token from a user-questions request.
   * @param {unknown} request - request candidate.
   * @returns {{state: SessionState, agent: unknown, questions: {id: string, question: string, header: string}[], signal: AbortSignal|undefined, token: string}|null} facts, or null when no session can be identified.
   */
  #readQuestionRequest(request) {
    if (typeof request !== 'object' || request === null) return null;
    const record = /** @type {Record<string, unknown>} */ (request);
    const agent = record.agent;
    const facts = agentFacts(agent);
    if (facts === null || facts.id === '') return null;
    const state = this.#trackAgent(agent);
    if (state === null) return null;
    const questions = [];
    if (Array.isArray(record.questions)) {
      for (const item of record.questions) {
        if (typeof item !== 'object' || item === null) continue;
        const q = /** @type {Record<string, unknown>} */ (item);
        questions.push({
          id: typeof q.id === 'string' ? q.id : '',
          question: typeof q.question === 'string' ? q.question : '',
          header: typeof q.header === 'string' ? q.header : '',
        });
      }
    }
    const signal = typeof AbortSignal !== 'undefined' && record.signal instanceof AbortSignal ? record.signal : undefined;
    let tokenKey = '';
    if (typeof record.wait === 'object' && record.wait !== null) {
      const wait = /** @type {Record<string, unknown>} */ (record.wait);
      if (typeof wait.callId === 'string') tokenKey = wait.callId;
    }
    if (tokenKey === '' && typeof record.timeout === 'object' && record.timeout !== null) {
      const timeout = /** @type {Record<string, unknown>} */ (record.timeout);
      if (typeof timeout.id === 'string') tokenKey = timeout.id;
    }
    if (tokenKey === '') tokenKey = questions[0]?.id ?? `request-${String(this.#now())}`;
    return { state, agent, questions, signal, token: `question:${tokenKey}` };
  }

  /**
   * Remove one pending token and emit a withdraw once the session has no pending notice left.
   * @param {SessionState} state - session state.
   * @param {string} token - pending token.
   * @param {string} reason - withdraw reason.
   * @returns {boolean} true when a pending entry was removed.
   */
  #settle(state, token, reason) {
    if (!state.pending.delete(token)) return false;
    if (state.pending.size === 0) {
      this.#emit({ type: 'withdraw', sessionId: state.id, reason });
    }
    return true;
  }

  /**
   * Emit one `show` effect tagged with the session's subagent facts.
   * @param {SessionState} state - session state.
   * @param {NoticeKind} kind - notice kind.
   * @param {string} detail - sanitized detail.
   * @param {string} source - producing host event.
   * @param {Record<string, string>} meta - structured extras.
   * @returns {void}
   */
  #emitShow(state, kind, detail, source, meta) {
    /** @type {TrackerEffect} */
    const effect = { type: 'show', sessionId: state.id, kind, detail, source, meta };
    if (state.subagent) {
      effect.subagent = true;
      if (state.parentSession !== undefined) effect.parentSession = state.parentSession;
    }
    this.#emit(effect);
  }

  /**
   * Read-only state snapshot for tests and diagnostics.
   * @returns {{pendingCount: number, sessions: {id: string, status: string|null, subagent: boolean, parentSession: string|null, goalPhase: GoalPhase, pending: NoticeKind[], runningChildren: number}[]}} snapshot.
   */
  snapshot() {
    const sessions = [];
    for (const state of this.#sessions.values()) {
      sessions.push({
        id: state.id,
        status: state.status ?? null,
        subagent: state.subagent,
        parentSession: state.parentSession ?? null,
        goalPhase: state.goalPhase,
        pending: [...state.pending.values()],
        runningChildren: this.runningChildCount(state.id),
      });
    }
    return { pendingCount: this.pendingCount, sessions };
  }
}
