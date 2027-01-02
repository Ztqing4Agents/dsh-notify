import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ACTIVITY_EVENTS,
  ACTIVITY_THROTTLE_MS,
  completedAllowed,
  createAttentionGate,
  decideNotice,
  MS_PER_MINUTE,
  suppressionReason,
} from '../../src/client/domains/delivery/attention-gate.ts';
import { fakeClock, makeSettings } from './helpers.mjs';

/** A manual event target recording listeners. */
function fakeTarget() {
  const listeners = new Map();
  return {
    listeners,
    addEventListener(type, listener, options) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add({ listener, options });
    },
    removeEventListener(type, listener) {
      for (const entry of listeners.get(type) ?? []) {
        if (entry.listener === listener) listeners.get(type).delete(entry);
      }
    },
    /** Fire one event on every listener of a type. */
    fire(type) {
      for (const entry of [...(listeners.get(type) ?? [])]) entry.listener({ type });
    },
    count(type) {
      return listeners.get(type)?.size ?? 0;
    },
    total() {
      let sum = 0;
      for (const set of listeners.values()) sum += set.size;
      return sum;
    },
  };
}

/** A manual document with controllable focus. */
function fakeDocument(focused = true) {
  const target = fakeTarget();
  const state = { focused };
  return {
    ...target,
    hasFocus: () => state.focused,
    setFocused(value) {
      state.focused = value;
    },
    hidden: false,
    visibilityState: 'visible',
  };
}

test('gate: attaches pointerdown/keydown/wheel with capture+passive and removes them all on dispose', () => {
  const clock = fakeClock();
  const target = fakeTarget();
  const gate = createAttentionGate({ target, document: fakeDocument(), now: clock.now });
  assert.equal(gate.listening, false);
  gate.start();
  assert.equal(gate.listening, true);
  for (const type of ACTIVITY_EVENTS) {
    assert.equal(target.count(type), 1, `${type} listener attached`);
    const entry = [...target.listeners.get(type)][0];
    assert.equal(entry.options?.capture, true);
    assert.equal(entry.options?.passive, true);
  }
  gate.start(); // idempotent
  assert.equal(target.total(), 3);
  gate.dispose();
  assert.equal(gate.listening, false);
  assert.equal(target.total(), 0);
  gate.dispose(); // idempotent
  assert.equal(target.total(), 0);
});

test('gate: foreground idle beyond the threshold counts as away; fresh activity suppresses', () => {
  const clock = fakeClock();
  const doc = fakeDocument(true);
  const target = fakeTarget();
  const gate = createAttentionGate({ target, document: doc, now: clock.now });
  gate.start();
  // Immediately after start: recently active, not away.
  clock.advance(200);
  assert.equal(gate.isAway(1000), false);
  // Idle 1.2 s: away at a 1 s threshold.
  clock.advance(1000);
  assert.equal(gate.isAway(1000), true);
  // A keydown refreshes lastActiveAt -> not away.
  target.fire('keydown');
  assert.equal(gate.isAway(1000), false);
  // pointerdown and wheel do the same.
  clock.advance(500);
  target.fire('pointerdown');
  assert.equal(gate.isAway(1000), false);
  clock.advance(500);
  target.fire('wheel');
  assert.equal(gate.isAway(1000), false);
});

test('gate: lastActiveAt write is throttled to one per second', () => {
  const clock = fakeClock(5_000_000);
  const target = fakeTarget();
  const gate = createAttentionGate({ target, document: fakeDocument(), now: clock.now });
  gate.start();
  assert.equal(gate.lastActiveAt, 5_000_000);
  // 100 ms later: within the throttle window, no write.
  clock.advance(100);
  target.fire('pointerdown');
  assert.equal(gate.lastActiveAt, 5_000_000);
  // 950 ms after start: still throttled.
  clock.advance(850);
  target.fire('keydown');
  assert.equal(gate.lastActiveAt, 5_000_000);
  // At exactly one second after the previous write: the write is allowed.
  clock.advance(50);
  target.fire('wheel');
  assert.equal(gate.lastActiveAt, 5_001_000);
  // And the next write needs another full second.
  clock.advance(ACTIVITY_THROTTLE_MS - 1);
  target.fire('keydown');
  assert.equal(gate.lastActiveAt, 5_001_000);
  clock.advance(1);
  target.fire('keydown');
  assert.equal(gate.lastActiveAt, 5_002_000);
});

