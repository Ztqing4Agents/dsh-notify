/**
 * Settings store: defaults, strict validation, partial merge, atomic write
 * (tmp + rename), concurrent write lock, restart reload, corrupt file faults.
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  DEPRECATED_KEYS,
  SETTINGS_LOCK_KEY,
  cloneSettings,
  createSettingsStore,
  defaultSettings,
  mergeSettings,
  resolveDshHome,
  validateSettings,
} from '../../lib/settings-store.js';
import { DEFAULT_SETTINGS, MAX_MUTED_SESSION_IDS, SCHEMA_VERSION } from '../../lib/shared/constants.js';
import { createWriteLock, writeFileAtomic } from '../../lib/shared/write-lock.js';

/**
 * Create an isolated temp DSH home for one test.
 * @returns {Promise<{home: string, cleanup: () => Promise<void>}>} fixture.
 */
async function tempHome() {
  const home = await mkdtemp(join(tmpdir(), 'dsh-notify-settings-'));
  return { home, cleanup: () => rm(home, { recursive: true, force: true }) };
}

describe('settings defaults and schema', () => {
  it('defaults match the blueprint schema', () => {
    const defaults = defaultSettings();
    assert.deepEqual(defaults, {
      schemaVersion: 1,
      enabled: true,
      events: { approval: true, choice: true, input: true, failed: true, completed: true, burst: true },
      completedPolicy: 'background',
      idleAwayMinutes: 3,
      keepOnReturn: false,
      privacyMode: false,
      muteSubagents: true,
      muteEnabled: true,
      mutedSessionIds: [],
      menubarEnabled: true,
      menubarLeftClick: 'open-app',
      menubarShowCount: true,
    });
    assert.equal(SCHEMA_VERSION, 1);
    assert.equal(DEFAULT_SETTINGS.schemaVersion, 1);
    assert.equal(validateSettings(defaults).ok, true);
  });

  it('cloneSettings returns an independent deep copy', () => {
    const original = defaultSettings();
    const copy = cloneSettings(original);
    copy.events.approval = false;
    copy.mutedSessionIds.push('x');
    assert.equal(original.events.approval, true);
    assert.deepEqual(original.mutedSessionIds, []);
  });

  const invalid = [
    ['not an object', null, 'settings'],
    ['array', [], 'settings'],
    ['wrong schemaVersion', { ...defaultSettings(), schemaVersion: 2 }, 'schemaVersion'],
    ['unknown top-level key', { ...defaultSettings(), bogus: 1 }, 'bogus'],
    ['enabled not boolean', { ...defaultSettings(), enabled: 'yes' }, 'enabled'],
    ['events not object', { ...defaultSettings(), events: [] }, 'events'],
    ['unknown event switch', { ...defaultSettings(), events: { ...defaultSettings().events, extra: true } }, 'events.extra'],
    ['missing event switch', (() => { const s = defaultSettings(); delete s.events.failed; return s; })(), 'events.failed'],
    ['event switch not boolean', { ...defaultSettings(), events: { ...defaultSettings().events, input: 1 } }, 'events.input'],
    ['bad completedPolicy', { ...defaultSettings(), completedPolicy: 'sometimes' }, 'completedPolicy'],
    ['idleAwayMinutes negative', { ...defaultSettings(), idleAwayMinutes: -1 }, 'idleAwayMinutes'],
    ['idleAwayMinutes too large', { ...defaultSettings(), idleAwayMinutes: 61 }, 'idleAwayMinutes'],
    ['idleAwayMinutes fractional', { ...defaultSettings(), idleAwayMinutes: 1.5 }, 'idleAwayMinutes'],
    ['idleAwayMinutes string', { ...defaultSettings(), idleAwayMinutes: '3' }, 'idleAwayMinutes'],
    ['keepOnReturn not boolean', { ...defaultSettings(), keepOnReturn: 0 }, 'keepOnReturn'],
    ['privacyMode not boolean', { ...defaultSettings(), privacyMode: 'true' }, 'privacyMode'],
    ['bad menubarLeftClick', { ...defaultSettings(), menubarLeftClick: 'open-settings' }, 'menubarLeftClick'],
    ['menubarShowCount not boolean', { ...defaultSettings(), menubarShowCount: 'yes' }, 'menubarShowCount'],
    ['muteSubagents not boolean', { ...defaultSettings(), muteSubagents: 'no' }, 'muteSubagents'],
    ['muteEnabled not boolean', { ...defaultSettings(), muteEnabled: 'yes' }, 'muteEnabled'],
    ['mutedSessionIds not array', { ...defaultSettings(), mutedSessionIds: 'a' }, 'mutedSessionIds'],
    ['mutedSessionIds empty entry', { ...defaultSettings(), mutedSessionIds: [''] }, 'mutedSessionIds[0]'],
    ['mutedSessionIds non-string', { ...defaultSettings(), mutedSessionIds: [42] }, 'mutedSessionIds[0]'],
    ['mutedSessionIds duplicate', { ...defaultSettings(), mutedSessionIds: ['a', 'a'] }, 'mutedSessionIds[1]'],
    ['mutedSessionIds over 200', { ...defaultSettings(), mutedSessionIds: Array.from({ length: MAX_MUTED_SESSION_IDS + 1 }, (_, i) => `s${String(i)}`) }, 'mutedSessionIds'],
  ];
  for (const [label, candidate, path] of invalid) {
    it(`rejects ${label} naming ${path}`, () => {
      const result = validateSettings(candidate);
      assert.equal(result.ok, false);
      if (!result.ok) {
        assert.equal(result.path, path);
        assert.ok(result.message.startsWith(`${path}:`), `message should start with the field path: ${result.message}`);
      }
    });
  }

  it('accepts every allowed enum value and boundary', () => {
    for (const completedPolicy of ['background', 'other-session', 'always', 'never']) {
      assert.equal(validateSettings({ ...defaultSettings(), completedPolicy }).ok, true);
    }
    for (const menubarLeftClick of ['open-app', 'open-menu']) {
      assert.equal(validateSettings({ ...defaultSettings(), menubarLeftClick }).ok, true);
    }
    for (const idleAwayMinutes of [0, 1, 60]) {
      assert.equal(validateSettings({ ...defaultSettings(), idleAwayMinutes }).ok, true);
    }
    const maxMuted = Array.from({ length: MAX_MUTED_SESSION_IDS }, (_, i) => `session-${String(i)}`);
    assert.equal(validateSettings({ ...defaultSettings(), mutedSessionIds: maxMuted }).ok, true);
  });
});

