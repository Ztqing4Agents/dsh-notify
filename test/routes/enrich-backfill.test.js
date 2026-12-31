/**
 * Phase 1 round-2 contract tests:
 *   - completed enrichment happens BEFORE publish, bounded by the injected budget: the
 *     first Long-Poll wake carries sessionTitle + detail when sessionQuery is healthy;
 *   - when sessionQuery hangs, the notice is still published (empty strings) once the
 *     budget expires — no unbounded delay, no lost notice, no unhandled rejection even
 *     when the slow reader rejects afterwards;
 *   - high-priority kinds (approval / choice / input / failed) publish immediately even
 *     while sessionQuery hangs, and their events never wait for enrichment;
 *   - goal-phase backfill at startup: a live session whose last logged `goal/change` was
 *     active keeps its intermediate completed turns silent after a restart; stale/closed
 *     goals do not suppress; unreadable logs degrade to null with a reported fault.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ROUTES } from '../../lib/shared/constants.js';
import { call, fakeHost, startRoutes, waitFor } from '../helpers/harness.js';

/**
 * Build a sessionQuery double whose readers are controllable per call.
 * @param {{title?: () => Promise<unknown>, surface?: () => Promise<unknown>}} [impl] - reader implementations.
 * @returns {object} sessionQuery-like object plus call counters.
 */
function queryDouble(impl = {}) {
  const calls = { title: 0, surface: 0 };
  return {
    calls,
    readTitle: async (id) => {
      calls.title += 1;
      if (impl.title !== undefined) return impl.title();
      return { title: `Title of ${id}`, messageSeqs: [], source: { kind: 'fallback' }, eventSeq: 1, updatedAt: 1 };
    },
    readSurface: async () => {
      calls.surface += 1;
      if (impl.surface !== undefined) return impl.surface();
      return { events: [{ type: 'assistant/message', data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '**All done** — see [notes](https://x.y).' }] }, stream: [] } }] };
    },
  };
}

/**
 * @param {string} id - session id.
 * @returns {{id: string, header: {id: string}}} plain session.
 */
const session = (id) => ({ id, header: { id } });
/**
 * @param {number} seq - sequence number.
 * @returns {{type: string, seq: number, time: number, data: object}} completed turn/end event.
 */
const turnEnd = (seq) => ({ type: 'turn/end', seq, time: Date.now(), data: { turn: seq, reason: { kind: 'completed' } } });

