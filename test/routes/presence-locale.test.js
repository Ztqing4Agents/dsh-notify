/**
 * v0.2.2 locale hot-switch: `POST /presence` accepts an optional `locale` (`'zh'` | `'en'`).
 *
 *   - routes layer: only a supported value that differs from the last supported one fires
 *     the injected `onLocaleChange` hook (the first valid value fires too); unsupported /
 *     malformed / missing values are ignored silently (still 200); a request rejected with
 *     400 never fires the hook; a throwing hook is warned about, never turned into a 500.
 *   - plugin layer (`index.js`): the hook rewrites the menu-bar view copy and the localized
 *     test-notice title through the isolated `DSH_HOME` view file (mock helper spawn).
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { ROUTES } from '../../lib/shared/constants.js';
import { call, startRoutes, waitFor } from '../helpers/harness.js';

const en = JSON.parse(await readFile(new URL('../../locale/en.json', import.meta.url), 'utf8'));
const zh = JSON.parse(await readFile(new URL('../../locale/zh.json', import.meta.url), 'utf8'));

/**
 * Start an in-process server over a hand-built route table with an injected
 * `onLocaleChange` hook (the plugin composition root is not involved).
 * @param {{onLocaleChange?: (locale: string) => void, warn?: (message: string) => void}} options - hooks.
 * @param {(base: string) => Promise<void>} run - test body.
 * @returns {Promise<void>} resolves after the server and temp home are torn down.
 */
async function withPresenceRoutes(options, run) {
  const { createRoutes } = await import('../../lib/routes.js');
  const { NoticeQueue } = await import('../../lib/notices.js');
  const { createSettingsStore } = await import('../../lib/settings-store.js');
  const { createServer } = await import('node:http');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dshHome = await mkdtemp(join(tmpdir(), 'dsh-notify-presence-locale-'));
  const settings = createSettingsStore({ dshHome });
  const queue = new NoticeQueue({ bootId: 'boot-presence-locale', getSettings: () => settings.get() });
  const runtime = createRoutes({
    version: '0.2.2',
    platform: 'linux',
    desktop: false,
    bootId: 'boot-presence-locale',
    queue,
    settings,
    warn: options.warn ?? (() => {}),
    ...(options.onLocaleChange !== undefined ? { onLocaleChange: options.onLocaleChange } : {}),
  });
  const handler = runtime.routes.find((route) => route.path === ROUTES.presence).handler;
  const server = createServer((req, res) => { void handler(req, res); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(() => resolve(undefined)));
    server.closeAllConnections?.();
    runtime.dispose();
    queue.dispose();
    await rm(dshHome, { recursive: true, force: true });
  }
}

/** Presence body with an optional locale field. */
const presenceBody = (locale, extra = {}) => ({
  windowId: 'w1',
  focused: false,
  activeSessionId: null,
  ...(locale === undefined ? {} : { locale }),
  ...extra,
});

describe('POST /presence locale hint: onLocaleChange hook (routes layer)', () => {
  it("fires on the first valid value, then only when the supported value changes ('en' → 'zh')", async () => {
    const seen = [];
    await withPresenceRoutes({ onLocaleChange: (locale) => seen.push(locale) }, async (base) => {
      const first = await call(base, 'POST', ROUTES.presence, { body: presenceBody('en') });
      assert.equal(first.status, 200);
      assert.equal(first.body.ok, true);
      assert.deepEqual(seen, ['en'], 'the first valid value fires the hook');

      await call(base, 'POST', ROUTES.presence, { body: presenceBody('en') });
      await call(base, 'POST', ROUTES.presence, { body: presenceBody('en', { windowId: 'w2' }) });
      assert.deepEqual(seen, ['en'], 'a repeated value (even from another window) is silent');

      const switched = await call(base, 'POST', ROUTES.presence, { body: presenceBody('zh') });
      assert.equal(switched.status, 200);
      assert.deepEqual(seen, ['en', 'zh'], 'switching the locale fires the hook once');

      await call(base, 'POST', ROUTES.presence, { body: presenceBody('zh') });
      assert.deepEqual(seen, ['en', 'zh']);
    });
  });

  it('ignores unsupported, malformed and missing locale values with 200 and no hook call', async () => {
    const seen = [];
    await withPresenceRoutes({ onLocaleChange: (locale) => seen.push(locale) }, async (base) => {
      for (const bad of ['fr', 'EN', 'zh-CN', 'en-US', '', 123, true, null, ['en'], { code: 'en' }]) {
        const res = await call(base, 'POST', ROUTES.presence, { body: presenceBody(bad) });
        assert.equal(res.status, 200, `locale ${JSON.stringify(bad)} is tolerated`);
        assert.equal(res.body.ok, true, `locale ${JSON.stringify(bad)} still answers ok`);
        assert.deepEqual(seen, [], `locale ${JSON.stringify(bad)} never fires the hook`);
      }
      const missing = await call(base, 'POST', ROUTES.presence, { body: presenceBody(undefined) });
      assert.equal(missing.status, 200, 'an older client without locale keeps working');
      assert.deepEqual(seen, [], 'a missing locale never fires the hook');
      // The noise did not poison the "last valid value" memory: a valid value still fires.
      await call(base, 'POST', ROUTES.presence, { body: presenceBody('en') });
      assert.deepEqual(seen, ['en']);
    });
  });

  it('a request rejected with 400 never fires the hook, even when it carries a valid locale', async () => {
    const seen = [];
    await withPresenceRoutes({ onLocaleChange: (locale) => seen.push(locale) }, async (base) => {
      const res = await call(base, 'POST', ROUTES.presence, { body: presenceBody('en', { focused: 'yes' }) });
      assert.equal(res.status, 400);
      assert.equal(res.body.error.code, 'E_BAD_REQUEST');
      assert.deepEqual(seen, []);
      // The rejected request did not consume the "first valid value" slot either.
      const ok = await call(base, 'POST', ROUTES.presence, { body: presenceBody('en') });
      assert.equal(ok.status, 200);
      assert.deepEqual(seen, ['en']);
    });
  });

  it('a throwing hook is warned about and the presence report still answers 200', async () => {
    const seen = [];
    const warnings = [];
    await withPresenceRoutes({
      onLocaleChange: (locale) => {
        seen.push(locale);
        throw new Error('locale hook boom');
      },
      warn: (message) => warnings.push(message),
    }, async (base) => {
      const res = await call(base, 'POST', ROUTES.presence, { body: presenceBody('en') });
      assert.equal(res.status, 200);
      assert.equal(res.body.ok, true);
      assert.deepEqual(seen, ['en']);
      assert.equal(warnings.some((message) => message.includes('presence locale hook failed') && message.includes('locale hook boom')), true);
    });
  });
});

