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
    mutedSessionTitles: {},
    mutedSessionWorkspaces: {},
    ...patch,
  };
}

const mods = await loadClientModules(['section', 'menuItem', 'rowBadge', 'pure', 'entry', 'runtime', 'developer', 'desktopCard', 'menubarCard', 'rulesCard']);
const { SettingsSection, SettingsConfigView, SettingsSummaryView } = mods.section;
const { SessionMenuMuteItem } = mods.menuItem;
const { SessionRowMuteBadge } = mods.rowBadge;
const { DeveloperPanel } = mods.developer;
const { DesktopNotifyCard } = mods.desktopCard;
const { MenubarCard } = mods.menubarCard;
const { RulesCard } = mods.rulesCard;

/**
 * Walk a React element tree (not rendered markup) so a card's pure props and callbacks
 * can be exercised without a DOM: cards hold no state of their own.
 * @param node - element / array / primitive.
 * @param out - accumulator.
 * @returns every element node reachable from `node`.
 */
function elements(node, out = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return out;
  if (Array.isArray(node)) {
    for (const child of node) elements(child, out);
    return out;
  }
  if (typeof node !== 'object') return out;
  out.push(node);
  if (node.props) {
    for (const value of Object.values(node.props)) {
      if (Array.isArray(value)) elements(value, out);
      else if (value !== null && typeof value === 'object') elements(value, out);
    }
  }
  return out;
}

/** Display name of one element node's type (`Switch`, `div`, ...). */
const typeName = (node) => (typeof node.type === 'function' ? node.type.name : node.type);

/** Every element node of one given type under `tree`. */
function findByType(tree, name) {
  return elements(tree).filter((node) => typeName(node) === name);
}

/**
 * Render the developer panel over a state snapshot (the panel sits behind the
 * "developer and diagnostics" switch on the real page).
 * @param state - runtime state snapshot.
 * @returns the rendered markup.
 */
function renderDeveloper(state) {
  return renderToStaticMarkup(createElement(DeveloperPanel, {
    diagnostics: {
      permission: state.permission,
      pollPhase: state.pollPhase,
      role: state.role,
      settings: state.settings,
      lastNotification: state.lastNotification,
      lastSuppressed: state.lastSuppressed,
      testOutcome: state.testOutcome,
      settingsError: state.settingsError,
      compatHint: state.compatHint,
      menubar: state.menubar,
    },
    testOutcome: state.testOutcome,
    onTest: () => {},
    t: state.locale === 'en' ? en : zh,
  }));
}

/** Count occurrences of a substring. */
const count = (haystack, needle) => haystack.split(needle).length - 1;

test('ssr: bundle config view dispatches view=summary to the compact status line', () => {
  const runtime = makeRuntime(baseState());
  const html = renderToStaticMarkup(createElement(SettingsConfigView, { view: 'summary', runtime }));
  assert.ok(html.includes('data-dsh-notify-summary=""'));
  assert.equal(count(html, 'role="switch"'), 0, 'summary never renders the form');
  assert.ok(!html.includes('data-dsh-notify-settings'));
  assert.ok(!html.includes('data-dsh-notify-diag'));
  assert.ok(html.includes('桌面通知已开启 · 菜单栏已开启'));
  const off = renderToStaticMarkup(createElement(SettingsSummaryView, {
    runtime: makeRuntime(baseState({ settings: { ...defaultSettings(), enabled: false, menubarEnabled: false } })),
  }));
  assert.ok(off.includes('桌面通知已关闭 · 菜单栏已关闭'));
  // Off a supporting platform only the desktop state is shown.
  const unsupported = renderToStaticMarkup(createElement(SettingsSummaryView, {
    runtime: makeRuntime(baseState({ menubar: { supported: false, enabled: true, active: false, unreadCount: 0 } })),
  }));
  assert.ok(unsupported.includes('桌面通知已开启'));
  assert.ok(!unsupported.includes('菜单栏'));
  const runtimeEn = makeRuntime(baseState({ locale: 'en' }));
  runtimeEn.t = en;
  const htmlEn = renderToStaticMarkup(createElement(SettingsConfigView, { view: 'summary', runtime: runtimeEn }));
  assert.ok(htmlEn.includes('Desktop notifications on'));
});

test('ssr: settings page renders the three cards and the bottom toolbar', () => {
  const runtime = makeRuntime(baseState());
  const html = renderToStaticMarkup(createElement(SettingsConfigView, { view: 'page', runtime, form: undefined }));
  // Root hook for the compat suite.
  assert.ok(html.includes('data-dsh-notify-settings=""'));
  assert.ok(html.includes('aria-label="通知设置"'));
  assert.ok(!html.includes('role="region"'), 'no heavyweight section shell inside the plugin detail tab');
  assert.ok(!html.includes('<h2'), 'no top heading inside the plugin detail tab');
  // Three bordered cards in order.
  assert.ok(html.includes('data-dsh-notify-card="desktop"'));
  assert.ok(html.includes('data-dsh-notify-card="menubar"'));
  assert.ok(html.includes('data-dsh-notify-card="rules"'));
  assert.ok(html.indexOf('data-dsh-notify-card="desktop"') < html.indexOf('data-dsh-notify-card="rules"'));
  // Only the alert-rules card keeps an h3 title; the desktop and menu-bar cards are headed
  // by their first-row switch label instead.
  assert.ok(html.includes('class="ntf_cardTitle"'), 'the rules card title uses the card class');
  assert.ok(html.includes('>提醒规则</h3>'), 'card title 提醒规则');
  for (const label of ['桌面通知', '菜单栏']) {
    assert.ok(html.includes(`>${label}</span>`), `card head label ${label}`);
  }
  // Switches: enabled + menubarEnabled + menubarShowCount + 4 event switches + privacyMode
  // + muteSubagents + the mute master switch + the collapsed developer switch = 11;
  // the developer switch is off.
  assert.equal(count(html, 'role="switch"'), 11);
  assert.ok(html.includes('aria-checked="false" aria-label="隐私模式"'));
  for (const label of ['桌面通知', '菜单栏', '显示未读数', '审批请求', '需要回复或选择', '回复完成', '任务中断', '隐私模式', '忽略子代理提醒', '启用会话静音', '开发者模式']) {
    assert.ok(html.includes(`aria-label="${label}"`), `switch labelled ${label}`);
  }
  for (const view of ['enabled', 'idleAwayMinutes', 'menubarEnabled', 'menubarLeftClick', 'menubarShowCount', 'event-approval', 'event-question', 'event-completed', 'event-failed', 'privacyMode', 'muteSubagents', 'muted']) {
    assert.ok(html.includes(`data-dsh-notify-row="${view}"`), `row ${view}`);
  }
  // Idle threshold is a four-segment preset control (no number input any more).
  assert.ok(html.includes('role="tablist"'));
  assert.ok(html.includes('aria-label="前台闲置后提醒"'));
  for (const label of ['关闭', '1 分钟', '3 分钟', '5 分钟']) assert.ok(html.includes(`>${label}</button>`), `idle preset ${label}`);
  assert.ok(html.includes('aria-selected="true"'));
  assert.ok(!html.includes('type="number"'), 'the idle number input is gone');
  // Muted summary row is collapsed by default: summary + manage toggle, no list mounted.
  assert.ok(html.includes('data-dsh-notify-muted-toggle=""'));
  assert.ok(html.includes('aria-expanded="false"'));
  assert.ok(html.includes('>未设置</span>'));
  assert.ok(html.includes('>管理</button>'));
  assert.ok(!html.includes('data-dsh-notify-muted-list=""'));
  assert.ok(!html.includes('data-dsh-notify-muted-clear=""'));
  assert.ok(!html.includes('暂无静音会话，可在左侧会话列表右键静音'));
  assert.ok(!html.includes('静音当前会话'));
  assert.ok(!html.includes('>添加</button>'));
  // Bottom toolbar: developer switch + restore defaults (disabled on defaults).
  assert.ok(html.includes('data-dsh-notify-toolbar=""'));
  assert.ok(html.includes('data-dsh-notify-reset=""'));
  assert.ok(html.includes('>恢复默认</button>'));
  // The developer panel is collapsed by default: no test buttons, no diagnostics rows.
  assert.ok(!html.includes('data-dsh-notify-developer'));
  assert.ok(!html.includes('data-dsh-notify-diag=""'));
  assert.ok(!html.includes('data-dsh-notify-test-status=""'));
  // No raw locale key leaked into the markup.
  assert.ok(!html.includes('settings.'), 'no raw settings.* locale key in markup');
});

test('ssr: diagnostics reflect permission, connection phase, role and suppression reason', () => {
  const state = baseState({
    permission: 'denied',
    pollPhase: 'reconnecting',
    role: 'follower',
    lastSuppressed: { seq: 9, notice: 'completed', reason: 'policy-background-active' },
    testOutcome: { kind: 'approval', ok: true, seq: 12 },
  });
  const html = renderDeveloper(state);
  assert.ok(html.includes('>未授权<'));
  assert.ok(!html.includes('>已拒绝<'), 'the denied permission label is the friendly not-authorized copy');
  assert.ok(html.includes('>重连中<'));
  assert.ok(html.includes('>跟随窗口（Follower）<'));
  assert.ok(html.includes('已抑制：回复完成 · 窗口在前台且未闲置'));
  assert.ok(html.includes('已触发 审批请求（序号 12）'));
  // Status dots carry the semantic tone of each row.
  assert.ok(html.includes('data-dsh-notify-diag-tone="error"'), 'denied / reconnecting / suppressed rows are error-toned');
  assert.ok(html.includes('class="ntf_dot ntf_dotError"'));
  assert.ok(!html.includes('data-dsh-notify-diag-tone="ok"'));
  // Unsupported permission and failed test outcome.
  const state2 = baseState({ permission: 'unsupported', testOutcome: { kind: 'failed', ok: false, error: 'E_INTERNAL' }, settingsError: 'E_SETTINGS_IO' });
  const html2 = renderDeveloper(state2);
  assert.ok(html2.includes('>当前环境不支持<'));
  assert.ok(html2.includes('触发失败（E_INTERNAL）'));
  // A settings save failure is a top banner, not a diagnostics row.
  const page2 = renderToStaticMarkup(createElement(SettingsSection, { runtime: makeRuntime(state2) }));
  assert.ok(page2.includes('data-dsh-notify-banner="settings-error"'));
  assert.ok(page2.includes('设置保存失败（E_SETTINGS_IO）'));
  assert.ok(page2.includes('role="alert"'));
});

test('ssr: privacyMode hides the last delivered title in diagnostics; normal mode shows it without any body', () => {
  const lastNotification = { title: '回复完成 · Secret project', body: 'secret body text', tag: 't', silent: false, sessionId: 's', key: 'k' };
  const normal = renderDeveloper(baseState({ lastNotification }));
  assert.ok(normal.includes('已投递：回复完成 · Secret project'));
  assert.ok(!normal.includes('secret body text'), 'diagnostics never show a notification body');
  const privateHtml = renderDeveloper(baseState({ settings: { ...defaultSettings(), privacyMode: true }, lastNotification }));
  assert.ok(privateHtml.includes('隐私模式下不显示摘要内容'));
  assert.ok(!privateHtml.includes('Secret project'), 'privacyMode redacts the session title from diagnostics');
  assert.ok(!privateHtml.includes('secret body text'));
});

