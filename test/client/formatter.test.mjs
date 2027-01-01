import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createI18n, detectLocale, normalizeLocale, createI18n as _unused } from '../../src/client/shared/i18n.ts';
import { formatNotice, isBurstSummary, MAX_BODY_LENGTH, sessionNameOf } from '../../src/client/domains/delivery/formatter.ts';
import { makeSettings, makeShow } from './helpers.mjs';

const zh = createI18n('zh');
const en = createI18n('en');

test('i18n: locale detection prefers explicit host locale, then navigator language, then zh', () => {
  assert.equal(detectLocale('en-US', 'zh-CN'), 'en');
  assert.equal(detectLocale(undefined, 'en-GB'), 'en');
  assert.equal(detectLocale('zh-CN', 'en-US'), 'zh');
  assert.equal(detectLocale(undefined, undefined), 'zh');
  assert.equal(detectLocale('fr-FR', 'de-DE'), 'zh');
  assert.equal(normalizeLocale('EN_us'), 'en');
  assert.equal(normalizeLocale('fr-FR'), null);
  assert.equal(normalizeLocale('en_US'), 'en');
  assert.equal(normalizeLocale('ZH-Hans'), 'zh');
  assert.equal(normalizeLocale(''), null);
});

test('i18n: placeholders are interpolated and unknown keys fall back to the key', () => {
  assert.equal(zh('notice.approval.title', { session: 'Build' }), '审批请求 · Build');
  assert.equal(en('notice.approval.title', { session: 'Build' }), 'Approval requested · Build');
  assert.equal(en('notice.burst.title', { count: 3 }), '3 background tasks completed');
  assert.equal(zh('notice.burst.title', { count: 3 }), '3 个后台任务已完成');
  assert.equal(en('nonexistent.key'), 'nonexistent.key');
  assert.equal(en('notice.unknownSession', { unused: 1 }), 'Untitled session');
});

test('formatter: five notice kinds use their localized titles (zh and en)', () => {
  const settings = makeSettings();
  const cases = [
    ['approval', '审批请求 · Refactor build', 'Approval requested · Refactor build'],
    ['choice', '需要选择 · Refactor build', 'Choice needed · Refactor build'],
    ['input', '需要输入 · Refactor build', 'Input needed · Refactor build'],
    ['completed', '回复完成 · Refactor build', 'Reply ready · Refactor build'],
    ['failed', '任务中断 · Refactor build', 'Task interrupted · Refactor build'],
  ];
  for (const [notice, zhTitle, enTitle] of cases) {
    const event = makeShow({ notice });
    const zhOut = formatNotice(event, settings, zh);
    const enOut = formatNotice(event, settings, en);
    assert.equal(zhOut.title, zhTitle);
    assert.equal(enOut.title, enTitle);
    assert.equal(zhOut.tag, 'dsh-notify:session-a');
    assert.equal(zhOut.key, 'session-a');
    assert.equal(zhOut.sessionId, 'session-a');
  }
});

test('formatter: body carries the host detail unless privacyMode is on', () => {
  const event = makeShow({ detail: 'rm -rf build · deletes the build directory' });
  const open = formatNotice(event, makeSettings({ privacyMode: false }), en);
  assert.equal(open.body, 'rm -rf build · deletes the build directory');
  const closed = formatNotice(event, makeSettings({ privacyMode: true }), en);
  assert.equal(closed.body, '');
  assert.ok(!closed.title.includes('rm -rf'));
  assert.ok(!closed.title.includes('deletes'));
  // The title keeps kind + session name even in privacy mode.
  assert.equal(closed.title, 'Approval requested · Refactor build');
});

test('formatter: privacy mode hides the reply snippet for completed notices too', () => {
  const event = makeShow({ notice: 'completed', detail: 'The secret plan is in the vault.', sessionTitle: 'Vault' });
  const closed = formatNotice(event, makeSettings({ privacyMode: true }), en);
  assert.equal(closed.body, '');
  assert.ok(!JSON.stringify(closed).includes('secret plan'));
  assert.equal(closed.title, 'Reply ready · Vault');
});