describe('mergeSettings partial and full patches', () => {
  it('applies a partial patch over the current settings without touching other keys', () => {
    const result = mergeSettings(defaultSettings(), { privacyMode: true });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.value.privacyMode, true);
    assert.equal(result.value.idleAwayMinutes, 3);
    assert.equal(result.value.events.approval, true);
  });

  it('merges events key by key', () => {
    const result = mergeSettings(defaultSettings(), { events: { completed: false } });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.value.events.completed, false);
    assert.equal(result.value.events.approval, true);
    assert.equal(result.value.events.failed, true);
  });

  it('accepts a full document as a patch', () => {
    const full = { ...defaultSettings(), menubarLeftClick: 'open-menu', idleAwayMinutes: 0, mutedSessionIds: ['s1'] };
    const result = mergeSettings(defaultSettings(), full);
    assert.equal(result.ok, true);
    if (result.ok) assert.deepEqual(result.value, full);
  });

  it('an empty patch is a no-op returning an independent copy', () => {
    const current = defaultSettings();
    const result = mergeSettings(current, {});
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(result.value, current);
    assert.notEqual(result.value, current);
  });

  it('rejects unknown keys, unknown event switches, and invalid merged values with clear codes', () => {
    const cases = [
      [{ nope: true }, 'nope'],
      [{ events: { unknownKind: true } }, 'events.unknownKind'],
      [{ events: 'x' }, 'events'],
      [{ schemaVersion: 99 }, 'schemaVersion'],
      [{ privacyMode: 'yes' }, 'privacyMode'],
      [{ completedPolicy: 'rarely' }, 'completedPolicy'],
      [{ idleAwayMinutes: 61 }, 'idleAwayMinutes'],
      [{ mutedSessionIds: new Array(201).fill('x').map((_, i) => `s${String(i)}`) }, 'mutedSessionIds'],
    ];
    for (const [patch, path] of cases) {
      const result = mergeSettings(defaultSettings(), patch);
      assert.equal(result.ok, false, `patch ${JSON.stringify(patch).slice(0, 60)} should fail`);
      if (!result.ok) assert.equal(result.path, path);
    }
    const notObject = mergeSettings(defaultSettings(), 'x');
    assert.equal(notObject.ok, false);
  });

  it('validates the patch before rejecting the schemaVersion-in-patch case', () => {
    // Sending the same schemaVersion alongside a valid change is accepted.
    const ok = mergeSettings(defaultSettings(), { schemaVersion: 1, enabled: false });
    assert.equal(ok.ok, true);
    if (ok.ok) assert.equal(ok.value.enabled, false);
  });
});

