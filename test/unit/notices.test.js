/**
 * NoticeQueue: single-notice de-duplication, 2 s burst folding (fake clock),
 * high-priority immediacy, auto-withdraw, 100-entry ring, monotonic seq, bootId.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { NoticeQueue, isNoticeAllowed, isUnreadAllowed } from '../../lib/notices.js';
import { BURST_WINDOW_MS, RING_CAPACITY, TAG_PREFIX } from '../../lib/shared/constants.js';

/**
 * Fake clock with manual timers.
 * @returns {{now: () => number, setTimer: (fn: () => void, ms: number) => unknown, advance: (ms: number) => void, pendingTimers: () => number}} clock.
 */
function fakeClock() {
  let now = 1_000_000;
  let nextId = 1;
  /** @type {Map<number, {at: number, fn: () => void}>} */
  const timers = new Map();
  return {
    now: () => now,
    setTimer: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    advance: (ms) => {
      const target = now + ms;
      for (;;) {
        /** @type {{id: number, at: number, fn: () => void}|null} */
        let due = null;
        for (const [id, timer] of timers) {
          if (timer.at > target) continue;
          if (due === null || timer.at < due.at) due = { id, at: timer.at, fn: timer.fn };
        }
        if (due === null) break;
        timers.delete(due.id);
        now = due.at;
        due.fn();
      }
      now = target;
    },
    pendingTimers: () => timers.size,
  };
}

/**
 * @param {object} [settings] - settings returned by getSettings.
 * @returns {{queue: NoticeQueue, clock: ReturnType<typeof fakeClock>, settings: {value: Record<string, any>}}} queue on a fake clock.
 */
function make(settings = {}) {
  const clock = fakeClock();
  const state = { value: { enabled: true, events: { approval: true, choice: true, input: true, failed: true, completed: true, burst: true }, muteSubagents: true, muteEnabled: true, mutedSessionIds: [], ...settings } };
  const queue = new NoticeQueue({
    bootId: 'boot-A',
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: (handle) => { void handle; },
    getSettings: () => state.value,
  });
  return { queue, clock, settings: state };
}

describe('NoticeQueue: single notice per session', () => {
  it('uses key = sessionId and tag = dsh-notify:<sessionId>', () => {
    const { queue } = make();
    const event = queue.show({ sessionId: 'sess-1', kind: 'approval', detail: 'bash · run' });
    assert.equal(event.key, 'sess-1');
    assert.equal(event.tag, `${TAG_PREFIX}sess-1`);
    assert.equal(event.tag, 'dsh-notify:sess-1');
    assert.equal(event.notice, 'approval');
    assert.equal(event.detail, 'bash · run');
    assert.equal(queue.currentSeq, 1);
  });

  it('a second notice for the same session replaces the active entry (same key and tag)', () => {
    const { queue } = make();
    queue.show({ sessionId: 'sess-1', kind: 'approval', detail: 'first' });
    queue.show({ sessionId: 'sess-1', kind: 'failed', detail: 'second' });
    const active = queue.activeNotices();
    assert.equal(active.length, 1);
    assert.equal(active[0].notice, 'failed');
    assert.equal(active[0].tag, 'dsh-notify:sess-1');
    assert.equal(queue.currentSeq, 2);
  });

  it('pendingCount counts only blocking kinds across sessions', () => {
    const { queue } = make();
    queue.show({ sessionId: 'a', kind: 'approval' });
    queue.show({ sessionId: 'b', kind: 'choice' });
    queue.show({ sessionId: 'c', kind: 'input' });
    assert.equal(queue.pendingCount, 3);
    queue.withdraw('a', 'decided');
    assert.equal(queue.pendingCount, 2);
    queue.show({ sessionId: 'd', kind: 'completed' });
    queue.show({ sessionId: 'e', kind: 'failed' });
    assert.equal(queue.pendingCount, 2);
  });
});

