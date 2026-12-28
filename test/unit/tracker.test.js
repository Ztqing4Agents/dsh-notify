/**
 * SessionTracker state machine (pure, no host runtime).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { SessionTracker, classifyAskUserQuestion, isSubagentHeader, sanitizeDetail } from '../../lib/tracker.js';

/**
 * @param {object} [header] - session header.
 * @returns {{id: string, header: Record<string, unknown>}} a plain session object.
 */
const session = (header = {}, id = 's1') => ({ id, header: { id, ...header } });

/**
 * @param {string} type - event type.
 * @param {unknown} data - event data.
 * @param {number} [seq] - sequence number.
 * @returns {{type: string, seq: number, time: number, data: unknown}} plain session event.
 */
const ev = (type, data, seq = 1) => ({ type, seq, time: 1000 + seq, data });

/**
 * @returns {{tracker: SessionTracker, effects: import('../../lib/tracker.js').TrackerEffect[]}} tracker with recorded effects.
 */
function make() {
  /** @type {import('../../lib/tracker.js').TrackerEffect[]} */
  const effects = [];
  const tracker = new SessionTracker({ emit: (effect) => effects.push(effect) });
  return { tracker, effects };
}

/**
 * Goal snapshot change data.
 * @param {'create'|'pause'|'resume'|'complete'|'block'|'edit'} operation - goal operation.
 * @param {'active'|'paused'|'blocked'|'complete'} phase - goal phase.
 * @param {string} [blockedMessage] - blocked reason message.
 * @returns {object} `goal/change` event data.
 */
function goalChange(operation, phase, blockedMessage) {
  return {
    kind: 'goal/change',
    version: 1,
    operation,
    goal: {
      id: 'g1',
      revision: 1,
      objective: 'ship the release',
      phase,
      maxGoalRounds: 5,
      ...(blockedMessage === undefined ? {} : { blockedReason: { code: 'round-limit', message: blockedMessage } }),
    },
    roundsStarted: 0,
    createdAt: 100,
    updatedAt: 200,
  };
}

const completed = (turn = 1) => ({ turn, reason: { kind: 'completed' } });
const failedReason = (message, code = 'UNKNOWN') => ({ turn: 1, reason: { kind: 'error', error: { message, code } } });