test('ssr: english locale renders the english copy', () => {
  const runtime = makeRuntime(baseState({ locale: 'en' }));
  runtime.t = en;
  const html = renderToStaticMarkup(createElement(SettingsSection, { runtime, view: 'page' }));
  assert.ok(html.includes('aria-label="Notification settings"'));
  assert.ok(html.includes('aria-label="Desktop notifications"'));
  assert.ok(html.includes('aria-label="Privacy mode"'));
  assert.ok(html.includes('>Desktop notifications</span>'));
  assert.ok(html.includes('>Restore defaults</button>'));
});

test('ssr: muted summary shows the count while the list stays collapsed by default', () => {
  const settings = { ...defaultSettings(), mutedSessionIds: ['session-alpha', 'session-beta'] };
  const html = renderToStaticMarkup(createElement(SettingsSection, { runtime: makeRuntime(baseState({ settings })) }));
  assert.ok(html.includes('data-dsh-notify-muted-toggle=""'));
  assert.ok(html.includes('aria-expanded="false"'));
  assert.ok(html.includes('>已静音 2 个会话</span>'));
  assert.ok(html.includes('>管理</button>'));
  assert.ok(!html.includes('data-dsh-notify-muted-list=""'));
  assert.ok(!html.includes('data-dsh-notify-muted-clear=""'));
  assert.ok(!html.includes('data-dsh-notify-muted-item'));
  const single = renderToStaticMarkup(createElement(SettingsSection, {
    runtime: makeRuntime(baseState({ settings: { ...defaultSettings(), mutedSessionIds: ['session-alpha'] } })),
  }));
  assert.ok(single.includes('>已静音 1 个会话</span>'));
  // No "mute current session" action and no id input remain.
  assert.ok(!html.includes('静音当前会话'));
  assert.ok(!html.includes('type="text"'));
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
  assert.ok(/<svg\b[^>]*aria-hidden="true"[^>]*class="ntf_menuItemGlyph"/.test(mutedHtml), 'the mute row renders a decorative glyph');
  assert.ok(mutedHtml.includes('d="M2 2l20 20"'), 'a struck-through bell is shown before the session is muted');
  assert.ok(mutedHtml.indexOf('<svg') < mutedHtml.indexOf('<span class="ntf_menuItemLabel">'), 'the glyph precedes the label');

  const runtimeMuted = makeRuntime(baseState({ settings: { ...defaultSettings(), mutedSessionIds: ['session-z'] } }));
  const unmuteHtml = renderToStaticMarkup(createElement(SessionMenuMuteItem, { sessionId: 'session-z', displayTitle: '', useMenuOpenState, runtime: runtimeMuted }));
  assert.ok(unmuteHtml.includes('data-muted="true"'));
  assert.ok(unmuteHtml.includes('>取消静音此会话</span>'));
  assert.ok(unmuteHtml.includes('aria-label="取消静音此会话：未命名会话"'));
  assert.ok(unmuteHtml.includes('role="menuitem"'));
  assert.ok(/<svg\b[^>]*aria-hidden="true"[^>]*class="ntf_menuItemGlyph"/.test(unmuteHtml), 'the unmute row renders a decorative glyph');
  assert.equal(unmuteHtml.includes('d="M2 2l20 20"'), false, 'a plain bell is shown once the session is muted');
  assert.ok(unmuteHtml.indexOf('<svg') < unmuteHtml.indexOf('<span class="ntf_menuItemLabel">'), 'the glyph precedes the label');
  assert.equal(openCalls.length, 0, 'SSR renders do not invoke callbacks');
});

test('ssr: SessionMenuMuteItem returns null while the mute master switch is off', () => {
  const useMenuOpenState = () => [true, () => {}];
  const runtimeOff = makeRuntime(baseState({
    settings: { ...defaultSettings(), muteEnabled: false, mutedSessionIds: ['session-z'] },
  }));
  const offHtml = renderToStaticMarkup(createElement(SessionMenuMuteItem, {
    sessionId: 'session-z', displayTitle: 'Refactor build', useMenuOpenState, runtime: runtimeOff,
  }));
  assert.equal(offHtml, '', 'the mute menu item renders nothing while muting is off');
  // The same session renders again once the master switch is back on.
  const runtimeOn = makeRuntime(baseState({
    settings: { ...defaultSettings(), muteEnabled: true, mutedSessionIds: ['session-z'] },
  }));
  const onHtml = renderToStaticMarkup(createElement(SessionMenuMuteItem, {
    sessionId: 'session-z', displayTitle: 'Refactor build', useMenuOpenState, runtime: runtimeOn,
  }));
  assert.ok(onHtml.includes('data-dsh-notify-mute-item="session-z"'));
  assert.ok(onHtml.includes('>取消静音此会话</span>'));
});

test('ssr: SessionRowMuteBadge renders a struck bell only for muted sessions while muting is on', () => {
  const mutedSettings = { ...defaultSettings(), mutedSessionIds: ['session-z'] };
  const runtimeMuted = makeRuntime(baseState({ settings: mutedSettings }));
  const mutedHtml = renderToStaticMarkup(createElement(SessionRowMuteBadge, { sessionId: 'session-z', runtime: runtimeMuted }));
  assert.ok(mutedHtml.includes('class="ntf_rowMuteBadge"'));
  assert.ok(mutedHtml.includes('data-dsh-notify-row-muted="session-z"'));
  assert.ok(mutedHtml.includes('title="已静音通知"'));
  assert.ok(mutedHtml.includes('aria-label="已静音通知"'));
  assert.ok(mutedHtml.includes('<svg'), 'the badge carries the bell glyph');
  assert.ok(mutedHtml.includes('width="12"') && mutedHtml.includes('height="12"'), 'the glyph is 12x12');
  assert.ok(mutedHtml.includes('aria-hidden="true"'), 'the glyph is decorative');
  assert.ok(mutedHtml.includes('d="M2 2l20 20"'), 'a struck-through bell marks the muted row');
  assert.equal(mutedHtml.includes('<button'), false, 'the badge is non-interactive: the row owns clicks');

  // Not muted: nothing is rendered.
  assert.equal(
    renderToStaticMarkup(createElement(SessionRowMuteBadge, { sessionId: 'session-other', runtime: runtimeMuted })),
    '',
  );
  // Muting off: even a muted session renders nothing.
  const runtimeOff = makeRuntime(baseState({
    settings: { ...defaultSettings(), muteEnabled: false, mutedSessionIds: ['session-z'] },
  }));
  assert.equal(
    renderToStaticMarkup(createElement(SessionRowMuteBadge, { sessionId: 'session-z', runtime: runtimeOff })),
    '',
  );
  // The O(1) membership set drives the lookup when the snapshot carries one.
  const runtimeSet = makeRuntime(baseState({
    settings: { ...defaultSettings(), mutedSessionIds: ['session-set'] },
    mutedSessionIdSet: new Set(['session-set']),
  }));
  assert.ok(
    renderToStaticMarkup(createElement(SessionRowMuteBadge, { sessionId: 'session-set', runtime: runtimeSet }))
      .includes('data-dsh-notify-row-muted="session-set"'),
  );
});

test('ssr: RulesCard hides the manage button while muting is off and explains the kept list', () => {
  const kept = renderToStaticMarkup(createElement(RulesCard, {
    settings: { ...defaultSettings(), muteEnabled: false, mutedSessionIds: ['session-alpha', 'session-beta'] },
    mutedSessionTitles: {},
    update: () => {},
    t: zh,
    idPrefix: 'p',
  }));
  assert.equal(kept.includes('data-dsh-notify-muted-toggle'), false, 'the manage button is hidden while muting is off');
  assert.ok(kept.includes('>已关闭（已保留 2 个会话）</span>'), 'the summary explains the kept list');
  assert.equal(kept.includes('data-dsh-notify-muted-list=""'), false, 'the muted list stays collapsed');
  assert.ok(kept.includes('aria-checked="false" aria-label="启用会话静音"'), 'the master switch is shown off');
  assert.ok(kept.includes('aria-label="启用会话静音"'));

  const emptyOff = renderToStaticMarkup(createElement(RulesCard, {
    settings: { ...defaultSettings(), muteEnabled: false },
    mutedSessionTitles: {},
    update: () => {},
    t: zh,
    idPrefix: 'p',
  }));
  assert.ok(emptyOff.includes('>已关闭</span>'), 'an empty disabled list uses the short disabled copy');
  assert.equal(emptyOff.includes('data-dsh-notify-muted-toggle'), false);

  // With muting on the manage button and the count copy come back.
  const on = renderToStaticMarkup(createElement(RulesCard, {
    settings: { ...defaultSettings(), muteEnabled: true, mutedSessionIds: ['session-alpha', 'session-beta'] },
    mutedSessionTitles: {},
    update: () => {},
    t: zh,
    idPrefix: 'p',
  }));
  assert.ok(on.includes('data-dsh-notify-muted-toggle=""'));
  assert.ok(on.includes('>已静音 2 个会话</span>'));
  assert.ok(on.includes('aria-checked="true" aria-label="启用会话静音"'));
});