describe('NoticeQueue: high-priority kinds are never delayed', () => {
  for (const kind of ['approval', 'choice', 'input', 'failed']) {
    it(`${kind} publishes synchronously with the full detail`, () => {
      const { queue } = make();
      const event = queue.show({ sessionId: 's', kind, detail: 'detail text' });
      assert.notEqual(event, null);
      assert.equal(event?.detail, 'detail text');
      assert.equal(queue.currentSeq, 1);
      assert.equal(queue.burstOpen, false);
    });
  }
});

describe('NoticeQueue: 2 s burst folding', () => {
  it('default burst window is 2000 ms', () => {
    assert.equal(BURST_WINDOW_MS, 2000);
  });

  it('first completion is immediate; later completions inside the window fold into one summary published when the window closes', () => {
    const { queue, clock } = make();
    const first = queue.show({ sessionId: 'a', kind: 'completed', detail: 'first done' });
    assert.notEqual(first, null);
    assert.equal(first?.notice, 'completed');
    assert.equal(first?.key, 'a');
    assert.equal(queue.burstOpen, true);
    clock.advance(500);
    assert.equal(queue.show({ sessionId: 'b', kind: 'completed' }), null);
    clock.advance(500);
    assert.equal(queue.show({ sessionId: 'c', kind: 'completed' }), null);
    assert.equal(queue.currentSeq, 1, 'folded completions do not publish yet');
    clock.advance(999);
    assert.equal(queue.currentSeq, 1, 'still inside the 2 s window');
    clock.advance(1);
    assert.equal(queue.burstOpen, false);
    assert.equal(queue.currentSeq, 2);
    const summary = queue.eventsSince(1)[0];
    assert.equal(summary.kind, 'show');
    if (summary.kind !== 'show') return;
    assert.equal(summary.key, 'summary');
    assert.equal(summary.tag, 'dsh-notify:summary');
    assert.equal(summary.notice, 'completed');
    assert.equal(summary.meta.summaryCount, '2');
    assert.equal(summary.source, 'burst');
  });

  it('a burst with no later completions publishes nothing when the window closes', () => {
    const { queue, clock } = make();
    queue.show({ sessionId: 'a', kind: 'completed' });
    clock.advance(2000);
    assert.equal(queue.currentSeq, 1);
    assert.equal(queue.burstOpen, false);
  });

  it('the summary counts distinct sessions folded after the immediate first one (a repeat of one session counts once; the immediate session is not counted again)', () => {
    const { queue, clock } = make();
    queue.show({ sessionId: 'a', kind: 'completed' });
    queue.show({ sessionId: 'b', kind: 'completed' });
    queue.show({ sessionId: 'b', kind: 'completed' });
    clock.advance(2000);
    const summary = queue.eventsSince(1)[0];
    assert.equal(summary.kind, 'show');
    if (summary.kind === 'show') {
      assert.equal(summary.meta.summaryCount, '1');
      assert.equal(summary.sessionId, 'b', 'summary is keyed by the first folded session');
    }
  });

  it('approval / failed arriving inside the burst window publish immediately and do not join or reset the burst', () => {
    const { queue, clock } = make();
    const first = queue.show({ sessionId: 'a', kind: 'completed' });
    assert.notEqual(first, null);
    clock.advance(200);
    queue.show({ sessionId: 'b', kind: 'completed' });
    const approval = queue.show({ sessionId: 'c', kind: 'approval', detail: 'bash · rm -rf' });
    assert.notEqual(approval, null);
    assert.equal(approval?.notice, 'approval');
    assert.equal(queue.currentSeq, 2);
    const failed = queue.show({ sessionId: 'd', kind: 'failed', detail: 'boom' });
    assert.notEqual(failed, null);
    assert.equal(queue.currentSeq, 3);
    clock.advance(1500);
    queue.show({ sessionId: 'e', kind: 'completed' });
    clock.advance(300);
    assert.equal(queue.burstOpen, false);
    assert.equal(queue.currentSeq, 4);
    const summary = queue.eventsSince(3)[0];
    assert.equal(summary.kind, 'show');
    if (summary.kind === 'show') assert.equal(summary.meta.summaryCount, '2');
  });

  it('after the window closes a new completion starts a fresh burst and is immediate again', () => {
    const { queue, clock } = make();
    queue.show({ sessionId: 'a', kind: 'completed' });
    clock.advance(2000);
    const next = queue.show({ sessionId: 'b', kind: 'completed' });
    assert.notEqual(next, null);
    assert.equal(next?.key, 'b');
    assert.equal(queue.burstOpen, true);
  });

  it('a later burst summary replaces the previous summary active entry but leaves other active sessions alone', () => {
    const { queue, clock } = make();
    queue.show({ sessionId: 'a', kind: 'completed' });
    queue.show({ sessionId: 'b', kind: 'completed' });
    clock.advance(2000);
    const firstSummary = queue.eventsSince(1)[0];
    assert.equal(firstSummary.kind, 'show');
    if (firstSummary.kind === 'show') assert.equal(firstSummary.key, 'summary');
    clock.advance(10);
    const c = queue.show({ sessionId: 'c', kind: 'completed' });
    assert.notEqual(c, null);
    queue.show({ sessionId: 'd', kind: 'completed' });
    queue.show({ sessionId: 'e', kind: 'completed' });
    clock.advance(2000);
    const active = queue.activeNotices().map((item) => `${item.key}:${item.notice}:${item.seq}`).sort();
    const summaryNow = queue.activeNotices().find((item) => item.key === 'summary');
    assert.equal(summaryNow?.meta.summaryCount, '2');
    assert.deepEqual(active, [
      'a:completed:1',
      `c:completed:${String(c?.seq)}`,
      `summary:completed:${String(summaryNow?.seq)}`,
    ].sort());
  });

  it('test notices bypass burst folding and settings', () => {
    const { queue, clock, settings } = make();
    settings.value = { ...settings.value, enabled: false };
    const first = queue.show({ sessionId: 'dsh-notify-test', kind: 'completed', test: true });
    assert.notEqual(first, null);
    assert.equal(queue.burstOpen, false);
    const second = queue.show({ sessionId: 'dsh-notify-test', kind: 'completed', test: true });
    assert.notEqual(second, null);
    clock.advance(3000);
    assert.equal(queue.burstOpen, false);
  });
});

