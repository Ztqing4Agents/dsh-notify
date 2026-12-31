/**
 * L3 SSR component tests: render the real `plugins.bundle.config` page and summary
 * views and the session menu mute row through `react-dom/server` and a
 * shape-faithful host-primitives stub. Asserts structure, ARIA wiring, i18n,
 * privacyMode redaction and pure logic.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';

import { loadClientModules, readDictionary, translator } from './ssr-helpers.mjs';
import { defaultSettings } from '../../src/client/shared/validate.ts';

const require = createRequire(import.meta.url);
const { createElement } = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

const zh = translator(await readDictionary('zh'));
const en = translator(await readDictionary('en'));

/** Build one fake runtime view with a mutable snapshot. */
function makeRuntime(state) {
  const listeners = new Set();
  const calls = { updateSettings: [], triggerTest: [] };
  const runtime = {
    calls,
    state,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    getSnapshot() { return runtime.state; },
    async updateSettings(patch) { calls.updateSettings.push(patch); return true; },
    async triggerTest(kind) { calls.triggerTest.push(kind); return { ok: true, seq: 7, key: 'k', notice: kind, tag: 't', withdrawAfterMs: null }; },
    get translate() { return runtime.t; },
    t: zh,
  };
  return runtime;
}

function baseState(patch = {}) {
  return {
    ready: true,
    role: 'leader',
    bootId: 'boot',
    seq: 3,
    pendingCount: 0,
    badgeCount: 0,
    activeKeys: [],
    currentSessionKey: 'session-current',
    settings: defaultSettings(),
    lastNotification: null,
    lastSuppressed: null,
    showCount: 0,
    lastEventSeq: 0,
    pollPhase: 'connected',
    permission: 'granted',
    testOutcome: null,
    settingsError: null,
    locale: 'zh',
    hostVersion: '0.4.0-rc.1',
    supportedHosts: ['0.4.0-rc.1'],
    compatHint: null,
    malformedEvents: 0,
    menubar: null,
    ...patch,
  };
}

const mods = await loadClientModules(['section', 'menuItem', 'pure', 'entry']);
const { SettingsSection, SettingsConfigView, SettingsSummaryView } = mods.section;
const { SessionMenuMuteItem } = mods.menuItem;

/** Count occurrences of a substring. */
const count = (haystack, needle) => haystack.split(needle).length - 1;

test('ssr: bundle config view dispatches view=summary to the compact status line', () => {
  const runtime = makeRuntime(baseState());
  const html = renderToStaticMarkup(createElement(SettingsConfigView, { view: 'summary', runtime }));
  assert.ok(html.includes('data-dsh-notify-summary=""'));
  assert.equal(count(html, 'role="switch"'), 0, 'summary never renders the form');
  assert.ok(!html.includes('data-dsh-notify-settings'));
  assert.ok(!html.includes('data-dsh-notify-diag'));
  assert.ok(html.includes('通知已启用 · 提示音：跟随系统'));
  const off = renderToStaticMarkup(createElement(SettingsSummaryView, {
    runtime: makeRuntime(baseState({ settings: { ...defaultSettings(), enabled: false, soundMode: 'off' } })),
  }));
  assert.ok(off.includes('通知已关闭 · 提示音：静音'));
  const runtimeEn = makeRuntime(baseState({ locale: 'en' }));
  runtimeEn.t = en;
  const htmlEn = renderToStaticMarkup(createElement(SettingsConfigView, { view: 'summary', runtime: runtimeEn }));
  assert.ok(htmlEn.includes('Notifications on · Sound: System'));
});

