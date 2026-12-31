/**
 * Unit tests for `lib/focus.js`: the platform contract of focus assist.
 *
 * Windows Desktop reuses Electron's single-instance lock (spawn the Desktop executable
 * with ELECTRON_RUN_AS_NODE removed, detached + unref); every other platform answers an
 * idempotent no-op. Nothing here spawns a real process: the spawn implementation is
 * injected.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createFocusService } from '../../lib/focus.js';

/**
 * Build a spawn spy recording every call and returning a child whose unref is counted.
 * @param {{throws?: Error, child?: unknown}} [behaviour] - failure injection.
 * @returns {{calls: Array<{command: string, args: string[], options: object}>, unrefs: () => number}} spy.
 */
function spawnSpy(behaviour = {}) {
  const calls = [];
  let unrefs = 0;
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args, options });
    if (behaviour.throws !== undefined) throw behaviour.throws;
    if ('child' in behaviour) return behaviour.child;
    return {
      unref() {
        unrefs += 1;
      },
    };
  };
  return { calls, unrefs: () => unrefs, spawnImpl };
}

const WIN_ENV = {
  ELECTRON_RUN_AS_NODE: '1',
  ELECTRON_NO_ATTACH_CONSOLE: '1',
  DSH_CLIENT_VERSION: '0.4.0-rc.1',
  DSH_PRIMARY_RUNTIME: 'C:/dsh/runtime',
  PATH: 'C:/Windows/System32',
};

describe('focus: Windows Desktop reuses the Electron single-instance lock', () => {
  it('spawns the Desktop executable detached with the Electron mode switches stripped and unrefs the child', () => {
    const spy = spawnSpy();
    const service = createFocusService({
      platform: 'win32',
      desktop: true,
      execPath: 'C:/DeepSeek Harness/DeepSeek Harness.exe',
      env: WIN_ENV,
      spawnImpl: spy.spawnImpl,
    });
    const result = service.raise();
    assert.deepEqual(result, { ok: true, platform: 'win32', desktop: true, raised: true, method: 'second-instance' });
    assert.equal(spy.calls.length, 1);
    const call = spy.calls[0];
    assert.equal(call.command, 'C:/DeepSeek Harness/DeepSeek Harness.exe');
    assert.deepEqual(call.args, []);
    assert.equal(call.options.detached, true);
    assert.equal(call.options.stdio, 'ignore');
    assert.equal(call.options.windowsHide, true);
    const childEnv = call.options.env;
    assert.equal('ELECTRON_RUN_AS_NODE' in childEnv, false, 'ELECTRON_RUN_AS_NODE must not reach the second instance');
    assert.equal('ELECTRON_NO_ATTACH_CONSOLE' in childEnv, false);
    assert.equal(childEnv.DSH_CLIENT_VERSION, '0.4.0-rc.1', 'DSH_* variables are preserved');
    assert.equal(childEnv.DSH_PRIMARY_RUNTIME, 'C:/dsh/runtime');
    assert.equal(childEnv.PATH, 'C:/Windows/System32');
    assert.equal(spy.unrefs(), 1, 'the child is unrefed so it never keeps the host alive');
    // The caller's environment object is never mutated.
    assert.equal(WIN_ENV.ELECTRON_RUN_AS_NODE, '1');
    assert.equal(WIN_ENV.ELECTRON_NO_ATTACH_CONSOLE, '1');
  });

  it('a spawn that throws is swallowed: raised false, reason spawn-failed, logger.warn called', () => {
    const warnings = [];
    const spy = spawnSpy({ throws: new Error('ENOENT') });
    const service = createFocusService({
      platform: 'win32',
      desktop: true,
      execPath: 'missing.exe',
      env: WIN_ENV,
      spawnImpl: spy.spawnImpl,
      logger: { warn: (message) => warnings.push(message) },
    });
    let result;
    assert.doesNotThrow(() => {
      result = service.raise();
    });
    assert.deepEqual(result, { ok: true, platform: 'win32', desktop: true, raised: false, method: 'second-instance', reason: 'spawn-failed' });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /spawn failed/);
  });

  it('a spawn returning no child handle or a child without unref is treated as spawn-failed', () => {
    for (const child of [null, undefined, {}, { unref: 'not-a-function' }]) {
      const warnings = [];
      const service = createFocusService({
        platform: 'win32',
        desktop: true,
        execPath: 'DeepSeek Harness.exe',
        env: WIN_ENV,
        spawnImpl: () => child,
        logger: { warn: (message) => warnings.push(message) },
      });
      assert.deepEqual(service.raise(), { ok: true, platform: 'win32', desktop: true, raised: false, method: 'second-instance', reason: 'spawn-failed' });
      assert.equal(warnings.length, 1);
    }
  });

  it('a throwing unref is also swallowed as spawn-failed', () => {
    const warnings = [];
    const service = createFocusService({
      platform: 'win32',
      desktop: true,
      execPath: 'DeepSeek Harness.exe',
      env: WIN_ENV,
      spawnImpl: () => ({ unref() { throw new Error('unref boom'); } }),
      logger: { warn: (message) => warnings.push(message) },
    });
    assert.deepEqual(service.raise(), { ok: true, platform: 'win32', desktop: true, raised: false, method: 'second-instance', reason: 'spawn-failed' });
    assert.equal(warnings.length, 1);
  });

  it('a throwing logger never escapes either', () => {
    const service = createFocusService({
      platform: 'win32',
      desktop: true,
      execPath: 'DeepSeek Harness.exe',
      env: WIN_ENV,
      spawnImpl: () => { throw new Error('boom'); },
      logger: { warn: () => { throw new Error('logger boom'); } },
    });
    assert.deepEqual(service.raise(), { ok: true, platform: 'win32', desktop: true, raised: false, method: 'second-instance', reason: 'spawn-failed' });
  });

  it('is idempotent: repeated calls return the same structure and each attempt spawns once', () => {
    const spy = spawnSpy();
    const service = createFocusService({ platform: 'win32', desktop: true, execPath: 'dsh.exe', env: WIN_ENV, spawnImpl: spy.spawnImpl });
    const first = service.raise();
    const second = service.raise();
    const third = service.raise();
    assert.deepEqual(first, second);
    assert.deepEqual(second, third);
    assert.equal(spy.calls.length, 3);
    assert.equal(spy.unrefs(), 3);
  });
});

