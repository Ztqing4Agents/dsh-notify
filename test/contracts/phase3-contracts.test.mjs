/**
 * Phase 3 client contracts: the static guarantees behind the bundle, the token sheet,
 * the CSS contract, the primitives whitelist, the locale files and the red lines.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildClientWithMeta, EXTERNAL, OUTPUT } from '../../scripts/build-client.mjs';
import { renderTokens, OUTPUT_PATH as TOKENS_PATH } from '../../scripts/sync-host-tokens.mjs';

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const toPosix = (p) => p.split(sep).join('/');

const bundle = readFileSync(OUTPUT, 'utf8');
const baseline = JSON.parse(readFileSync(join(ROOT, 'docs', 'reference', 'host-baseline.json'), 'utf8'));
const zh = JSON.parse(readFileSync(join(ROOT, 'locale', 'zh.json'), 'utf8'));
const en = JSON.parse(readFileSync(join(ROOT, 'locale', 'en.json'), 'utf8'));

function list(dir, pattern) {
  const out = [];
  const walk = (d) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const full = join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (pattern.test(entry.name)) out.push(full);
    }
  };
  walk(join(ROOT, dir));
  return out.map((f) => toPosix(relative(ROOT, f))).sort();
}

test('bundle contract: runtime externals are exactly react, react/jsx-runtime and the host primitives', () => {
  const required = [...new Set([...bundle.matchAll(/\brequire\s*\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1]))].sort();
  assert.deepEqual(required, [...EXTERNAL].sort());
  assert.deepEqual(required, ['@deepseek-ai/dsh-client-ui-primitives/client', 'react', 'react/jsx-runtime']);
  const allRequire = [...bundle.matchAll(/\brequire\s*\(/g)].length;
  assert.equal(allRequire, [...bundle.matchAll(/\brequire\s*\(\s*["']([^"']+)["']\s*\)/g)].length, 'no non-literal require');
  // Wrapper shape.
  assert.ok(bundle.startsWith('window.__ModuleLoader__.load({'));
  assert.ok(bundle.includes('\tfactory: (require) => {'));
  assert.ok(bundle.trimEnd().endsWith('});'));
});

test('bundle contract: no React implementation is inlined (metafile inputs + text markers)', async () => {
  const built = await buildClientWithMeta();
  assert.equal(built.text, bundle, 'committed client.js matches the builder output');
  for (const input of built.inputs) {
    assert.ok(!input.includes('node_modules'), `no node_modules input: ${input}`);
    assert.ok(input.startsWith('src/client/') || input.startsWith('locale/'), `only own sources + locale: ${input}`);
  }
  for (const marker of ['__SECRET_INTERNALS', 'ReactSharedInternals', 'react.transitional.element', 'react.element', 'function createElement(', 'createElement = function', 'scheduler.unstable_', 'react-dom']) {
    assert.ok(!bundle.includes(marker), `React implementation marker absent: ${marker}`);
  }
  assert.ok(bundle.includes('require("react/jsx-runtime")'));
  assert.ok(bundle.includes('require("@deepseek-ai/dsh-client-ui-primitives/client")'));
  // React and the host primitives are never declared as runtime dependencies.
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies, undefined);
});

test('bundle contract: no direct new Notification, no icon key, no DOM mutation APIs', () => {
  assert.ok(!/\bnew Notification\b/.test(bundle));
  assert.ok(!/(^|[^A-Za-z0-9_$-])icon\s*:/.test(bundle), 'no `icon:` key in the bundle');
  assert.ok(!/"icon"\s*:/.test(bundle));
  // User-facing copy legitimately says "icon" (the English menu-bar labels); string
  // literals are stripped first so the scan only sees code identifiers — no `icon`
  // identifier may remain there (the Notification options object never carries one).
  const codeOnly = bundle.replace(/"(?:[^"\\]|\\.)*"/g, '""');
  for (const m of codeOnly.matchAll(/\bicon\b/g)) {
    const around = codeOnly.slice(Math.max(0, m.index - 40), m.index + 40);
    assert.ok(/settings\.section\.icon|data-dsh-notify-icon/.test(around), `unexpected icon identifier: ${around}`);
  }
  for (const api of ['MutationObserver', 'querySelector', 'getElementById', 'innerHTML', 'dangerouslySetInnerHTML', 'setInterval', 'eval(']) {
    assert.ok(!bundle.includes(api), `bundle free of ${api}`);
  }
  // Notification options object carries exactly the four keys.
  assert.ok(bundle.includes('{body:formatted.body,tag:formatted.tag,renotify:!0,silent:formatted.silent}'));
});

test('tokens contract: tokens.css equals the deterministic render and is scoped under .ntf_tokens', () => {
  const generated = renderTokens(baseline);
  const current = readFileSync(TOKENS_PATH, 'utf8');
  assert.equal(current, generated);
  assert.equal(renderTokens(baseline), generated, 'render is deterministic');
  assert.equal(generated, generated.replace(/\r/g, ''), 'LF only');
  assert.ok(generated.endsWith('\n'));
  // Header records the host dark selector.
  assert.ok(generated.includes('/* Host dark selector: body[data-ds-dark-theme] (the host removes it for light). */'));
  // Every rule is scoped: no bare `body {` / `:root {` that could shadow host tokens.
  const selectors = [...generated.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{/g)].map((m) => m[1].trim());
  assert.ok(selectors.length >= 2);
  for (const selector of selectors) {
    assert.ok(selector.includes('.ntf_tokens'), `scoped selector: ${selector}`);
  }
  assert.ok(!/^\s*:root\s*\{/m.test(generated));
  // Counts match the host baseline (light 240 / dark 238).
  const lightBlock = generated.slice(generated.indexOf('.ntf_tokens {'), generated.indexOf('body[data-ds-dark-theme] .ntf_tokens'));
  const darkBlock = generated.slice(generated.indexOf('body[data-ds-dark-theme] .ntf_tokens'));
  const countVars = (text) => [...text.matchAll(/^\s+(--dsw-[a-z0-9-]+):/gm)].length;
  assert.equal(countVars(lightBlock), 240);
  assert.equal(countVars(darkBlock), 238);
  // The sheet is NOT imported into the runtime stylesheet (it is static reference only).
  const styles = readFileSync(join(ROOT, 'src', 'client', 'host-shell', 'styles.ts'), 'utf8');
  assert.ok(!styles.includes('tokens.css'));
  assert.ok(!bundle.includes('--dsw-alias-bg-base:'), 'runtime bundle does not redeclare host --dsw-* variables');
});