test('ssr: settings page renders the grouped form, all controls and diagnostics', () => {
  const runtime = makeRuntime(baseState());
  const html = renderToStaticMarkup(createElement(SettingsConfigView, { view: 'page', runtime, form: undefined }));
  // Root hook for the compat suite.
  assert.ok(html.includes('data-dsh-notify-settings=""'));
  assert.ok(html.includes('aria-label="通知设置"'));
  assert.ok(!html.includes('role="region"'), 'no heavyweight section shell inside the plugin detail tab');
  assert.ok(!html.includes('<h2'), 'no top heading inside the plugin detail tab');
  // Inline group titles with thin bottom rules.
  for (const title of ['通知行为', '事件类型', '免打扰与静音', '一键测试', '运行诊断']) {
    assert.ok(html.includes(`class="ntf_groupTitle"`), 'group title uses the inline class');
    assert.ok(html.includes(`>${title}</h3>`), `group title ${title}`);
  }
  // Switches: enabled + menubarEnabled + 5 event switches + privacyMode = 8 switches, each with aria-label + aria-checked.
  assert.equal(count(html, 'role="switch"'), 8);
  assert.equal(count(html, 'aria-checked="true"'), 7, 'enabled + menubar + five event switches are on by default; privacyMode is off');
  assert.ok(html.includes('aria-checked="false" aria-label="隐私模式"'));
  for (const label of ['启用桌面通知', 'macOS 菜单栏未读角标', '审批请求', '选择或输入请求', '回复完成', '任务中断', '多任务合并摘要', '隐私模式']) {
    assert.ok(html.includes(`aria-label="${label}"`), `switch labelled ${label}`);
  }
  for (const view of ['enabled', 'menubarEnabled', 'event-approval', 'event-question', 'event-completed', 'event-failed', 'event-burst', 'privacyMode', 'soundMode', 'idleAwayMinutes', 'muted']) {
    assert.ok(html.includes(`data-dsh-notify-row="${view}"`), `row ${view}`);
  }
  // SegmentedControl: tablist + three tabs.
  assert.ok(html.includes('role="tablist"'));
  assert.ok(html.includes('aria-label="提示音模式"'));
  assert.equal(count(html, 'role="tab"'), 3);
  for (const label of ['跟随系统', '静音', '轻提示音']) assert.ok(html.includes(`>${label}</button>`));
  assert.ok(html.includes('aria-selected="true"'));
  // Idle input: number input 0..60 with accessible name.
  assert.ok(html.includes('type="number"'));
  assert.ok(html.includes('min="0"') && html.includes('max="60"'));
  assert.ok(html.includes('aria-label="闲置分钟数（0–60，0 表示关闭）"'));
  // Muted list + add controls.
  assert.ok(html.includes('data-dsh-notify-muted-list=""'));
  assert.ok(html.includes('尚未静音任何会话'));
  assert.ok(html.includes('>添加</button>'));
  assert.ok(html.includes('>静音当前会话</button>'));
  // Test buttons.
  for (const kind of ['approval', 'completed', 'failed']) assert.ok(html.includes(`data-dsh-notify-test="${kind}"`), `test button ${kind}`);
  assert.ok(html.includes('data-dsh-notify-test-status=""'));
  assert.ok(html.includes('aria-live="polite"'));
  // Diagnostics fields.
  assert.ok(html.includes('data-dsh-notify-diag=""'));
  for (const field of ['permission', 'connection', 'role', 'last', 'menubar']) assert.ok(html.includes(`data-dsh-notify-diag-field="${field}"`), `diag field ${field}`);
  assert.ok(html.includes('>已授权<'));
  assert.ok(html.includes('>已连接<'));
  assert.ok(html.includes('>主窗口（Leader）<'));
  assert.ok(html.includes('>暂无投递记录<'));
  // No raw locale key leaked into the markup.
  assert.ok(!html.includes('settings.'), 'no raw settings.* locale key in markup');
});

test('ssr: diagnostics reflect permission, connection phase, role and suppression reason', () => {
  const runtime = makeRuntime(baseState({
    permission: 'denied',
    pollPhase: 'reconnecting',
    role: 'follower',
    lastSuppressed: { seq: 9, notice: 'completed', reason: 'policy-background-active' },
    testOutcome: { kind: 'approval', ok: true, seq: 12 },
  }));
  const html = renderToStaticMarkup(createElement(SettingsSection, { runtime }));
  assert.ok(html.includes('>未授权<'));
  assert.ok(!html.includes('>已拒绝<'), 'the denied permission label is the friendly not-authorized copy');
  assert.ok(html.includes('>重连中<'));
  assert.ok(html.includes('>跟随窗口（Follower）<'));
  assert.ok(html.includes('已抑制：回复完成 · 窗口在前台且未闲置'));
  assert.ok(html.includes('已触发 审批请求（序号 12）'));
  // Unsupported permission and failed test outcome.
  const runtime2 = makeRuntime(baseState({ permission: 'unsupported', testOutcome: { kind: 'failed', ok: false, error: 'E_INTERNAL' }, settingsError: 'E_SETTINGS_IO' }));
  const html2 = renderToStaticMarkup(createElement(SettingsSection, { runtime: runtime2 }));
  assert.ok(html2.includes('>当前环境不支持<'));
  assert.ok(html2.includes('触发失败（E_INTERNAL）'));
  assert.ok(html2.includes('设置保存失败（E_SETTINGS_IO）'));
  assert.ok(html2.includes('role="alert"'));
});