describe('NoticeQueue: auto-withdraw', () => {
  it('withdraw emits once for an active session, clears it, and is a no-op otherwise', () => {
    const { queue } = make();
    queue.show({ sessionId: 's', kind: 'approval' });
    const withdraw = queue.withdraw('s', 'decided');
    assert.notEqual(withdraw, null);
    assert.equal(withdraw?.kind, 'withdraw');
    assert.equal(withdraw?.key, 's');
    assert.equal(withdraw?.tag, 'dsh-notify:s');
    assert.equal(withdraw?.reason, 'decided');
    assert.equal(queue.withdraw('s', 'again'), null);
    assert.equal(queue.withdraw('never-shown', 'settled'), null);
    assert.equal(queue.currentSeq, 2);
    assert.equal(queue.pendingCount, 0);
  });

  it('a failed notice can be withdrawn too', () => {
    const { queue } = make();
    queue.show({ sessionId: 's', kind: 'failed' });
    assert.equal(queue.withdraw('s')?.reason, 'settled');
  });
});

describe('NoticeQueue: ring buffer and sequence', () => {
  it('keeps the latest 100 events while seq keeps increasing monotonically', () => {
    const { queue } = make();
    for (let index = 1; index <= 130; index += 1) {
      queue.show({ sessionId: `s${String(index)}`, kind: index % 2 === 0 ? 'approval' : 'failed', detail: `n${String(index)}` });
    }
    assert.equal(queue.currentSeq, 130);
    assert.equal(RING_CAPACITY, 100);
    assert.equal(queue.ringSize, 100);
    const since = queue.eventsSince(0);
    assert.equal(since.length, 100);
    assert.equal(since[0].seq, 31);
    assert.equal(since[99].seq, 130);
    const seqs = since.map((event) => event.seq);
    for (let index = 1; index < seqs.length; index += 1) assert.ok(seqs[index] > seqs[index - 1], 'seq strictly increasing');
  });

  it('eventsSince returns only events after the cursor', () => {
    const { queue } = make();
    queue.show({ sessionId: 'a', kind: 'approval' });
    queue.show({ sessionId: 'b', kind: 'failed' });
    queue.broadcastSettings({ enabled: true });
    assert.deepEqual(queue.eventsSince(1).map((event) => event.seq), [2, 3]);
    assert.deepEqual(queue.eventsSince(3), []);
    assert.deepEqual(queue.eventsSince(99), [], 'a cursor ahead of currentSeq yields nothing');
  });

  it('settings broadcasts are stream events carrying the settings document', () => {
    const { queue } = make();
    const event = queue.broadcastSettings({ enabled: false });
    assert.equal(event.kind, 'settings');
    assert.equal(event.seq, 1);
    assert.deepEqual(event.settings, { enabled: false });
  });

  it('assigns seq and time on every event', () => {
    const { queue, clock } = make();
    queue.show({ sessionId: 's', kind: 'approval' });
    clock.advance(1234);
    queue.withdraw('s', 'decided');
    const [show, withdraw] = queue.eventsSince(0);
    assert.equal(show.seq, 1);
    assert.equal(withdraw.seq, 2);
    assert.equal(withdraw.time - show.time, 1234);
  });
});