describe('completed enrichment: before publish, bounded', () => {
  it('the first wake carries the enriched title and detail when sessionQuery resolves quickly', async () => {
    const fake = fakeHost();
    /** @type {any} */ (fake.ctx).sessionQuery = queryDouble();
    const isolated = await startRoutes({ fake });
    try {
      await isolated.ready;
      const sessionEvent = fake.listeners.get('session/event')?.[0];
      const health0 = (await call(isolated.base, 'GET', ROUTES.health)).body;
      const hanging = call(isolated.base, 'GET', `${ROUTES.events}?after=${String(health0.seq)}&boot=${encodeURIComponent(health0.bootId)}&timeout=25`, { timeoutMs: 8000 });
      await new Promise((resolve) => setTimeout(resolve, 60));
      sessionEvent?.(session('s-1'), turnEnd(1));
      const woken = await hanging;
      assert.equal(woken.body.events.length, 1);
      const event = woken.body.events[0];
      assert.equal(event.sessionTitle, 'Title of s-1');
      assert.equal(event.detail, 'All done — see notes.');
      assert.equal(fake.ctx.sessionQuery.calls.title, 1);
      assert.equal(fake.ctx.sessionQuery.calls.surface, 1);
    } finally {
      await isolated.dispose();
    }
  });

  it('a HANGING sessionQuery degrades to empty strings after the budget and never blocks the notice', async () => {
    const fake = fakeHost();
    let rejectTitle;
    const never = new Promise((_resolve, reject) => { rejectTitle = reject; });
    fake.ctx.sessionQuery = queryDouble({ title: () => never, surface: () => new Promise(() => {}) });
    const isolated = await startRoutes({ fake, timing: { enrichTimeoutMs: 60 } });
    try {
      await isolated.ready;
      const sessionEvent = fake.listeners.get('session/event')?.[0];
      const health0 = (await call(isolated.base, 'GET', ROUTES.health)).body;
      const startedAt = Date.now();
      const hanging = call(isolated.base, 'GET', `${ROUTES.events}?after=${String(health0.seq)}&timeout=25`, { timeoutMs: 8000 });
      await new Promise((resolve) => setTimeout(resolve, 40));
      sessionEvent?.(session('s-slow'), turnEnd(1));
      const woken = await hanging;
      const elapsed = Date.now() - startedAt - 40;
      assert.equal(woken.status, 200);
      assert.equal(woken.body.events.length, 1, 'the notice is still delivered, just unenriched');
      const event = woken.body.events[0];
      assert.equal(event.kind, 'show');
      assert.equal(event.notice, 'completed');
      assert.equal(event.key, 's-slow');
      assert.equal(event.sessionTitle, '', 'sessionTitle is the empty string when enrichment timed out');
      assert.equal(event.detail, '');
      assert.ok(elapsed >= 50, `must wait for the budget before giving up (waited ${String(elapsed)} ms)`);
      assert.ok(elapsed < 400, `must not hang on the stalled reader (waited ${String(elapsed)} ms)`);
      // A late rejection from the source promise must not become an unhandled rejection.
      rejectTitle(new Error('late failure'));
      await new Promise((resolve) => setTimeout(resolve, 20));
      const health = (await call(isolated.base, 'GET', ROUTES.health)).body;
      assert.equal(health.seq, health0.seq + 1);
    } finally {
      await isolated.dispose();
    }
  });

  it('high-priority kinds publish immediately and never wait for enrichment, even with a stalled sessionQuery', async () => {
    const fake = fakeHost();
    fake.ctx.sessionQuery = queryDouble({ title: () => new Promise(() => {}), surface: () => new Promise(() => {}) });
    const isolated = await startRoutes({ fake, timing: { enrichTimeoutMs: 5000 } });
    try {
      await isolated.ready;
      const sessionEvent = fake.listeners.get('session/event')?.[0];
      const health0 = (await call(isolated.base, 'GET', ROUTES.health)).body;
      const startedAt = Date.now();
      sessionEvent?.(session('s-prio'), { type: 'approval/asked', seq: 1, time: Date.now(), data: { id: 'r1', toolName: 'bash', reason: 'run the suite' } });
      const health1 = (await call(isolated.base, 'GET', ROUTES.health)).body;
      assert.equal(health1.seq, health0.seq + 1, 'approval notice must already be published synchronously');
      const poll = await call(isolated.base, 'GET', `${ROUTES.events}?after=${String(health0.seq)}&timeout=25`);
      assert.equal(poll.body.events.length, 1);
      assert.equal(poll.body.events[0].notice, 'approval');
      assert.equal(poll.body.events[0].detail, 'bash · run the suite');
      assert.ok(Date.now() - startedAt < 300, 'approval did not wait for the stalled sessionQuery');
      // The notice itself is synchronous; the unread ledger's title is backfilled by one
      // bounded, fire-and-forget readSessionTitle call (never blocking the notice).
      assert.ok(fake.ctx.sessionQuery.calls.title <= 1, 'at most one async title read for the ledger');

      // A failed turn/end is immediate as well: the pending approval is settled (withdraw)
      // and the failed notice published synchronously, without consulting sessionQuery.
      const t1 = Date.now();
      sessionEvent?.(session('s-prio'), { type: 'turn/end', seq: 2, time: Date.now(), data: { turn: 1, reason: { kind: 'error', error: { message: 'boom', code: 'UNKNOWN' } } } });
      const health2 = (await call(isolated.base, 'GET', ROUTES.health)).body;
      assert.equal(health2.seq, health1.seq + 2, 'withdraw (settled approval) + failed are already published synchronously');
      assert.ok(Date.now() - t1 < 300, 'failed did not wait for the stalled sessionQuery');
      const poll2 = await call(isolated.base, 'GET', `${ROUTES.events}?after=${String(health1.seq)}&timeout=25`);
      assert.deepEqual(poll2.body.events.map((event) => event.kind === 'withdraw' ? `withdraw:${event.reason}` : `show:${event.notice}`), ['withdraw:turn-end', 'show:failed']);
      assert.equal(poll2.body.events[1].detail, 'boom');
    } finally {
      await isolated.dispose();
    }
  });

  it('a stale enriched completed never overwrites a newer same-session notice emitted while it was waiting', async () => {
    const fake = fakeHost();
    let releaseTitle;
    const slowTitle = new Promise((resolve) => { releaseTitle = resolve; });
    fake.ctx.sessionQuery = queryDouble({ title: () => slowTitle, surface: async () => ({ events: [] }) });
    const isolated = await startRoutes({ fake, timing: { enrichTimeoutMs: 400 } });
    try {
      await isolated.ready;
      const sessionEvent = fake.listeners.get('session/event')?.[0];
      const health0 = (await call(isolated.base, 'GET', ROUTES.health)).body;
      const s = session('s-race');
      sessionEvent?.(s, turnEnd(1)); // completed → enrichment begins and waits on slowTitle
      await new Promise((resolve) => setTimeout(resolve, 20));
      sessionEvent?.(s, { type: 'approval/asked', seq: 2, time: Date.now(), data: { id: 'r-race', toolName: 'bash', reason: 'needs approval' } }); // newer effect, synchronous
      const health1 = (await call(isolated.base, 'GET', ROUTES.health)).body;
      assert.equal(health1.seq, health0.seq + 1, 'only the immediate approval is published so far');
      // Let the slow completed finish inside its budget: it must be dropped, not published after the approval.
      releaseTitle({ title: 'Late Title', messageSeqs: [], source: { kind: 'fallback' }, eventSeq: 1, updatedAt: 1 });
      await new Promise((resolve) => setTimeout(resolve, 60));
      const health2 = (await call(isolated.base, 'GET', ROUTES.health)).body;
      assert.equal(health2.seq, health1.seq, 'the stale completed notice was dropped');
      assert.equal(health2.pendingCount, 1, 'the approval remains the active notice');
      const poll = await call(isolated.base, 'GET', `${ROUTES.events}?after=${String(health0.seq)}&timeout=0`);
      assert.deepEqual(poll.body.events.map((event) => event.notice), ['approval']);
      assert.equal(poll.body.events[0].detail, 'bash · needs approval');
    } finally {
      await isolated.dispose();
    }
  });

  it('a goal-complete notice is enriched too (title + reply snippet on the first wake)', async () => {
    const fake = fakeHost();
    fake.ctx.sessionQuery = queryDouble();
    const isolated = await startRoutes({ fake });
    try {
      await isolated.ready;
      const sessionEvent = fake.listeners.get('session/event')?.[0];
      const live = { id: 's-goal', header: { id: 's-goal' } };
      const health0 = (await call(isolated.base, 'GET', ROUTES.health)).body;
      const hanging = call(isolated.base, 'GET', `${ROUTES.events}?after=${String(health0.seq)}&timeout=25`, { timeoutMs: 8000 });
      await new Promise((resolve) => setTimeout(resolve, 50));
      sessionEvent?.(live, { type: 'goal/change', seq: 1, time: Date.now(), data: { kind: 'goal/change', version: 1, operation: 'create', goal: { id: 'g', revision: 1, objective: 'ship it', phase: 'active', maxGoalRounds: 3 }, roundsStarted: 0, createdAt: 1, updatedAt: 2 } });
      sessionEvent?.(live, { type: 'goal/change', seq: 2, time: Date.now(), data: { kind: 'goal/change', version: 1, operation: 'complete', goal: { id: 'g', revision: 2, objective: 'ship it', phase: 'complete', maxGoalRounds: 3 }, roundsStarted: 1, createdAt: 1, updatedAt: 3 } });
      const woken = await hanging;
      assert.equal(woken.body.events.length, 1);
      const event = woken.body.events[0];
      assert.equal(event.notice, 'completed');
      assert.equal(event.source, 'goal');
      assert.equal(event.sessionTitle, 'Title of s-goal');
      assert.equal(event.detail, 'All done — see notes.');
    } finally {
      await isolated.dispose();
    }
  });

  it('a sessionQuery that rejects immediately still yields a published (unenriched) completed notice', async () => {
    const fake = fakeHost();
    fake.ctx.sessionQuery = queryDouble({ title: () => Promise.reject(new Error('nope')), surface: () => Promise.reject(new Error('nope')) });
    const isolated = await startRoutes({ fake });
    try {
      await isolated.ready;
      const sessionEvent = fake.listeners.get('session/event')?.[0];
      const health0 = (await call(isolated.base, 'GET', ROUTES.health)).body;
      sessionEvent?.(session('s-fail'), turnEnd(1));
      const published = await waitFor(async () => (await call(isolated.base, 'GET', ROUTES.health)).body.seq === health0.seq + 1, 2000);
      assert.equal(published, true, 'a rejecting sessionQuery must not drop the completed notice');
      const res = await call(isolated.base, 'GET', `${ROUTES.events}?after=${String(health0.seq)}&timeout=25`);
      assert.equal(res.body.events.length, 1);
      assert.equal(res.body.events[0].notice, 'completed');
      assert.equal(res.body.events[0].sessionTitle, '');
      assert.equal(res.body.events[0].detail, '');
    } finally {
      await isolated.dispose();
    }
  });

  it('without any sessionQuery service the completed notice is published immediately with empty enrichment', async () => {
    const fake = fakeHost();
    const isolated = await startRoutes({ fake });
    try {
      await isolated.ready;
      const sessionEvent = fake.listeners.get('session/event')?.[0];
      const health0 = (await call(isolated.base, 'GET', ROUTES.health)).body;
      const t0 = Date.now();
      sessionEvent?.(session('s-plain'), turnEnd(1));
      const published = await waitFor(async () => (await call(isolated.base, 'GET', ROUTES.health)).body.seq === health0.seq + 1, 1000);
      assert.equal(published, true);
      assert.ok(Date.now() - t0 < 200, 'without sessionQuery the completed notice is published without waiting for any budget');
      const res = await call(isolated.base, 'GET', `${ROUTES.events}?after=${String(health0.seq)}&timeout=25`);
      assert.equal(res.body.events[0].sessionTitle, '');
      assert.equal(res.body.events[0].detail, '');
    } finally {
      await isolated.dispose();
    }
  });
});