test('ssr: privacyMode hides the last delivered title in diagnostics; normal mode shows it without any body', () => {
  const lastNotification = { title: '回复完成 · Secret project', body: 'secret body text', tag: 't', silent: false, sessionId: 's', key: 'k' };
  const normal = renderToStaticMarkup(createElement(SettingsSection, { runtime: makeRuntime(baseState({ lastNotification })) }));
  assert.ok(normal.includes('已投递：回复完成 · Secret project'));
  assert.ok(!normal.includes('secret body text'), 'diagnostics never show a notification body');
  const privateHtml = renderToStaticMarkup(createElement(SettingsSection, { runtime: makeRuntime(baseState({ settings: { ...defaultSettings(), privacyMode: true }, lastNotification })) }));
  assert.ok(privateHtml.includes('隐私模式下不显示摘要内容'));
  assert.ok(!privateHtml.includes('Secret project'), 'privacyMode redacts the session title from diagnostics');
  assert.ok(!privateHtml.includes('secret body text'));
});

test('ssr: english locale renders the english copy', () => {
  const runtime = makeRuntime(baseState({ locale: 'en' }));
  runtime.t = en;
  const html = renderToStaticMarkup(createElement(SettingsSection, { runtime }));
  assert.ok(html.includes('aria-label="Notification settings"'));
  assert.ok(html.includes('aria-label="Enable desktop notifications"'));
  assert.ok(html.includes('aria-label="Privacy mode"'));
  assert.ok(html.includes('>Test: approval</button>'));
});

test('ssr: muted sessions list shows each id with its unmute button and the current-session action', () => {
  const settings = { ...defaultSettings(), mutedSessionIds: ['session-alpha', 'session-beta'] };
  const html = renderToStaticMarkup(createElement(SettingsSection, { runtime: makeRuntime(baseState({ settings })) }));
  assert.ok(html.includes('data-dsh-notify-muted-item="session-alpha"'));
  assert.ok(html.includes('data-dsh-notify-muted-item="session-beta"'));
  assert.ok(html.includes('aria-label="取消静音 session-alpha"'));
  assert.ok(html.includes('aria-label="取消静音 session-beta"'));
  // Current session is session-current (not muted): the "mute current" button is enabled; with it muted it is disabled.
  assert.ok(html.includes('>静音当前会话</button>'));
  const settingsMutedCurrent = { ...defaultSettings(), mutedSessionIds: ['session-current'] };
  const html2 = renderToStaticMarkup(createElement(SettingsSection, { runtime: makeRuntime(baseState({ settings: settingsMutedCurrent })) }));
  const disabledCurrent = /<button[^>]*disabled=""[^>]*>静音当前会话<\/button>/.test(html2);
  assert.ok(disabledCurrent, 'mute-current is disabled when the current session is already muted');
});