describe('NoticeQueue: bootId', () => {
  it('carries the boot identity in every payload and exposes it', () => {
    const { queue } = make();
    assert.equal(queue.bootId, 'boot-A');
    return queue.waitForEvents({ after: 0, timeoutMs: 0 }).then((payload) => {
      assert.equal(payload?.bootId, 'boot-A');
    });
  });

  it('two boots produce independent sequences starting from zero', async () => {
    const first = make();
    first.queue.show({ sessionId: 's', kind: 'approval' });
    first.queue.show({ sessionId: 's', kind: 'failed' });
    const second = new NoticeQueue({ bootId: 'boot-B' });
    assert.equal(second.currentSeq, 0);
    assert.equal(second.eventsSince(0).length, 0);
    const payload = await second.waitForEvents({ after: 0, timeoutMs: 0 });
    assert.equal(payload?.bootId, 'boot-B');
    assert.equal(payload?.seq, 0);
    assert.deepEqual(payload?.events, []);
    second.show({ sessionId: 's', kind: 'approval' });
    assert.equal(second.currentSeq, 1);
    assert.equal(first.queue.currentSeq, 2);
  });
});

describe('NoticeQueue: settings filter', () => {
  it('filters disabled kinds, disabled master switch, muted sessions and subagents', () => {
    const { queue, settings } = make();
    settings.value.events.completed = false;
    assert.equal(queue.show({ sessionId: 'a', kind: 'completed' }), null);
    assert.equal(queue.burstOpen, false);
    settings.value.events.completed = true;
    assert.equal(queue.show({ sessionId: 'a', kind: 'approval', subagent: true }), null);
    settings.value.muteSubagents = false;
    assert.notEqual(queue.show({ sessionId: 'a', kind: 'approval', subagent: true }), null);
    settings.value.mutedSessionIds = ['muted'];
    assert.equal(queue.show({ sessionId: 'muted', kind: 'approval' }), null);
    settings.value.enabled = false;
    assert.equal(queue.show({ sessionId: 'b', kind: 'failed' }), null);
    assert.equal(queue.currentSeq, 1);
  });

  it('isNoticeAllowed tolerates partial settings', () => {
    assert.equal(isNoticeAllowed({}, { sessionId: 's', kind: 'completed' }), true);
    assert.equal(isNoticeAllowed({ events: { completed: false } }, { sessionId: 's', kind: 'completed' }), false);
    assert.equal(isNoticeAllowed({ muteSubagents: true }, { sessionId: 's', kind: 'completed', subagent: true }), false);
  });

  it('events.burst=false publishes every completion individually (no folding, no summary)', () => {
    const { queue, clock, settings } = make();
    settings.value.events.burst = false;
    const first = queue.show({ sessionId: 'a', kind: 'completed' });
    const second = queue.show({ sessionId: 'b', kind: 'completed' });
    const third = queue.show({ sessionId: 'c', kind: 'completed' });
    assert.notEqual(first, null);
    assert.notEqual(second, null);
    assert.notEqual(third, null);
    assert.equal(queue.burstOpen, false);
    clock.advance(10_000);
    assert.equal(queue.currentSeq, 3);
    assert.equal(queue.eventsSince(0).filter((event) => event.key === 'summary').length, 0);
  });
});