test('css contract: every class is ntf_*, no colour literal, no !important, every var is a known host token', () => {
  const cssFiles = list('src/client', /\.css$/).filter((f) => !f.endsWith('tokens.css'));
  assert.ok(cssFiles.includes('src/client/domains/settings/settings.css'));
  const known = new Set([...Object.keys(baseline.tokens.light), ...Object.keys(baseline.tokens.dark)]);
  const base = new Set(['--dsw-radius-xs', '--dsw-radius-sm', '--dsw-radius-md', '--dsw-radius-lg', '--dsw-radius-xl', '--dsw-radius-panel', '--dsw-font-family']);
  let rules = 0;
  for (const file of cssFiles) {
    const text = readFileSync(join(ROOT, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    assert.ok(!/(?:#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\s*\()/.test(text), `${file}: no colour literal`);
    assert.ok(!/!important/.test(text), `${file}: no !important`);
    for (const m of text.matchAll(/var\(\s*(--[a-z0-9-]+)/g)) {
      assert.ok(known.has(m[1]) || base.has(m[1]), `${file}: ${m[1]} is a host token`);
    }
    for (const m of text.matchAll(/([^{}]+)\{/g)) {
      const prelude = m[1].trim();
      if (prelude.startsWith('@')) continue;
      rules += 1;
      for (const cls of prelude.matchAll(/\.([A-Za-z0-9_-]+)/g)) assert.ok(cls[1].startsWith('ntf_'), `${file}: .${cls[1]} uses the ntf_ prefix`);
    }
  }
  assert.ok(rules > 20);
  // The dark-mode-critical surfaces use host tokens (resolved values differ light vs dark).
  const settingsCss = readFileSync(join(ROOT, 'src/client/domains/settings/settings.css'), 'utf8');
  assert.ok(settingsCss.includes('background: var(--dsw-alias-bg-base)'));
  assert.ok(settingsCss.includes('color: var(--dsw-alias-label-primary)'));
  // Cards follow the host "included components" surface contract.
  assert.ok(/\.ntf_card\s*\{[^}]*border: 1px solid var\(--dsw-alias-border-l2\)/.test(settingsCss), 'card border uses the host border token');
  assert.ok(/\.ntf_card\s*\{[^}]*border-radius: 10px/.test(settingsCss), 'card radius is 10px');
  assert.ok(/\.ntf_card\s*\{[^}]*padding: 4px 16px/.test(settingsCss), 'card padding is 4px 16px');
  assert.ok(/\.ntf_dot\s*\{[^}]*width: 6px/.test(settingsCss), 'status dots are 6px');
  // The panel is never transparent and never a white literal.
  const active = /\.ntf_active\s*\{([^}]*)\}/.exec(settingsCss);
  assert.ok(active !== null);
  assert.ok(/color:\s*var\(--dsw-alias-label-primary\)/.test(active[1]));
  assert.ok(/background:\s*var\(--dsw-alias-bg-base\)/.test(active[1]));
  assert.ok(!/\.ntf_title\b/.test(settingsCss), 'no heavyweight top heading in the inline layout');
  assert.ok(/\.ntf_cardTitle\s*\{[^}]*font-weight: 600/.test(settingsCss), 'card titles are 14px / 600');
  // Typographic hierarchy: card title and card-level primary label share the 14px / 600
  // tier, sub-option labels sit at 13px / 400, and primary rows get the roomier padding.
  const cssRule = (selector) => {
    const match = new RegExp(`${selector.replace(/\./g, '\\.')}\\s*\\{([^}]*)\\}`).exec(settingsCss);
    assert.ok(match !== null, `settings.css declares ${selector}`);
    return match[1];
  };
  for (const selector of ['.ntf_cardTitle', '.ntf_labelPrimary']) {
    const body = cssRule(selector);
    assert.ok(/font-size:\s*14px/.test(body), `${selector} is 14px`);
    assert.ok(/line-height:\s*22px/.test(body), `${selector} line height is 22px`);
    assert.ok(/font-weight:\s*600/.test(body), `${selector} is 600`);
  }
  const labelBody = cssRule('.ntf_label');
  assert.ok(/font-size:\s*13px/.test(labelBody), '.ntf_label is 13px');
  assert.ok(/line-height:\s*20px/.test(labelBody), '.ntf_label line height is 20px');
  assert.ok(/font-weight:\s*400/.test(labelBody), '.ntf_label is 400');
  assert.ok(/padding:\s*10px 0/.test(cssRule('.ntf_rowPrimary')), '.ntf_rowPrimary pads 10px 0');
  // The dead label-button rule is gone; the event-grid copy button keeps its own class.
  assert.equal(settingsCss.includes('.ntf_labelButton'), false, '.ntf_labelButton is removed from settings.css');
  assert.ok(/\.ntf_eventLabelButton\s*\{/.test(settingsCss), '.ntf_eventLabelButton remains in settings.css');
  for (const rel of list('src/client', /\.(ts|tsx|css)$/)) {
    assert.equal(readFileSync(join(ROOT, rel), 'utf8').includes('ntf_labelButton'), false, `${rel} does not reference the removed label button`);
  }
  // The CSS block is inlined into the bundle as text.
  assert.ok(bundle.includes('.ntf_active'));
  assert.ok(bundle.includes('data-dsh-notify-settings'));
});

test('primitives contract: the whitelist is the only exit and matches PRIMITIVE_NAMES', () => {
  const file = readFileSync(join(ROOT, 'src/client/host-shell/primitives.ts'), 'utf8');
  const reexport = /export\s*\{([^}]*)\}\s*from\s*['"]@deepseek-ai\/dsh-client-ui-primitives\/client['"]/.exec(file);
  assert.ok(reexport !== null);
  const names = reexport[1].split(',').map((s) => s.trim()).filter(Boolean).sort();
  assert.deepEqual(names, ['Button', 'SegmentedControl', 'Switch']);
  const frozen = /PRIMITIVE_NAMES[^=]*=\s*Object\.freeze\(\[([^\]]*)\]\)/.exec(file);
  assert.ok(frozen !== null);
  const declared = [...frozen[1].matchAll(/['"]([A-Za-z0-9_]+)['"]/g)].map((m) => m[1]).sort();
  assert.deepEqual(declared, names);
  // Only primitives.ts (runtime) and its ambient d.ts name the host package in source.
  for (const rel of list('src/client', /\.(ts|tsx|d\.ts)$/)) {
    if (rel === 'src/client/host-shell/primitives.ts' || rel === 'src/client/host-shell/dsh-primitives.d.ts') continue;
    assert.ok(!readFileSync(join(ROOT, rel), 'utf8').includes('@deepseek-ai/dsh-client-ui-primitives'), `${rel} does not name the host primitives package`);
  }
  // Every primitive the bundle pulls off the host module is whitelisted.
  const used = [...bundle.matchAll(/import_client\.([A-Za-z0-9_]+)/g)].map((m) => m[1]).sort();
  for (const name of used) assert.ok(names.includes(name), `bundle uses whitelisted primitive ${name}`);
  assert.ok(used.length > 0);
});

test('locale contract: zh and en carry identical keys, no empty values, aligned placeholders', () => {
  // The plugin `meta` block is a nested object: flatten it to dotted keys (`meta.title`)
  // so the key-set, non-empty and placeholder checks cover it like every flat key.
  const flatten = (raw, prefix = '') => {
    const out = {};
    for (const [key, value] of Object.entries(raw)) {
      const full = prefix === '' ? key : `${prefix}.${key}`;
      if (typeof value === 'string') out[full] = value;
      else if (value !== null && typeof value === 'object' && !Array.isArray(value)) Object.assign(out, flatten(value, full));
    }
    return out;
  };
  const zhFlat = flatten(zh);
  const enFlat = flatten(en);
  const zhKeys = Object.keys(zhFlat).sort();
  const enKeys = Object.keys(enFlat).sort();
  assert.deepEqual(zhKeys, enKeys);
  assert.ok(zhKeys.length >= 80, `settings copy is present (${zhKeys.length} keys)`);
  for (const key of zhKeys) {
    assert.equal(typeof zhFlat[key], 'string');
    assert.ok(zhFlat[key].trim().length > 0);
    assert.ok(enFlat[key].trim().length > 0);
    const ph = (s) => [...s.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]).sort().join(',');
    assert.equal(ph(zhFlat[key]), ph(enFlat[key]), `placeholders of ${key}`);
  }
  for (const key of ['settings.card.rules', 'settings.summary.desktopOn', 'settings.enabled.label', 'settings.menubar.label', 'settings.events.approval', 'settings.muted.empty', 'settings.toolbar.developer', 'settings.toolbar.reset', 'settings.toolbar.reset.confirm', 'settings.menu.mute', 'settings.menu.unmute', 'settings.diag.permission', 'settings.diag.connection', 'settings.diag.role', 'settings.diag.last']) {
    assert.ok(key in zhFlat && key in enFlat, `required key ${key}`);
  }
  assert.equal(zh['settings.enabled.label'], '桌面通知');
  assert.equal(en['settings.enabled.label'], 'Desktop notifications');
  assert.equal(zh['settings.menubar.label'], '菜单栏');
  assert.equal(en['settings.menubar.label'], 'Menu bar');
  assert.equal(zh['settings.menu.mute'], '静音此会话');
  assert.equal(en['settings.menu.unmute'], 'Unmute this session');
  // Final v0.2.2 copy: the short card/row names and the platform-specific subtitles.
  assert.equal(zhFlat['settings.menubar.hint'], '常驻图标，可查看未读会话并唤起应用。');
  assert.equal(enFlat['settings.menubar.hint'], 'Show an icon in the menu bar to view unread sessions and open the app.');
  assert.equal(zhFlat['settings.summary.menubarOn'], '菜单栏已开启');
  assert.equal(enFlat['settings.summary.menubarOn'], 'Menu bar on');
  assert.equal(zhFlat['settings.summary.menubarOff'], '菜单栏已关闭');
  assert.equal(enFlat['settings.summary.menubarOff'], 'Menu bar off');
  assert.equal(zhFlat['settings.diag.menubar'], '菜单栏');
  assert.equal(enFlat['settings.diag.menubar'], 'Menu bar');
  assert.equal(zhFlat['settings.events.completed'], '回复完成');
  assert.equal(enFlat['settings.events.completed'], 'Reply ready');
  assert.equal(zhFlat['settings.events.failed'], '任务中断');
  assert.equal(enFlat['settings.events.failed'], 'Task interrupted');
  assert.equal(zhFlat['settings.test.hint'], '发送一条测试通知，验证当前提醒规则与通道效果。');
  assert.equal(enFlat['settings.test.hint'], 'Send a test notification using your current rules and channels.');
  assert.equal(zhFlat['settings.test.channelsOff'], '提醒通道均已关闭，请先开启桌面通知或菜单栏。');
  assert.equal(enFlat['settings.test.channelsOff'], 'All alert channels are off. Turn on desktop notifications or the menu bar first.');
  // Both subagent subtitles exist; the non-macOS one never mentions unread entries.
  assert.equal(zhFlat['settings.rules.subagent.hint'], '子代理事件不弹窗、不计未读。');
  assert.equal(enFlat['settings.rules.subagent.hint'], 'Subagent events trigger no popup and no unread entry.');
  assert.equal(zhFlat['settings.rules.subagent.hintNoMenubar'], '子代理事件不发送通知。');
  assert.equal(enFlat['settings.rules.subagent.hintNoMenubar'], 'Subagent events trigger no notification.');
  assert.equal(zhFlat['settings.rules.subagent.hintNoMenubar'].includes('未读'), false, 'zh non-macOS subagent hint has no unread wording');
  assert.equal(/unread/i.test(enFlat['settings.rules.subagent.hintNoMenubar']), false, 'en non-macOS subagent hint has no unread wording');
});

test('locale contract: the duplicate card-title keys are gone and no flat key is left unused', () => {
  const flatten = (raw, prefix = '') => {
    const out = {};
    for (const [key, value] of Object.entries(raw)) {
      const full = prefix === '' ? key : `${prefix}.${key}`;
      if (typeof value === 'string') out[full] = value;
      else if (value !== null && typeof value === 'object' && !Array.isArray(value)) Object.assign(out, flatten(value, full));
    }
    return out;
  };
  const zhFlat = flatten(zh);
  const enFlat = flatten(en);
  // The desktop and menu-bar cards are headed by their first-row switch labels now, so the
  // two card-title keys that duplicated those labels are gone from both locales.
  for (const key of ['settings.card.desktop', 'settings.card.menubar']) {
    assert.equal(key in zhFlat, false, `${key} is removed from locale/zh.json`);
    assert.equal(key in enFlat, false, `${key} is removed from locale/en.json`);
  }
  // The platform-specific subtitles exist in both locales.
  for (const key of ['settings.enabled.hint', 'settings.enabled.hintNoMenubar', 'settings.rules.privacy.hint', 'settings.rules.privacy.hintNoMenubar']) {
    assert.equal(typeof zhFlat[key], 'string', `${key} in zh`);
    assert.equal(typeof enFlat[key], 'string', `${key} in en`);
  }
  assert.equal(zhFlat['settings.enabled.hintNoMenubar'], '关闭后不弹系统通知。');
  assert.equal(enFlat['settings.enabled.hintNoMenubar'], 'When off, no system popup appears.');
  assert.equal(zhFlat['settings.rules.privacy.hintNoMenubar'], '隐藏通知正文与会话标题。');
  assert.equal(enFlat['settings.rules.privacy.hintNoMenubar'], 'Hide notification bodies and session titles.');
  // No dead key: every flat key is referenced by a literal in the shipped code (the
  // client, the Host half or the JXA helper), covered by one of the dynamic key prefixes
  // that build their key with a template literal, or is part of the manifest `meta` block.
  // The scan over-approximates (a key whose literal appears anywhere counts as used), so it
  // can only miss a dead key — it never fails on a live one.
  const sources = [
    ...list('src/client', /\.(ts|tsx|css)$/),
    ...list('lib', /\.js$/),
    ...list('assets', /\.js$/),
    'index.js',
  ];
  const text = sources.map((rel) => readFileSync(join(ROOT, rel), 'utf8')).join('\n');
  const DYNAMIC_PREFIXES = [
    'settings.diag.permission.',
    'settings.diag.phase.',
    'settings.diag.role.',
    'settings.kind.',
    'settings.reason.',
    'settings.events.',
    'menubar.kind.',
  ];
  const unused = Object.keys(zhFlat).filter((key) => {
    if (key.startsWith('meta.')) return false;
    if (DYNAMIC_PREFIXES.some((prefix) => key.startsWith(prefix))) return false;
    return text.includes(key) === false;
  });
  assert.deepEqual(unused, [], 'every locale key is referenced by the shipped code');
});

test('red-line contract: client sources carry no CJK, no any, no eval, no DOM patching', () => {
  const files = list('src/client', /\.(ts|tsx|css)$/);
  assert.ok(files.length >= 25);
  const cjk = /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/;
  for (const rel of files) {
    const text = readFileSync(join(ROOT, rel), 'utf8');
    if (rel === 'src/client/host-shell/tokens.css') continue;
    assert.ok(!cjk.test(text), `${rel}: zero CJK`);
    assert.ok(!/\bany\b\s*[;,)\]>|&]/.test(text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')), `${rel}: no any type`);
  }
  // Only host-shell/styles.ts may create DOM nodes, and only its own style element.
  const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/\/[^\n]*/g, '');
  for (const rel of files) {
    if (rel === 'src/client/host-shell/styles.ts') continue;
    const text = stripComments(readFileSync(join(ROOT, rel), 'utf8'));
    assert.ok(!/document\.(?:createElement|querySelector|getElementById|body|head|documentElement)/.test(text), `${rel}: no document access`);
    assert.ok(!/MutationObserver|innerHTML|dangerouslySetInnerHTML/.test(text), `${rel}: no DOM patching`);
  }
  const styles = stripComments(readFileSync(join(ROOT, 'src/client/host-shell/styles.ts'), 'utf8'));
  assert.ok(styles.includes("document.createElement('style')"));
  assert.ok(styles.includes('head.appendChild(tag)'));
  assert.ok(!/querySelector|MutationObserver|innerHTML/.test(styles));
  assert.ok(!/\.removeChild\(|\.appendChild\((?!tag\))/.test(styles));
  // The stylesheet identity is the plugin's own.
  assert.ok(styles.includes("STYLE_ID = 'dsh-notify/client.css'"));
});

test('cleanup contract: retired client helpers are gone, the platform hints stay statically referenced and the verification scripts match the final copy', () => {
  // Dead code: the removed runtime helper names appear nowhere in the shipped tree, tests,
  // scripts or docs. The needles are built at runtime so this test does not match itself.
  const retired = ['active' + 'Runtime', 'create' + 'Runtime'];
  const files = list('.', /\.(?:js|mjs|cjs|ts|tsx|json|md|yml|yaml)$/);
  assert.ok(files.length > 100, `the repository scan sees the source tree (${files.length} files)`);
  for (const name of retired) {
    const hits = files.filter((rel) => readFileSync(join(ROOT, rel), 'utf8').includes(name));
    assert.deepEqual(hits, [], `${name} has no remaining reference`);
  }
  // validate.ts keeps the two helpers internal; isVersionAboveSupported stays exported.
  const validateSource = readFileSync(join(ROOT, 'src/client/shared/validate.ts'), 'utf8');
  for (const fn of ['isNoticeKind', 'compareVersions']) {
    assert.equal(validateSource.includes(`export function ${fn}`), false, `${fn} is no longer exported`);
    assert.ok(validateSource.includes(`function ${fn}(`), `${fn} is still defined for internal callers`);
  }
  assert.ok(validateSource.includes('export function isVersionAboveSupported'), 'isVersionAboveSupported stays exported');
  // The three platform subtitles pick their key with two literal t() calls each, so the
  // check:i18n static scan sees all six keys again.
  const hintKeys = [
    'settings.enabled.hint',
    'settings.enabled.hintNoMenubar',
    'settings.rules.privacy.hint',
    'settings.rules.privacy.hintNoMenubar',
    'settings.rules.subagent.hint',
    'settings.rules.subagent.hintNoMenubar',
  ];
  const referenced = new Set();
  for (const rel of list('src/client', /\.(?:ts|tsx)$/)) {
    const code = readFileSync(join(ROOT, rel), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:'"`])\/\/[^\n]*/g, '$1');
    assert.equal(code.includes('t(menubarVisible ?'), false, `${rel} selects the hint with literal t() calls`);
    for (const match of code.matchAll(/\bt\(\s*['"]([^'"]+)['"]/g)) referenced.add(match[1]);
  }
  for (const key of hintKeys) assert.ok(referenced.has(key), `${key} is statically referenced through a t('...') literal`);
  // The verification scripts follow the final v0.2.2 copy and card structure.
  const compat = readFileSync(join(ROOT, 'scripts', 'test-compat.mjs'), 'utf8');
  const retiredCopy = [
    '启用桌面通知', '启用菜单栏未读角标', '任务完成', '执行失败', '忽略子代理消息', '开发者与诊断', '.ntf_toolbar', 'macOS 菜单栏',
    'Enable desktop notifications', 'Enable menu-bar unread badge', 'Task completed', 'Task failed', 'Ignore subagent messages', 'Developer and diagnostics', 'macOS menu bar',
  ];
  for (const phrase of retiredCopy) assert.equal(compat.includes(phrase), false, `test-compat no longer says ${phrase}`);
  for (const phrase of ['桌面通知', '菜单栏', '回复完成', '任务中断', '忽略子代理提醒', '开发者模式', '.ntf_footer']) {
    assert.ok(compat.includes(phrase), `test-compat uses ${phrase}`);
  }
  const phase4 = readFileSync(join(ROOT, 'scripts', 'verify-phase4.mjs'), 'utf8');
  assert.ok(phase4.includes('/开发者模式|Developer mode/'), 'verify-phase4 finds the developer switch by its final label');
  assert.equal(phase4.includes('开发者与诊断'), false, 'verify-phase4 no longer says 开发者与诊断');
  // B3 probes the UI language through the only card heading left on the page (alert rules).
  assert.ok(phase4.includes("cardTitles ?? []).includes('提醒规则')"), 'verify-phase4 B3 probes the language through the rules card heading');
});

test('compat projections exist: settings page hooks for H9–H12', () => {
  // The stable attributes the real-host compat suite asserts against.
  for (const attr of ['data-dsh-notify-settings', 'data-dsh-notify-card', 'data-dsh-notify-row', 'data-dsh-notify-banner', 'data-dsh-notify-toolbar', 'data-dsh-notify-developer', 'data-dsh-notify-test', 'data-dsh-notify-diag', 'data-dsh-notify-diag-field', 'data-dsh-notify-muted-list', 'data-dsh-notify-muted-item', 'data-dsh-notify-muted-clear', 'data-dsh-notify-reset']) {
    assert.ok(bundle.includes(attr), `bundle carries ${attr}`);
  }
  assert.ok(bundle.includes('data-dsh-notify-mute-item'));
  assert.ok(bundle.includes('plugins.bundle.config'));
  assert.ok(!bundle.includes('settings.section.icon'));
  assert.ok(!bundle.includes('settings.section'));
  assert.ok(existsSync(join(ROOT, 'scripts', 'test-compat.mjs')));
});