describe('resolveDshHome', () => {
  it('prefers explicit config, then $DSH_HOME, then ~/.dsh', () => {
    assert.equal(resolveDshHome({ dshHome: '/tmp/explicit' }, { DSH_HOME: '/tmp/env' }), '/tmp/explicit');
    assert.equal(resolveDshHome({}, { DSH_HOME: '/tmp/env' }), '/tmp/env');
    assert.equal(resolveDshHome(undefined, {}), join(process.env.HOME ?? '', '.dsh'));
    assert.equal(resolveDshHome({ dshHome: '   ' }, { DSH_HOME: '  ' }).endsWith('.dsh'), true);
  });
});

describe('settings store persistence', () => {
  it('starts from defaults when no file exists and reports no faults', async () => {
    const { home, cleanup } = await tempHome();
    try {
      const store = createSettingsStore({ dshHome: home });
      assert.equal(store.settingsPath, join(home, 'dsh-notify', 'settings.json'));
      assert.deepEqual(store.get(), defaultSettings());
      assert.deepEqual(store.faults(), []);
    } finally {
      await cleanup();
    }
  });

  it('update() validates, writes atomically to $DSH_HOME/dsh-notify/settings.json and returns the new settings', async () => {
    const { home, cleanup } = await tempHome();
    try {
      const written = [];
      const store = createSettingsStore({
        dshHome: home,
        fsOps: {
          write: async (tmpPath, data) => {
            written.push(tmpPath);
            writeFileSync(tmpPath, data, 'utf8');
          },
        },
      });
      const updated = await store.update({ privacyMode: true, events: { completed: false }, mutedSessionIds: ['s-1'] });
      assert.equal(updated.privacyMode, true);
      assert.equal(updated.events.completed, false);
      assert.equal(updated.events.approval, true);
      assert.deepEqual(updated.mutedSessionIds, ['s-1']);
      assert.equal(written.length, 1);
      assert.ok(written[0].startsWith(join(home, 'dsh-notify')));
      assert.notEqual(written[0], store.settingsPath, 'must write a temp file then rename');
      assert.ok(written[0].endsWith('.tmp'));
      const onDisk = JSON.parse(readFileSync(store.settingsPath, 'utf8'));
      assert.deepEqual(onDisk, updated);
      assert.deepEqual(readdirSync(join(home, 'dsh-notify')), ['settings.json'], 'no temp file left behind');
    } finally {
      await cleanup();
    }
  });

  it('update() rejects an invalid patch with E_INVALID_SETTINGS (422) and leaves disk and memory untouched', async () => {
    const { home, cleanup } = await tempHome();
    try {
      const store = createSettingsStore({ dshHome: home });
      await store.update({ idleAwayMinutes: 10 });
      await assert.rejects(store.update({ idleAwayMinutes: 100 }), (error) => {
        assert.equal(error.code, 'E_INVALID_SETTINGS');
        assert.equal(error.status, 422);
        assert.match(error.message, /idleAwayMinutes/);
        return true;
      });
      assert.equal(store.get().idleAwayMinutes, 10);
      assert.equal(JSON.parse(readFileSync(store.settingsPath, 'utf8')).idleAwayMinutes, 10);
      assert.equal(existsSync(store.settingsPath), true);
    } finally {
      await cleanup();
    }
  });

  it('a fresh store over the same home reloads the persisted settings (simulated restart)', async () => {
    const { home, cleanup } = await tempHome();
    try {
      const first = createSettingsStore({ dshHome: home });
      await first.update({ privacyMode: true, menubarShowCount: false, events: { approval: false } });
      const second = createSettingsStore({ dshHome: home });
      assert.equal(second.get().privacyMode, true);
      assert.equal(second.get().menubarShowCount, false);
      assert.equal(second.get().events.approval, false);
      assert.deepEqual(second.faults(), []);
    } finally {
      await cleanup();
    }
  });

  it('a file written by an older build missing later keys is merged over the defaults', async () => {
    const { home, cleanup } = await tempHome();
    try {
      const { mkdir } = await import('node:fs/promises');
      await mkdir(join(home, 'dsh-notify'), { recursive: true });
      writeFileSync(join(home, 'dsh-notify', 'settings.json'), JSON.stringify({ schemaVersion: 1, enabled: true, privacyMode: true, events: { approval: false } }), 'utf8');
      const store = createSettingsStore({ dshHome: home });
      assert.equal(store.get().privacyMode, true);
      assert.equal(store.get().events.approval, false);
      assert.equal(store.get().events.completed, true);
      assert.equal(store.get().idleAwayMinutes, 3);
      assert.deepEqual(store.faults(), []);
    } finally {
      await cleanup();
    }
  });

  it('a corrupt or schema-invalid file falls back to defaults and reports a fault', async () => {
    const { home, cleanup } = await tempHome();
    try {
      const { mkdir } = await import('node:fs/promises');
      await mkdir(join(home, 'dsh-notify'), { recursive: true });
      writeFileSync(join(home, 'dsh-notify', 'settings.json'), '{ not json', 'utf8');
      const corrupt = createSettingsStore({ dshHome: home });
      assert.deepEqual(corrupt.get(), defaultSettings());
      assert.deepEqual(corrupt.faults(), ['settings_corrupt_json']);

      writeFileSync(join(home, 'dsh-notify', 'settings.json'), JSON.stringify({ ...defaultSettings(), menubarLeftClick: 'open-settings' }), 'utf8');
      const invalid = createSettingsStore({ dshHome: home });
      assert.deepEqual(invalid.get(), defaultSettings());
      assert.deepEqual(invalid.faults(), ['settings_invalid_schema']);

      writeFileSync(join(home, 'dsh-notify', 'settings.json'), '[]', 'utf8');
      const notObject = createSettingsStore({ dshHome: home });
      assert.deepEqual(notObject.faults(), ['settings_invalid_schema']);
    } finally {
      await cleanup();
    }
  });

  it('a rename failure surfaces E_SETTINGS_IO, cleans the temp file and keeps the previous settings', async () => {
    const { home, cleanup } = await tempHome();
    try {
      /** @type {string[]} */
      const tempFiles = [];
      const store = createSettingsStore({
        dshHome: home,
        fsOps: {
          write: async (tmpPath, data) => {
            tempFiles.push(tmpPath);
            writeFileSync(tmpPath, data, 'utf8');
          },
          rename: async () => {
            throw new Error('disk full');
          },
        },
      });
      await assert.rejects(store.update({ privacyMode: true }), (error) => {
        assert.equal(error.code, 'E_SETTINGS_IO');
        assert.equal(error.status, 500);
        return true;
      });
      assert.equal(tempFiles.length, 1);
      assert.equal(existsSync(tempFiles[0]), false, 'temp file removed after a failed rename');
      assert.equal(store.get().privacyMode, false, 'in-memory settings unchanged');
    } finally {
      await cleanup();
    }
  });
});

