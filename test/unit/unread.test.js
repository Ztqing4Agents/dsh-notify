/**
 * Unit tests for `lib/unread.js`: the unread session ledger behind the macOS menu-bar
 * badge. Pure module, injectable clock.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { UNREAD_LIST_MAX, createUnreadLedger } from '../../lib/unread.js';

/**
 * Create a ledger with a controllable clock.
 * @returns {{ledger: import('../../lib/unread.js').UnreadLedger, tick: (ms?: number) => void, clock: {t: number}}} fixture.
 */
function clocked() {
  const clock = { t: 1000 };
  const ledger = createUnreadLedger({ now: () => clock.t });
  return {
    ledger,
    clock,
    tick(ms = 10) {
      clock.t += ms;
    },
  };
}

describe('unread ledger: recording', () => {
  it('records one entry per session; the same session only counts once', () => {
    const { ledger, tick } = clocked();
    ledger.markUnread({ sessionId: 's1', kind: 'approval', title: 'Build' });
    tick();
    ledger.markUnread({ sessionId: 's1', kind: 'approval', title: 'Build' });
    assert.equal(ledger.count(), 1);
    ledger.markUnread({ sessionId: 's2', kind: 'completed', title: 'Docs' });
    assert.equal(ledger.count(), 2);
    const snap = ledger.getSnapshot();
    assert.equal(snap.count, 2);
    assert.deepEqual(snap.items.map((item) => item.sessionId), ['s2', 's1'], 'newest updatedAt first');
  });

  it('a lower-priority kind never overwrites a higher-priority pending kind of the same session', () => {
    const { ledger, tick } = clocked();
    ledger.markUnread({ sessionId: 's1', kind: 'approval', title: 'Build' });
    tick();
    ledger.markUnread({ sessionId: 's1', kind: 'completed', title: 'Build' });
    assert.equal(ledger.get('s1')?.kind, 'approval');
    ledger.markUnread({ sessionId: 's1', kind: 'failed', title: 'Build' });
    assert.equal(ledger.get('s1')?.kind, 'approval', 'failed is lower than approval');
    assert.equal(ledger.get('s1')?.hasPending, true);
  });

  it('a higher-priority kind raises the kind of a pending entry (input < choice < approval, failed over completed)', () => {
    const { ledger, tick } = clocked();
    ledger.markUnread({ sessionId: 's1', kind: 'input', title: '' });
    tick();
    ledger.markUnread({ sessionId: 's1', kind: 'choice', title: '' });
    assert.equal(ledger.get('s1')?.kind, 'choice');
    tick();
    ledger.markUnread({ sessionId: 's1', kind: 'approval', title: '' });
    assert.equal(ledger.get('s1')?.kind, 'approval');

    ledger.markUnread({ sessionId: 's2', kind: 'completed', title: '' });
    tick();
    ledger.markUnread({ sessionId: 's2', kind: 'failed', title: '' });
    assert.equal(ledger.get('s2')?.kind, 'failed', 'failed outranks completed');
  });

  it('ignores malformed input', () => {
    const { ledger } = clocked();
    for (const input of [null, undefined, {}, { sessionId: '', kind: 'approval' }, { sessionId: 's1', kind: 'bogus' }]) {
      assert.equal(ledger.markUnread(/** @type {never} */ (input)), false);
    }
    assert.equal(ledger.count(), 0);
  });

  it('privacy mode blanks titles (items keep kind and sessionId)', () => {
    const { ledger } = clocked();
    ledger.markUnread({ sessionId: 's1', kind: 'completed', title: 'Secret title' });
    const publicSnap = ledger.getSnapshot(false);
    assert.equal(publicSnap.items[0].title, 'Secret title');
    const privateSnap = ledger.getSnapshot(true);
    assert.equal(privateSnap.items[0].title, '');
    assert.equal(privateSnap.items[0].kind, 'completed');
    assert.equal(privateSnap.items[0].sessionId, 's1');
    assert.equal(privateSnap.count, 1);
  });

  it('caps items at 8 (newest updatedAt first) while count reports the full total', () => {
    const { ledger, tick } = clocked();
    for (let index = 0; index < 12; index += 1) {
      ledger.markUnread({ sessionId: `s${String(index)}`, kind: 'completed', title: `T${String(index)}` });
      tick();
    }
    const snap = ledger.getSnapshot();
    assert.equal(UNREAD_LIST_MAX, 8);
    assert.equal(snap.count, 12);
    assert.equal(snap.items.length, 8);
    assert.deepEqual(snap.items.map((item) => item.sessionId), ['s11', 's10', 's9', 's8', 's7', 's6', 's5', 's4']);
  });
});