test('pure: event switch mapping, mute toggles, idle presets, reset diff, diagnostics view', () => {
  const pure = mods.pure;
  assert.deepEqual(pure.EVENT_SWITCH_VIEWS, ['approval', 'question', 'completed', 'failed']);
  assert.deepEqual(pure.eventSwitchKeys('question'), ['choice', 'input']);
  assert.deepEqual(pure.eventSwitchKeys('approval'), ['approval']);
  const events = { ...defaultSettings().events, choice: true, input: false };
  assert.equal(pure.isEventSwitchOn(events, 'question'), false, 'question reads on only when both choice and input are on');
  assert.deepEqual(pure.eventSwitchPatch('question', true), { choice: true, input: true });
  assert.deepEqual(pure.eventSwitchPatch('question', false), { choice: false, input: false });
  assert.deepEqual(pure.patchEventSwitch('completed', false), { events: { completed: false } });

  assert.deepEqual(pure.addMutedSession(['a'], 'b'), ['a', 'b']);
  assert.deepEqual(pure.addMutedSession(['a'], 'a'), ['a']);
  assert.deepEqual(pure.addMutedSession(['a'], '   '), ['a']);
  assert.deepEqual(pure.removeMutedSession(['a', 'b'], 'a'), ['b']);
  assert.deepEqual(pure.toggleMutedSession(['a'], 'b'), ['a', 'b']);
  assert.deepEqual(pure.toggleMutedSession(['a', 'b'], 'a'), ['b']);
  assert.equal(pure.isSessionMuted(['a'], 'a'), true);
  assert.equal(pure.isSessionMuted(['a'], 'b'), false);

  // Idle presets: four segments, unknown stored values kept selectable.
  assert.deepEqual(pure.IDLE_PRESET_MINUTES, [0, 1, 3, 5]);
  assert.deepEqual(pure.idleOptions(3).map((o) => o.value), ['0', '1', '3', '5']);
  assert.deepEqual(pure.idleOptions(7).map((o) => o.value), ['0', '1', '3', '5', '7']);
  assert.equal(pure.idleOptions(7)[4].labelKey, 'settings.idle.option.custom');
  assert.equal(pure.isIdlePreset(3), true);
  assert.equal(pure.isIdlePreset(7), false);
  assert.deepEqual(pure.patchIdleOption('5'), { idleAwayMinutes: 5 });
  assert.deepEqual(pure.patchIdleOption('0'), { idleAwayMinutes: 0 });
  assert.equal(pure.patchIdleOption('abc'), null);
  assert.equal(pure.patchIdleOption('61'), null);

  // Muted-session rows: resolved title wins, otherwise a truncated id with a tooltip.
  assert.equal(pure.SESSION_ID_SHORT_CHARS, 8);
  assert.equal(pure.shortSessionId('session-alpha'), 'session-…');
  assert.equal(pure.shortSessionId('abc'), 'abc');
  assert.deepEqual(pure.mutedRows(['session-alpha'], {}), [{ sessionId: 'session-alpha', label: 'session-…', title: 'session-alpha', resolved: false, workspaceName: '' }]);
  assert.deepEqual(pure.mutedRows(['session-alpha'], { 'session-alpha': 'Refactor build' }), [{ sessionId: 'session-alpha', label: 'Refactor build', title: '', resolved: true, workspaceName: '' }]);
  assert.deepEqual(pure.mutedRows(['s'], { s: '   ' }), [{ sessionId: 's', label: 's', title: 's', resolved: false, workspaceName: '' }]);
  // Most recent mute first, carrying the resolved workspace name (blank/unknown entries yield '').
  assert.deepEqual(
    pure.mutedRows(['older', 'newer'], { newer: 'Newer title' }, { older: '  Workspace A  ', newer: '   ' }),
    [
      { sessionId: 'newer', label: 'Newer title', title: '', resolved: true, workspaceName: '' },
      { sessionId: 'older', label: 'older', title: 'older', resolved: false, workspaceName: 'Workspace A' },
    ],
  );
  assert.deepEqual(
    pure.mutedRows(['a', 'b', 'c'], null, { c: 'Workspace C' }).map((row) => [row.sessionId, row.workspaceName]),
    [['c', 'Workspace C'], ['b', ''], ['a', '']],
  );

  // Restore-defaults diff: null on defaults, minimal patch otherwise.
  assert.equal(pure.isDefaultSettings(defaultSettings()), true);
  assert.equal(pure.defaultsPatch(defaultSettings()), null);
  const changed = { ...defaultSettings(), enabled: false, idleAwayMinutes: 1, menubarLeftClick: 'open-menu', mutedSessionIds: ['s1'], events: { ...defaultSettings().events, approval: false } };
  assert.equal(pure.isDefaultSettings(changed), false);
  // Muted sessions are user data, not a preference: restore defaults leaves them alone.
  assert.deepEqual(pure.defaultsPatch(changed), {
    events: { approval: true },
    enabled: true,
    idleAwayMinutes: 3,
    menubarLeftClick: 'open-app',
  });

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
  // No menubar block in this base state: the menubar row is omitted instead of a blank dot.
  assert.deepEqual(view.rows.map((row) => row.field), ['permission', 'connection', 'role', 'last']);
  assert.deepEqual(view.rows.map((row) => row.tone), ['neutral', 'neutral', 'neutral', 'error']);
  assert.equal(pure.kindLabel('weird', zh), '其他事件');
  assert.equal(pure.reasonLabel('muted', zh), '该会话已静音');
  assert.equal(pure.reasonLabel('permission-denied', zh), '系统通知权限未授权');
  assert.equal(pure.reasonLabel('notification-unavailable', zh), '通知不可用或未授权');
  assert.equal(pure.reasonLabel('something-new', zh), '未知原因（something-new）');
});

test('ssr: unknown-host compat hint renders as a top banner only when the runtime set compatHint', () => {
  const normal = renderToStaticMarkup(createElement(SettingsSection, { runtime: makeRuntime(baseState()) }));
  assert.ok(!normal.includes('data-dsh-notify-banner'), 'a healthy host renders no banner at all');
  assert.ok(!normal.includes('较新的 DSH 宿主版本'));
  const hinted = renderToStaticMarkup(createElement(SettingsSection, { runtime: makeRuntime(baseState({ hostVersion: '0.5.0', compatHint: 'unknown-host', malformedEvents: 3 })) }));
  assert.ok(hinted.includes('data-dsh-notify-banner="unknown-host"'));
  assert.ok(hinted.includes('role="status"'));
  assert.ok(hinted.includes('检测到较新的 DSH 宿主版本，部分事件可能无法识别；如遇异常请更新插件或反馈问题。'));
  // English copy for the same hint.
  const runtimeEn = makeRuntime(baseState({ locale: 'en', compatHint: 'unknown-host' }));
  runtimeEn.t = en;
  const hintedEn = renderToStaticMarkup(createElement(SettingsSection, { runtime: runtimeEn }));
  assert.ok(hintedEn.includes('A newer DSH host version was detected'));
  // A known hint string that is not the supported one renders nothing.
  const other = renderToStaticMarkup(createElement(SettingsSection, { runtime: makeRuntime(baseState({ compatHint: 'something-else' })) }));
  assert.ok(!other.includes('data-dsh-notify-banner'));
});

test('pure: describeBanners renders permission, save-error and compat hints; healthy is empty', () => {
  const pure = mods.pure;
  assert.deepEqual(pure.describeBanners({ permission: 'granted', compatHint: null, settingsError: null }, zh), []);
  const denied = pure.describeBanners({ permission: 'denied', compatHint: null, settingsError: null }, zh);
  assert.deepEqual(denied.map((b) => b.id), ['permission-denied']);
  assert.equal(denied[0].tone, 'error');
  assert.ok(denied[0].text.includes('通知权限'));
  const all = pure.describeBanners({ permission: 'denied', compatHint: 'unknown-host', settingsError: 'E_SETTINGS_IO' }, zh);
  assert.deepEqual(all.map((b) => b.id), ['permission-denied', 'settings-error', 'unknown-host']);
  assert.equal(all[1].tone, 'error');
  assert.equal(all[2].tone, 'neutral');
  assert.ok(all[1].text.includes('E_SETTINGS_IO'));
  const enAll = pure.describeBanners({ permission: 'unsupported', compatHint: 'unknown-host', settingsError: null }, en);
  assert.deepEqual(enAll.map((b) => b.id), ['unknown-host']);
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
  assert.ok(zhView.last.includes('系统通知权限未授权'));
  const enView = pure.describeDiagnostics({ ...base, compatHint: null }, en);
  assert.equal(enView.permission, 'Not authorized');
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

test('pure: the diagnostics row reads 菜单栏 and the last-delivery row shows the localized test title', () => {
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
  const view = pure.describeDiagnostics({ ...base, menubar: { supported: true, enabled: true, active: true, unreadCount: 1 } }, zh);
  const menubarRow = view.rows.find((row) => row.field === 'menubar');
  assert.equal(menubarRow.labelKey, 'settings.diag.menubar');
  assert.equal(zh(menubarRow.labelKey), '菜单栏', 'the menubar diagnostics row uses the new copy');
  assert.equal(en(menubarRow.labelKey), 'Menu bar');
  // A synthetic test notice carries the localized test title (POST /test sessionTitle), so
  // the "last delivery" row never reads "untitled".
  const shown = pure.describeDiagnostics({ ...base, lastNotification: { title: '审批请求 · 测试通知', body: '' } }, zh);
  const lastRow = shown.rows.find((row) => row.field === 'last');
  assert.equal(lastRow.value, '已投递：审批请求 · 测试通知');
  assert.equal(lastRow.value.includes('未命名会话'), false, 'the test notice never shows the untitled fallback');
  const shownEn = pure.describeDiagnostics({ ...base, lastNotification: { title: 'Approval requested · Test Notification', body: '' } }, en);
  assert.equal(shownEn.rows.find((row) => row.field === 'last').value, 'Delivered: Approval requested · Test Notification');
});

test('ssr: menubarEnabled switch reflects the setting; the card hides off macOS; the diagnostics row shows the menubar label', () => {
  const runtime = makeRuntime(baseState({
    settings: { ...defaultSettings(), menubarEnabled: false },
    menubar: { supported: true, enabled: true, active: true, unreadCount: 3 },
  }));
  const html = renderToStaticMarkup(createElement(SettingsSection, { runtime }));
  assert.ok(html.includes('aria-label="菜单栏"'));
  const menubarSwitch = /<button[^>]*role="switch"[^>]*aria-checked="false"[^>]*aria-label="菜单栏"/.test(html);
  assert.ok(menubarSwitch, 'the switch reflects settings.menubarEnabled=false');
  assert.equal(html.split('aria-label="菜单栏"').length - 1, 1, 'one menubar switch');
  // While the badge switch is off the two dependent rows collapse away (no greyed-out rows).
  assert.equal(count(html, 'data-dsh-notify-row="menubarLeftClick"'), 0);
  assert.equal(count(html, 'data-dsh-notify-row="menubarShowCount"'), 0);
  // Diagnostics row lives in the developer panel.
  const diag = renderDeveloper(baseState({ menubar: { supported: true, enabled: true, active: true, unreadCount: 3 } }));
  assert.ok(diag.includes('data-dsh-notify-diag-field="menubar"'));
  assert.ok(diag.includes('运行中 · 3 个未读会话'));
  // Off macOS the whole card is hidden, never greyed out.
  const hidden = renderToStaticMarkup(createElement(SettingsSection, {
    runtime: makeRuntime(baseState({ menubar: { supported: false, enabled: true, active: false, unreadCount: 0 } })),
  }));
  assert.ok(!hidden.includes('data-dsh-notify-card="menubar"'));
  assert.ok(!hidden.includes('菜单栏'));
  assert.ok(hidden.includes('data-dsh-notify-card="desktop"'));
  assert.ok(hidden.includes('data-dsh-notify-card="rules"'));
});

test('ssr: the left-click control values and disabled rows follow the switches', () => {
  const runtime = makeRuntime(baseState({ settings: { ...defaultSettings(), menubarLeftClick: 'open-menu' } }));
  const html = renderToStaticMarkup(createElement(SettingsSection, { runtime }));
  assert.ok(html.includes('>唤起应用</button>'));
  assert.ok(html.includes('>展开菜单</button>'));
  assert.ok(html.includes('aria-label="左键点击"'));
  // The selected segment is the stored value: the openMenu tab carries aria-selected=true.
  assert.ok(/<button[^>]*role="tab"[^>]*aria-selected="true"[^>]*>展开菜单<\/button>/.test(html), 'the stored value is the selected segment');
  // With the popup switch off the idle control is de-emphasised and disabled.
  const idleOff = renderToStaticMarkup(createElement(SettingsSection, {
    runtime: makeRuntime(baseState({ settings: { ...defaultSettings(), enabled: false } })),
  }));
  assert.equal(idleOff.includes('data-dsh-notify-row="idleAwayMinutes"'), false, 'the idle row collapses away with popups off');
  // A stored idle value outside the presets stays selectable.
  const odd = renderToStaticMarkup(createElement(SettingsSection, {
    runtime: makeRuntime(baseState({ settings: { ...defaultSettings(), idleAwayMinutes: 7 } })),
  }));
  assert.ok(odd.includes('>7 分钟</button>'));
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
  assert.equal(apply(ctx), undefined, 'client apply() must return undefined so Cordis never throws Invalid effect');
  const runtime = mods.runtime.runtimeHolder.current;
  assert.ok(runtime !== null && runtime !== undefined, 'apply() exposes the runtime through runtimeHolder.current');
  try {
    const names = registrations.map((r) => r.registration.name).sort();
    assert.deepEqual(names, ['plugins.bundle.config', 'sidebar.session.row.trailing', 'sidebar.workspaces.session.menu.item']);
    assert.ok(!names.includes('settings.section'));
    assert.ok(!names.includes('settings.section.icon'));
    const config = registrations.find((r) => r.registration.name === 'plugins.bundle.config');
    const menu = registrations.find((r) => r.registration.name === 'sidebar.workspaces.session.menu.item');
    const badge = registrations.find((r) => r.registration.name === 'sidebar.session.row.trailing');
    assert.equal(config.registration.key, '@ztqing4agents/dsh-notify');
    assert.equal(config.registration.locale, 'pluginManager');
    assert.equal(menu.registration.id, 'dsh-notify:session-mute');
    assert.equal(badge.registration.id, 'dsh-notify:session-mute-badge');
    assert.equal(badge.registration.order, 500);
    assert.equal(typeof config.component, 'function');
    assert.equal(typeof menu.component, 'function');
    assert.equal(typeof badge.component, 'function');
    // Runtime exposes the new surface.
    for (const m of ['getSnapshot', 'subscribe', 'updateSettings', 'triggerTest']) assert.equal(typeof runtime[m], 'function', m);
    assert.equal(typeof runtime.translate('settings.summary.desktopOn'), 'string');
    assert.equal(runtime.getSnapshot().settings.events.burst, true);
    assert.equal(runtime.getSnapshot().pollPhase, 'idle');
  } finally {
    for (const cleanup of cleanups) cleanup();
    runtime.dispose();
  }
  assert.equal(registrations.length, 0, 'effect cleanup disposes every seat registration');
  assert.equal(mods.runtime.runtimeHolder.current, null, 'effect cleanup clears the runtime holder');
});

/* ------------------------------------------------------------------ QA: new page coverage */

test('ssr: the three setting cards render in desktop -> menubar -> rules order, then the developer card', () => {
  const html = renderToStaticMarkup(createElement(SettingsSection, { runtime: makeRuntime(baseState()) }));
  const desktop = html.indexOf('data-dsh-notify-card="desktop"');
  const menubar = html.indexOf('data-dsh-notify-card="menubar"');
  const rules = html.indexOf('data-dsh-notify-card="rules"');
  const developer = html.indexOf('data-dsh-notify-card="developer"');
  assert.ok(desktop > 0 && menubar > desktop && rules > menubar && developer > rules, 'cards appear in the fixed order');
  assert.equal(count(html, 'data-dsh-notify-card='), 4, 'three setting cards plus the developer card');
  assert.equal(count(html, 'class="ntf_card"'), 4);
  assert.equal(count(html, 'class="ntf_cardTitle"'), 1, 'only the alert-rules card keeps an h3 title');
  // The rules card is labelled by its h3; the desktop / menubar cards by their first-row
  // switch label (the developer card is checked below).
  {
    const match = /<section[^>]*data-dsh-notify-card="rules"[^>]*aria-labelledby="([^"]+)"/.exec(html);
    assert.ok(match, 'card rules has aria-labelledby');
    assert.ok(html.includes(`<h3 class="ntf_cardTitle" id="${match[1]}"`), 'card rules heading id matches');
  }
  for (const card of ['desktop', 'menubar']) {
    const match = new RegExp(`<section[^>]*data-dsh-notify-card="${card}"[^>]*aria-labelledby="([^"]+)"`).exec(html);
    assert.ok(match, `card ${card} has aria-labelledby`);
    assert.ok(html.includes(`<span class="ntf_label ntf_labelPrimary" id="${match[1]}"`), `card ${card} label id matches its head row`);
  }
  // The developer card is labelled by its own row label.
  const dev = /<section[^>]*data-dsh-notify-card="developer"[^>]*aria-labelledby="([^"]+)"/.exec(html);
  assert.ok(dev, 'the developer card has aria-labelledby');
  assert.ok(html.includes(`id="${dev[1]}"`), 'the developer card label id exists');
});