describe('write lock and atomic writer', () => {
  it('serialises concurrent writes for the same key in FIFO order', async () => {
    const lock = createWriteLock();
    /** @type {string[]} */
    const order = [];
    let releaseFirst;
    const first = lock.withLock('k', async () => {
      order.push('first-start');
      await new Promise((resolve) => { releaseFirst = resolve; });
      order.push('first-end');
    });
    const second = lock.withLock('k', async () => {
      order.push('second-start');
      order.push('second-end');
    });
    const third = lock.withLock('k', () => {
      order.push('third');
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(order, ['first-start']);
    assert.equal(lock.isLocked('k'), true);
    releaseFirst();
    await Promise.all([first, second, third]);
    assert.deepEqual(order, ['first-start', 'first-end', 'second-start', 'second-end', 'third']);
    assert.equal(lock.isLocked('k'), false);
  });

  it('different keys run independently and a rejected task releases its lock', async () => {
    const lock = createWriteLock();
    const a = lock.withLock('a', async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      throw new Error('boom');
    });
    const b = lock.withLock('b', () => 'b-ok');
    assert.equal(await b, 'b-ok');
    await assert.rejects(a, /boom/);
    assert.equal(lock.isLocked('a'), false);
    assert.equal(await lock.withLock('a', () => 'after'), 'after');
  });

  it('rejects invalid keys and tasks', async () => {
    const lock = createWriteLock();
    await assert.rejects(() => lock.withLock('', () => 1), TypeError);
    // @ts-expect-error runtime guard
    await assert.rejects(() => lock.withLock('k', null), TypeError);
  });

  it('concurrent settings updates are all applied without lost updates', async () => {
    const { home, cleanup } = await tempHome();
    try {
      const store = createSettingsStore({ dshHome: home });
      assert.equal(SETTINGS_LOCK_KEY, 'dsh-notify:settings');
      // Two updaters race: the second waits for the first and patches the result.
      const updates = await Promise.all([
        store.update({ events: { approval: false } }),
        store.update({ events: { choice: false } }),
        store.update({ privacyMode: true }),
        store.update({ mutedSessionIds: ['a', 'b'] }),
      ]);
      assert.equal(updates.length, 4);
      const final = store.get();
      assert.equal(final.events.approval, false);
      assert.equal(final.events.choice, false);
      assert.equal(final.privacyMode, true);
      assert.deepEqual(final.mutedSessionIds, ['a', 'b']);
      const onDisk = JSON.parse(readFileSync(store.settingsPath, 'utf8'));
      assert.deepEqual(onDisk, final);
      const leftovers = readdirSync(join(home, 'dsh-notify')).filter((name) => name !== 'settings.json');
      assert.deepEqual(leftovers, []);
    } finally {
      await cleanup();
    }
  });

  it('writeFileAtomic leaves the previous target intact when the write fails', async () => {
    const { home, cleanup } = await tempHome();
    try {
      const target = join(home, 'data.json');
      writeFileSync(target, 'old', 'utf8');
      await assert.rejects(writeFileAtomic(target, 'new', {
        ops: {
          write: async () => { throw new Error('no space'); },
        },
      }), /no space/);
      assert.equal(readFileSync(target, 'utf8'), 'old');
      assert.deepEqual(readdirSync(home), ['data.json']);
      await writeFileAtomic(target, 'new');
      assert.equal(readFileSync(target, 'utf8'), 'new');
      assert.deepEqual(readdirSync(home), ['data.json']);
    } finally {
      await cleanup();
    }
  });
});

describe('settings: menubarEnabled (backward-compatible addition)', () => {
  it('defaults to true and accepts true/false', () => {
    assert.equal(defaultSettings().menubarEnabled, true);
    assert.equal(DEFAULT_SETTINGS.menubarEnabled, true);
    assert.equal(validateSettings({ ...defaultSettings(), menubarEnabled: false }).ok, true);
    assert.equal(validateSettings({ ...defaultSettings(), menubarEnabled: true }).ok, true);
  });

  it('rejects non-boolean menubarEnabled', () => {
    for (const bad of ['yes', 1, null, 0]) {
      const res = validateSettings({ ...defaultSettings(), menubarEnabled: bad });
      assert.equal(res.ok, false, String(bad));
      assert.equal(res.path, 'menubarEnabled');
      assert.match(res.message, /menubarEnabled: must be a boolean/);
    }
  });

  it('a file written before menubarEnabled existed loads with the default true', async () => {
    const { home, cleanup } = await tempHome();
    try {
      const store = createSettingsStore({ dshHome: home });
      const legacy = { ...defaultSettings() };
      delete legacy.menubarEnabled;
      // Write through the store's own update then strip the key from disk to simulate an old build.
      await store.update({ privacyMode: true });
      const raw = JSON.parse(readFileSync(store.settingsPath, 'utf8'));
      delete raw.menubarEnabled;
      writeFileSync(store.settingsPath, `${JSON.stringify(raw, null, 2)}\n`);
      const reloaded = createSettingsStore({ dshHome: home });
      assert.equal(reloaded.get().menubarEnabled, true);
      assert.equal(reloaded.get().privacyMode, true);
      assert.deepEqual(reloaded.faults(), []);
    } finally {
      await cleanup();
    }
  });

  it('mergeSettings accepts a menubarEnabled patch and persists it atomically', async () => {
    const { home, cleanup } = await tempHome();
    try {
      const store = createSettingsStore({ dshHome: home });
      const updated = await store.update({ menubarEnabled: false });
      assert.equal(updated.menubarEnabled, false);
      assert.equal(JSON.parse(readFileSync(store.settingsPath, 'utf8')).menubarEnabled, false);
      const back = await store.update({ menubarEnabled: true });
      assert.equal(back.menubarEnabled, true);
      await assert.rejects(() => store.update({ menubarEnabled: 'off' }), (error) => error.code === 'E_INVALID_SETTINGS');
    } finally {
      await cleanup();
    }
  });
});

describe('settings: deprecated soundMode / badgeEnabled keys are stripped silently', () => {
  it('DEPRECATED_KEYS exports exactly the two removed keys and is a Set', () => {
    assert.equal(DEPRECATED_KEYS instanceof Set, true);
    assert.deepEqual([...DEPRECATED_KEYS].sort(), ['badgeEnabled', 'soundMode']);
    assert.equal(DEPRECATED_KEYS.has('soundMode'), true);
    assert.equal(DEPRECATED_KEYS.has('badgeEnabled'), true);
    assert.equal(DEPRECATED_KEYS.has('enabled'), false);
  });

  it('a legacy settings.json written by an older build loads clean with defaults and no faults', async () => {
    const { home, cleanup } = await tempHome();
    try {
      const { mkdir } = await import('node:fs/promises');
      await mkdir(join(home, 'dsh-notify'), { recursive: true });
      const legacy = {
        schemaVersion: 1,
        enabled: false,
        events: { approval: false, choice: true, input: true, failed: true, completed: true, burst: true },
        completedPolicy: 'always',
        idleAwayMinutes: 1,
        keepOnReturn: true,
        privacyMode: true,
        muteSubagents: false,
        mutedSessionIds: ['s-old'],
        menubarEnabled: true,
        soundMode: 'off',
        badgeEnabled: false,
      };
      writeFileSync(join(home, 'dsh-notify', 'settings.json'), `${JSON.stringify(legacy, null, 2)}\n`, 'utf8');
      const store = createSettingsStore({ dshHome: home });
      const loaded = store.get();
      assert.deepEqual(store.faults(), [], 'deprecated keys are not a fault');
      assert.equal(loaded.enabled, false);
      assert.equal(loaded.privacyMode, true);
      assert.equal(loaded.completedPolicy, 'always');
      assert.equal(loaded.idleAwayMinutes, 1);
      assert.equal(loaded.mutedSessionIds[0], 's-old');
      assert.equal('soundMode' in loaded, false, 'the deprecated key is dropped from the loaded document');
      assert.equal('badgeEnabled' in loaded, false);
      // The two new menu-bar fields take their schema defaults from the same legacy file.
      assert.equal(loaded.menubarLeftClick, 'open-app');
      assert.equal(loaded.menubarShowCount, true);
      assert.deepEqual(validateSettings(loaded).ok, true);
      // A subsequent update must not write the deprecated keys back to disk.
      await store.update({ keepOnReturn: false });
      const onDisk = JSON.parse(readFileSync(store.settingsPath, 'utf8'));
      assert.equal('soundMode' in onDisk, false, 'the next write drops the deprecated keys for good');
      assert.equal('badgeEnabled' in onDisk, false);
      assert.equal(onDisk.keepOnReturn, false);
    } finally {
      await cleanup();
    }
  });

  it('a legacy settings.json with only the deprecated keys still loads over defaults', async () => {
    const { home, cleanup } = await tempHome();
    try {
      const { mkdir } = await import('node:fs/promises');
      await mkdir(join(home, 'dsh-notify'), { recursive: true });
      writeFileSync(join(home, 'dsh-notify', 'settings.json'), JSON.stringify({ schemaVersion: 1, soundMode: 'custom', badgeEnabled: true }), 'utf8');
      const store = createSettingsStore({ dshHome: home });
      const loaded = store.get();
      assert.deepEqual(store.faults(), []);
      assert.deepEqual(loaded, defaultSettings(), 'every field falls back to the schema default');
    } finally {
      await cleanup();
    }
  });

  it('a legacy settings.json whose only other key is unknown still falls back to defaults with a fault', async () => {
    const { home, cleanup } = await tempHome();
    try {
      const { mkdir } = await import('node:fs/promises');
      await mkdir(join(home, 'dsh-notify'), { recursive: true });
      writeFileSync(join(home, 'dsh-notify', 'settings.json'), JSON.stringify({ ...defaultSettings(), soundMode: 'off', bogus: true }), 'utf8');
      const store = createSettingsStore({ dshHome: home });
      assert.deepEqual(store.faults(), ['settings_invalid_schema']);
      assert.deepEqual(store.get(), defaultSettings());
    } finally {
      await cleanup();
    }
  });

  it('mergeSettings strips deprecated keys from a patch but still rejects any other unknown key', () => {
    const current = { ...defaultSettings(), enabled: false, privacyMode: true };
    const stripped = mergeSettings(current, { soundMode: 'off', badgeEnabled: false, keepOnReturn: true });
    assert.equal(stripped.ok, true);
    if (!stripped.ok) return;
    assert.equal('soundMode' in stripped.value, false);
    assert.equal('badgeEnabled' in stripped.value, false);
    assert.equal(stripped.value.keepOnReturn, true);
    assert.equal(stripped.value.enabled, false, 'other keys are preserved');
    assert.equal(stripped.value.privacyMode, true);
    // A patch made only of deprecated keys is a valid no-op.
    const noop = mergeSettings(current, { soundMode: 'system', badgeEnabled: true });
    assert.equal(noop.ok, true);
    if (noop.ok) assert.deepEqual(noop.value, current);
    // Any other unknown key is still rejected, even alongside deprecated ones.
    const unknown = mergeSettings(current, { soundMode: 'off', bogus: 1 });
    assert.equal(unknown.ok, false);
    if (!unknown.ok) assert.equal(unknown.path, 'bogus');
    // Destructive values on deprecated keys are ignored, not validated.
    const junk = mergeSettings(current, { soundMode: 42, badgeEnabled: { nested: true } });
    assert.equal(junk.ok, true);
    if (junk.ok) assert.deepEqual(junk.value, current);
  });

  it('validateSettings still rejects the deprecated keys as unknown (they are not schema fields)', () => {
    const withSound = validateSettings({ ...defaultSettings(), soundMode: 'system' });
    assert.equal(withSound.ok, false);
    if (!withSound.ok) assert.equal(withSound.path, 'soundMode');
    const withBadge = validateSettings({ ...defaultSettings(), badgeEnabled: true });
    assert.equal(withBadge.ok, false);
    if (!withBadge.ok) assert.equal(withBadge.path, 'badgeEnabled');
  });

  it('update() accepts a deprecated-only patch and persists without the deprecated keys', async () => {
    const { home, cleanup } = await tempHome();
    try {
      const store = createSettingsStore({ dshHome: home });
      const updated = await store.update({ soundMode: 'off', badgeEnabled: false });
      assert.equal('soundMode' in updated, false);
      assert.equal('badgeEnabled' in updated, false);
      const onDisk = JSON.parse(readFileSync(store.settingsPath, 'utf8'));
      assert.equal('soundMode' in onDisk, false);
      assert.equal('badgeEnabled' in onDisk, false);
      assert.deepEqual(onDisk, defaultSettings());
    } finally {
      await cleanup();
    }
  });
});

describe('settings: menubarLeftClick / menubarShowCount (backward-compatible addition)', () => {
  it('default to open-app / true and accept both values', () => {
    const defaults = defaultSettings();
    assert.equal(defaults.menubarLeftClick, 'open-app');
    assert.equal(defaults.menubarShowCount, true);
    assert.equal(validateSettings({ ...defaults, menubarLeftClick: 'open-menu' }).ok, true);
    assert.equal(validateSettings({ ...defaults, menubarShowCount: false }).ok, true);
    assert.equal(validateSettings({ ...defaults, menubarLeftClick: 'open-menu', menubarShowCount: false }).ok, true);
  });

  it('reject non-boolean menubarShowCount and invalid menubarLeftClick values', () => {
    for (const bad of ['yes', 1, null, 0]) {
      const res = validateSettings({ ...defaultSettings(), menubarShowCount: bad });
      assert.equal(res.ok, false, String(bad));
      if (!res.ok) assert.equal(res.path, 'menubarShowCount');
    }
    for (const bad of ['open-app ', 'OPEN-APP', 'open-settings', '', 1, null]) {
      const res = validateSettings({ ...defaultSettings(), menubarLeftClick: bad });
      assert.equal(res.ok, false, String(bad));
      assert.equal(res.path, 'menubarLeftClick');
    }
  });

  it('a file written before these two fields existed loads with their defaults', async () => {
    const { home, cleanup } = await tempHome();
    try {
      const store = createSettingsStore({ dshHome: home });
      await store.update({ privacyMode: true, menubarLeftClick: 'open-menu', menubarShowCount: false });
      const raw = JSON.parse(readFileSync(store.settingsPath, 'utf8'));
      delete raw.menubarLeftClick;
      delete raw.menubarShowCount;
      writeFileSync(store.settingsPath, `${JSON.stringify(raw, null, 2)}\n`);
      const reloaded = createSettingsStore({ dshHome: home });
      assert.equal(reloaded.get().menubarLeftClick, 'open-app');
      assert.equal(reloaded.get().menubarShowCount, true);
      assert.equal(reloaded.get().privacyMode, true);
      assert.deepEqual(reloaded.faults(), []);
    } finally {
      await cleanup();
    }
  });

  it('mergeSettings applies the two new fields and persists them atomically', async () => {
    const { home, cleanup } = await tempHome();
    try {
      const store = createSettingsStore({ dshHome: home });
      const updated = await store.update({ menubarLeftClick: 'open-menu', menubarShowCount: false });
      assert.equal(updated.menubarLeftClick, 'open-menu');
      assert.equal(updated.menubarShowCount, false);
      const onDisk = JSON.parse(readFileSync(store.settingsPath, 'utf8'));
      assert.equal(onDisk.menubarLeftClick, 'open-menu');
      assert.equal(onDisk.menubarShowCount, false);
      await assert.rejects(() => store.update({ menubarLeftClick: 'nope' }), (error) => error.code === 'E_INVALID_SETTINGS' && error.status === 422);
      await assert.rejects(() => store.update({ menubarShowCount: 'off' }), (error) => error.code === 'E_INVALID_SETTINGS');
      assert.equal(store.get().menubarLeftClick, 'open-menu', 'a rejected patch leaves the stored value alone');
    } finally {
      await cleanup();
    }
  });
});

describe('settings: muteEnabled (backward-compatible addition)', () => {
  it('defaults to true and accepts true/false', () => {
    assert.equal(defaultSettings().muteEnabled, true);
    assert.equal(DEFAULT_SETTINGS.muteEnabled, true);
    assert.equal(validateSettings({ ...defaultSettings(), muteEnabled: false }).ok, true);
    assert.equal(validateSettings({ ...defaultSettings(), muteEnabled: true }).ok, true);
  });

  it('rejects non-boolean muteEnabled', () => {
    for (const bad of ['yes', 1, null, 0, {}]) {
      const res = validateSettings({ ...defaultSettings(), muteEnabled: bad });
      assert.equal(res.ok, false, String(bad));
      if (!res.ok) {
        assert.equal(res.path, 'muteEnabled');
        assert.match(res.message, /muteEnabled: must be a boolean/);
      }
    }
  });

  it('a file written before muteEnabled existed loads with the default true', async () => {
    const { home, cleanup } = await tempHome();
    try {
      const store = createSettingsStore({ dshHome: home });
      await store.update({ privacyMode: true, mutedSessionIds: ['s-kept'] });
      const raw = JSON.parse(readFileSync(store.settingsPath, 'utf8'));
      delete raw.muteEnabled;
      writeFileSync(store.settingsPath, `${JSON.stringify(raw, null, 2)}\n`);
      const reloaded = createSettingsStore({ dshHome: home });
      assert.equal(reloaded.get().muteEnabled, true);
      assert.equal(reloaded.get().privacyMode, true);
      assert.deepEqual(reloaded.get().mutedSessionIds, ['s-kept']);
      assert.deepEqual(reloaded.faults(), []);
    } finally {
      await cleanup();
    }
  });

  it('mergeSettings applies a muteEnabled patch and persists it without touching the saved mute list', async () => {
    const { home, cleanup } = await tempHome();
    try {
      const store = createSettingsStore({ dshHome: home });
      await store.update({ mutedSessionIds: ['s-kept'] });
      const off = await store.update({ muteEnabled: false });
      assert.equal(off.muteEnabled, false);
      assert.deepEqual(off.mutedSessionIds, ['s-kept'], 'turning muting off keeps the saved ids');
      const onDisk = JSON.parse(readFileSync(store.settingsPath, 'utf8'));
      assert.equal(onDisk.muteEnabled, false);
      assert.deepEqual(onDisk.mutedSessionIds, ['s-kept']);
      const on = await store.update({ muteEnabled: true });
      assert.equal(on.muteEnabled, true);
      await assert.rejects(() => store.update({ muteEnabled: 'off' }), (error) => error.code === 'E_INVALID_SETTINGS' && error.status === 422);
      assert.equal(store.get().muteEnabled, true, 'a rejected patch leaves the stored value alone');
    } finally {
      await cleanup();
    }
  });
});