describe('unread ledger: clearing rules', () => {
  it('clearPending drops a blocking entry with no attached outcome (no ghost unread)', () => {
    const { ledger } = clocked();
    ledger.markUnread({ sessionId: 's1', kind: 'approval', title: 'Build' });
    assert.equal(ledger.clearPending('s1'), true);
    assert.equal(ledger.get('s1'), undefined, 'the entry is deleted, not retagged to completed');
    assert.equal(ledger.count(), 0);
    assert.equal(ledger.clearPending('s1'), false, 'a removed entry is a no-op');
    assert.equal(ledger.clearOnFocus('s1'), 0);
  });

  it('a completed outcome already attached to a blocking session stays unread after the pending item settles', () => {
    const { ledger, tick } = clocked();
    ledger.markUnread({ sessionId: 's1', kind: 'approval', title: 'Build' });
    tick();
    ledger.markUnread({ sessionId: 's1', kind: 'completed', title: 'Build' });
    assert.equal(ledger.get('s1')?.kind, 'approval', 'pending kind stays');
    ledger.clearPending('s1');
    assert.equal(ledger.count(), 1, 'the finished outcome keeps the session unread');
    assert.equal(ledger.get('s1')?.kind, 'completed');
    assert.equal(ledger.get('s1')?.hasPending, false);
    ledger.clearOnFocus('s1');
    assert.equal(ledger.count(), 0);
  });

  it('a failed notice settles the pending kind to failed', () => {
    const { ledger } = clocked();
    ledger.markUnread({ sessionId: 's1', kind: 'input', title: '' });
    ledger.markUnread({ sessionId: 's1', kind: 'failed', title: '' });
    assert.equal(ledger.get('s1')?.kind, 'input', 'failed is attached without taking over the pending kind');
    ledger.clearPending('s1');
    assert.equal(ledger.get('s1')?.kind, 'failed');
    assert.equal(ledger.count(), 1);
  });

  it('clearOnReturn drops a blocking entry with no attached outcome and keeps an attached one', () => {
    const { ledger } = clocked();
    ledger.markUnread({ sessionId: 's1', kind: 'choice', title: '' });
    assert.equal(ledger.clearOnReturn('s1'), true);
    assert.equal(ledger.get('s1'), undefined, 'no attached outcome: the entry is deleted');
    assert.equal(ledger.count(), 0);
    ledger.markUnread({ sessionId: 's2', kind: 'input', title: '' });
    ledger.markUnread({ sessionId: 's2', kind: 'completed', title: '' });
    assert.equal(ledger.clearOnReturn('s2'), true);
    assert.equal(ledger.get('s2')?.kind, 'completed');
    assert.equal(ledger.get('s2')?.hasPending, false);
    assert.equal(ledger.count(), 1);
  });

  it('clearOnFocus removes the session completely (completed / failed included)', () => {
    const { ledger } = clocked();
    ledger.markUnread({ sessionId: 's1', kind: 'completed', title: '' });
    ledger.markUnread({ sessionId: 's2', kind: 'failed', title: '' });
    assert.equal(ledger.clearOnFocus('s1'), 1);
    assert.equal(ledger.get('s1'), undefined);
    assert.equal(ledger.clearOnFocus('missing'), 1);
  });

  it('clearFinished drops only a finished outcome and leaves a pending entry alone', () => {
    const { ledger } = clocked();
    ledger.markUnread({ sessionId: 's1', kind: 'approval', title: '' });
    assert.equal(ledger.clearFinished('s1'), false, 'a pending entry is not a finished outcome');
    assert.equal(ledger.count(), 1);
    ledger.markUnread({ sessionId: 's1', kind: 'completed', title: '' });
    assert.equal(ledger.clearPending('s1'), true, 'the attached outcome becomes the unread kind');
    assert.equal(ledger.get('s1')?.kind, 'completed');
    assert.equal(ledger.clearFinished('s1'), true);
    assert.equal(ledger.count(), 0);
  });

  it('clearByMuted removes muted sessions only', () => {
    const { ledger } = clocked();
    ledger.markUnread({ sessionId: 's1', kind: 'approval', title: '' });
    ledger.markUnread({ sessionId: 's2', kind: 'completed', title: '' });
    assert.equal(ledger.clearByMuted(['s1']), true);
    assert.equal(ledger.get('s1'), undefined);
    assert.equal(ledger.get('s2')?.kind, 'completed');
    assert.equal(ledger.clearByMuted(['nope']), false);
  });

  it('clearWhenDisabled wipes everything only when the master switch is off', () => {
    const { ledger } = clocked();
    ledger.markUnread({ sessionId: 's1', kind: 'approval', title: '' });
    assert.equal(ledger.clearWhenDisabled(true), false);
    assert.equal(ledger.count(), 1);
    assert.equal(ledger.clearWhenDisabled(false), true);
    assert.equal(ledger.count(), 0);
  });

  it('clearAll wipes every entry and returns the new count', () => {
    const { ledger } = clocked();
    ledger.markUnread({ sessionId: 's1', kind: 'approval', title: '' });
    ledger.markUnread({ sessionId: 's2', kind: 'completed', title: '' });
    assert.equal(ledger.clearAll(), 0);
    assert.equal(ledger.count(), 0);
  });

  it('clearSession removes one session completely and returns the new count', () => {
    const { ledger } = clocked();
    ledger.markUnread({ sessionId: 's1', kind: 'approval', title: '' });
    ledger.markUnread({ sessionId: 's2', kind: 'completed', title: '' });
    assert.equal(ledger.clearSession('s1'), 1);
    assert.equal(ledger.clearSession('s1'), 1);
  });
});