test('ssr: SessionMenuMuteItem renders a real role=menuitem button in both states', () => {
  const openCalls = [];
  const useMenuOpenState = () => [true, (open) => { openCalls.push(open); }];
  const runtime = makeRuntime(baseState());
  const mutedHtml = renderToStaticMarkup(createElement(SessionMenuMuteItem, { sessionId: 'session-z', displayTitle: 'Refactor build', useMenuOpenState, runtime }));
  assert.ok(mutedHtml.includes('<button'));
  assert.ok(mutedHtml.includes('role="menuitem"'));
  assert.ok(mutedHtml.includes('type="button"'));
  assert.ok(mutedHtml.includes('data-muted="false"'));
  assert.ok(mutedHtml.includes('data-dsh-notify-mute-item="session-z"'));
  assert.ok(mutedHtml.includes('>静音此会话</span>'));
  assert.ok(mutedHtml.includes('aria-label="静音此会话：Refactor build"'));

  const runtimeMuted = makeRuntime(baseState({ settings: { ...defaultSettings(), mutedSessionIds: ['session-z'] } }));
  const unmuteHtml = renderToStaticMarkup(createElement(SessionMenuMuteItem, { sessionId: 'session-z', displayTitle: '', useMenuOpenState, runtime: runtimeMuted }));
  assert.ok(unmuteHtml.includes('data-muted="true"'));
  assert.ok(unmuteHtml.includes('>取消静音此会话</span>'));
  assert.ok(unmuteHtml.includes('aria-label="取消静音此会话：未命名会话"'));
  assert.ok(unmuteHtml.includes('role="menuitem"'));
  assert.equal(openCalls.length, 0, 'SSR renders do not invoke callbacks');
});

test('pure: event switch mapping, mute toggles, idle parse, diagnostics view', () => {
  const pure = mods.pure;
  assert.deepEqual(pure.EVENT_SWITCH_VIEWS, ['approval', 'question', 'completed', 'failed', 'burst']);
  assert.deepEqual(pure.eventSwitchKeys('question'), ['choice', 'input']);
  assert.deepEqual(pure.eventSwitchKeys('approval'), ['approval']);
  assert.deepEqual(pure.eventSwitchKeys('burst'), ['burst']);
  const events = { ...defaultSettings().events, choice: true, input: false };
  assert.equal(pure.isEventSwitchOn(events, 'question'), false, 'question reads on only when both choice and input are on');
  assert.deepEqual(pure.eventSwitchPatch('question', true), { choice: true, input: true });
  assert.deepEqual(pure.eventSwitchPatch('question', false), { choice: false, input: false });
  assert.deepEqual(pure.eventSwitchPatch('burst', false), { burst: false });
  assert.deepEqual(pure.patchEventSwitch('completed', false), { events: { completed: false } });

  assert.deepEqual(pure.addMutedSession(['a'], 'b'), ['a', 'b']);
  assert.deepEqual(pure.addMutedSession(['a'], 'a'), ['a']);
  assert.deepEqual(pure.addMutedSession(['a'], '   '), ['a']);
  assert.deepEqual(pure.removeMutedSession(['a', 'b'], 'a'), ['b']);
  assert.deepEqual(pure.toggleMutedSession(['a'], 'b'), ['a', 'b']);
  assert.deepEqual(pure.toggleMutedSession(['a', 'b'], 'a'), ['b']);
  assert.equal(pure.isSessionMuted(['a'], 'a'), true);
  assert.equal(pure.isSessionMuted(['a'], 'b'), false);

  assert.equal(pure.parseIdleMinutes('3'), 3);
  assert.equal(pure.parseIdleMinutes(' 0 '), 0);
  assert.equal(pure.parseIdleMinutes('60'), 60);
  assert.equal(pure.parseIdleMinutes('61'), null);
  assert.equal(pure.parseIdleMinutes('-1'), null);
  assert.equal(pure.parseIdleMinutes('3.5'), null);
  assert.equal(pure.parseIdleMinutes('abc'), null);
  assert.equal(pure.parseIdleMinutes(''), null);
  assert.deepEqual(pure.patchIdleMinutes('12'), { idleAwayMinutes: 12 });
  assert.equal(pure.patchIdleMinutes('99'), null);

  assert.equal(pure.sameSettingsPatch(defaultSettings(), { enabled: true }), true);
  assert.equal(pure.sameSettingsPatch(defaultSettings(), { enabled: false }), false);
  assert.equal(pure.sameSettingsPatch(defaultSettings(), { events: { approval: true } }), true);
  assert.equal(pure.sameSettingsPatch(defaultSettings(), { events: { approval: false } }), false);

  const view = pure.describeDiagnostics({
    permission: 'default',
    pollPhase: 'polling',
    role: 'stopped',
    settings: defaultSettings(),
    lastNotification: null,
    lastSuppressed: { seq: 1, notice: 'weird', reason: 'unheard-of' },
    testOutcome: null,
    settingsError: null,
  }, zh);
  assert.equal(view.permission, '未请求');
  assert.equal(view.connection, '请求中');
  assert.equal(view.role, '已停止');
  assert.ok(view.last.includes('未知原因（unheard-of）'));
  assert.equal(view.compat, '', 'no compat hint by default');
  assert.equal(pure.kindLabel('weird', zh), '其他事件');
  assert.equal(pure.reasonLabel('muted', zh), '该会话已静音');
  assert.equal(pure.reasonLabel('permission-denied', zh), '系统通知权限未授权');
  assert.equal(pure.reasonLabel('notification-unavailable', zh), '通知不可用或未授权');
  assert.equal(pure.reasonLabel('something-new', zh), '未知原因（something-new）');
});