describe('index.js: POST /presence hot-switches the menu-bar copy and the test title', () => {
  it('the menu-bar view copy and the localized test-notice title follow the reported locale', async () => {
    const spawnCalls = [];
    const spawnImpl = (command, args, options) => {
      const child = {
        killed: false,
        kill() {},
        unref() {},
        on() { return child; },
        once() { return child; },
      };
      spawnCalls.push({ command, args: [...args], options });
      return child;
    };
    // Inject the darwin platform so the helper logic runs on every CI platform; the
    // helper itself is a mock (no osascript, no menu bar, no real ~/.dsh).
    const h = await startRoutes({ platform: 'darwin', menubar: { spawnImpl, throttleMs: 0, quitGraceMs: 10 } });
    try {
      const viewPath = join(h.dshHome, 'dsh-notify', 'menubar-view.json');
      /** @returns {Promise<any>} the current view, or null before the first write. */
      const readView = async () => {
        try {
          return JSON.parse(await readFile(viewPath, 'utf8'));
        } catch {
          return null;
        }
      };
      assert.equal(await waitFor(() => spawnCalls.length === 1, 2000), true, 'the helper starts once on the injected darwin platform');
      assert.equal(spawnCalls[0].command, '/usr/bin/osascript');

      const post = (path, body) => call(h.base, 'POST', path, { body });

      // English: presence reports the UI locale, the menu-bar copy switches immediately.
      await post(ROUTES.presence, presenceBody('en'));
      assert.equal(
        await waitFor(async () => (await readView())?.i18n?.openApp === en['menubar.openApp'], 2000),
        true,
        'the menu-bar copy switches to English without restarting the helper',
      );
      assert.equal(spawnCalls.length, 1, 'no helper restart on a locale change');

      // The test notice title follows the new locale.
      const testEn = await post(ROUTES.test, { kind: 'approval' });
      assert.equal(testEn.status, 200);
      assert.equal(
        await waitFor(async () => (await readView())?.items?.[0]?.title === en['menubar.testTitle'], 2000),
        true,
        'the test unread entry carries the English test title',
      );

      // Back to Chinese: copy and test title switch again.
      await post(ROUTES.presence, presenceBody('zh'));
      assert.equal(
        await waitFor(async () => (await readView())?.i18n?.openApp === zh['menubar.openApp'], 2000),
        true,
        'the menu-bar copy switches back to Chinese',
      );
      const testZh = await post(ROUTES.test, { kind: 'approval' });
      assert.equal(testZh.status, 200);
      assert.equal(
        await waitFor(async () => (await readView())?.items?.[0]?.title === zh['menubar.testTitle'], 2000),
        true,
        'the test unread entry follows the Chinese locale',
      );

      // An unsupported locale neither errors nor changes the language.
      const bogus = await post(ROUTES.presence, presenceBody('fr'));
      assert.equal(bogus.status, 200, 'an unsupported locale is ignored, not rejected');
      await post(ROUTES.test, { kind: 'approval' });
      assert.equal(
        await waitFor(async () => (await readView())?.items?.[0]?.title === zh['menubar.testTitle'], 2000),
        true,
        'an unsupported locale leaves the copy in Chinese',
      );
      const view = await readView();
      assert.equal(view.i18n.openApp, zh['menubar.openApp']);
      assert.equal(view.i18n.kinds.approval, zh['menubar.kind.approval']);
    } finally {
      await h.dispose();
    }
  });
});