describe('NoticeQueue: waitForEvents', () => {
  it('returns immediately when events are already buffered after the cursor', async () => {
    const { queue } = make();
    queue.show({ sessionId: 'a', kind: 'approval' });
    queue.show({ sessionId: 'b', kind: 'failed' });
    const payload = await queue.waitForEvents({ after: 0, timeoutMs: 25000 });
    assert.equal(payload?.seq, 2);
    assert.equal(payload?.pendingCount, 1);
    assert.deepEqual(payload?.events.map((event) => event.seq), [1, 2]);
  });

  it('resolves immediately with an empty array when timeoutMs is zero and nothing is buffered', async () => {
    const { queue } = make();
    const payload = await queue.waitForEvents({ after: 0, timeoutMs: 0 });
    assert.deepEqual(payload, { bootId: 'boot-A', seq: 0, pendingCount: 0, events: [] });
  });

  it('hangs until an event is published, then wakes with just that event', async () => {
    const { queue } = make();
    let resolved = null;
    const pending = queue.waitForEvents({ after: 0, timeoutMs: 25000 }).then((payload) => { resolved = payload; return payload; });
    await Promise.resolve();
    assert.equal(queue.waiterCount, 1);
    assert.equal(resolved, null);
    queue.show({ sessionId: 'a', kind: 'approval' });
    const payload = await pending;
    assert.equal(queue.waiterCount, 0);
    assert.deepEqual(payload?.events.map((event) => event.seq), [1]);
    assert.equal(payload?.pendingCount, 1);
  });

  it('a waiter with an older cursor receives every buffered event after it when woken', async () => {
    const { queue } = make();
    queue.show({ sessionId: 'a', kind: 'approval' });
    const pending = queue.waitForEvents({ after: 1, timeoutMs: 25000 });
    await Promise.resolve();
    queue.show({ sessionId: 'a', kind: 'failed' });
    const payload = await pending;
    assert.deepEqual(payload?.events.map((event) => event.seq), [2]);
  });

  it('an abort resolves null and removes the waiter', async () => {
    const { queue } = make();
    const controller = new AbortController();
    const pending = queue.waitForEvents({ after: 0, timeoutMs: 25000, signal: controller.signal });
    await Promise.resolve();
    assert.equal(queue.waiterCount, 1);
    controller.abort();
    assert.equal(await pending, null);
    assert.equal(queue.waiterCount, 0);
  });

  it('timeout is controlled by the injected timer', async () => {
    const clock = fakeClock();
    const queue = new NoticeQueue({
      bootId: 'b',
      now: clock.now,
      setTimer: (fn, ms) => {
        // Wrap the fake timer so the test can observe the requested delay.
        requested.push(ms);
        return clock.setTimer(fn, ms);
      },
    });
    /** @type {number[]} */
    const requested = [];
    let settled = false;
    const pending = queue.waitForEvents({ after: 0, timeoutMs: 25000 }).then((payload) => { settled = true; return payload; });
    await Promise.resolve();
    assert.deepEqual(requested, [25000]);
    clock.advance(24999);
    await Promise.resolve();
    assert.equal(settled, false);
    clock.advance(1);
    const payload = await pending;
    assert.equal(settled, true);
    assert.deepEqual(payload?.events, []);
    assert.equal(queue.waiterCount, 0);
  });

  it('amend updates a published show event still in the ring and leaves others alone', () => {
    const { queue } = make();
    const event = queue.show({ sessionId: 'a', kind: 'completed', detail: '' });
    assert.equal(queue.amend(event.seq, { sessionTitle: 'Fix login', detail: 'done now' }), true);
    const stored = queue.eventsSince(0)[0];
    assert.equal(stored.kind, 'show');
    if (stored.kind === 'show') {
      assert.equal(stored.sessionTitle, 'Fix login');
      assert.equal(stored.detail, 'done now');
    }
    assert.equal(queue.amend(999, { detail: 'x' }), false);
  });

  it('dispose resolves every waiter with null', async () => {
    const { queue } = make();
    const pending = queue.waitForEvents({ after: 0, timeoutMs: 25000 });
    await Promise.resolve();
    queue.dispose();
    assert.equal(await pending, null);
    assert.equal(queue.waiterCount, 0);
  });
});