test('gate: unfocused window is away regardless of idle threshold', () => {
  const clock = fakeClock();
  const doc = fakeDocument(false);
  const gate = createAttentionGate({ target: fakeTarget(), document: doc, now: clock.now });
  gate.start();
  assert.equal(gate.isAway(0), true);
  assert.equal(gate.isAway(60_000), true);
  doc.setFocused(true);
  assert.equal(gate.isAway(0), false);
  assert.equal(gate.isAway(60_000), false);
});

test('gate: idleAwayMinutes 0 disables the foreground idle rule', () => {
  const clock = fakeClock();
  const gate = createAttentionGate({ target: fakeTarget(), document: fakeDocument(true), now: clock.now });
  gate.start();
  clock.advance(10 * MS_PER_MINUTE);
  assert.equal(gate.isAway(0), false);
});

test('gate: resolveIdleMs converts settings minutes to ms and honours the test override', () => {
  const clock = fakeClock();
  let override = null;
  const gate = createAttentionGate({ target: fakeTarget(), document: fakeDocument(), now: clock.now, idleMsOverride: () => override });
  assert.equal(gate.resolveIdleMs(makeSettings({ idleAwayMinutes: 3 })), 180_000);
  assert.equal(gate.resolveIdleMs(makeSettings({ idleAwayMinutes: 0 })), 0);
  assert.equal(gate.resolveIdleMs(makeSettings({ idleAwayMinutes: 1 })), 60_000);
  override = 1000;
  assert.equal(gate.resolveIdleMs(makeSettings({ idleAwayMinutes: 3 })), 1000);
  override = 0; // not positive -> ignored, falls back to settings
  assert.equal(gate.resolveIdleMs(makeSettings({ idleAwayMinutes: 3 })), 180_000);
  override = -5;
  assert.equal(gate.resolveIdleMs(makeSettings({ idleAwayMinutes: 3 })), 180_000);
  override = Number.NaN;
  assert.equal(gate.resolveIdleMs(makeSettings({ idleAwayMinutes: 3 })), 180_000);
});

test('gate: the gate exposes no duplicate shouldNotify decision; suppressionReason is the single path', () => {
  const gate = createAttentionGate({ target: fakeTarget(), document: fakeDocument(), now: fakeClock().now });
  gate.start();
  assert.equal('shouldNotify' in gate, false);
  const facts = { sessionId: 's1', key: 's1', currentSessionKey: null };
  assert.equal(suppressionReason(gate, makeSettings(), 'approval', facts), null);
  assert.equal(suppressionReason(gate, makeSettings({ enabled: false }), 'approval', facts), 'disabled');
  assert.equal(suppressionReason(gate, makeSettings({ events: { approval: false } }), 'approval', facts), 'kind-off');
  assert.equal(suppressionReason(gate, makeSettings({ events: { approval: false } }), 'failed', facts), null);
  assert.equal(suppressionReason(gate, makeSettings({ mutedSessionIds: ['s1'] }), 'failed', facts), 'muted');
  assert.equal(suppressionReason(gate, makeSettings({ mutedSessionIds: ['s1'] }), 'failed', { ...facts, sessionId: 's2', key: 's2' }), null);
  assert.equal(suppressionReason(gate, makeSettings(), 'failed', { ...facts, subagent: true }), 'subagent-muted');
  assert.equal(suppressionReason(gate, makeSettings({ muteSubagents: false }), 'failed', { ...facts, subagent: true }), null);
});