describe('SessionTracker: goal phase', () => {
  it('stays silent for intermediate completed turns while the goal is active', () => {
    const { tracker, effects } = make();
    const s = session();
    tracker.handleSessionEvent(s, ev('goal/change', goalChange('create', 'active')));
    tracker.handleSessionEvent(s, ev('turn/end', completed(1), 2));
    tracker.handleSessionEvent(s, ev('turn/end', completed(2), 3));
    assert.deepEqual(effects, []);
    assert.equal(tracker.snapshot().sessions[0].goalPhase, 'active');
  });

  it('announces once when the goal leaves active for complete, and swallows the closing turn/end', () => {
    const { tracker, effects } = make();
    const s = session();
    tracker.handleSessionEvent(s, ev('goal/change', goalChange('create', 'active')));
    tracker.handleSessionEvent(s, ev('goal/change', goalChange('complete', 'complete'), 2));
    tracker.handleSessionEvent(s, ev('turn/end', completed(3), 3));
    assert.equal(effects.length, 1);
    assert.equal(effects[0].type, 'show');
    assert.equal(effects[0].kind, 'completed');
    assert.equal(effects[0].source, 'goal');
    assert.equal(effects[0].detail, 'ship the release');
  });

  it('announces a failure while the goal is active and does not announce again when the goal is then blocked', () => {
    const { tracker, effects } = make();
    const s = session();
    tracker.handleSessionEvent(s, ev('goal/change', goalChange('create', 'active')));
    tracker.handleSessionEvent(s, ev('turn/end', failedReason('provider down', 'PROVIDER_ERROR'), 2));
    tracker.handleSessionEvent(s, ev('goal/change', goalChange('block', 'blocked', 'Goal reached its configured limit of 5 rounds.'), 3));
    assert.equal(effects.length, 1);
    assert.equal(effects[0].kind, 'failed');
    assert.equal(effects[0].detail, 'provider down');
    assert.equal(effects[0].meta.errorCode, 'PROVIDER_ERROR');
  });

  it('announces a blocked transition when no turn failure preceded it', () => {
    const { tracker, effects } = make();
    const s = session();
    tracker.handleSessionEvent(s, ev('goal/change', goalChange('create', 'active')));
    tracker.handleSessionEvent(s, ev('goal/change', goalChange('block', 'blocked', 'round limit reached'), 2));
    assert.equal(effects.length, 1);
    assert.equal(effects[0].kind, 'failed');
    assert.equal(effects[0].detail, 'round limit reached');
    assert.equal(effects[0].meta.goalPhase, 'blocked');
  });

  it('keeps pause / resume / clear silent, and a completed turn after pause is reported normally', () => {
    const { tracker, effects } = make();
    const s = session();
    tracker.handleSessionEvent(s, ev('goal/change', goalChange('create', 'active')));
    tracker.handleSessionEvent(s, ev('goal/change', goalChange('pause', 'paused'), 2));
    assert.deepEqual(effects, []);
    tracker.handleSessionEvent(s, ev('turn/end', completed(2), 3));
    assert.equal(effects.length, 1);
    assert.equal(effects[0].kind, 'completed');
    tracker.handleSessionEvent(s, ev('goal/change', goalChange('resume', 'active'), 4));
    tracker.handleSessionEvent(s, ev('turn/end', completed(3), 5));
    tracker.handleSessionEvent(s, ev('goal/change', { kind: 'goal/change', version: 1, operation: 'clear', cleared: { id: 'g1', revision: 2 }, clearedAt: 500 }, 6));
    tracker.handleSessionEvent(s, ev('turn/end', completed(4), 7));
    assert.equal(effects.length, 2);
    assert.equal(tracker.snapshot().sessions[0].goalPhase, null);
  });

  it('an aborted turn after goal completion does not swallow the next completed turn', () => {
    const { tracker, effects } = make();
    const s = session();
    tracker.handleSessionEvent(s, ev('goal/change', goalChange('create', 'active')));
    tracker.handleSessionEvent(s, ev('goal/change', goalChange('complete', 'complete'), 2));
    tracker.handleSessionEvent(s, ev('turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } }, 3));
    tracker.handleSessionEvent(s, ev('turn/end', completed(2), 4));
    assert.deepEqual(effects.map((e) => `${e.type}:${e.kind ?? ''}`), ['show:completed', 'show:completed']);
    assert.equal(effects[0].source, 'goal');
    assert.equal(effects[1].source, 'turn-end');
  });

  it('resets the failure latch when a new goal is created', () => {
    const { tracker, effects } = make();
    const s = session();
    tracker.handleSessionEvent(s, ev('goal/change', goalChange('create', 'active')));
    tracker.handleSessionEvent(s, ev('turn/end', failedReason('boom'), 2));
    tracker.handleSessionEvent(s, ev('goal/change', goalChange('block', 'blocked', 'stopped'), 3));
    tracker.handleSessionEvent(s, ev('goal/change', goalChange('create', 'active'), 4));
    tracker.handleSessionEvent(s, ev('goal/change', goalChange('block', 'blocked', 'stopped again'), 5));
    assert.equal(effects.filter((e) => e.kind === 'failed').length, 2);
  });
});

describe('SessionTracker: turn/end reasons', () => {
  it('normal completed turn on an ordinary session produces completed', () => {
    const { tracker, effects } = make();
    tracker.handleSessionEvent(session(), ev('turn/end', completed()));
    assert.equal(effects.length, 1);
    assert.deepEqual({ type: effects[0].type, kind: effects[0].kind, source: effects[0].source }, { type: 'show', kind: 'completed', source: 'turn-end' });
  });

  for (const kind of ['aborted', 'interrupted', 'forked']) {
    it(`${kind} is silent`, () => {
      const { tracker, effects } = make();
      tracker.handleSessionEvent(session(), ev('turn/end', { turn: 1, reason: { kind } }));
      assert.deepEqual(effects, []);
    });
  }

  for (const kind of ['max-tokens', 'blocked']) {
    it(`${kind} maps to failed`, () => {
      const { tracker, effects } = make();
      tracker.handleSessionEvent(session(), ev('turn/end', { turn: 1, reason: { kind } }));
      assert.equal(effects.length, 1);
      assert.equal(effects[0].kind, 'failed');
      assert.equal(effects[0].meta.reasonKind, kind);
    });
  }

  it('error maps to failed carrying the failure message and code', () => {
    const { tracker, effects } = make();
    tracker.handleSessionEvent(session(), ev('turn/end', failedReason('rate limited', 'RATE_LIMIT')));
    assert.equal(effects.length, 1);
    assert.equal(effects[0].kind, 'failed');
    assert.equal(effects[0].detail, 'rate limited');
    assert.equal(effects[0].meta.errorCode, 'RATE_LIMIT');
  });

  it('aborted with a cancel cause stays silent', () => {
    const { tracker, effects } = make();
    tracker.handleSessionEvent(session(), ev('turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } }));
    assert.deepEqual(effects, []);
  });
});

describe('SessionTracker: subagents', () => {
  it('detects subagent headers by origin or delegationDepth', () => {
    assert.equal(isSubagentHeader({ origin: 'subagent' }), true);
    assert.equal(isSubagentHeader({ delegationDepth: 1 }), true);
    assert.equal(isSubagentHeader({ origin: 'side', parentSession: 'p' }), false);
    assert.equal(isSubagentHeader({ delegationDepth: 0 }), false);
    assert.equal(isSubagentHeader({}), false);
  });

  it('keeps subagent completed turns silent and records the parent session', () => {
    const { tracker, effects } = make();
    const child = session({ origin: 'subagent', parentSession: 'parent-1', delegationDepth: 1 }, 'child-1');
    tracker.handleSessionEvent(child, ev('turn/end', completed()));
    assert.deepEqual(effects, []);
    const snap = tracker.snapshot().sessions.find((item) => item.id === 'child-1');
    assert.equal(snap?.subagent, true);
    assert.equal(snap?.parentSession, 'parent-1');
  });

  it('subagent failures are not muted and carry the subagent flag', () => {
    const { tracker, effects } = make();
    const child = session({ origin: 'subagent', parentSession: 'parent-1', delegationDepth: 2 }, 'child-2');
    tracker.handleSessionEvent(child, ev('turn/end', failedReason('child broke')));
    assert.equal(effects.length, 1);
    assert.equal(effects[0].kind, 'failed');
    assert.equal(effects[0].subagent, true);
    assert.equal(effects[0].parentSession, 'parent-1');
  });

  it('a parent completed turn stays silent while a direct subagent is running, then reports after it goes idle', () => {
    const { tracker, effects } = make();
    const parent = session({}, 'p1');
    const childAgent = { id: 'c1', status: 'running', session: session({ origin: 'subagent', parentSession: 'p1', delegationDepth: 1 }, 'c1') };
    const parentAgent = { id: 'p1', status: 'running', session: parent };
    tracker.seed([parentAgent, childAgent]);
    assert.equal(tracker.runningChildCount('p1'), 1);
    tracker.handleSessionEvent(parent, ev('turn/end', completed()));
    assert.deepEqual(effects, []);
    tracker.handleAgentStatus({ agent: childAgent, status: 'idle' });
    assert.equal(tracker.runningChildCount('p1'), 0);
    tracker.handleSessionEvent(parent, ev('turn/end', completed(), 2));
    assert.equal(effects.length, 1);
    assert.equal(effects[0].kind, 'completed');
    assert.equal(effects[0].sessionId, 'p1');
  });

  it('a running direct subagent does not suppress failures of the parent', () => {
    const { tracker, effects } = make();
    const parent = session({}, 'p1');
    const childAgent = { id: 'c1', status: 'running', session: session({ origin: 'subagent', parentSession: 'p1', delegationDepth: 1 }, 'c1') };
    tracker.seed([childAgent]);
    tracker.handleSessionEvent(parent, ev('turn/end', failedReason('parent failed')));
    assert.equal(effects.length, 1);
    assert.equal(effects[0].kind, 'failed');
  });

  it('a subagent finishing does not release a sibling subagent still running', () => {
    const { tracker, effects } = make();
    const a = { id: 'ca', status: 'running', session: session({ origin: 'subagent', parentSession: 'p1', delegationDepth: 1 }, 'ca') };
    const b = { id: 'cb', status: 'running', session: session({ origin: 'subagent', parentSession: 'p1', delegationDepth: 1 }, 'cb') };
    tracker.seed([a, b]);
    assert.equal(tracker.runningChildCount('p1'), 2);
    tracker.handleAgentStatus({ agent: a, status: 'idle' });
    assert.equal(tracker.runningChildCount('p1'), 1);
    tracker.handleSessionEvent(session({}, 'p1'), ev('turn/end', completed()));
    assert.deepEqual(effects, []);
  });
});

describe('SessionTracker: approvals', () => {
  it('approval/asked produces an immediate approval notice and approval/decided withdraws it', () => {
    const { tracker, effects } = make();
    const s = session();
    tracker.handleSessionEvent(s, ev('approval/asked', { id: 'req-1', toolName: 'bash', callId: 'c1', reason: 'run the test suite' }));
    assert.equal(effects.length, 1);
    assert.equal(effects[0].type, 'show');
    assert.equal(effects[0].kind, 'approval');
    assert.equal(effects[0].detail, 'bash · run the test suite');
    assert.equal(effects[0].meta.approvalId, 'req-1');
    assert.equal(effects[0].meta.toolName, 'bash');
    assert.equal(tracker.pendingCount, 1);
    tracker.handleSessionEvent(s, ev('approval/decided', { id: 'req-1', outcome: 'allowed-once' }, 2));
    assert.equal(effects.length, 2);
    assert.deepEqual({ type: effects[1].type, sessionId: effects[1].sessionId, reason: effects[1].reason }, { type: 'withdraw', sessionId: 's1', reason: 'decided' });
    assert.equal(tracker.pendingCount, 0);
  });

  it('deciding an unrelated approval id does not withdraw another pending approval', () => {
    const { tracker, effects } = make();
    const s = session();
    tracker.handleSessionEvent(s, ev('approval/asked', { id: 'req-1', toolName: 'bash' }));
    tracker.handleSessionEvent(s, ev('approval/decided', { id: 'other', outcome: 'rejected' }, 2));
    assert.equal(effects.filter((e) => e.type === 'withdraw').length, 0);
    assert.equal(tracker.pendingCount, 1);
  });
});

describe('SessionTracker: ask_user_question classification', () => {
  it('classifies a question with options as choice, without options as input, and plan-review as choice', () => {
    const withOptions = JSON.stringify({ questions: [{ id: 'q1', question: 'Which mode?', options: [{ label: 'A' }, { label: 'B' }] }] });
    const freeInput = JSON.stringify({ questions: [{ id: 'q2', question: 'What is the name?' }] });
    const planReview = JSON.stringify({ questions: [{ id: 'plan-review', header: 'Plan review', question: 'Approve this plan?', options: [{ label: 'Approve' }], intent: { kind: 'plan-review', approve: 'Approve' } }] });
    assert.deepEqual(classifyAskUserQuestion(withOptions), { kind: 'choice', question: 'Which mode?' });
    assert.deepEqual(classifyAskUserQuestion(freeInput), { kind: 'input', question: 'What is the name?' });
    assert.deepEqual(classifyAskUserQuestion(planReview), { kind: 'choice', question: 'Approve this plan?' });
    assert.equal(classifyAskUserQuestion('mentioning plan-review in raw text').kind, 'choice');
    assert.equal(classifyAskUserQuestion('not json').kind, 'input');
    assert.equal(classifyAskUserQuestion('{"questions":[{"question":"Empty options","options":[]}]}').kind, 'input');
  });

  it('tool/call for ask_user_question produces choice/input and tool/result withdraws', () => {
    const { tracker, effects } = make();
    const s = session();
    tracker.handleSessionEvent(s, ev('tool/call', { turn: 1, step: 1, callId: 'call-a', name: 'ask_user_question', arguments: JSON.stringify({ questions: [{ id: 'q1', question: 'Pick one', options: [{ label: 'x' }] }] }) }));
    assert.equal(effects.length, 1);
    assert.equal(effects[0].kind, 'choice');
    assert.equal(effects[0].detail, 'Pick one');
    assert.equal(effects[0].meta.callId, 'call-a');
    assert.equal(tracker.pendingCount, 1);
    tracker.handleSessionEvent(s, ev('tool/result', { turn: 1, step: 1, message: { toolCallId: 'call-a', role: 'tool', content: [] } }, 2));
    assert.equal(effects.length, 2);
    assert.equal(effects[1].type, 'withdraw');
    assert.equal(effects[1].reason, 'answered');
    assert.equal(tracker.pendingCount, 0);

    tracker.handleSessionEvent(s, ev('tool/call', { turn: 1, step: 2, callId: 'call-b', name: 'ask_user_question', arguments: JSON.stringify({ questions: [{ id: 'q2', question: 'Type a value' }] }) }, 3));
    assert.equal(effects[2].kind, 'input');
  });

  it('ignores tool calls of other tools', () => {
    const { tracker, effects } = make();
    tracker.handleSessionEvent(session(), ev('tool/call', { turn: 1, step: 1, callId: 'c', name: 'bash', arguments: '{"command":"ls"}' }));
    assert.deepEqual(effects, []);
  });

  it('a turn/end settles a still-pending question and withdraws it before reporting', () => {
    const { tracker, effects } = make();
    const s = session();
    tracker.handleSessionEvent(s, ev('tool/call', { turn: 1, step: 1, callId: 'call-a', name: 'ask_user_question', arguments: JSON.stringify({ questions: [{ id: 'q', question: 'Q?' }] }) }));
    tracker.handleSessionEvent(s, ev('turn/end', completed(1), 2));
    assert.deepEqual(effects.map((e) => e.type), ['show', 'withdraw', 'show']);
    assert.equal(tracker.pendingCount, 0);
  });
});

describe('SessionTracker: user-questions/request read-only bypass', () => {
  const agent = { id: 's1', session: session({}, 's1') };

  it('always calls next(), emits approval, and returns next()’s settlement unchanged', async () => {
    const { tracker, effects } = make();
    const answer = { answers: [{ id: 'cua-app-access', selected: ['Deny'] }] };
    let calls = 0;
    const controller = new AbortController();
    const request = {
      agent,
      signal: controller.signal,
      questions: [{ id: 'cua-app-access', question: 'Allow computer use to control App?', detail: 'scope detail', options: [{ label: 'Allow for this session' }, { label: 'Deny' }], intent: { kind: 'approval', approve: 'Allow for this session', reject: 'Deny' } }],
      timeout: { id: 't-1' },
    };
    const pending = tracker.handleUserQuestionRequest(request, async () => {
      calls += 1;
      return answer;
    });
    assert.equal(effects.length, 1);
    assert.equal(effects[0].kind, 'approval');
    assert.equal(effects[0].detail, 'Allow computer use to control App?');
    assert.equal(effects[0].meta.source, 'user-questions');
    assert.equal(effects[0].meta.questionId, 'cua-app-access');
    assert.equal(tracker.pendingCount, 1);
    const settled = await pending;
    assert.equal(calls, 1);
    assert.equal(settled, answer);
    assert.equal(effects.length, 2);
    assert.equal(effects[1].type, 'withdraw');
    assert.equal(effects[1].reason, 'answered');
    assert.equal(tracker.pendingCount, 0);
  });

  it('signal abort withdraws the notice even while next() is still pending', async () => {
    const { tracker, effects } = make();
    const controller = new AbortController();
    const request = { agent, signal: controller.signal, questions: [{ id: 'q', question: 'Approve?' }], wait: { callId: 'call-w' } };
    let rejectNext;
    const pending = tracker.handleUserQuestionRequest(request, () => new Promise((_resolve, reject) => {
      rejectNext = reject;
    }));
    assert.equal(effects.length, 1);
    assert.equal(tracker.pendingCount, 1);
    controller.abort();
    assert.equal(effects.length, 2);
    assert.equal(effects[1].type, 'withdraw');
    assert.equal(effects[1].reason, 'aborted');
    assert.equal(tracker.pendingCount, 0);
    rejectNext(new Error('aborted'));
    await assert.rejects(pending, /aborted/);
    // A late rejection after abort must not emit a second withdraw.
    assert.equal(effects.filter((e) => e.type === 'withdraw').length, 1);
  });

  it('a rejecting next() withdraws the notice and rethrows the same error', async () => {
    const { tracker, effects } = make();
    const error = new Error('NO_PROVIDER');
    const request = { agent, questions: [{ id: 'q', question: 'Approve?' }] };
    await assert.rejects(tracker.handleUserQuestionRequest(request, async () => {
      throw error;
    }), (caught) => caught === error);
    assert.deepEqual(effects.map((e) => `${e.type}:${e.kind ?? ''}`), ['show:approval', 'withdraw:']);
    assert.equal(effects[1].reason, 'aborted');
  });

  it('an already-aborted signal still calls next() and settles immediately', async () => {
    const { tracker, effects } = make();
    const controller = new AbortController();
    controller.abort();
    let called = false;
    const answer = { answers: [] };
    const settled = await tracker.handleUserQuestionRequest({ agent, signal: controller.signal, questions: [{ id: 'q', question: 'Q' }] }, async () => {
      called = true;
      return answer;
    });
    assert.equal(called, true);
    assert.equal(settled, answer);
    assert.equal(effects.filter((e) => e.type === 'withdraw').length, 1);
    assert.equal(tracker.pendingCount, 0);
  });

  it('folds into an already-pending ask_user_question notice instead of stacking a second one', async () => {
    const { tracker, effects } = make();
    const s = session({}, 's1');
    tracker.handleSessionEvent(s, ev('tool/call', { turn: 1, step: 1, callId: 'call-1', name: 'ask_user_question', arguments: JSON.stringify({ questions: [{ id: 'cua-app-access', question: 'Allow?', options: [{ label: 'Allow' }] }] }) }));
    assert.equal(effects.length, 1);
    assert.equal(effects[0].kind, 'choice');
    let release;
    const pending = tracker.handleUserQuestionRequest({
      agent: { id: 's1', session: s },
      signal: new AbortController().signal,
      questions: [{ id: 'cua-app-access', question: 'Allow?' }],
      wait: { callId: 'call-1' },
    }, () => new Promise((resolve) => {
      release = resolve;
    }));
    assert.equal(effects.length, 1, 'no second show for the folded user-questions request');
    assert.equal(tracker.pendingCount, 1);
    release({ answers: [] });
    await pending;
    assert.equal(effects.length, 2);
    assert.equal(effects[1].type, 'withdraw');
    assert.equal(tracker.pendingCount, 0);
  });

  it('ignores a request that carries no identifiable agent and still forwards next()', async () => {
    const { tracker, effects } = make();
    const answer = { answers: [] };
    const settled = await tracker.handleUserQuestionRequest({ questions: [{ id: 'q', question: 'Q' }] }, async () => answer);
    assert.equal(settled, answer);
    assert.deepEqual(effects, []);
  });
});

describe('SessionTracker: disposal and helpers', () => {
  it('agent/disposed settles pending notices and forgets the session', () => {
    const { tracker, effects } = make();
    const agent = { id: 's1', session: session({}, 's1') };
    tracker.handleSessionEvent(agent.session, ev('approval/asked', { id: 'r1', toolName: 'bash' }));
    tracker.handleAgentDisposed({ agent });
    assert.equal(effects.length, 2);
    assert.equal(effects[1].type, 'withdraw');
    assert.equal(effects[1].reason, 'disposed');
    assert.equal(tracker.pendingCount, 0);
    assert.deepEqual(tracker.snapshot().sessions, []);
  });

  it('sanitizeDetail collapses whitespace and bounds length', () => {
    assert.equal(sanitizeDetail('  a\n\t b  '), 'a b');
    assert.equal(sanitizeDetail('x'.repeat(10), 5), 'xxxx…');
    assert.equal(sanitizeDetail(undefined), '');
  });

  it('seed tracks running status and does not emit notices', () => {
    const { tracker, effects } = make();
    tracker.seed([
      { id: 'a', status: 'running', session: session({}, 'a') },
      { id: 'b', status: 'idle', session: session({ origin: 'subagent', parentSession: 'a', delegationDepth: 1 }, 'b') },
    ]);
    assert.deepEqual(effects, []);
    const snap = tracker.snapshot();
    assert.equal(snap.sessions.find((item) => item.id === 'a')?.status, 'running');
    assert.equal(snap.sessions.find((item) => item.id === 'b')?.status, 'idle');
    assert.equal(tracker.runningChildCount('a'), 0, 'an idle seeded child is not counted as running');
  });

  it('tolerates malformed payloads without throwing', () => {
    const { tracker, effects } = make();
    tracker.seed(null);
    tracker.seed([null, 42, {}]);
    tracker.handleAgentStatus(null);
    tracker.handleAgentStatus({ agent: null });
    tracker.handleAgentDisposed(undefined);
    tracker.handleSessionEvent(null, null);
    tracker.handleSessionEvent({ id: 's' }, { type: 'approval/asked', data: null });
    tracker.handleSessionEvent({ id: 's' }, { type: 'goal/change', data: 'x' });
    tracker.handleSessionEvent({ id: 's' }, { type: 'turn/end', data: null });
    assert.deepEqual(effects, []);
  });
});
