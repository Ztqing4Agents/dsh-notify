/**
 * Regression tests for the R11 exemption of `scripts/check-arch.mjs`: only
 * `lib/menubar.js` may name `osascript`; every other file and every other external
 * helper name stays blocked. Fixtures live in an isolated temp root (the script takes
 * `--root <dir>`), so the real repo tree is never touched.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const ROOT = new URL('../../', import.meta.url).pathname;
const SCRIPT = fileURLToPath(new URL('../../scripts/check-arch.mjs', import.meta.url));

/**
 * Run check-arch over one isolated fixture root.
 * @returns {Promise<{status: number|null, out: string}>} result.
 */
async function runWith(files) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-notify-check-arch-'));
  try {
    for (const [rel, text] of Object.entries(files)) {
      await mkdir(join(dir, rel, '..'), { recursive: true });
      await writeFile(join(dir, rel), text);
    }
    const run = spawnSync(process.execPath, [SCRIPT, '--root', dir], { encoding: 'utf8' });
    return { status: run.status, out: `${run.stdout}\n${run.stderr}` };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('check-arch: R11 osascript exemption scope', () => {
  it('lib/menubar.js may name osascript (exempt)', async () => {
    const res = await runWith({ 'lib/menubar.js': "export const bin = 'osascript';\n" });
    assert.equal(res.status, 0, res.out);
  });

  it('lib/menubar.js may NOT name any other external helper (swift / pwsh / terminal-notifier / dbus-next)', async () => {
    for (const name of ['swift', 'pwsh', 'terminal-notifier', 'dbus-next', 'powershell']) {
      const res = await runWith({ 'lib/menubar.js': `export const bin = '${name}';\n` });
      assert.notEqual(res.status, 0, `${name} must stay blocked in lib/menubar.js`);
      assert.match(res.out, /R11/);
      assert.match(res.out, new RegExp(name.replace('-', '\\-')));
    }
  });

  it('every other lib file / index.js stays blocked for osascript', async () => {
    for (const rel of ['lib/focus.js', 'lib/notices.js', 'lib/unread.js', 'index.js']) {
      const res = await runWith({ [rel]: "export const bin = 'osascript';\n" });
      assert.notEqual(res.status, 0, `${rel} must stay blocked for osascript`);
      assert.match(res.out, /R11/);
      assert.match(res.out, /osascript/);
    }
  });

  it('the real repo passes (menubar.js is imported by index.js without tripping R12 either)', async () => {
    const run = spawnSync(process.execPath, [SCRIPT, '--root', ROOT], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stdout + run.stderr);
  });
});