describe('focus: Windows without the Desktop shell does nothing', () => {
  it('returns raised false, method none, reason not-desktop and never spawns', () => {
    const spy = spawnSpy();
    const service = createFocusService({ platform: 'win32', desktop: false, execPath: 'node.exe', env: WIN_ENV, spawnImpl: spy.spawnImpl });
    assert.deepEqual(service.raise(), { ok: true, platform: 'win32', desktop: false, raised: false, method: 'none', reason: 'not-desktop' });
    assert.equal(spy.calls.length, 0);
    assert.deepEqual(service.raise(), { ok: true, platform: 'win32', desktop: false, raised: false, method: 'none', reason: 'not-desktop' });
    assert.equal(spy.calls.length, 0);
  });
});

describe('focus: macOS opens dsh://open with /usr/bin/open', () => {
  it('spawns /usr/bin/open dsh://open detached and unrefs it (desktop or not)', () => {
    for (const desktop of [true, false]) {
      const spy = spawnSpy();
      const service = createFocusService({ platform: 'darwin', desktop, env: WIN_ENV, spawnImpl: spy.spawnImpl });
      assert.deepEqual(service.raise(), { ok: true, platform: 'darwin', desktop, raised: true, method: 'dsh-url' });
      assert.equal(spy.calls.length, 1);
      const call = spy.calls[0];
      assert.equal(call.command, '/usr/bin/open');
      assert.deepEqual(call.args, ['dsh://open']);
      assert.equal(call.options.detached, true);
      assert.equal(call.options.stdio, 'ignore');
      assert.equal(call.options.env, WIN_ENV, 'the environment is passed through untouched');
      assert.equal(spy.unrefs(), 1);
    }
  });

  it('a spawn failure is reported as spawn-failed with method dsh-url and logged', () => {
    const warnings = [];
    const service = createFocusService({
      platform: 'darwin',
      desktop: true,
      spawnImpl: () => { throw new Error('ENOENT'); },
      logger: { warn: (message) => warnings.push(message) },
    });
    assert.deepEqual(service.raise(), { ok: true, platform: 'darwin', desktop: true, raised: false, method: 'dsh-url', reason: 'spawn-failed' });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /open dsh:\/\/ spawn failed/);
    for (const child of [null, undefined, {}]) {
      const s = createFocusService({ platform: 'darwin', desktop: true, spawnImpl: () => child });
      assert.deepEqual(s.raise(), { ok: true, platform: 'darwin', desktop: true, raised: false, method: 'dsh-url', reason: 'spawn-failed' });
    }
  });

  it('injects the open tool path for tests', () => {
    const spy = spawnSpy();
    const service = createFocusService({ platform: 'darwin', desktop: true, openBin: '/opt/fake/open', spawnImpl: spy.spawnImpl });
    assert.equal(service.raise().raised, true);
    assert.equal(spy.calls[0].command, '/opt/fake/open');
  });
});

describe('focus: every other platform is a renderer-only no-op', () => {
  for (const platform of ['linux', 'freebsd']) {
    for (const desktop of [true, false]) {
      it(`${platform} (desktop=${String(desktop)}) returns renderer-only and never spawns`, () => {
        const spy = spawnSpy();
        const service = createFocusService({ platform, desktop, execPath: '/bin/true', env: WIN_ENV, spawnImpl: spy.spawnImpl });
        const result = service.raise();
        assert.deepEqual(result, { ok: true, platform, desktop, raised: false, method: 'renderer', reason: 'renderer-only' });
        assert.deepEqual(service.raise(), result, 'idempotent');
        assert.equal(spy.calls.length, 0);
      });
    }
  }
});

describe('focus: defaults', () => {
  it('defaults platform/execPath/env from the running process and never spawns off Windows', () => {
    const service = createFocusService({ desktop: false, spawnImpl: () => { throw new Error('must not spawn'); } });
    const result = service.raise();
    assert.equal(result.ok, true);
    assert.equal(result.platform, process.platform);
    assert.equal(result.desktop, false);
    assert.equal(result.raised, false);
    if (process.platform === 'win32') {
      assert.equal(result.method, 'none');
      assert.equal(result.reason, 'not-desktop');
    } else if (process.platform === 'darwin') {
      assert.equal(result.raised, false, 'the default spawnImpl would start /usr/bin/open; an empty openBin fails to spawn');
      assert.equal(result.method, 'dsh-url');
      assert.equal(result.reason, 'spawn-failed');
    } else {
      assert.equal(result.method, 'renderer');
      assert.equal(result.reason, 'renderer-only');
    }
  });

  it('default spawnImpl delegates to node:child_process spawn when Windows Desktop asks', () => {
    // Only the option resolution is asserted (no real process is started): an empty
    // execPath makes node:child_process.spawn throw synchronously (ENOENT), which the
    // service converts to the spawn-failed result instead of throwing.
    const service = createFocusService({ platform: 'win32', desktop: true, execPath: '' });
    const result = service.raise();
    assert.equal(result.ok, true);
    assert.equal(result.raised, false);
    assert.equal(result.method, 'second-instance');
    assert.equal(result.reason, 'spawn-failed');
  });
});