test('gate: muteEnabled=false bypasses the muted list while keeping every other branch in order', () => {
  const gate = createAttentionGate({ target: fakeTarget(), document: fakeDocument(), now: fakeClock().now });
  gate.start();
  const facts = { sessionId: 's1', key: 'k1', currentSessionKey: null };
  const muted = makeSettings({ mutedSessionIds: ['s1'] });
  // Default (missing) and true: the muted list suppresses a sessionId or key hit as before.
  assert.equal(suppressionReason(gate, muted, 'failed', facts), 'muted');
  assert.equal(suppressionReason(gate, makeSettings({ mutedSessionIds: ['s1'], muteEnabled: true }), 'failed', facts), 'muted');
  assert.equal(suppressionReason(gate, makeSettings({ mutedSessionIds: ['k1'], muteEnabled: true }), 'failed', facts), 'muted', 'a key hit also mutes');
  assert.equal(decideNotice(gate, muted, 'failed', facts), false);
  // Master switch off: the muted list is bypassed while the saved list itself is untouched.
  const off = makeSettings({ mutedSessionIds: ['s1'], muteEnabled: false });
  assert.equal(off.mutedSessionIds.includes('s1'), true, 'the saved list is kept');
  assert.equal(suppressionReason(gate, off, 'failed', facts), null);
  assert.equal(suppressionReason(gate, makeSettings({ mutedSessionIds: ['k1'], muteEnabled: false }), 'failed', facts), null, 'a key hit is bypassed too');
  assert.equal(decideNotice(gate, off, 'failed', facts), true);
  // Every other branch keeps its position relative to the muted check.
  assert.equal(suppressionReason(gate, { ...muted, enabled: false }, 'failed', facts), 'disabled', 'disabled precedes muted');
  assert.equal(suppressionReason(gate, { ...muted, events: { ...muted.events, failed: false } }, 'failed', facts), 'kind-off', 'kind-off precedes muted');
  assert.equal(suppressionReason(gate, { ...muted, muteSubagents: true }, 'failed', { ...facts, subagent: true }), 'muted', 'muted precedes subagent-muted');
  assert.equal(suppressionReason(gate, muted, 'completed', facts), 'muted', 'muted precedes the completed policy');
  // With muting off the remaining gates still apply unchanged.
  assert.equal(suppressionReason(gate, { ...off, enabled: false }, 'failed', facts), 'disabled');
  assert.equal(suppressionReason(gate, { ...off, events: { ...off.events, failed: false } }, 'failed', facts), 'kind-off');
  assert.equal(suppressionReason(gate, { ...off, muteSubagents: true }, 'failed', { ...facts, subagent: true }), 'subagent-muted');
  assert.equal(suppressionReason(gate, { ...off, completedPolicy: 'never' }, 'completed', facts), 'policy-never');
  assert.equal(suppressionReason(gate, { ...off, completedPolicy: 'background' }, 'completed', facts), 'policy-background-active');
  assert.equal(suppressionReason(gate, { ...off, completedPolicy: 'background' }, 'completed', { ...facts, test: true }), null, 'a synthetic test notice is allowed when muting is off');
  assert.equal(decideNotice(gate, { ...off, completedPolicy: 'never' }, 'completed', facts), false, 'decideNotice still follows the completed policy');
});

test('completedPolicy: background / other-session / always / never', () => {
  const base = makeSettings();
  // background: only away
  assert.equal(completedAllowed({ ...base, completedPolicy: 'background' }, true, false), true);
  assert.equal(completedAllowed({ ...base, completedPolicy: 'background' }, true, true), true);
  assert.equal(completedAllowed({ ...base, completedPolicy: 'background' }, false, false), false);
  assert.equal(completedAllowed({ ...base, completedPolicy: 'background' }, false, true), false);
  // other-session: only when not viewing it
  assert.equal(completedAllowed({ ...base, completedPolicy: 'other-session' }, false, false), true);
  assert.equal(completedAllowed({ ...base, completedPolicy: 'other-session' }, true, false), true);
  assert.equal(completedAllowed({ ...base, completedPolicy: 'other-session' }, false, true), false);
  assert.equal(completedAllowed({ ...base, completedPolicy: 'other-session' }, true, true), false);
  // always
  assert.equal(completedAllowed({ ...base, completedPolicy: 'always' }, false, true), true);
  // never
  assert.equal(completedAllowed({ ...base, completedPolicy: 'never' }, true, false), false);
});