describe('unread ledger: updateTitle', () => {
  it('fills in a title learned after the notice was recorded and notifies listeners', () => {
    const { ledger } = clocked();
    ledger.markUnread({ sessionId: 's1', kind: 'approval', title: '' });
    assert.equal(ledger.get('s1')?.title, '');
    const seen = [];
    const off = ledger.onChange((snap) => seen.push(snap));
    assert.equal(ledger.updateTitle('s1', 'Build session'), true);
    assert.equal(ledger.get('s1')?.title, 'Build session');
    assert.equal(ledger.count(), 1, 'the entry itself stays one entry');
    assert.equal(seen.length, 1);
    assert.equal(seen[0].items[0].title, '', 'change snapshots stay title-free');
    // Re-applying the same title is a no-op (no notify).
    assert.equal(ledger.updateTitle('s1', 'Build session'), false);
    assert.equal(seen.length, 1);
    off();
  });

  it('ignores empty titles and sessions no longer in the ledger', () => {
    const { ledger } = clocked();
    ledger.markUnread({ sessionId: 's1', kind: 'completed', title: '' });
    assert.equal(ledger.updateTitle('s1', ''), false);
    assert.equal(ledger.get('s1')?.title, '');
    assert.equal(ledger.updateTitle('missing', 'Ghost'), false);
    assert.equal(ledger.updateTitle('s1', 'Real title'), true);
    ledger.clearOnFocus('s1');
    assert.equal(ledger.updateTitle('s1', 'Late title'), false, 'a cleared session is not resurrected');
    assert.equal(ledger.get('s1'), undefined);
  });

  it('replaces an existing title when a new non-empty one arrives (e.g. a rename)', () => {
    const { ledger } = clocked();
    ledger.markUnread({ sessionId: 's1', kind: 'failed', title: 'Old' });
    assert.equal(ledger.updateTitle('s1', 'New'), true);
    assert.equal(ledger.get('s1')?.title, 'New');
    assert.equal(ledger.getSnapshot().items[0].title, 'New');
  });
});

describe('unread ledger: change subscription', () => {
  it('notifies listeners on changes and stops after unsubscribe', () => {
    const { ledger } = clocked();
    const seen = [];
    const off = ledger.onChange((snap) => seen.push(snap));
    ledger.markUnread({ sessionId: 's1', kind: 'approval', title: 'Private title' });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].count, 1);
    assert.equal(seen[0].items[0].title, '', 'change snapshots carry no titles (privacy-safe)');
    ledger.clearPending('s1');
    assert.equal(seen.length, 2);
    ledger.clearPending('s1');
    assert.equal(seen.length, 2, 'a no-op mutation does not notify');
    off();
    ledger.clearAll();
    assert.equal(seen.length, 2);
  });

  it('a throwing listener never breaks the ledger or other listeners', () => {
    const { ledger } = clocked();
    let calls = 0;
    ledger.onChange(() => { throw new Error('listener boom'); });
    ledger.onChange(() => { calls += 1; });
    assert.doesNotThrow(() => ledger.markUnread({ sessionId: 's1', kind: 'completed', title: '' }));
    assert.equal(calls, 1);
    assert.equal(ledger.count(), 1);
  });

  it('dispose stops notifications and clears listeners', () => {
    const { ledger } = clocked();
    let calls = 0;
    ledger.onChange(() => { calls += 1; });
    ledger.dispose();
    ledger.markUnread({ sessionId: 's1', kind: 'completed', title: '' });
    assert.equal(calls, 0);
    assert.equal(ledger.count(), 1, 'data stays readable after dispose');
  });
});