test('ssr: primary rows carry ntf_rowPrimary / ntf_labelPrimary while sub-rows keep the regular classes', () => {
  const html = renderToStaticMarkup(createElement(SettingsSection, { runtime: makeRuntime(baseState()) }));
  /**
   * Slice one row's markup and read its container and label class lists.
   * @param row - data-dsh-notify-row value.
   * @returns the row container classes and its label span classes.
   */
  function rowClasses(row) {
    const at = html.indexOf(`data-dsh-notify-row="${row}"`);
    assert.ok(at >= 0, `row ${row} renders`);
    const start = html.lastIndexOf('<div ', at);
    const next = html.indexOf('data-dsh-notify-row=', at + 1);
    const block = html.slice(start, next < 0 ? html.length : next);
    const container = /^<div class="([^"]*)"/.exec(block);
    assert.ok(container !== null, `row ${row} has a class attribute`);
    const label = /<span class="([^"]*)" id="[^"]*"/.exec(block);
    assert.ok(label !== null, `row ${row} has a label span`);
    return { container: container[1].split(' '), label: label[1].split(' ') };
  }

  // The three card-level entries (the two head switches and the developer switch) sit one
  // tier above the sub-options: 14px / 600 label and roomier row padding.
  for (const row of ['enabled', 'menubarEnabled', 'developer']) {
    const classes = rowClasses(row);
    assert.ok(classes.container.includes('ntf_row'), `row ${row} keeps ntf_row`);
    assert.ok(classes.container.includes('ntf_rowPrimary'), `row ${row} is a primary row`);
    assert.ok(classes.label.includes('ntf_label'), `row ${row} label keeps ntf_label`);
    assert.ok(classes.label.includes('ntf_labelPrimary'), `row ${row} label is a primary label`);
  }
  // Sub-options stay at the regular tier.
  for (const row of ['idleAwayMinutes', 'menubarLeftClick', 'menubarShowCount']) {
    const classes = rowClasses(row);
    assert.ok(classes.container.includes('ntf_row'), `sub-row ${row} keeps ntf_row`);
    assert.equal(classes.container.includes('ntf_rowPrimary'), false, `sub-row ${row} is not a primary row`);
    assert.ok(classes.label.includes('ntf_label'), `sub-row ${row} label keeps ntf_label`);
    assert.equal(classes.label.includes('ntf_labelPrimary'), false, `sub-row ${row} label is not a primary label`);
  }
  // The alert-rules card keeps its own h3 title tier.
  assert.ok(html.includes('<h3 class="ntf_cardTitle"'), 'the rules card h3 keeps ntf_cardTitle');
});

test('ssr: a supporting Host (menubar.supported=true) renders the menu-bar card between desktop and rules', () => {
  const html = renderToStaticMarkup(createElement(SettingsSection, {
    runtime: makeRuntime(baseState({ menubar: { supported: true, enabled: true, active: true, unreadCount: 1 } })),
  }));
  const desktop = html.indexOf('data-dsh-notify-card="desktop"');
  const menubar = html.indexOf('data-dsh-notify-card="menubar"');
  const rules = html.indexOf('data-dsh-notify-card="rules"');
  assert.ok(desktop < menubar && menubar < rules);
  // An older Host with no menubar block at all keeps the card visible.
  const noBlock = renderToStaticMarkup(createElement(SettingsSection, { runtime: makeRuntime(baseState({ menubar: null })) }));
  assert.ok(noBlock.includes('data-dsh-notify-card="menubar"'), 'a missing menubar block keeps the card');
  // Unsupported platform hides the whole card, never greying it out.
  const hidden = renderToStaticMarkup(createElement(SettingsSection, {
    runtime: makeRuntime(baseState({ menubar: { supported: false, enabled: true, active: false, unreadCount: 0 } })),
  }));
  assert.equal(hidden.includes('data-dsh-notify-card="menubar"'), false);
  assert.equal(hidden.includes('aria-label="菜单栏"'), false);
  assert.equal(count(hidden, 'data-dsh-notify-card='), 3, 'desktop, rules and developer remain off macOS');
});

test('ssr: the top banner region renders nothing at all when healthy (zero placeholder)', () => {
  const html = renderToStaticMarkup(createElement(SettingsSection, { runtime: makeRuntime(baseState()) }));
  assert.equal(html.includes('data-dsh-notify-banners'), false, 'no banner container while healthy');
  assert.equal(html.includes('data-dsh-notify-banner'), false);
  assert.equal(html.includes('role="alert"'), false);
  // No empty wrapper element between the root and the first card.
  assert.ok(/data-dsh-notify-settings=""[^>]*><section[^>]*data-dsh-notify-card="desktop"/.test(html), 'the first child of the root is the desktop card');
});

test('ssr: each banner condition renders its own alert/status element, and all three can appear together', () => {
  const denied = renderToStaticMarkup(createElement(SettingsSection, {
    runtime: makeRuntime(baseState({ permission: 'denied' })),
  }));
  assert.ok(denied.includes('data-dsh-notify-banner="permission-denied"'));
  assert.equal(count(denied, 'data-dsh-notify-banner='), 1, 'only the failing condition renders');
  assert.ok(denied.includes('role="alert"'), 'a permission banner is an alert');
  const settingsError = renderToStaticMarkup(createElement(SettingsSection, {
    runtime: makeRuntime(baseState({ settingsError: 'E_SETTINGS_IO' })),
  }));
  assert.ok(settingsError.includes('data-dsh-notify-banner="settings-error"'));
  assert.ok(settingsError.includes('E_SETTINGS_IO'));
  const unknownHost = renderToStaticMarkup(createElement(SettingsSection, {
    runtime: makeRuntime(baseState({ compatHint: 'unknown-host' })),
  }));
  assert.ok(unknownHost.includes('data-dsh-notify-banner="unknown-host"'));
  assert.ok(unknownHost.includes('role="status"'), 'the compat hint is a neutral status');
  const all = renderToStaticMarkup(createElement(SettingsSection, {
    runtime: makeRuntime(baseState({ permission: 'denied', settingsError: 'E_SETTINGS_IO', compatHint: 'unknown-host' })),
  }));
  assert.equal(count(all, 'data-dsh-notify-banners'), 1, 'one banner container holds them all');
  assert.equal(count(all, 'data-dsh-notify-banner='), 3);
  assert.ok(all.includes('data-dsh-notify-banners'), 'the container only exists when there is at least one banner');
  // `default` / `unsupported` permission never produces a permission banner.
  for (const permission of ['default', 'unsupported', 'granted']) {
    const clean = renderToStaticMarkup(createElement(SettingsSection, { runtime: makeRuntime(baseState({ permission })) }));
    assert.equal(clean.includes('data-dsh-notify-banner'), false, `permission ${permission}`);
  }
});

