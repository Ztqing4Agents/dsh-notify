/**
 * Notifier delivery contract: constructor options (never `icon`), degradation paths and
 * the active-notice map. (The former audio/silent-mutex suite was removed together with
 * the plugin-side sound module: `formatNotice` is now always `silent: false` and the OS
 * notification settings own the sound.)
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createNotifier } from '../../src/client/domains/delivery/notifier.ts';
import { formatNotice } from '../../src/client/domains/delivery/formatter.ts';
import { createI18n } from '../../src/client/shared/i18n.ts';
import { makeSettings, makeShow, spyNotification } from './helpers.mjs';

const en = createI18n('en');

/** Build one formatted notice. */
function notice(patch = {}) {
  return formatNotice(makeShow(patch), makeSettings(), en);
}

test('notifier: options contain exactly body/tag/renotify/silent and never icon', () => {
  const { SpyNotification, state } = spyNotification();
  const notifier = createNotifier({ getNotificationCtor: () => SpyNotification, onClick: () => {} });
  const out = notifier.show(notice({ detail: 'rm -rf build' }));
  assert.equal(state.constructed.length, 1);
  const instance = state.constructed[0];
  assert.equal(out, instance);
  assert.equal(instance.title, 'Approval requested · Refactor build');
  assert.deepEqual(Object.keys(instance.options).sort(), ['body', 'renotify', 'silent', 'tag']);
  assert.equal('icon' in instance.options, false);
  assert.equal(instance.options.icon, undefined);
  assert.equal(instance.options.body, 'rm -rf build');
  assert.equal(instance.options.tag, 'dsh-notify:session-a');
  assert.equal(instance.options.renotify, true);
  assert.equal(instance.options.silent, false, 'silent is always false: the OS owns the sound');
});

test('notifier: missing Notification or denied permission degrades to null without throwing', () => {
  const notes = [];
  const none = createNotifier({ getNotificationCtor: () => undefined, onClick: () => {}, onDiagnostic: (m) => notes.push(m) });
  assert.equal(none.show(notice()), null);
  assert.equal(none.activeCount, 0);
  assert.deepEqual(notes, ['notification-unsupported']);

  const denied = spyNotification({ permission: 'denied' });
  const notifier = createNotifier({ getNotificationCtor: () => denied.SpyNotification, onClick: () => {}, onDiagnostic: (m) => notes.push(m) });
  assert.equal(notifier.show(notice()), null);
  assert.equal(denied.state.constructed.length, 0);
  assert.ok(notes.includes('notification-denied'));
});

test('notifier: constructor throwing is swallowed and reported', () => {
  const { SpyNotification, state } = spyNotification();
  state.throwOnConstruct = true;
  const notes = [];
  const notifier = createNotifier({ getNotificationCtor: () => SpyNotification, onClick: () => {}, onDiagnostic: (m) => notes.push(m) });
  assert.equal(notifier.show(notice()), null);
  assert.ok(notes.includes('notification-construct-failed'));
  assert.equal(notifier.activeCount, 0);
});

test('notifier: resolves the constructor on every show (a spy installed later still intercepts)', () => {
  let current;
  const notifier = createNotifier({ getNotificationCtor: () => current, onClick: () => {} });
  assert.equal(notifier.show(notice()), null);
  current = spyNotification().SpyNotification;
  const shown = notifier.show(notice());
  assert.ok(shown !== null);
  assert.equal(notifier.activeKeys.length, 1);
});

test('notifier: active map releases itself on close and error handlers (identity-guarded)', () => {
  const { SpyNotification, state } = spyNotification();
  const notifier = createNotifier({ getNotificationCtor: () => SpyNotification, onClick: () => {} });
  const first = notifier.show(notice());
  assert.deepEqual(notifier.activeKeys, ['session-a']);
  first.onclose();
  assert.equal(notifier.activeCount, 0);

  const second = notifier.show(notice());
  assert.deepEqual(notifier.activeKeys, ['session-a']);
  second.onerror();
  assert.equal(notifier.activeCount, 0);
  assert.equal(state.constructed.length, 2);
});

test('notifier: a stale instance late onclose does not evict its replacement', () => {
  const { SpyNotification, state } = spyNotification();
  const notifier = createNotifier({ getNotificationCtor: () => SpyNotification, onClick: () => {} });
  const oldInstance = notifier.show(notice({ notice: 'completed' }));
  const newInstance = notifier.show(notice({ notice: 'approval' }));
  assert.equal(state.constructed.length, 2);
  assert.notEqual(oldInstance, newInstance);
  assert.equal(oldInstance.closed, true, 'the old instance for the same key is closed on replacement');
  assert.equal(notifier.activeKeys.length, 1);
  // The old instance's queued close event fires later: must not delete the new one.
  oldInstance.onclose();
  assert.deepEqual(notifier.activeKeys, ['session-a']);
  newInstance.onclose();
  assert.equal(notifier.activeCount, 0);
});

test('notifier: close(key) and closeAll() close and drop the right instances', () => {
  const { SpyNotification, state } = spyNotification();
  const notifier = createNotifier({ getNotificationCtor: () => SpyNotification, onClick: () => {} });
  const a = notifier.show(notice({ key: 'a', sessionId: 'a', tag: 'dsh-notify:a' }));
  const b = notifier.show(notice({ key: 'b', sessionId: 'b', tag: 'dsh-notify:b' }));
  const c = notifier.show(notice({ key: 'c', sessionId: 'c', tag: 'dsh-notify:c' }));
  notifier.close('b');
  assert.equal(b.closed, true);
  assert.equal(b.closeCalls, 1);
  assert.deepEqual(notifier.activeKeys, ['a', 'c']);
  assert.equal(a.closed, false);
  notifier.close('missing');
  notifier.close('b'); // closing twice is a no-op
  assert.equal(b.closeCalls, 1);
  notifier.closeAll();
  assert.equal(a.closed, true);
  assert.equal(c.closed, true);
  assert.equal(notifier.activeCount, 0);
  assert.equal(state.constructed.length, 3);
});

test('notifier: onclick forwards the sessionId of the shown notice', () => {
  const { SpyNotification, state } = spyNotification();
  const clicks = [];
  const notifier = createNotifier({ getNotificationCtor: () => SpyNotification, onClick: (sessionId) => clicks.push(sessionId) });
  const first = notifier.show(notice({ key: 'session-1', sessionId: 'session-1' }));
  const second = notifier.show(notice({ key: 'summary', sessionId: 'origin-session' }));
  first.onclick();
  second.onclick();
  assert.deepEqual(clicks, ['session-1', 'origin-session']);
  assert.equal(state.constructed[1].onclick !== null, true);
});

test('notifier: close() throwing on the instance is swallowed', () => {
  const { SpyNotification, state } = spyNotification();
  const notifier = createNotifier({ getNotificationCtor: () => SpyNotification, onClick: () => {} });
  const instance = notifier.show(notice());
  instance.close = () => {
    throw new Error('close failed');
  };
  assert.doesNotThrow(() => notifier.close('session-a'));
  assert.equal(notifier.activeCount, 0);
  assert.equal(state.constructed.length, 1);
});