test('ssr: unknown-host compat hint renders only when the runtime set compatHint', () => {
  const normal = renderToStaticMarkup(createElement(SettingsSection, { runtime: makeRuntime(baseState()) }));
  assert.ok(!normal.includes('data-dsh-notify-diag-compat'), 'the normal 0.4.0-rc.1 host never renders the compat hint');
  assert.ok(!normal.includes('较新的 DSH 宿主版本'));
  const hinted = renderToStaticMarkup(createElement(SettingsSection, { runtime: makeRuntime(baseState({ hostVersion: '0.5.0', compatHint: 'unknown-host', malformedEvents: 3 })) }));
  assert.ok(hinted.includes('data-dsh-notify-diag-compat=""'));
  assert.ok(hinted.includes('role="status"'));
  assert.ok(hinted.includes('检测到较新的 DSH 宿主版本，部分事件可能无法识别；如遇异常请更新插件或反馈问题。'));
  // English copy for the same hint.
  const runtimeEn = makeRuntime(baseState({ locale: 'en', compatHint: 'unknown-host' }));
  runtimeEn.t = en;
  const hintedEn = renderToStaticMarkup(createElement(SettingsSection, { runtime: runtimeEn }));
  assert.ok(hintedEn.includes('A newer DSH host version was detected'));
  // A known hint string that is not the supported one renders nothing.
  const other = renderToStaticMarkup(createElement(SettingsSection, { runtime: makeRuntime(baseState({ compatHint: 'something-else' })) }));
  assert.ok(!other.includes('data-dsh-notify-diag-compat'));
});

test('pure: describeDiagnostics maps compatHint and permission labels through the locale', () => {
  const pure = mods.pure;
  const base = {
    permission: 'denied',
    pollPhase: 'connected',
    role: 'leader',
    settings: defaultSettings(),
    lastNotification: null,
    lastSuppressed: { seq: 4, notice: 'approval', reason: 'permission-denied' },
    testOutcome: null,
    settingsError: null,
  };
  const zhView = pure.describeDiagnostics({ ...base, compatHint: 'unknown-host' }, zh);
  assert.equal(zhView.permission, '未授权');
  assert.equal(zhView.compat, '检测到较新的 DSH 宿主版本，部分事件可能无法识别；如遇异常请更新插件或反馈问题。');
  assert.ok(zhView.last.includes('系统通知权限未授权'));
  const enView = pure.describeDiagnostics({ ...base, compatHint: null }, en);
  assert.equal(enView.permission, 'Not authorized');
  assert.equal(enView.compat, '');
  assert.ok(enView.last.includes('System notification permission is not granted'));
  const old = pure.describeDiagnostics({ ...base, lastSuppressed: { seq: 5, notice: 'approval', reason: 'notification-unavailable' }, compatHint: undefined }, zh);
  assert.ok(old.last.includes('通知不可用或未授权'), 'the legacy notification-unavailable reason keeps its mapping');
});

