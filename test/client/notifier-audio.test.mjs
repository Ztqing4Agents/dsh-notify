import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createNotifier } from '../../src/client/domains/delivery/notifier.ts';
import { createAudioPlayer } from '../../src/client/domains/delivery/audio.ts';
import { formatNotice } from '../../src/client/domains/delivery/formatter.ts';
import { createI18n } from '../../src/client/shared/i18n.ts';
import { makeSettings, makeShow, spyNotification } from './helpers.mjs';

const en = createI18n('en');

/** Build a formatted notice with an explicit sound mode. */
function notice(patch = {}, soundMode = 'system') {
  return formatNotice(makeShow(patch), makeSettings({ soundMode }), en);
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
  assert.equal(instance.options.silent, false);
});

test('notifier: silent flag follows the formatted notice (system false / off and custom true)', () => {
  const { SpyNotification, state } = spyNotification();
  const notifier = createNotifier({ getNotificationCtor: () => SpyNotification, onClick: () => {} });
  notifier.show(notice({}, 'system'));
  notifier.show(notice({}, 'off'));
  notifier.show(notice({}, 'custom'));
  assert.deepEqual(state.constructed.map((n) => n.options.silent), [false, true, true]);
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

/* ------------------------------------------------------------------ audio / silent mutex */

/** A spy AudioContext recording oscillators started. */
function spyAudio() {
  const calls = { contexts: 0, oscillators: 0, started: 0, stopped: 0, resumed: 0, closed: 0 };
  class SpyAudioContext {
    constructor() {
      this.state = 'suspended';
      this.currentTime = 0;
      this.destination = {};
      calls.contexts += 1;
    }
    resume() {
      calls.resumed += 1;
      this.state = 'running';
      return Promise.resolve();
    }
    close() {
      calls.closed += 1;
      this.state = 'closed';
      return Promise.resolve();
    }
    createOscillator() {
      calls.oscillators += 1;
      return {
        type: 'sine',
        frequency: { value: 0 },
        onended: null,
        connect() {},
        disconnect() {},
        start() { calls.started += 1; },
        stop() { calls.stopped += 1; },
      };
    }
    createGain() {
      return {
        gain: {
          value: 0,
          setValueAtTime() {},
          exponentialRampToValueAtTime() {},
        },
        connect() {},
      };
    }
  }
  return { SpyAudioContext, calls };
}

test('audio: shouldPlay and play only for custom (never for system/off)', () => {
  const { SpyAudioContext, calls } = spyAudio();
  const audio = createAudioPlayer({ getAudioContextCtor: () => SpyAudioContext });
  assert.equal(audio.shouldPlay('system'), false);
  assert.equal(audio.shouldPlay('off'), false);
  assert.equal(audio.shouldPlay('custom'), true);
  assert.equal(audio.play('system'), false);
  assert.equal(audio.play('off'), false);
  assert.equal(calls.contexts, 0, 'system/off must not even open an AudioContext');
  assert.equal(audio.play('custom'), true);
  assert.equal(calls.contexts, 1);
  assert.equal(calls.oscillators, 1);
  assert.equal(calls.started, 1);
  assert.equal(calls.stopped, 1);
  assert.equal(calls.resumed, 1);
  assert.equal(audio.play('custom'), true);
  assert.equal(calls.contexts, 1, 'the AudioContext is reused');
  assert.equal(calls.oscillators, 2);
  assert.equal(calls.started, 2);
  audio.dispose();
  audio.dispose();
  assert.equal(calls.closed, 1, 'dispose closes the context once (idempotent)');
  assert.equal(audio.play('custom'), false, 'disposed player stays quiet');
});

test('audio: missing AudioContext or failing resume/oscillator degrades silently', async () => {
  const notes = [];
  const none = createAudioPlayer({ getAudioContextCtor: () => undefined, onDiagnostic: (m) => notes.push(m) });
  assert.equal(none.play('custom'), false);
  assert.deepEqual(notes, ['audio-unavailable']);

  // resume() rejecting must not leak an unhandled rejection.
  class RejectingResume {
    constructor() {
      this.state = 'suspended';
      this.currentTime = 0;
      this.destination = {};
    }
    resume() {
      return Promise.reject(new Error('autoplay blocked'));
    }
    close() {
      return Promise.resolve();
    }
    createOscillator() {
      return { type: 'sine', frequency: { value: 0 }, onended: null, connect() {}, disconnect() {}, start() {}, stop() {} };
    }
    createGain() {
      return { gain: { value: 0, setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} };
    }
  }
  let unhandled = 0;
  const onUnhandled = () => { unhandled += 1; };
  process.on('unhandledRejection', onUnhandled);
  const soft = createAudioPlayer({ getAudioContextCtor: () => RejectingResume });
  assert.equal(soft.play('custom'), true);
  await new Promise((resolve) => setTimeout(resolve, 20));
  process.off('unhandledRejection', onUnhandled);
  assert.equal(unhandled, 0, 'a rejected resume() must be caught');

  // A constructor that throws / oscillator factory that throws.
  let throwCtor = true;
  class Throwing {
    constructor() {
      if (throwCtor) throw new Error('no audio');
    }
  }
  const bad = createAudioPlayer({ getAudioContextCtor: () => Throwing, onDiagnostic: (m) => notes.push(m) });
  assert.equal(bad.play('custom'), false);
  throwCtor = false;

  class BadOscillator {
    constructor() {
      this.state = 'running';
      this.currentTime = 0;
      this.destination = {};
    }
    resume() { return Promise.resolve(); }
    close() { return Promise.resolve(); }
    createOscillator() { throw new Error('node failed'); }
    createGain() { return { gain: { value: 0, setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} }; }
  }
  const broken = createAudioPlayer({ getAudioContextCtor: () => BadOscillator, onDiagnostic: (m) => notes.push(m) });
  assert.equal(broken.play('custom'), false);
  assert.ok(notes.includes('audio-failed'));
});

test('silent mutex: formatted.silent and audio playback are mutually exclusive per soundMode', () => {
  const { SpyAudioContext, calls } = spyAudio();
  const { SpyNotification, state } = spyNotification();
  const audio = createAudioPlayer({ getAudioContextCtor: () => SpyAudioContext });
  const notifier = createNotifier({ getNotificationCtor: () => SpyNotification, onClick: () => {} });
  for (const mode of ['system', 'off', 'custom']) {
    const formatted = formatNotice(makeShow({ notice: 'failed' }), makeSettings({ soundMode: mode }), en);
    notifier.show(formatted);
    if (audio.shouldPlay(mode)) {
      assert.equal(formatted.silent, true, `${mode}: custom audio requires silent:true`);
      assert.equal(audio.play(mode), true);
    } else {
      audio.play(mode);
    }
  }
  assert.deepEqual(state.constructed.map((n) => n.options.silent), [false, true, true]);
  assert.equal(calls.started, 1, 'audio plays exactly once: only for custom');
  audio.dispose();
});