test('formatter: empty or whitespace sessionTitle falls back to the localized untitled session', () => {
  assert.equal(sessionNameOf(makeShow({ sessionTitle: '   ' }), en), 'Untitled session');
  assert.equal(sessionNameOf(makeShow({ sessionTitle: '' }), zh), '未命名会话');
  const out = formatNotice(makeShow({ sessionTitle: '  \t ' }), makeSettings(), en);
  assert.equal(out.title, 'Approval requested · Untitled session');
});

test('formatter: a synthetic test notice shows the localized test title instead of the untitled fallback', () => {
  // The Host publishes the localized test title as the event's sessionTitle (POST /test),
  // so the banner and the diagnostics "last delivery" row never read "untitled".
  const zhEvent = makeShow({ notice: 'approval', sessionTitle: '测试通知', source: 'test', test: true, key: 'dsh-notify-test', sessionId: 'dsh-notify-test' });
  const enEvent = makeShow({ notice: 'approval', sessionTitle: 'Test Notification', source: 'test', test: true, key: 'dsh-notify-test', sessionId: 'dsh-notify-test' });
  const zhOut = formatNotice(zhEvent, makeSettings(), zh);
  const enOut = formatNotice(enEvent, makeSettings(), en);
  assert.equal(zhOut.title, '审批请求 · 测试通知');
  assert.equal(enOut.title, 'Approval requested · Test Notification');
  assert.equal(sessionNameOf(zhEvent, zh), '测试通知');
  assert.equal(sessionNameOf(enEvent, en), 'Test Notification');
  assert.equal(zhOut.title.includes('未命名会话'), false, 'the test notice never falls back to the untitled session');
  assert.equal(enOut.title.includes('Untitled session'), false);
});

test('formatter: session title is trimmed', () => {
  const out = formatNotice(makeShow({ sessionTitle: '  Fix login  ' }), makeSettings(), en);
  assert.equal(out.title, 'Approval requested · Fix login');
});

test('formatter: burst summary uses its own title with the summary count', () => {
  const summary = makeShow({ key: 'summary', sessionId: 'first', source: 'burst', notice: 'completed', meta: { summaryCount: '3' }, sessionTitle: '', detail: '' });
  assert.equal(isBurstSummary(summary), true);
  assert.equal(formatNotice(summary, makeSettings(), zh).title, '3 个后台任务已完成');
  assert.equal(formatNotice(summary, makeSettings(), en).title, '3 background tasks completed');
  assert.equal(formatNotice(summary, makeSettings({ privacyMode: true }), en).body, '');
  // key-only summary shape without meta
  assert.equal(isBurstSummary(makeShow({ key: 'summary', notice: 'completed' })), true);
  // ordinary completed notice is not a summary
  assert.equal(isBurstSummary(makeShow({ notice: 'completed' })), false);
  assert.equal(isBurstSummary(makeShow({ notice: 'failed', meta: { summaryCount: '2' } })), false);
});

test('formatter: silent is always false (the OS notification settings own the sound)', () => {
  const event = makeShow();
  assert.equal(formatNotice(event, makeSettings(), en).silent, false);
  assert.equal(formatNotice(makeShow({ notice: 'failed' }), makeSettings({ privacyMode: true }), zh).silent, false);
  assert.equal(formatNotice(makeShow({ notice: 'completed' }), makeSettings(), en).silent, false);
});

test('formatter: body is defensively truncated to maxBodyLength', () => {
  const long = 'x'.repeat(MAX_BODY_LENGTH + 50);
  const out = formatNotice(makeShow({ detail: long }), makeSettings(), en);
  assert.equal(out.body.length, MAX_BODY_LENGTH);
  const custom = formatNotice(makeShow({ detail: long }), makeSettings(), en, { maxBodyLength: 10 });
  assert.equal(custom.body, 'x'.repeat(10));
});

test('formatter: tag, key, sessionId are preserved from the event', () => {
  const out = formatNotice(makeShow({ key: 'k1', sessionId: 's1', tag: 'dsh-notify:k1' }), makeSettings(), en);
  assert.deepEqual(Object.keys(out).sort(), ['body', 'key', 'sessionId', 'silent', 'tag', 'title']);
  assert.equal(out.tag, 'dsh-notify:k1');
  assert.equal(out.key, 'k1');
  assert.equal(out.sessionId, 's1');
});

void _unused;