describe('notices: isNoticeAllowed / isUnreadAllowed decoupled master switches', () => {
  it('isNoticeAllowed consults the desktop-popup master switch `enabled`', () => {
    const notice = { sessionId: 'sess-a', kind: 'approval' };
    assert.equal(isNoticeAllowed({ enabled: true }, notice), true);
    assert.equal(isNoticeAllowed({ enabled: false }, notice), false);
    assert.equal(isNoticeAllowed({}, notice), true, 'a missing master switch defaults to allowed');
    assert.equal(isNoticeAllowed(null, notice), true, 'a non-object settings value never suppresses');
  });

  it('isNoticeAllowed ignores menubarEnabled: the two switches are independent', () => {
    const notice = { sessionId: 'sess-a', kind: 'completed' };
    assert.equal(isNoticeAllowed({ enabled: true, menubarEnabled: false }, notice), true);
    assert.equal(isNoticeAllowed({ enabled: false, menubarEnabled: true }, notice), false);
  });

  it('isUnreadAllowed consults menubarEnabled and ignores the popup master switch', () => {
    const notice = { sessionId: 'sess-a', kind: 'approval' };
    assert.equal(isUnreadAllowed({ menubarEnabled: true }, notice), true);
    assert.equal(isUnreadAllowed({ menubarEnabled: false }, notice), false);
    assert.equal(isUnreadAllowed({}, notice), true, 'a missing menubarEnabled defaults to allowed');
    assert.equal(isUnreadAllowed({ enabled: false, menubarEnabled: true }, notice), true, 'popups off keeps the ledger counting');
    assert.equal(isUnreadAllowed({ enabled: true, menubarEnabled: false }, notice), false);
    assert.equal(isUnreadAllowed(null, notice), true);
  });

  it('both gates share the per-kind, muted-session and subagent rules', () => {
    const cases = [
      [{ events: { approval: false }, enabled: true, menubarEnabled: true }, { sessionId: 's', kind: 'approval' }, false],
      [{ events: { approval: true }, enabled: true, menubarEnabled: true }, { sessionId: 's', kind: 'approval' }, true],
      [{ events: { completed: false }, enabled: true, menubarEnabled: true }, { sessionId: 's', kind: 'completed' }, false],
      [{ mutedSessionIds: ['muted'], enabled: true, menubarEnabled: true }, { sessionId: 'muted', kind: 'failed' }, false],
      [{ mutedSessionIds: ['muted'], enabled: true, menubarEnabled: true }, { sessionId: 'other', kind: 'failed' }, true],
      [{ muteSubagents: true, enabled: true, menubarEnabled: true }, { sessionId: 's', kind: 'approval', subagent: true }, false],
      [{ muteSubagents: false, enabled: true, menubarEnabled: true }, { sessionId: 's', kind: 'approval', subagent: true }, true],
      [{ muteSubagents: true, enabled: true, menubarEnabled: true }, { sessionId: 's', kind: 'approval' }, true],
    ];
    for (const [settings, notice, expected] of cases) {
      assert.equal(isNoticeAllowed(settings, notice), expected, `isNoticeAllowed ${JSON.stringify(notice)}`);
      assert.equal(isUnreadAllowed(settings, notice), expected, `isUnreadAllowed ${JSON.stringify(notice)}`);
    }
  });

  it('muteEnabled:false lifts the mutedSessionIds filter for both gates but keeps the other gates', () => {
    const muted = { sessionId: 'muted', kind: 'failed' };
    const base = { enabled: true, menubarEnabled: true, mutedSessionIds: ['muted'] };
    assert.equal(isNoticeAllowed({ ...base, muteEnabled: true }, muted), false);
    assert.equal(isUnreadAllowed({ ...base, muteEnabled: true }, muted), false);
    assert.equal(isNoticeAllowed({ ...base, muteEnabled: false }, muted), true, 'muting off: the muted id is no longer filtered');
    assert.equal(isUnreadAllowed({ ...base, muteEnabled: false }, muted), true, 'muting off: the muted id reaches the unread ledger');
    assert.equal(isNoticeAllowed(base, muted), false, 'a missing muteEnabled defaults to honouring the list');
    assert.equal(isUnreadAllowed(base, muted), false, 'a missing muteEnabled defaults to honouring the list');
    assert.equal(isNoticeAllowed({ ...base, muteEnabled: false, events: { failed: false } }, muted), false, 'the per-kind gate still applies');
    assert.equal(isNoticeAllowed({ ...base, muteEnabled: false, enabled: false }, muted), false, 'the popup master switch still applies');
    assert.equal(isUnreadAllowed({ ...base, muteEnabled: false, menubarEnabled: false }, muted), false, 'the menubar master switch still applies');
    assert.equal(isNoticeAllowed({ ...base, muteEnabled: false, muteSubagents: true }, { sessionId: 'muted', kind: 'failed', subagent: true }), false, 'the subagent gate still applies');
    // Turning muting off never filters a session that is not on the list either way.
    assert.equal(isNoticeAllowed({ ...base, muteEnabled: false }, { sessionId: 'other', kind: 'failed' }), true);
  });

  it('NoticeQueue.show honours the mutedSessionIds list only while muteEnabled is on', () => {
    const { queue, settings } = make({ mutedSessionIds: ['muted'] });
    assert.equal(queue.show({ sessionId: 'muted', kind: 'failed' }), null, 'muteEnabled defaults to true: the muted list filters');
    assert.equal(queue.currentSeq, 0);
    settings.value.muteEnabled = false;
    const shown = queue.show({ sessionId: 'muted', kind: 'failed' });
    assert.notEqual(shown, null, 'muting off: the muted session notifies again');
    assert.equal(queue.currentSeq, 1);
    assert.equal(queue.activeNotices().length, 1);
  });

  it('turning the popup switch off suppresses queue.show while menubarEnabled=false never does', () => {
    const { queue, settings } = make();
    settings.value.enabled = false;
    assert.equal(queue.show({ sessionId: 'sess-a', kind: 'approval' }), null, 'popups off: the notice is not published');
    assert.equal(queue.currentSeq, 0);
    settings.value.enabled = true;
    settings.value.menubarEnabled = false;
    const shown = queue.show({ sessionId: 'sess-a', kind: 'approval' });
    assert.notEqual(shown, null, 'menu-bar switch off must not suppress the desktop popup');
    assert.equal(queue.currentSeq, 1);
    assert.equal(queue.activeNotices().length, 1);
  });
});