test('pure: showMenubarCard hides only on an explicit supported=false', () => {
  const pure = mods.pure;
  assert.equal(pure.showMenubarCard(undefined), true, 'an older Host without the block keeps the card');
  assert.equal(pure.showMenubarCard(null), true);
  assert.equal(pure.showMenubarCard({ supported: true, enabled: true, active: false, unreadCount: 0 }), true);
  assert.equal(pure.showMenubarCard({ supported: false, enabled: false, active: false, unreadCount: 0 }), false);
  // summaryParts drops the menu-bar segment only when the platform is unsupported.
  assert.deepEqual(pure.summaryParts(defaultSettings(), { supported: false, enabled: true, active: false, unreadCount: 0 }, zh), ['桌面通知已开启']);
  assert.deepEqual(
    pure.summaryParts(defaultSettings(), { supported: true, enabled: false, active: false, unreadCount: 0 }, zh),
    ['桌面通知已开启', '菜单栏已开启'],
    'supporting platform keeps both segments regardless of the live running state',
  );
  assert.deepEqual(
    pure.summaryParts({ ...defaultSettings(), menubarEnabled: false }, { supported: true, enabled: true, active: true, unreadCount: 0 }, zh),
    ['桌面通知已开启', '菜单栏已关闭'],
  );
  assert.deepEqual(
    pure.summaryParts({ ...defaultSettings(), enabled: false, menubarEnabled: false }, null, en),
    ['Desktop notifications off', 'Menu bar off'],
  );
});

test('pure: showMenubarCard applies the non-macOS hint while /health has not answered (no card flash)', () => {
  const pure = mods.pure;
  // The hint decides only while the menubar block is unknown (null / undefined).
  assert.equal(pure.showMenubarCard(null, false), false, 'non-macOS: hidden before /health answers');
  assert.equal(pure.showMenubarCard(undefined, false), false);
  assert.equal(pure.showMenubarCard(null, true), true);
  assert.equal(pure.showMenubarCard(undefined, true), true);
  // A resolved menubar block always wins over the hint.
  assert.equal(pure.showMenubarCard({ supported: false, enabled: true, active: false, unreadCount: 0 }, true), false, 'supported=false hides even with a mac hint');
  assert.equal(pure.showMenubarCard({ supported: true, enabled: true, active: false, unreadCount: 0 }, false), true, 'supported=true shows even with a non-mac hint');
  // summaryParts forwards the same hint so the summary line and the card agree.
  assert.deepEqual(pure.summaryParts(defaultSettings(), null, zh, false), ['桌面通知已开启']);
  assert.deepEqual(pure.summaryParts(defaultSettings(), null, zh, true), ['桌面通知已开启', '菜单栏已开启']);
  assert.deepEqual(pure.summaryParts(defaultSettings(), { supported: false, enabled: true, active: false, unreadCount: 0 }, zh, true), ['桌面通知已开启']);
});