test('decideNotice: combines the completed policy with the attention gate and current session', () => {
  const clock = fakeClock();
  const gate = createAttentionGate({ target: fakeTarget(), document: fakeDocument(true), now: clock.now });
  gate.start();
  const facts = { sessionId: 's1', key: 's1' };

  // background + focused + recently active -> suppressed
  clock.advance(100);
  assert.equal(decideNotice(gate, makeSettings({ idleAwayMinutes: 1 }), 'completed', { ...facts, currentSessionKey: null }), false);
  assert.equal(suppressionReason(gate, makeSettings(), 'completed', { ...facts, currentSessionKey: null }), 'policy-background-active');
  // after 1.2 s idle at 1 s override -> away -> allowed
  let override = 1000;
  const gate2 = createAttentionGate({ target: fakeTarget(), document: fakeDocument(true), now: clock.now, idleMsOverride: () => override });
  gate2.start();
  gate2.noteActivity();
  clock.advance(1200);
  assert.equal(decideNotice(gate2, makeSettings(), 'completed', { ...facts, currentSessionKey: null }), true);
  // not focused -> away -> allowed
  const doc = fakeDocument(false);
  const gate3 = createAttentionGate({ target: fakeTarget(), document: doc, now: clock.now });
  gate3.start();
  assert.equal(decideNotice(gate3, makeSettings(), 'completed', { ...facts, currentSessionKey: 's1' }), true);
  // other-session + viewing s1 -> suppressed; viewing s2 -> allowed (even focused and active)
  doc.setFocused(true);
  clock.advance(50);
  gate3.noteActivity();
  clock.set(clock.now());
  const other = makeSettings({ completedPolicy: 'other-session' });
  assert.equal(decideNotice(gate3, other, 'completed', { ...facts, currentSessionKey: 's1' }), false);
  assert.equal(suppressionReason(gate3, other, 'completed', { ...facts, currentSessionKey: 's1' }), 'policy-other-session-current');
  assert.equal(decideNotice(gate3, other, 'completed', { ...facts, currentSessionKey: 's2' }), true);
  // always -> allowed even when focused & active & current
  const always = makeSettings({ completedPolicy: 'always' });
  assert.equal(decideNotice(gate3, always, 'completed', { ...facts, currentSessionKey: 's1' }), true);
  // never
  assert.equal(decideNotice(gate3, makeSettings({ completedPolicy: 'never' }), 'completed', { ...facts, currentSessionKey: null }), false);
  // non-completed kinds ignore the policy and focus
  assert.equal(decideNotice(gate3, makeSettings({ completedPolicy: 'never' }), 'approval', facts), true);
  assert.equal(decideNotice(gate3, makeSettings({ completedPolicy: 'never', events: { failed: false } }), 'failed', facts), false);
  assert.equal(decideNotice(gate3, makeSettings({ completedPolicy: 'never', mutedSessionIds: ['s1'] }), 'failed', facts), false);
  assert.equal(decideNotice(gate3, makeSettings({ completedPolicy: 'never' }), 'failed', { ...facts, subagent: true }), false);
  override = 500;
  assert.equal(gate2.resolveIdleMs(makeSettings()), 500);
});

test('gate: no background timers (setInterval is never referenced)', async () => {
  const source = await import('node:fs/promises').then((fs) => fs.readFile('src/client/domains/delivery/attention-gate.ts', 'utf8'));
  assert.ok(!/setInterval/.test(source));
  const gate = createAttentionGate({ target: fakeTarget(), document: fakeDocument(), now: fakeClock().now });
  gate.start();
  gate.dispose();
});