describe('startup goal-phase backfill from the session log', () => {
  /**
   * Build a live Session-like double backed by a log array.
   * @param {{id: string, header?: object}} sessionInfo - session identity.
   * @param {object[]} events - log events in seq order (seq 0..n-1).
   * @returns {object} session double with readEvents/seq.
   */
  function liveSession(sessionInfo, events) {
    const header = { id: sessionInfo.id, ...(sessionInfo.header ?? {}) };
    return {
      id: sessionInfo.id,
      header,
      seq: events.length,
      readCount: 0,
      readEvents: async function (fromSeq = 0, toSeqExclusive = events.length) {
        this.readCount += 1;
        return events.slice(fromSeq, toSeqExclusive);
      },
    };
  }

  const goalEvent = (seq, operation, phase) => ({
    type: 'goal/change',
    seq,
    time: 1000 + seq,
    data: {
      kind: 'goal/change',
      version: 1,
      operation,
      goal: { id: 'g1', revision: 1, objective: 'ship', phase, maxGoalRounds: 9 },
      roundsStarted: 0,
      createdAt: 1,
      updatedAt: 2,
    },
  });

  it('after a restart, a log whose last goal/change is active keeps intermediate completed turns silent', async () => {
    const log = [goalEvent(0, 'create', 'active'), turnEnd(1), turnEnd(2), { type: 'step/start', seq: 3, data: {} }];
    const live = liveSession({ id: 'restored-active' }, log);
    const agent = { id: 'restored-active', status: 'idle', session: live };
    const fake = fakeHost({ agents: { list: () => [agent] } });
    const isolated = await startRoutes({ fake });
    try {
      await isolated.ready;
      const sessionEvent = fake.listeners.get('session/event')?.[0];
      const health0 = (await call(isolated.base, 'GET', ROUTES.health)).body;
      sessionEvent?.(live, turnEnd(10));
      // Give the (unenriched, no sessionQuery) delivery a moment; if it were going to
      // publish it would do so immediately. A silent turn publishes nothing at all.
      await new Promise((resolve) => setTimeout(resolve, 50));
      const health1 = (await call(isolated.base, 'GET', ROUTES.health)).body;
      assert.equal(health1.seq, health0.seq, 'the intermediate completed turn of the restored active goal is silent');
      // Leaving active (complete) still announces exactly once.
      sessionEvent?.(live, goalEvent(11, 'complete', 'complete'));
      const health2 = (await call(isolated.base, 'GET', ROUTES.health)).body;
      assert.equal(health2.seq, health1.seq + 1);
      const poll = await call(isolated.base, 'GET', `${ROUTES.events}?after=${String(health1.seq)}&timeout=25`);
      assert.equal(poll.body.events[0].notice, 'completed');
      assert.equal(poll.body.events[0].source, 'goal');
    } finally {
      await isolated.dispose();
    }
  });

  /**
   * Faithful double of the host `SessionQueryEngine` read path (0.4.0-rc.1):
   *   - `listEvents(id)` → ascending records `{ sessionId, seq, type, time, surface }` (no `data`);
   *   - `readEvent({ sessionId, seq, before?, after? })` → `{ session, inheritedEventCount, target,
   *     events, startSeq, endSeq }` where `events` are FULL cloned `SessionEvent`s with `data`;
   *     `before`/`after` must be integers in `0..readWindowMax` (default 50), else it throws
   *     `SESSION_QUERY_INVALID_WINDOW` exactly like `SessionQueryEngine._readWindow`.
   * @param {object[]} log - full events in seq order.
   * @param {{readWindowMax?: number, sessionId?: string, listFails?: boolean, onRead?: (request: {sessionId: string, seq: number, before?: number}) => void, readFails?: () => Error|null}} [options] - double configuration.
   * @returns {object} sessionQuery-like read API.
   */
  function faithfulQuery(log, options = {}) {
    const readWindowMax = options.readWindowMax ?? 50;
    const sessionId = options.sessionId ?? 'persisted-only';
    return {
      listEvents: async () => {
        if (options.listFails === true) throw new Error('index offline');
        return log.map((event) => ({ sessionId, seq: event.seq, type: event.type, time: 1, surface: 'log-only' }));
      },
      readEvent: async (request) => {
        options.onRead?.(request);
        const failure = options.readFails?.();
        if (failure !== undefined && failure !== null) throw failure;
        const before = request.before === undefined ? 0 : request.before;
        const after = request.after === undefined ? 0 : request.after;
        if (!Number.isInteger(before) || before < 0 || before > readWindowMax) {
          throw Object.assign(new Error(`before must be an integer between 0 and ${String(readWindowMax)}`), { code: 'SESSION_QUERY_INVALID_WINDOW' });
        }
        if (!Number.isInteger(after) || after < 0 || after > readWindowMax) {
          throw Object.assign(new Error(`after must be an integer between 0 and ${String(readWindowMax)}`), { code: 'SESSION_QUERY_INVALID_WINDOW' });
        }
        const target = log.find((event) => event.seq === request.seq);
        if (target === undefined) throw Object.assign(new Error(`no event at seq ${String(request.seq)}`), { code: 'SESSION_QUERY_EVENT_NOT_FOUND' });
        const startSeq = Math.max(0, request.seq - before);
        const endSeq = Math.min(log[log.length - 1].seq, request.seq + after);
        const events = log.filter((event) => event.seq >= startSeq && event.seq <= endSeq).map((event) => structuredClone(event));
        return { session: { id: sessionId }, inheritedEventCount: 0, target: structuredClone(target), events, startSeq, endSeq };
      },
    };
  }

  it('the sessionQuery fallback asks readEvent for a legal window (before=49, not 49999) and restores the active phase of a persisted-only session', async () => {
    const log = [goalEvent(0, 'create', 'active'), turnEnd(1)];
    /** @type {object[]} */
    const requests = [];
    const fake = fakeHost({ agents: { list: () => [{ id: 'persisted-only', status: 'idle' }] } });
    fake.ctx.sessionQuery = faithfulQuery(log, { onRead: (request) => requests.push(request) });
    const isolated = await startRoutes({ fake });
    try {
      await isolated.ready;
      assert.deepEqual(requests, [{ sessionId: 'persisted-only', seq: 1, before: 49 }], 'before must stay inside the host readWindowMax (50): 49 preceding + target');
      const health = (await call(isolated.base, 'GET', ROUTES.health)).body;
      assert.deepEqual(health.faults, [], 'no fault: the faithful host contract accepts the window');
      const sessionEvent = fake.listeners.get('session/event')?.[0];
      const health0 = (await call(isolated.base, 'GET', ROUTES.health)).body;
      // sessionQuery here has no readTitle/readSurface, so the completed notice publishes immediately.
      sessionEvent?.({ id: 'persisted-only', header: { id: 'persisted-only' } }, turnEnd(5));
      await new Promise((resolve) => setTimeout(resolve, 40));
      const health1 = (await call(isolated.base, 'GET', ROUTES.health)).body;
      assert.equal(health1.seq, health0.seq, 'the restored active goal silences intermediate completed turns');
    } finally {
      await isolated.dispose();
    }
  });

  it('a deployment with a smaller readWindowMax is handled: SESSION_QUERY_INVALID_WINDOW halves `before` until the host accepts it', async () => {
    const log = [goalEvent(0, 'create', 'active'), turnEnd(1)];
    /** @type {number[]} */
    const tried = [];
    const fake = fakeHost({ agents: { list: () => [{ id: 'persisted-only', status: 'idle' }] } });
    fake.ctx.sessionQuery = faithfulQuery(log, { readWindowMax: 10, onRead: (request) => tried.push(request.before ?? -1) });
    const isolated = await startRoutes({ fake });
    try {
      await isolated.ready;
      // before=49 → INVALID_WINDOW → 24 → INVALID_WINDOW → 12 → INVALID_WINDOW → 6 accepted.
      assert.deepEqual(tried, [49, 24, 12, 6]);
      assert.deepEqual((await call(isolated.base, 'GET', ROUTES.health)).body.faults, []);
      const sessionEvent = fake.listeners.get('session/event')?.[0];
      const health0 = (await call(isolated.base, 'GET', ROUTES.health)).body;
      sessionEvent?.({ id: 'persisted-only', header: { id: 'persisted-only' } }, turnEnd(5));
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.equal((await call(isolated.base, 'GET', ROUTES.health)).body.seq, health0.seq, 'restored via the halved window → still silent');
    } finally {
      await isolated.dispose();
    }
  });

  it('the fallback only sees the trailing readWindowMax events: a goal/change older than the window is NOT restored (and this is reported, not hidden)', async () => {
    // 120 events after the goal/change push it out of the 50-event fallback window.
    const log = [goalEvent(0, 'create', 'active'), ...Array.from({ length: 120 }, (_, index) => turnEnd(index + 1))];
    const fake = fakeHost({ agents: { list: () => [{ id: 'persisted-only', status: 'idle' }] } });
    fake.ctx.sessionQuery = faithfulQuery(log);
    const isolated = await startRoutes({ fake });
    try {
      await isolated.ready;
      const health0 = (await call(isolated.base, 'GET', ROUTES.health)).body;
      assert.deepEqual(health0.faults, [], 'the read itself succeeded; only the phase could not be restored');
      const sessionEvent = fake.listeners.get('session/event')?.[0];
      sessionEvent?.({ id: 'persisted-only', header: { id: 'persisted-only' } }, turnEnd(500));
      const reported = await waitFor(async () => (await call(isolated.base, 'GET', ROUTES.health)).body.seq === health0.seq + 1, 1500);
      assert.equal(reported, true, 'without the goal/change in the 50-event window the phase stays null → completed is not silenced');
    } finally {
      await isolated.dispose();
    }
  });

  it('a live Session readEvents failure falls back to sessionQuery and restores the active phase (intermediate completed silent)', async () => {
    const log = [goalEvent(0, 'create', 'active'), turnEnd(1)];
    let liveReadCalls = 0;
    /** @type {object[]} */
    const requests = [];
    const live = { id: 's-both', header: { id: 's-both' }, seq: log.length, readEvents: async () => { liveReadCalls += 1; throw new Error('detached'); } };
    const fake = fakeHost({ agents: { list: () => [{ id: 's-both', status: 'idle', session: live }] } });
    fake.ctx.sessionQuery = faithfulQuery(log, { sessionId: 's-both', onRead: (request) => requests.push(request) });
    const isolated = await startRoutes({ fake });
    try {
      await isolated.ready;
      assert.equal(liveReadCalls, 1, 'the live read was attempted first');
      assert.deepEqual(requests, [{ sessionId: 's-both', seq: 1, before: 49 }], 'the fallback used a legal window');
      assert.deepEqual((await call(isolated.base, 'GET', ROUTES.health)).body.faults, [], 'fallback succeeded → no unreadable fault');
      const sessionEvent = fake.listeners.get('session/event')?.[0];
      const health0 = (await call(isolated.base, 'GET', ROUTES.health)).body;
      sessionEvent?.(live, turnEnd(3));
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.equal((await call(isolated.base, 'GET', ROUTES.health)).body.seq, health0.seq, 'restored via the sessionQuery fallback → still silent while active');
    } finally {
      await isolated.dispose();
    }
  });

  it('when both the live read and sessionQuery fail the session stays null with an unreadable fault', async () => {
    const log = [goalEvent(0, 'create', 'active')];
    const fake = fakeHost({ agents: { list: () => [{ id: 's-both', status: 'idle', session: { id: 's-both', header: { id: 's-both' }, seq: 1, readEvents: async () => { throw new Error('detached'); } } }] } });
    fake.ctx.sessionQuery = faithfulQuery(log, { sessionId: 's-both', listFails: true });
    const isolated = await startRoutes({ fake });
    try {
      await isolated.ready;
      const health = (await call(isolated.base, 'GET', ROUTES.health)).body;
      assert.ok(health.faults.includes('goal_backfill_unreadable'));
      const sessionEvent = fake.listeners.get('session/event')?.[0];
      const health0 = (await call(isolated.base, 'GET', ROUTES.health)).body;
      sessionEvent?.({ id: 's-both', header: { id: 's-both' } }, turnEnd(3));
      const reported = await waitFor(async () => (await call(isolated.base, 'GET', ROUTES.health)).body.seq === health0.seq + 1, 1500);
      assert.equal(reported, true, 'phase null → the completed turn is not silenced');
    } finally {
      await isolated.dispose();
    }
  });

  it('a non-retryable readEvent error (e.g. EVENT_NOT_FOUND) is not retried with a smaller window', async () => {
    const log = [goalEvent(0, 'create', 'active')];
    /** @type {number[]} */
    const tried = [];
    const fake = fakeHost({ agents: { list: () => [{ id: 'persisted-only', status: 'idle' }] } });
    fake.ctx.sessionQuery = faithfulQuery(log, {
      onRead: (request) => tried.push(request.before ?? -1),
      readFails: () => Object.assign(new Error('no event at seq 99'), { code: 'SESSION_QUERY_EVENT_NOT_FOUND' }),
    });
    const isolated = await startRoutes({ fake });
    try {
      await isolated.ready;
      assert.deepEqual(tried, [49]);
      assert.ok((await call(isolated.base, 'GET', ROUTES.health)).body.faults.includes('goal_backfill_unreadable'));
    } finally {
      await isolated.dispose();
    }
  });

  it('②-B: an agent/created backfill is bounded by goalBackfillTimeoutMs; a never-resolving readEvents records a timeout fault and leaves the session retryable', async () => {
    const log = [goalEvent(0, 'create', 'active'), turnEnd(1)];
    let stall = true;
    let readCalls = 0;
    const live = {
      id: 's-created-stall',
      header: { id: 's-created-stall' },
      seq: log.length,
      readEvents: async function (fromSeq = 0, toSeqExclusive = log.length) {
        readCalls += 1;
        if (stall) return new Promise(() => {});
        return log.slice(fromSeq, toSeqExclusive);
      },
    };
    const fake = fakeHost({ agents: { list: () => [] } });
    const isolated = await startRoutes({ fake, timing: { goalBackfillTimeoutMs: 80 } });
    try {
      await isolated.ready;
      assert.deepEqual((await call(isolated.base, 'GET', ROUTES.health)).body.faults, [], 'nothing scanned at startup (no live agents)');
      const created = fake.listeners.get('agent/created')?.[0];
      const sessionEvent = fake.listeners.get('session/event')?.[0];
      const t0 = Date.now();
      created?.({ agent: { id: 's-created-stall', status: 'running', session: live }, source: 'resume' });
      // The created-triggered read is bounded: the timeout fault must appear promptly.
      const timedOut = await waitFor(async () => (await call(isolated.base, 'GET', ROUTES.health)).body.faults.includes('goal_backfill_timeout'), 1200);
      assert.equal(timedOut, true, 'a stalled agent/created backfill records goal_backfill_timeout');
      assert.ok(Date.now() - t0 >= 60, `the read was given its budget before timing out (${String(Date.now() - t0)} ms)`);
      assert.equal(readCalls, 1);
      assert.equal((await call(isolated.base, 'GET', ROUTES.health)).body.faults.includes('goal_backfill_unreadable'), false);

      // While the phase is still unknown a completed turn is NOT silenced (degraded, not stuck).
      const healthBefore = (await call(isolated.base, 'GET', ROUTES.health)).body;
      sessionEvent?.(live, turnEnd(2));
      const reported = await waitFor(async () => (await call(isolated.base, 'GET', ROUTES.health)).body.seq === healthBefore.seq + 1, 1500);
      assert.equal(reported, true, 'phase stays null after the timeout → the completed turn reports');

      // The stalled attempt did NOT permanently claim the session: a later agent/created retries and restores active.
      stall = false;
      created?.({ agent: { id: 's-created-stall', status: 'running', session: live }, source: 'resume' });
      const retried = await waitFor(() => readCalls >= 2, 1000);
      assert.equal(retried, true, 'a later agent/created for the same session retries the backfill');
      await new Promise((resolve) => setTimeout(resolve, 40));
      const health2 = (await call(isolated.base, 'GET', ROUTES.health)).body;
      sessionEvent?.(live, turnEnd(3));
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.equal((await call(isolated.base, 'GET', ROUTES.health)).body.seq, health2.seq, 'after the successful retry the active goal silences completed turns again');
    } finally {
      await isolated.dispose();
    }
  });

  it('②-B: an agent/created backfill whose read fails records goal_backfill_unreadable and can be retried successfully', async () => {
    const log = [goalEvent(0, 'create', 'active')];
    let fail = true;
    let readCalls = 0;
    const live = {
      id: 's-created-fail',
      header: { id: 's-created-fail' },
      seq: log.length,
      readEvents: async function (fromSeq = 0, toSeqExclusive = log.length) {
        readCalls += 1;
        if (fail) throw new Error('temporarily unreadable');
        return log.slice(fromSeq, toSeqExclusive);
      },
    };
    const fake = fakeHost({ agents: { list: () => [] } });
    const isolated = await startRoutes({ fake, timing: { goalBackfillTimeoutMs: 100 } });
    try {
      await isolated.ready;
      const created = fake.listeners.get('agent/created')?.[0];
      created?.({ agent: { id: 's-created-fail', status: 'idle', session: live }, source: 'resume' });
      const faulted = await waitFor(async () => (await call(isolated.base, 'GET', ROUTES.health)).body.faults.includes('goal_backfill_unreadable'), 1000);
      assert.equal(faulted, true);
      assert.equal((await call(isolated.base, 'GET', ROUTES.health)).body.faults.includes('goal_backfill_timeout'), false);
      fail = false;
      created?.({ agent: { id: 's-created-fail', status: 'idle', session: live }, source: 'resume' });
      assert.equal(await waitFor(() => readCalls >= 2, 1000), true, 'the failed attempt released its slot: a later agent/created retries');
      await new Promise((resolve) => setTimeout(resolve, 40));
      const health0 = (await call(isolated.base, 'GET', ROUTES.health)).body;
      fake.listeners.get('session/event')?.[0]?.(live, turnEnd(5));
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.equal((await call(isolated.base, 'GET', ROUTES.health)).body.seq, health0.seq, 'restored on retry → intermediate completed silent');
    } finally {
      await isolated.dispose();
    }
  });

  it('a successful backfill marks the session done: repeated agent/created does not re-read the log', async () => {
    const log = [goalEvent(0, 'create', 'active')];
    const live = liveSession({ id: 's-done' }, log);
    const fake = fakeHost({ agents: { list: () => [] } });
    const isolated = await startRoutes({ fake });
    try {
      await isolated.ready;
      const created = fake.listeners.get('agent/created')?.[0];
      created?.({ agent: { id: 's-done', status: 'idle', session: live }, source: 'resume' });
      assert.equal(await waitFor(() => live.readCount >= 1, 1000), true);
      await new Promise((resolve) => setTimeout(resolve, 30));
      created?.({ agent: { id: 's-done', status: 'idle', session: live }, source: 'resume' });
      created?.({ agent: { id: 's-done', status: 'idle', session: live }, source: 'resume' });
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.equal(live.readCount, 1, 'a definitively scanned session is not scanned again');
    } finally {
      await isolated.dispose();
    }
  });

  it('a live goal/change observed while the backfill read is in flight is authoritative (stale snapshot does not overwrite it)', async () => {
    let releaseRead;
    const log = [goalEvent(0, 'create', 'active')];
    const live = {
      id: 's-live-wins',
      header: { id: 's-live-wins' },
      seq: 1,
      readEvents: () => new Promise((resolve) => { releaseRead = () => resolve(log); }),
    };
    const fake = fakeHost({ agents: { list: () => [{ id: 's-live-wins', status: 'idle', session: live }] } });
    const isolated = await startRoutes({ fake, timing: { goalBackfillTimeoutMs: 800 } });
    try {
      await waitFor(() => typeof releaseRead === 'function', 1000);
      const sessionEvent = fake.listeners.get('session/event')?.[0];
      // While the log read is pending, the live stream re-activates the goal and then
      // completes it → the closing notice fires. The stale snapshot (still "active")
      // must not overwrite the live state afterwards.
      const health0 = (await call(isolated.base, 'GET', ROUTES.health)).body;
      sessionEvent?.(live, goalEvent(1, 'resume', 'active'));
      sessionEvent?.(live, goalEvent(2, 'complete', 'complete'));
      await new Promise((resolve) => setTimeout(resolve, 20));
      const afterLive = (await call(isolated.base, 'GET', ROUTES.health)).body;
      assert.equal(afterLive.seq, health0.seq + 1, 'live complete published its closing notice');
      releaseRead();
      await isolated.ready;
      await new Promise((resolve) => setTimeout(resolve, 30));
      // The completed turn that closes the goal-owning turn is swallowed once (already
      // announced by the goal-complete notice); the NEXT ordinary completed turn must
      // report — i.e. the stale backfill snapshot (active) did not re-silence the session.
      const health1 = (await call(isolated.base, 'GET', ROUTES.health)).body;
      sessionEvent?.(live, turnEnd(9));
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal((await call(isolated.base, 'GET', ROUTES.health)).body.seq, health1.seq, 'the closing turn/end is swallowed once');
      // Wait out the 2 s burst window opened by the goal-complete notice, so the next
      // completed notice publishes immediately instead of folding into a summary.
      await new Promise((resolve) => setTimeout(resolve, 2100));
      const health2 = (await call(isolated.base, 'GET', ROUTES.health)).body;
      sessionEvent?.(live, turnEnd(10));
      const reported = await waitFor(async () => (await call(isolated.base, 'GET', ROUTES.health)).body.seq === health2.seq + 1, 1500);
      assert.equal(reported, true, 'the stale backfill snapshot (active) did not overwrite the live complete phase');
      const poll = await call(isolated.base, 'GET', `${ROUTES.events}?after=${String(health2.seq)}&timeout=0`);
      assert.equal(poll.body.events[0].notice, 'completed');
      assert.equal(poll.body.events[0].source, 'turn-end');
    } finally {
      await isolated.dispose();
    }
  });

  it('a log whose last goal/change is complete / blocked / paused / cleared is restored accurately (no silent suppression, no re-announcement)', async () => {
    /** @type {[string, object[], boolean, string|null][]} */
    const cases = [
      ['done', [goalEvent(0, 'create', 'active'), goalEvent(1, 'complete', 'complete')], true, 'complete'],
      ['blocked', [goalEvent(0, 'create', 'active'), goalEvent(1, 'block', 'blocked')], true, 'blocked'],
      ['paused', [goalEvent(0, 'create', 'active'), goalEvent(1, 'pause', 'paused')], true, 'paused'],
      ['cleared', [goalEvent(0, 'create', 'active'), { type: 'goal/change', seq: 1, time: 2, data: { kind: 'goal/change', version: 1, operation: 'clear', cleared: { id: 'g1', revision: 2 }, clearedAt: 5 } }], true, null],
      ['no-goal', [{ type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } }], true, null],
    ];
    for (const [id, log, shouldReport, expectedPhase] of cases) {
      const live = liveSession({ id }, log);
      const fake = fakeHost({ agents: { list: () => [{ id, status: 'idle', session: live }] } });
      const isolated = await startRoutes({ fake });
      try {
        await isolated.ready;
        const sessionEvent = fake.listeners.get('session/event')?.[0];
        const health0 = (await call(isolated.base, 'GET', ROUTES.health)).body;
        sessionEvent?.(live, turnEnd(10));
        // completed turns are published only after the enrichment budget (no sessionQuery → immediate).
        const reported = await waitFor(async () => (await call(isolated.base, 'GET', ROUTES.health)).body.seq === health0.seq + 1, 1500);
        assert.equal(reported, shouldReport, `${id}: an ordinary completed turn after restart must report (phase ${String(expectedPhase)})`);
        const poll = await call(isolated.base, 'GET', `${ROUTES.events}?after=${String(health0.seq)}&timeout=25`);
        assert.equal(poll.body.events.length, 1, `${id}: exactly one notice (no re-announcement of the old closing transition)`);
        assert.equal(poll.body.events[0].detail, '', `${id}: ordinary turn notice has no stale goal detail`);
      } finally {
        await isolated.dispose();
      }
    }
  });

  it('a session that becomes live AFTER apply (agent/created: resumed from storage) gets its goal phase backfilled too', async () => {
    const log = [goalEvent(0, 'create', 'active'), turnEnd(1), turnEnd(2)];
    const live = liveSession({ id: 'resumed-later' }, log);
    // Nothing is live at apply time; the host resumes the session afterwards.
    const fake = fakeHost({ agents: { list: () => [] } });
    const isolated = await startRoutes({ fake });
    try {
      await isolated.ready;
      const created = fake.listeners.get('agent/created')?.[0];
      assert.equal(typeof created, 'function', 'the plugin subscribes to agent/created');
      const sessionEvent = fake.listeners.get('session/event')?.[0];
      created?.({ agent: { id: 'resumed-later', status: 'running', session: live }, source: 'resume', signal: new AbortController().signal });
      // The backfill triggered by agent/created is asynchronous: poll the public stream
      // with a completed turn until the phase is known to be active (the turn stays silent).
      const health0 = (await call(isolated.base, 'GET', ROUTES.health)).body;
      let silent = false;
      for (let attempt = 0; attempt < 60 && !silent; attempt += 1) {
        sessionEvent?.(live, turnEnd(50 + attempt));
        await new Promise((resolve) => setTimeout(resolve, 15));
        const health = (await call(isolated.base, 'GET', ROUTES.health)).body;
        const published = health.seq - health0.seq;
        if (published === 0 && live.readCount >= 1) {
          // No sessionQuery → a non-silent completed turn publishes immediately; after 15 ms
          // of silence AND an observed log read, the restored active phase is in effect.
          silent = true;
        }
      }
      assert.equal(silent, true, 'the resumed session\'s active goal must silence its completed turns');
      // Leaving active still announces once with the goal source.
      const healthBefore = (await call(isolated.base, 'GET', ROUTES.health)).body;
      sessionEvent?.(live, goalEvent(200, 'complete', 'complete'));
      const poll = await call(isolated.base, 'GET', `${ROUTES.events}?after=${String(healthBefore.seq)}&timeout=0`);
      assert.equal(poll.body.events.length, 1);
      assert.equal(poll.body.events[0].source, 'goal');
      assert.equal(poll.body.events[0].notice, 'completed');
    } finally {
      await isolated.dispose();
    }
  });

  it('scans only the trailing window: the limit is passed to readEvents as (seq - limit, seq)', async () => {
    const calls = [];
    const events = [goalEvent(0, 'create', 'active'), turnEnd(1)];
    const live = {
      id: 's-limit',
      header: { id: 's-limit' },
      seq: 50000 + events.length,
      readEvents: async (from, to) => {
        calls.push([from, to]);
        return events.filter((event) => event.seq >= from && event.seq < to);
      },
    };
    const fake = fakeHost({ agents: { list: () => [{ id: 's-limit', status: 'idle', session: live }] } });
    const isolated = await startRoutes({ fake });
    try {
      await isolated.ready;
      assert.deepEqual(calls, [[0 + events.length, 50000 + events.length]], 'fromSeq = seq - 50000, toSeqExclusive = seq');
    } finally {
      await isolated.dispose();
    }
  });

  it('an unreadable log degrades to phase null, reports the fault in /health, and leaves the plugin fully working', async () => {
    const broken = {
      id: 's-broken',
      header: { id: 's-broken' },
      seq: 10,
      readEvents: async () => { throw new Error('store offline'); },
    };
    const fake = fakeHost({ agents: { list: () => [{ id: 's-broken', status: 'idle', session: broken }] } });
    const isolated = await startRoutes({ fake });
    try {
      await isolated.ready;
      const health = (await call(isolated.base, 'GET', ROUTES.health)).body;
      assert.ok(health.faults.includes('goal_backfill_unreadable'), `faults: ${JSON.stringify(health.faults)}`);
      const sessionEvent = fake.listeners.get('session/event')?.[0];
      const health0 = (await call(isolated.base, 'GET', ROUTES.health)).body;
      sessionEvent?.(broken, turnEnd(10));
      const reported = await waitFor(async () => (await call(isolated.base, 'GET', ROUTES.health)).body.seq === health0.seq + 1, 1500);
      assert.equal(reported, true, 'turns still report normally on a session whose log could not be read');
    } finally {
      await isolated.dispose();
    }
  });

  it('a stalled log read is bounded by goalBackfillTimeoutMs: apply returns, /health answers, and a timeout fault is reported', async () => {
    const stalled = { id: 's-stall', header: { id: 's-stall' }, seq: 5, readEvents: () => new Promise(() => {}) };
    const fake = fakeHost({ agents: { list: () => [{ id: 's-stall', status: 'running', session: stalled }] } });
    const startedAt = Date.now();
    const isolated = await startRoutes({ fake, timing: { goalBackfillTimeoutMs: 80 } });
    try {
      assert.ok(Date.now() - startedAt < 300, 'apply/route start is not blocked by the stalled log read');
      const early = await call(isolated.base, 'GET', ROUTES.health);
      assert.equal(early.status, 200, '/health answers while the backfill is still waiting');
      await isolated.ready;
      const after = Date.now() - startedAt;
      assert.ok(after < 1000, `backfill pass is bounded (took ${String(after)} ms)`);
      const health = (await call(isolated.base, 'GET', ROUTES.health)).body;
      assert.ok(health.faults.includes('goal_backfill_timeout'), `faults: ${JSON.stringify(health.faults)}`);
    } finally {
      await isolated.dispose();
    }
  });

  it('backfill only scans top-level sessions, not subagents, and skips a session without a live Session object', async () => {
    const top = liveSession({ id: 'top-1' }, [goalEvent(0, 'create', 'active')]);
    const child = liveSession({ id: 'child-1', header: { origin: 'subagent', parentSession: 'top-1', delegationDepth: 1 } }, [goalEvent(0, 'create', 'active')]);
    const fake = fakeHost({ agents: { list: () => [{ id: 'top-1', status: 'idle', session: top }, { id: 'child-1', status: 'idle', session: child }] } });
    const isolated = await startRoutes({ fake });
    try {
      await isolated.ready;
      const health = (await call(isolated.base, 'GET', ROUTES.health)).body;
      assert.deepEqual(health.faults, [], 'no faults when both logs are readable');
      const sessionEvent = fake.listeners.get('session/event')?.[0];
      const health0 = (await call(isolated.base, 'GET', ROUTES.health)).body;
      // subagent turn/end (completed) stays silent; its parent's completed turn reports because its own log's goal is active → silent, then leaving active reports.
      sessionEvent?.(child, turnEnd(5));
      sessionEvent?.(top, turnEnd(6));
      sessionEvent?.(top, goalEvent(7, 'complete', 'complete'));
      const poll = await waitFor(async () => (await call(isolated.base, 'GET', ROUTES.events + `?after=${String(health0.seq)}&timeout=0`)).body.events.length > 0, 1500);
      assert.equal(poll, true);
      const res = await call(isolated.base, 'GET', `${ROUTES.events}?after=${String(health0.seq)}&timeout=0`);
      const notices = res.body.events.filter((event) => event.kind === 'show');
      assert.equal(notices.length, 1, 'only the goal-complete notice');
      assert.equal(notices[0].source, 'goal');
      assert.equal(notices[0].sessionId, 'top-1');
    } finally {
      await isolated.dispose();
    }
  });
});