test('pure: showMenubarCard guesses the platform from the browser navigator while /health is unknown', () => {
  const pure = mods.pure;
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const setNavigator = (value) => Object.defineProperty(globalThis, 'navigator', { value, configurable: true, enumerable: true, writable: true });
  try {
    // No browser navigator at all (SSR / bare Node): keep the pre-existing "show" behaviour.
    delete globalThis.navigator;
    assert.equal(typeof globalThis.navigator, 'undefined');
    assert.equal(pure.showMenubarCard(null), true, 'SSR without navigator keeps the card');
    assert.equal(pure.looksLikeMacPlatform(), true);

    // Node's own navigator reports a Node.js user agent: treated as SSR too.
    setNavigator({ platform: '', userAgent: 'Node.js/26' });
    assert.equal(pure.showMenubarCard(null), true, 'a Node.js user agent keeps the card');
    assert.equal(pure.looksLikeMacPlatform(), true);

    // Windows / Linux browser pages hide the card before /health answers.
    setNavigator({ platform: 'Win32', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' });
    assert.equal(pure.looksLikeMacPlatform(), false);
    assert.equal(pure.showMenubarCard(null), false, 'Win32 never flashes the macOS card');
    assert.equal(pure.showMenubarCard(undefined), false);
    assert.deepEqual(pure.summaryParts(defaultSettings(), null, zh), ['桌面通知已开启'], 'the summary line drops the menu-bar segment too');
    setNavigator({ platform: 'Linux x86_64', userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0' });
    assert.equal(pure.showMenubarCard(null), false, 'Linux never flashes the macOS card');

    // macOS browser pages keep it.
    setNavigator({ platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15' });
    assert.equal(pure.looksLikeMacPlatform(), true);
    assert.equal(pure.showMenubarCard(null), true, 'macOS keeps the card');

    // An explicit hint still overrides the navigator guess; a resolved block still wins.
    assert.equal(pure.showMenubarCard(null, false), false);
    assert.equal(pure.showMenubarCard({ supported: true, enabled: true, active: false, unreadCount: 0 }), true);
    // A navigator without platform/userAgent strings falls back to the SSR behaviour.
    setNavigator({ platform: 42, userAgent: '' });
    assert.equal(pure.showMenubarCard(null), true);
  } finally {
    if (original === undefined) delete globalThis.navigator;
    else Object.defineProperty(globalThis, 'navigator', original);
  }
  // The global navigator is restored exactly as it was.
  assert.equal(typeof globalThis.navigator, 'object', 'the test never leaks its navigator stub');
  assert.equal(/^Node\.js\//.test(globalThis.navigator.userAgent), true, 'the original Node.js navigator is back');
});

test('ssr: the muted summary stays collapsed with count and no id input', () => {
  const settings = { ...defaultSettings(), mutedSessionIds: ['session-alpha', 'session-beta', 'short'] };
  const html = renderToStaticMarkup(createElement(SettingsSection, {
    runtime: makeRuntime(baseState({ settings, mutedSessionTitles: { 'session-alpha': 'Refactor build' } })),
  }));
  assert.ok(html.includes('data-dsh-notify-muted-toggle=""'));
  assert.ok(html.includes('aria-expanded="false"'));
  assert.ok(html.includes('>已静音 3 个会话</span>'));
  assert.ok(html.includes('>管理</button>'));
  assert.ok(!html.includes('data-dsh-notify-muted-list=""'));
  assert.ok(!html.includes('data-dsh-notify-muted-item'));
  assert.ok(!html.includes('data-dsh-notify-muted-clear'));
  assert.equal(html.includes('type="text"'), false, 'no manual id input');
  assert.equal(html.includes('静音当前会话'), false, 'no mute-current button');
});

test('pure: muted-session helpers build the exact mutedSessionIds patch', () => {
  const pure = mods.pure;
  const settings = { ...defaultSettings(), mutedSessionIds: ['a', 'b', 'c'] };
  assert.deepEqual(pure.removeMutedSession(settings.mutedSessionIds, 'b'), ['a', 'c']);
  assert.deepEqual(pure.removeMutedSession(settings.mutedSessionIds, 'missing'), ['a', 'b', 'c']);
  assert.deepEqual(pure.removeMutedSession([], 'a'), []);
  assert.deepEqual(pure.shortSessionId(''), '');
  assert.deepEqual(pure.shortSessionId('   '), '');
  assert.deepEqual(pure.mutedRows([], null), []);
});

test('ssr: collapsed muted summary shows zero state', () => {
  const emptyHtml = renderToStaticMarkup(createElement(RulesCard, {
    settings: defaultSettings(),
    mutedSessionTitles: {},
    update: () => {},
    t: zh,
    idPrefix: 'p',
  }));
  assert.ok(emptyHtml.includes('>未设置</span>'));
  assert.ok(emptyHtml.includes('data-dsh-notify-muted-toggle=""'));
  assert.ok(emptyHtml.includes('aria-expanded="false"'));
  assert.equal(emptyHtml.includes('data-dsh-notify-muted-item'), false);
  assert.equal(emptyHtml.includes('data-dsh-notify-muted-clear'), false);
});

test('ssr: the alert-rules card keeps the 2x2 event grid (no burst switch, no idle number control)', () => {
  const html = renderToStaticMarkup(createElement(SettingsSection, { runtime: makeRuntime(baseState()) }));
  assert.equal(count(html, 'class="ntf_eventCell"'), 4, 'exactly four event cells');
  for (const view of ['approval', 'question', 'completed', 'failed']) {
    assert.equal(count(html, `data-dsh-notify-row="event-${view}"`), 1, `event cell ${view}`);
  }
  assert.equal(html.includes('data-dsh-notify-row="event-burst"'), false, 'the burst switch is gone');
  assert.equal(html.includes('aria-label="后台合并"'), false);
  assert.ok(html.includes('class="ntf_eventGrid"'));
  assert.ok(html.includes('role="group"'));
});

test('ssr: each event cell puts the copy button on the left and its switch on the right', () => {
  const html = renderToStaticMarkup(createElement(SettingsSection, { runtime: makeRuntime(baseState()) }));
  const cells = [...html.matchAll(/<div class="ntf_eventCell" data-dsh-notify-row="event-(\w+)">(.*?)<\/div>/g)];
  assert.equal(cells.length, 4, 'four event cells are parsed');
  for (const [, view, cell] of cells) {
    const labelIndex = cell.indexOf('class="ntf_eventLabelButton"');
    const switchIndex = cell.indexOf('role="switch"');
    assert.ok(labelIndex > 0, `event cell ${view} renders the copy button`);
    assert.ok(switchIndex > labelIndex, `event cell ${view} puts the switch to the right of the copy button`);
    // Both controls carry the same localized label.
    const label = /<button[^>]*class="ntf_eventLabelButton"[^>]*>([^<]+)<\/button>/.exec(cell)?.[1];
    const aria = /role="switch"[^>]*aria-label="([^"]+)"/.exec(cell)?.[1] ?? /aria-label="([^"]+)"[^>]*role="switch"/.exec(cell)?.[1];
    assert.ok(typeof label === 'string' && label.length > 0, `event cell ${view} has a label`);
    assert.equal(aria, label, `event cell ${view} switch aria-label matches the visible label`);
  }
});

test('ssr: the desktop card keeps its switch-row head, collapses the idle row and emits the plain patches', () => {
  /** Extract the desktop card's markup (the card holds no nested section). */
  const desktopCardOf = (html) => /<section[^>]*data-dsh-notify-card="desktop"[^>]*>([\s\S]*?)<\/section>/.exec(html)?.[1] ?? '';
  /** The aria-labelledby target of the desktop card. */
  const desktopLabelledBy = (html) => /<section[^>]*data-dsh-notify-card="desktop"[^>]*aria-labelledby="([^"]+)"/.exec(html)?.[1];

  // Head: the master switch row is the card head and names the card through aria-labelledby.
  const on = renderToStaticMarkup(createElement(SettingsSection, { runtime: makeRuntime(baseState({ settings: { ...defaultSettings(), enabled: true } })) }));
  const onCard = desktopCardOf(on);
  assert.ok(onCard.length > 0, 'the desktop card renders');
  assert.equal(onCard.includes('<h3'), false, 'the desktop card has no heading element any more');
  assert.equal(onCard.includes('ntf_cardTitle'), false, 'no duplicate card title in the desktop card');
  const onLabel = desktopLabelledBy(on);
  assert.ok(onLabel !== undefined, 'the desktop card carries aria-labelledby');
  assert.ok(onCard.includes(`<span class="ntf_label ntf_labelPrimary" id="${onLabel}">桌面通知</span>`), 'aria-labelledby hits the first-row label span');
  assert.ok(onCard.includes('data-dsh-notify-row="enabled"'), 'the master switch row is the card head');
  assert.ok(onCard.includes('data-dsh-notify-row="idleAwayMinutes"'), 'enabled=true expands the idle row');
  assert.ok(onCard.indexOf('data-dsh-notify-row="enabled"') < onCard.indexOf('data-dsh-notify-row="idleAwayMinutes"'), 'the switch row comes first');
  assert.ok(/role="switch" aria-checked="true" aria-label="桌面通知"/.test(onCard), 'the head switch is labelled 桌面通知');

  // Collapse: with popups off the idle row disappears while the head switch stays.
  const off = renderToStaticMarkup(createElement(SettingsSection, { runtime: makeRuntime(baseState({ settings: { ...defaultSettings(), enabled: false } })) }));
  const offCard = desktopCardOf(off);
  assert.ok(offCard.length > 0, 'the desktop card still renders while popups are off');
  assert.ok(offCard.includes('data-dsh-notify-row="enabled"'), 'the master switch row stays');
  assert.equal(offCard.includes('data-dsh-notify-row="idleAwayMinutes"'), false, 'the idle row collapses away with popups off');
  assert.equal(offCard.includes('role="tablist"'), false, 'the idle preset control is not rendered while collapsed');
  assert.equal(offCard.includes('ntf_rowDisabled'), false, 'no greyed-out row is rendered any more');
  assert.equal(offCard.includes('<h3'), false, 'still no heading element');
  assert.ok(/role="switch" aria-checked="false" aria-label="桌面通知"/.test(offCard), 'the master switch reflects enabled=false');
  assert.ok(offCard.includes(`id="${desktopLabelledBy(off)}"`), 'the collapsed card still resolves its aria-labelledby target');

  // Patches: the pure card emits the plain settings patches, and the collapsed card mounts no idle control.
  const calls = [];
  const enabled = DesktopNotifyCard({ settings: defaultSettings(), update: (patch) => calls.push(patch), t: zh, idPrefix: 'p' });
  const enabledSeg = findByType(enabled, 'SegmentedControl')[0];
  assert.equal(enabledSeg.props.disabled, undefined, 'the shown idle control is never disabled');
  assert.equal(enabledSeg.props.value, '3');
  enabledSeg.props.onChange('0');
  enabledSeg.props.onChange('5');
  const enabledSwitch = findByType(enabled, 'Switch')[0];
  enabledSwitch.props.onChange(false);
  assert.deepEqual(calls, [{ idleAwayMinutes: 0 }, { idleAwayMinutes: 5 }, { enabled: false }]);

  const pureOff = DesktopNotifyCard({ settings: { ...defaultSettings(), enabled: false }, update: () => {}, t: zh, idPrefix: 'p' });
  assert.equal(findByType(pureOff, 'SegmentedControl').length, 0, 'the idle row is not rendered while popups are off');
  const pureOffHtml = renderToStaticMarkup(pureOff);
  assert.equal(pureOffHtml.includes('data-dsh-notify-row="idleAwayMinutes"'), false);
  assert.equal(pureOffHtml.includes('ntf_rowDisabled'), false, 'no greyed-out row is rendered any more');
  assert.ok(/aria-checked="false" aria-label="桌面通知"/.test(pureOffHtml), 'the master switch still reflects enabled=false');
});

test('ssr: the menu-bar card keeps its switch-row head, collapses both dependent rows and emits the plain patches', () => {
  /** Extract the menu-bar card's markup (the card holds no nested section). */
  const menubarCardOf = (html) => /<section[^>]*data-dsh-notify-card="menubar"[^>]*>([\s\S]*?)<\/section>/.exec(html)?.[1] ?? '';
  /** The aria-labelledby target of the menu-bar card. */
  const menubarLabelledBy = (html) => /<section[^>]*data-dsh-notify-card="menubar"[^>]*aria-labelledby="([^"]+)"/.exec(html)?.[1];
  const supported = { supported: true, enabled: true, active: true, unreadCount: 2 };

  // Head: the badge switch row is the card head and names the card through aria-labelledby.
  const on = renderToStaticMarkup(createElement(SettingsSection, {
    runtime: makeRuntime(baseState({ settings: { ...defaultSettings(), menubarEnabled: true }, menubar: supported })),
  }));
  const onCard = menubarCardOf(on);
  assert.ok(onCard.length > 0, 'the menu-bar card renders on a supporting platform');
  assert.equal(onCard.includes('<h3'), false, 'the menu-bar card has no heading element any more');
  assert.equal(onCard.includes('ntf_cardTitle'), false, 'no duplicate card title in the menu-bar card');
  const onLabel = menubarLabelledBy(on);
  assert.ok(onLabel !== undefined, 'the menu-bar card carries aria-labelledby');
  assert.ok(onCard.includes(`<span class="ntf_label ntf_labelPrimary" id="${onLabel}">菜单栏</span>`), 'aria-labelledby hits the first-row label span');
  assert.ok(onCard.includes('data-dsh-notify-row="menubarEnabled"'), 'the badge switch row is the card head');
  assert.ok(onCard.includes('data-dsh-notify-row="menubarLeftClick"'), 'menubarEnabled=true expands the left-click row');
  assert.ok(onCard.includes('data-dsh-notify-row="menubarShowCount"'), 'menubarEnabled=true expands the show-count row');
  assert.ok(onCard.indexOf('data-dsh-notify-row="menubarEnabled"') < onCard.indexOf('data-dsh-notify-row="menubarLeftClick"'), 'the switch row comes first');
  assert.ok(/role="switch" aria-checked="true" aria-label="菜单栏"/.test(onCard), 'the head switch is labelled 菜单栏');

  // Collapse: with the badge off both dependent rows disappear while the badge switch stays.
  const off = renderToStaticMarkup(createElement(SettingsSection, {
    runtime: makeRuntime(baseState({ settings: { ...defaultSettings(), menubarEnabled: false }, menubar: supported })),
  }));
  const offCard = menubarCardOf(off);
  assert.ok(offCard.length > 0, 'the menu-bar card still renders while the badge is off');
  assert.ok(offCard.includes('data-dsh-notify-row="menubarEnabled"'), 'the badge switch row stays');
  assert.equal(offCard.includes('data-dsh-notify-row="menubarLeftClick"'), false, 'the left-click row collapses away');
  assert.equal(offCard.includes('data-dsh-notify-row="menubarShowCount"'), false, 'the show-count row collapses away');
  assert.equal(offCard.includes('role="tablist"'), false, 'the left-click control is not rendered while collapsed');
  assert.equal(offCard.includes('ntf_rowDisabled'), false, 'no greyed-out row is rendered any more');
  assert.equal(offCard.includes('<h3'), false, 'still no heading element');
  assert.ok(/role="switch" aria-checked="false" aria-label="菜单栏"/.test(offCard), 'the badge switch reflects menubarEnabled=false');
  assert.ok(offCard.includes(`id="${menubarLabelledBy(off)}"`), 'the collapsed card still resolves its aria-labelledby target');

  // Patches: the pure card emits the plain settings patches, and the collapsed card mounts only the badge switch.
  const calls = [];
  const pureOn = MenubarCard({ settings: defaultSettings(), update: (patch) => calls.push(patch), t: zh, idPrefix: 'p' });
  const switches = findByType(pureOn, 'Switch');
  assert.equal(switches.length, 2, 'badge switch + show-count switch');
  assert.equal(switches[0].props.label, '菜单栏');
  assert.equal(switches[1].props.label, '显示未读数');
  assert.equal(switches[1].props.disabled, undefined, 'the shown controls are never disabled');
  assert.equal(switches[0].props.disabled, undefined, 'the badge switch itself is never disabled');
  switches[1].props.onChange(false);
  const seg = findByType(pureOn, 'SegmentedControl')[0];
  assert.equal(seg.props.disabled, undefined);
  assert.deepEqual(seg.props.options.map((o) => o.value), ['open-app', 'open-menu']);
  seg.props.onChange('open-menu');
  switches[0].props.onChange(false);
  assert.deepEqual(calls, [{ menubarShowCount: false }, { menubarLeftClick: 'open-menu' }, { menubarEnabled: false }]);

  const pureOff = MenubarCard({ settings: { ...defaultSettings(), menubarEnabled: false }, update: () => {}, t: zh, idPrefix: 'p' });
  assert.equal(findByType(pureOff, 'Switch').length, 1, 'only the badge switch remains');
  assert.equal(findByType(pureOff, 'SegmentedControl').length, 0, 'the left-click row collapses away');
  const pureOffHtml = renderToStaticMarkup(pureOff);
  assert.equal(pureOffHtml.includes('data-dsh-notify-row="menubarLeftClick"'), false);
  assert.equal(pureOffHtml.includes('data-dsh-notify-row="menubarShowCount"'), false);
  assert.equal(pureOffHtml.includes('ntf_rowDisabled'), false, 'no greyed-out row is rendered any more');
  assert.ok(/data-dsh-notify-row="menubarEnabled"/.test(pureOffHtml), 'the badge switch itself stays interactive');
});

test('ssr: off macOS the desktop and privacy subtitles drop the menu-bar wording; on macOS they keep it (zh + en)', () => {
  const noMenubar = { supported: false, enabled: true, active: false, unreadCount: 0 };
  const supported = { supported: true, enabled: true, active: true, unreadCount: 2 };

  const zhOffMac = renderToStaticMarkup(createElement(SettingsSection, { runtime: makeRuntime(baseState({ menubar: noMenubar })) }));
  assert.equal(zhOffMac.includes('data-dsh-notify-card="menubar"'), false, 'no menu-bar card off macOS');
  assert.ok(zhOffMac.includes('关闭后不弹系统通知。'), 'the desktop subtitle drops the menu-bar clause');
  assert.ok(zhOffMac.includes('隐藏通知正文与会话标题。'), 'the privacy subtitle drops the menu-bar wording');
  assert.equal(zhOffMac.includes('不影响菜单栏'), false, 'no menu-bar clause in the desktop subtitle off macOS');
  assert.equal(zhOffMac.includes('菜单栏会话标题'), false, 'no menu-bar wording in the privacy subtitle off macOS');
  assert.equal(zhOffMac.includes('菜单栏'), false, 'no menu-bar wording is left on the page off macOS');

  const zhMac = renderToStaticMarkup(createElement(SettingsSection, { runtime: makeRuntime(baseState({ menubar: supported })) }));
  assert.ok(zhMac.includes('data-dsh-notify-card="menubar"'), 'the menu-bar card renders on macOS');
  assert.ok(zhMac.includes('关闭后不弹系统通知，不影响菜单栏。'), 'the desktop subtitle keeps the menu-bar clause on macOS');
  assert.ok(zhMac.includes('隐藏通知正文与菜单栏会话标题。'), 'the privacy subtitle keeps the menu-bar wording on macOS');

  const enOffRuntime = makeRuntime(baseState({ locale: 'en', menubar: noMenubar }));
  enOffRuntime.t = en;
  const enOffMac = renderToStaticMarkup(createElement(SettingsSection, { runtime: enOffRuntime }));
  assert.ok(enOffMac.includes('When off, no system popup appears.'), 'the English desktop subtitle drops the menu-bar clause');
  assert.ok(enOffMac.includes('Hide notification bodies and session titles.'), 'the English privacy subtitle drops the menu-bar wording');
  assert.equal(enOffMac.includes('menu bar'), false, 'no menu-bar wording is left off macOS in English');

  const enMacRuntime = makeRuntime(baseState({ locale: 'en', menubar: supported }));
  enMacRuntime.t = en;
  const enMac = renderToStaticMarkup(createElement(SettingsSection, { runtime: enMacRuntime }));
  assert.ok(enMac.includes('When off, no system popup appears; the menu bar is unaffected.'));
  assert.ok(enMac.includes('Hide notification bodies and menu bar session titles.'));
});

test('ssr: the subagent subtitle drops the unread wording off macOS and keeps it on macOS (zh + en)', () => {
  const noMenubar = { supported: false, enabled: true, active: false, unreadCount: 0 };
  const supported = { supported: true, enabled: true, active: true, unreadCount: 2 };

  const zhOffMac = renderToStaticMarkup(createElement(SettingsSection, { runtime: makeRuntime(baseState({ menubar: noMenubar })) }));
  assert.ok(zhOffMac.includes('子代理事件不发送通知。'), 'off macOS the subagent subtitle says no notification');
  assert.equal(zhOffMac.includes('子代理事件不弹窗、不计未读。'), false, 'off macOS the macOS-only subagent subtitle is gone');
  assert.equal(zhOffMac.includes('未读'), false, 'no unread wording is left on the page off macOS');

  const zhMac = renderToStaticMarkup(createElement(SettingsSection, { runtime: makeRuntime(baseState({ menubar: supported })) }));
  assert.ok(zhMac.includes('子代理事件不弹窗、不计未读。'), 'on macOS the subagent subtitle keeps the popup + unread wording');
  assert.equal(zhMac.includes('子代理事件不发送通知。'), false, 'on macOS the non-macOS subagent subtitle is absent');

  const enOffRuntime = makeRuntime(baseState({ locale: 'en', menubar: noMenubar }));
  enOffRuntime.t = en;
  const enOffMac = renderToStaticMarkup(createElement(SettingsSection, { runtime: enOffRuntime }));
  assert.ok(enOffMac.includes('Subagent events trigger no notification.'), 'the English subagent subtitle off macOS');
  assert.equal(/unread/i.test(enOffMac), false, 'no unread wording in English off macOS');

  const enMacRuntime = makeRuntime(baseState({ locale: 'en', menubar: supported }));
  enMacRuntime.t = en;
  const enMac = renderToStaticMarkup(createElement(SettingsSection, { runtime: enMacRuntime }));
  assert.ok(enMac.includes('Subagent events trigger no popup and no unread entry.'), 'the English subagent subtitle on macOS');
  assert.equal(enMac.includes('Subagent events trigger no notification.'), false, 'on macOS the non-macOS English subtitle is absent');
});

test('ssr: the developer switch sits in the developer card, collapsed and off by default, above the restore-defaults footer', () => {
  const html = renderToStaticMarkup(createElement(SettingsSection, { runtime: makeRuntime(baseState()) }));
  assert.ok(html.includes('data-dsh-notify-toolbar=""'), 'the developer card keeps the toolbar hook');
  assert.ok(/<section[^>]*data-dsh-notify-card="developer"[^>]*data-dsh-notify-toolbar=""/.test(html), 'the toolbar hook lives on the developer card');
  assert.ok(/role="switch" aria-checked="false" aria-label="开发者模式"/.test(html), 'the developer switch is off by default');
  // The developer panel is not rendered while collapsed.
  assert.equal(html.includes('data-dsh-notify-developer'), false);
  assert.equal(html.includes('data-dsh-notify-test='), false);
  assert.equal(html.includes('data-dsh-notify-test-status'), false);
  assert.equal(html.includes('data-dsh-notify-diag-field='), false);
  // Restore defaults is a ghost button in the footer after every card, disabled on defaults.
  const footerIndex = html.indexOf('class="ntf_footer"');
  assert.ok(footerIndex > 0, 'the footer wrapper exists');
  assert.ok(html.indexOf('data-dsh-notify-card="developer"') < footerIndex, 'the footer comes after every card');
  assert.ok(html.indexOf('data-dsh-notify-reset=""') > footerIndex, 'restore defaults lives in the footer');
  assert.ok(/data-variant="ghost"[^>]*data-dsh-notify-reset="" disabled=""/.test(html));
  assert.ok(html.includes('>恢复默认</button>'));
});

test('ssr + developer panel: enabled=false with menubarEnabled shows the menu-bar-only hint and 5 diagnostics rows', () => {
  const state = baseState({
    settings: { ...defaultSettings(), enabled: false, menubarEnabled: true },
    menubar: { supported: true, enabled: true, active: true, unreadCount: 2 },
  });
  const html = renderDeveloper(state);
  assert.ok(html.includes('data-dsh-notify-developer=""'));
  assert.ok(html.includes('data-dsh-notify-test-menubar-only=""'));
  assert.ok(html.includes('桌面通知已关闭，测试结果只写入菜单栏未读。'));
  // The three synthetic triggers.
  for (const kind of ['approval', 'completed', 'failed']) {
    assert.ok(html.includes(`data-dsh-notify-test="${kind}"`), `test button ${kind}`);
  }
  assert.equal(count(html, 'data-dsh-notify-test='), 3);
  // Five diagnostics rows, in fixed order, each with a 6px semantic dot.
  const fields = [...html.matchAll(/data-dsh-notify-diag-field="([a-z]+)"/g)].map((m) => m[1]);
  assert.deepEqual(fields, ['permission', 'connection', 'role', 'last', 'menubar']);
  assert.equal(count(html, 'data-dsh-notify-diag-tone='), 5);
  // Tones in this state: granted permission ok, connected poll ok, leader neutral,
  // nothing delivered yet neutral, running badge with 2 unread ok.
  const tones = [...html.matchAll(/data-dsh-notify-diag-tone="([a-z]+)"/g)].map((m) => m[1]);
  assert.deepEqual(tones, ['ok', 'ok', 'neutral', 'neutral', 'ok']);
  assert.equal(count(html, 'class="ntf_dot ntf_dotOk"'), 3);
  assert.equal(count(html, 'class="ntf_dot" data-dsh-notify-diag-tone="neutral"'), 2);
  assert.equal(html.includes('ntf_dotError'), false, 'no error tone in a healthy panel');
  // The hint is absent unless popups are off while the badge is on.
  for (const settings of [defaultSettings(), { ...defaultSettings(), enabled: false, menubarEnabled: false }, { ...defaultSettings(), enabled: true, menubarEnabled: true }]) {
    const panel = renderToStaticMarkup(createElement(DeveloperPanel, {
      diagnostics: {
        permission: 'granted', pollPhase: 'connected', role: 'leader', settings, lastNotification: null, lastSuppressed: null,
        testOutcome: null, settingsError: null, compatHint: null, menubar: null,
      },
      testOutcome: null,
      onTest: () => {},
      t: zh,
    }));
    assert.equal(panel.includes('data-dsh-notify-test-menubar-only'), false, `hint hidden for enabled=${String(settings.enabled)} menubar=${String(settings.menubarEnabled)}`);
  }
});

test('ssr: restore-defaults is enabled once settings differ and the two-step confirmation text exists', () => {
  const pure = mods.pure;
  const changed = { ...defaultSettings(), enabled: false, menubarShowCount: false };
  const html = renderToStaticMarkup(createElement(SettingsSection, {
    runtime: makeRuntime(baseState({ settings: changed })),
  }));
  assert.ok(/data-variant="ghost"[^>]*data-dsh-notify-reset=""(?![^>]*disabled)/.test(html), 'the button is enabled when settings differ from defaults');
  assert.ok(html.includes('>恢复默认</button>'));
  assert.equal(html.includes('确认恢复默认？'), false, 'SSR renders the initial (unarmed) label');
  // The armed label copy and the confirm window constant are shipped by the component module.
  assert.equal(mods.section.RESET_CONFIRM_MS, 3000);
  assert.equal(zh('settings.toolbar.reset.confirm'), '确认恢复默认？');
  assert.equal(en('settings.toolbar.reset.confirm'), 'Restore defaults?');
  // The reset patch covers every differing field and nothing else.
  assert.deepEqual(pure.defaultsPatch(changed), { enabled: true, menubarShowCount: true });
  assert.equal(pure.defaultsPatch(defaultSettings()), null);
  assert.equal(pure.isDefaultSettings(defaultSettings()), true);
  assert.deepEqual(pure.defaultsPatch({ ...defaultSettings(), mutedSessionIds: ['s1'] }), null, 'muted sessions never arm a reset');
});

test('pure: isDefaultSettings / defaultsPatch cover every scalar and event switch', () => {
  const pure = mods.pure;
  const defaults = defaultSettings();
  assert.equal(pure.isDefaultSettings(defaults), true, 'the schema defaults are the reference point');
  const mutations = [
    ['enabled', false], ['completedPolicy', 'never'], ['idleAwayMinutes', 5], ['keepOnReturn', true],
    ['privacyMode', true], ['muteSubagents', false], ['menubarEnabled', false],
    ['menubarLeftClick', 'open-menu'], ['menubarShowCount', false],
  ];
  for (const [key, value] of mutations) {
    const changed = { ...defaults, [key]: value };
    assert.equal(pure.isDefaultSettings(changed), false, `${key} differing makes it non-default`);
    assert.deepEqual(pure.defaultsPatch(changed), { [key]: defaults[key] }, `the patch carries only ${key}`);
  }
  for (const eventKey of Object.keys(defaults.events)) {
    const changed = { ...defaults, events: { ...defaults.events, [eventKey]: false } };
    assert.equal(pure.isDefaultSettings(changed), false, `events.${eventKey}=false`);
    assert.deepEqual(pure.defaultsPatch(changed), { events: { [eventKey]: true } }, `the events patch carries only ${eventKey}`);
  }
  // Muted sessions are user data: neither isDefaultSettings nor defaultsPatch touches them.
  assert.equal(pure.isDefaultSettings({ ...defaults, mutedSessionIds: ['x'] }), true);
  assert.equal(pure.defaultsPatch({ ...defaults, mutedSessionIds: ['x'] }), null);
  // A full mutation collapses every differing field into one minimal patch.
  const everything = {
    ...defaults,
    enabled: false, completedPolicy: 'always', idleAwayMinutes: 0, keepOnReturn: true, privacyMode: true,
    muteSubagents: false, menubarEnabled: false, menubarLeftClick: 'open-menu', menubarShowCount: false,
    mutedSessionIds: ['a'],
    events: { approval: false, choice: false, input: false, failed: false, completed: false, burst: false },
  };
  const patch = pure.defaultsPatch(everything);
  assert.equal(Object.keys(patch).length, 10, 'nine scalars plus the events block; mutedSessionIds is left alone');
  assert.deepEqual(patch.events, { approval: true, choice: true, input: true, failed: true, completed: true, burst: true });
  assert.equal(patch.schemaVersion, undefined, 'schemaVersion is never part of a reset patch');
  assert.equal('schemaVersion' in patch, false);
});

test('pure: idleOptions echoes an out-of-preset stored value and stays sorted-convergent', () => {
  const pure = mods.pure;
  assert.deepEqual(pure.IDLE_PRESET_MINUTES, [0, 1, 3, 5]);
  assert.deepEqual(pure.idleOptions(0).map((o) => o.value), ['0', '1', '3', '5']);
  assert.deepEqual(pure.idleOptions(1).map((o) => o.value), ['0', '1', '3', '5']);
  assert.deepEqual(pure.idleOptions(5).map((o) => o.value), ['0', '1', '3', '5']);
  const odd = pure.idleOptions(60);
  assert.deepEqual(odd.map((o) => o.value), ['0', '1', '3', '5', '60']);
  assert.equal(odd[4].minutes, 60);
  assert.equal(odd[4].labelKey, 'settings.idle.option.custom');
  assert.equal(zh(odd[4].labelKey, { minutes: 60 }), '60 分钟');
  assert.equal(en('settings.idle.option.custom', { minutes: 60 }), '60 minutes');
  // A non-finite value never adds a bogus segment.
  assert.deepEqual(pure.idleOptions(Number.NaN).map((o) => o.value), ['0', '1', '3', '5']);
  assert.deepEqual(pure.idleOptions(Number.POSITIVE_INFINITY).map((o) => o.value), ['0', '1', '3', '5']);
  // Every preset label resolves in both dictionaries.
  for (const option of pure.idleOptions(3)) {
    assert.ok(zh(option.labelKey, { minutes: option.minutes }).length > 0);
    assert.ok(en(option.labelKey, { minutes: option.minutes }).length > 0);
  }
  assert.deepEqual(pure.patchIdleOption('5'), { idleAwayMinutes: 5 });
  assert.equal(pure.patchIdleOption('5.5'), null);
  assert.equal(pure.patchIdleOption(''), null);
  assert.equal(pure.patchIdleOption('-1'), null);
  assert.equal(pure.patchIdleOption('100'), null);
});

test('pure: describeBanners orders permission -> settings-error -> unknown-host and health returns empty', () => {
  const pure = mods.pure;
  assert.deepEqual(pure.describeBanners({ permission: 'granted', compatHint: null, settingsError: null }, zh), []);
  assert.deepEqual(pure.describeBanners({ permission: 'default', compatHint: undefined, settingsError: null }, zh), []);
  assert.deepEqual(pure.describeBanners({ permission: 'unsupported', compatHint: 'other', settingsError: null }, zh), []);
  const all = pure.describeBanners({ permission: 'denied', compatHint: 'unknown-host', settingsError: 'E_SETTINGS_IO' }, en);
  assert.deepEqual(all.map((b) => b.id), ['permission-denied', 'settings-error', 'unknown-host']);
  assert.deepEqual(all.map((b) => b.tone), ['error', 'error', 'neutral']);
  assert.ok(all[1].text.includes('E_SETTINGS_IO'));
  assert.ok(all[0].text.includes('Notification permission is not granted'));
  assert.ok(all[2].text.includes('A newer DSH host version was detected'));
});

test('pure: describeDiagnostics yields five rows with a menubar block and four without one', () => {
  const pure = mods.pure;
  const base = {
    permission: 'granted', pollPhase: 'connected', role: 'leader', settings: defaultSettings(),
    lastNotification: null, lastSuppressed: null, testOutcome: null, settingsError: null, compatHint: null,
  };
  const view = pure.describeDiagnostics({ ...base, menubar: { supported: true, enabled: true, active: true, unreadCount: 1 } }, zh);
  assert.deepEqual(view.rows.map((r) => r.field), ['permission', 'connection', 'role', 'last', 'menubar']);
  assert.deepEqual(view.rows.map((r) => r.tone), ['ok', 'ok', 'neutral', 'neutral', 'ok']);
  // Without a menubar block (null / undefined) the row is omitted, never a blank dot.
  for (const menubar of [null, undefined]) {
    assert.deepEqual(pure.describeDiagnostics({ ...base, menubar }, zh).rows.map((r) => r.field), ['permission', 'connection', 'role', 'last']);
  }
  const bad = pure.describeDiagnostics({
    ...base,
    permission: 'denied',
    pollPhase: 'reconnecting',
    lastSuppressed: { seq: 1, notice: 'approval', reason: 'permission-denied' },
    menubar: { supported: false, enabled: true, active: false, unreadCount: 0 },
  }, zh);
  assert.deepEqual(bad.rows.map((r) => r.tone), ['error', 'error', 'neutral', 'error', 'neutral']);
  // Tone mapping for the menubar row: unsupported / off / idle are neutral, running is ok.
  for (const [menubar, tone] of [
    [{ supported: false, enabled: true, active: false, unreadCount: 0 }, 'neutral'],
    [{ supported: true, enabled: false, active: false, unreadCount: 0 }, 'neutral'],
    [{ supported: true, enabled: true, active: false, unreadCount: 0 }, 'neutral'],
    [{ supported: true, enabled: true, active: true, unreadCount: 0 }, 'ok'],
  ]) {
    const row = pure.describeDiagnostics({ ...base, menubar }, zh).rows.find((r) => r.field === 'menubar');
    assert.ok(row !== undefined, `menubar row present for ${JSON.stringify(menubar)}`);
    assert.equal(row.tone, tone, JSON.stringify(menubar));
  }
});

test('channels: hasEnabledChannel / allChannelsOff decide the test-button gate', () => {
  const pure = mods.pure;
  const desktop = { ...defaultSettings(), enabled: true, menubarEnabled: false };
  assert.equal(pure.hasEnabledChannel(desktop, null), true, 'desktop popups on is enough');
  assert.equal(pure.allChannelsOff(desktop, null), false);
  // Desktop off + menu bar off on a supporting Host: no channel left.
  const offBoth = { ...defaultSettings(), enabled: false, menubarEnabled: false };
  assert.equal(pure.hasEnabledChannel(offBoth, { supported: true, enabled: false, active: false, unreadCount: 0 }), false);
  assert.equal(pure.allChannelsOff(offBoth, { supported: true, enabled: false, active: false, unreadCount: 0 }), true);
  // Desktop off + menu bar on: the menu bar channel is still alive.
  const menubarOnly = { ...defaultSettings(), enabled: false, menubarEnabled: true };
  assert.equal(pure.hasEnabledChannel(menubarOnly, { supported: true, enabled: true, active: true, unreadCount: 0 }), true);
  // Desktop off + menu bar switch on, but the platform has no menu bar: no channel.
  assert.equal(pure.hasEnabledChannel(menubarOnly, { supported: false, enabled: true, active: false, unreadCount: 0 }), false);
  assert.equal(pure.allChannelsOff(menubarOnly, { supported: false, enabled: true, active: false, unreadCount: 0 }), true);
  // No menubar block (older Host) keeps the menu-bar switch meaningful.
  assert.equal(pure.hasEnabledChannel(menubarOnly, null), true);
});

test('ssr: developer panel disables the three test buttons and shows the hint when every channel is off', () => {
  const offBoth = { ...defaultSettings(), enabled: false, menubarEnabled: false };
  const html = renderDeveloper(baseState({ settings: offBoth, menubar: { supported: true, enabled: false, active: false, unreadCount: 0 } }));
  assert.ok(html.includes('data-dsh-notify-test-channels-off=""'), 'the channels-off hint is rendered');
  assert.ok(html.includes('提醒通道均已关闭，请先开启桌面通知或菜单栏。'));
  for (const kind of ['approval', 'completed', 'failed']) {
    const button = new RegExp(`<button[^>]*data-dsh-notify-test="${kind}"[^>]*disabled=""`).test(html) || new RegExp(`<button[^>]*disabled=""[^>]*data-dsh-notify-test="${kind}"`).test(html);
    assert.ok(button, `the ${kind} test button is disabled`);
  }
  assert.equal(html.includes('data-dsh-notify-test-menubar-only=""'), false, 'the menu-bar-only hint is not shown when both channels are off');
  // English copy is wired too.
  const enHtml = renderToStaticMarkup(createElement(DeveloperPanel, {
    diagnostics: {
      permission: 'granted', pollPhase: 'connected', role: 'leader', settings: offBoth,
      lastNotification: null, lastSuppressed: null, testOutcome: null, settingsError: null, compatHint: null,
      menubar: { supported: true, enabled: false, active: false, unreadCount: 0 },
    },
    testOutcome: null,
    onTest: () => {},
    t: en,
  }));
  assert.ok(enHtml.includes('All alert channels are off. Turn on desktop notifications or the menu bar first.'));
});

test('ssr: developer panel keeps test buttons live on the menu-bar-only channel with the hint', () => {
  const menubarOnly = { ...defaultSettings(), enabled: false, menubarEnabled: true };
  const html = renderDeveloper(baseState({ settings: menubarOnly, menubar: { supported: true, enabled: true, active: true, unreadCount: 0 } }));
  assert.ok(html.includes('data-dsh-notify-test-menubar-only=""'), 'the menu-bar-only hint is shown');
  assert.ok(html.includes('桌面通知已关闭，测试结果只写入菜单栏未读。'));
  assert.equal(html.includes('data-dsh-notify-test-channels-off=""'), false);
  for (const kind of ['approval', 'completed', 'failed']) {
    const disabled = new RegExp(`<button[^>]*data-dsh-notify-test="${kind}"[^>]*disabled=""`).test(html) || new RegExp(`<button[^>]*disabled=""[^>]*data-dsh-notify-test="${kind}"`).test(html);
    assert.equal(disabled, false, `the ${kind} test button stays enabled`);
  }
});

test('ssr: rules card shows a light all-channels-off note while keeping its controls editable', () => {
  const offBoth = { ...defaultSettings(), enabled: false, menubarEnabled: false };
  const html = renderToStaticMarkup(createElement(SettingsSection, {
    runtime: makeRuntime(baseState({ settings: offBoth, menubar: { supported: true, enabled: false, active: false, unreadCount: 0 } })),
  }));
  assert.ok(html.includes('data-dsh-notify-channels-off=""'), 'the rules card carries the all-channels-off note');
  assert.ok(html.includes('当前所有提醒通道已关闭，以下规则将在重新开启后生效。'));
  // The event switches stay editable.
  for (const view of ['approval', 'question', 'completed', 'failed']) {
    assert.ok(html.includes(`data-dsh-notify-row="event-${view}"`));
  }
  // With one channel on the note is absent.
  const on = renderToStaticMarkup(createElement(SettingsSection, {
    runtime: makeRuntime(baseState({ menubar: { supported: true, enabled: true, active: true, unreadCount: 0 } })),
  }));
  assert.equal(on.includes('data-dsh-notify-channels-off=""'), false);
});

test('pure: defaultsPatch preserves mutedSessionIds; restoring defaults never clears them', () => {
  const pure = mods.pure;
  const settings = { ...defaultSettings(), enabled: false, menubarShowCount: false, mutedSessionIds: ['sess-a', 'sess-b'] };
  const patch = pure.defaultsPatch(settings);
  assert.deepEqual(patch, { enabled: true, menubarShowCount: true });
  assert.equal('mutedSessionIds' in patch, false, 'muted sessions are user data, not a preference');
});