test('pure: describeDiagnostics renders the menu-bar status from /health (unsupported / off / running / idle)', () => {
  const pure = mods.pure;
  const base = {
    permission: 'granted',
    pollPhase: 'connected',
    role: 'leader',
    settings: defaultSettings(),
    lastNotification: null,
    lastSuppressed: null,
    testOutcome: null,
    settingsError: null,
  };
  assert.equal(pure.describeDiagnostics(base, zh).menubar, '', 'no menubar block keeps the field empty');
  assert.equal(pure.describeDiagnostics({ ...base, menubar: null }, zh).menubar, '');
  assert.equal(pure.describeDiagnostics({ ...base, menubar: { supported: false, enabled: true, active: false, unreadCount: 0 } }, zh).menubar, '当前平台不支持');
  assert.equal(pure.describeDiagnostics({ ...base, menubar: { supported: true, enabled: false, active: false, unreadCount: 0 } }, zh).menubar, '已关闭');
  assert.equal(pure.describeDiagnostics({ ...base, menubar: { supported: true, enabled: true, active: true, unreadCount: 4 } }, zh).menubar, '运行中 · 4 个未读会话');
  assert.equal(pure.describeDiagnostics({ ...base, menubar: { supported: true, enabled: true, active: false, unreadCount: 2 } }, en).menubar, 'Not running · 2 unread sessions');
  assert.equal(pure.describeDiagnostics({ ...base, menubar: { supported: true, enabled: true, active: true, unreadCount: 1 } }, en).menubar, 'Running · 1 unread sessions');
});

test('ssr: menubarEnabled switch reads the setting and writes the patch, and the diagnostics row shows the menubar label', () => {
  const runtime = makeRuntime(baseState({
    settings: { ...defaultSettings(), menubarEnabled: false },
    menubar: { supported: true, enabled: true, active: true, unreadCount: 3 },
  }));
  const html = renderToStaticMarkup(createElement(SettingsSection, { runtime }));
  assert.ok(html.includes('aria-label="macOS 菜单栏未读角标"'));
  // The Switch stub renders attributes in a fixed order: role, aria-checked, aria-label.
  const menubarSwitch = /<button[^>]*role="switch"[^>]*aria-checked="false"[^>]*aria-label="macOS 菜单栏未读角标"/.test(html);
  assert.ok(menubarSwitch, 'the switch reflects settings.menubarEnabled=false');
  // Exactly one switch carries the menubar label (a disabled menubar switch must not be
  // silently omitted or duplicated).
  assert.equal(html.split('aria-label="macOS 菜单栏未读角标"').length - 1, 1, 'one menubar switch');
  assert.ok(html.includes('data-dsh-notify-diag-field="menubar"'));
  assert.ok(html.includes('运行中 · 3 个未读会话'));
});

test('entry: apply registers plugins.bundle.config and the session menu item, without settings.section', () => {
  const { apply } = mods.entry;
  const registrations = [];
  const disposers = [];
  const cleanups = [];
  const ctx = {
    slots: {
      inject(name, callback) { const d = callback(); return () => { if (typeof d === 'function') d(); }; },
      register(registration, component) {
        const record = { registration, component };
        registrations.push(record);
        const d = () => {
          const at = registrations.indexOf(record);
          if (at >= 0) registrations.splice(at, 1);
        };
        disposers.push(d);
        return d;
      },
    },
    effect(callback) { cleanups.push(callback()); },
  };
  const runtime = apply(ctx);
  try {
    const names = registrations.map((r) => r.registration.name).sort();
    assert.deepEqual(names, ['plugins.bundle.config', 'sidebar.workspaces.session.menu.item']);
    assert.ok(!names.includes('settings.section'));
    assert.ok(!names.includes('settings.section.icon'));
    const config = registrations.find((r) => r.registration.name === 'plugins.bundle.config');
    const menu = registrations.find((r) => r.registration.name === 'sidebar.workspaces.session.menu.item');
    assert.equal(config.registration.key, '@ztqing4agents/dsh-notify');
    assert.equal(config.registration.locale, 'pluginManager');
    assert.equal(menu.registration.id, 'dsh-notify:session-mute');
    assert.equal(typeof config.component, 'function');
    assert.equal(typeof menu.component, 'function');
    // Runtime exposes the new surface.
    for (const m of ['getSnapshot', 'subscribe', 'updateSettings', 'triggerTest']) assert.equal(typeof runtime[m], 'function', m);
    assert.equal(typeof runtime.translate('settings.summary.status'), 'string');
    assert.equal(runtime.getSnapshot().settings.events.burst, true);
    assert.equal(runtime.getSnapshot().pollPhase, 'idle');
  } finally {
    for (const cleanup of cleanups) cleanup();
    runtime.dispose();
  }
  assert.equal(registrations.length, 0, 'effect cleanup disposes every seat registration');
});
