/**
 * Regression for the isolated-host kill switch `DSH_NOTIFY_NO_MENUBAR=1`.
 *
 * Kept in its own file because `process.env` is process-global and Node's test runner
 * executes test files concurrently; mutating the environment here cannot affect other
 * files' expectations about `menubar.active`.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { ROUTES } from '../../lib/shared/constants.js';
import { call, startRoutes } from '../helpers/harness.js';

test('host env: DSH_NOTIFY_NO_MENUBAR=1 skips the menubar helper without changing settings.menubarEnabled', async () => {
  const previous = process.env.DSH_NOTIFY_NO_MENUBAR;
  process.env.DSH_NOTIFY_NO_MENUBAR = '1';
  let spawnCalls = 0;
  const spawnImpl = () => {
    spawnCalls += 1;
    throw new Error('DSH_NOTIFY_NO_MENUBAR=1 must not spawn the helper');
  };
  let h;
  try {
    h = await startRoutes({ platform: 'darwin', menubar: { spawnImpl } });
    const health = await call(h.base, 'GET', ROUTES.health);
    assert.equal(health.status, 200);
    assert.equal(health.body.menubar.active, false, 'no helper process is started');
    assert.equal(health.body.menubar.enabled, true, 'settings still report menubarEnabled=true');
    assert.equal(health.body.menubar.supported, true, 'darwin remains supported');
    assert.equal(spawnCalls, 0, 'spawnImpl is never invoked');
    // A no-op settings write materializes the settings document on disk under DSH_HOME.
    const written = await call(h.base, 'POST', ROUTES.settings, { body: {} });
    assert.equal(written.status, 200);
    const persisted = JSON.parse(readFileSync(join(h.dshHome, 'dsh-notify', 'settings.json'), 'utf8'));
    assert.equal(persisted.menubarEnabled, true, 'the persisted settings document keeps menubarEnabled=true');
  } finally {
    if (previous === undefined) delete process.env.DSH_NOTIFY_NO_MENUBAR;
    else process.env.DSH_NOTIFY_NO_MENUBAR = previous;
    await h?.dispose();
  }
});
