#!/usr/bin/env node
/**
 * Read the host `app.asar` and emit `docs/reference/host-baseline.json`.
 *
 * The baseline records, for the installed DSH Desktop host:
 *   - the host package version;
 *   - the plugin slots this project will mount (`plugins.bundle.config`,
 *     `sidebar.workspaces.session.menu.item`), plus the retired
 *     `settings.section` / `settings.section.icon` contracts recorded as non-required
 *     baseline context;
 *   - the host event bus (`agent/status`, `agent/disposed`, `session/event`,
 *     `user-questions/request`) and the `sessionQuery` service;
 *   - the client context (`uiWorkspace.openSession`, and whether a symbol
 *     named `activeSessionId` exists);
 *   - the native light/dark CSS token maps parsed from the host theme CSS.
 *
 * Everything is extracted from the asar on every run; nothing is hand-copied.
 * Missing items are recorded as `null` plus a `note`, never invented.
 *
 * asar layout (same reading as `@electron/asar`):
 *   0–7   pickle header; u32 at offset 4 is `headerSize` (the directory-table block);
 *   8–15  directory-table pickle header; u32 at offset 12 is the JSON byte length;
 *   16…   the JSON directory table;
 *   data area starts at `8 + headerSize` (= align4(16 + jsonLength));
 *   a regular file's `offset` is relative to that data start. Unpacked files are skipped.
 *
 * Usage:
 *   node scripts/asar-read.mjs            write docs/reference/host-baseline.json and print a summary
 *   node scripts/asar-read.mjs --stdout   print the baseline JSON instead of writing the file
 *   node scripts/asar-read.mjs --check    exit 1 when the checked-in baseline is missing or stale
 *   node scripts/asar-read.mjs --help
 *
 * Env: DSH_APP_ASAR overrides the default macOS asar path.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Default host asar location; override with `DSH_APP_ASAR`. */
export const HOST_ASAR = process.env.DSH_APP_ASAR ?? '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar';

/** Host version this project currently targets (the version installed on the dev machine). */
export const EXPECTED_HOST_VERSION = '0.4.1-alpha.2';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const OUTPUT_PATH = join(ROOT, 'docs', 'reference', 'host-baseline.json');
const OUTPUT_REL = 'docs/reference/host-baseline.json';
const DSH = 'dsh/node_modules/@deepseek-ai/';

/** Every asar file this script reads (paths relative to the asar root). */
const SOURCES = Object.freeze({
  hostPackage: `${DSH}dsh/package.json`,
  slotCatalog: `${DSH}dsh-cordis-client-runner/src/client/slot-catalog.ts`,
  apiCatalog: `${DSH}dsh-cordis-client-runner/src/client/api-catalog.ts`,
  clientModulesNotify: `${DSH}dsh-client-modules/src/client/notify.ts`,
  settingsSlots: `${DSH}dsh-client-ui-settings/src/client/contract/slots.ts`,
  pluginManagerSlots: `${DSH}dsh-client-ui-plugin-manager/src/client/slot-contract.ts`,
  workspaceSlots: `${DSH}dsh-client-ui-workspace/src/client/contract/slots.ts`,
  workspaceNavigation: `${DSH}dsh-client-ui-workspace/src/client/navigation.ts`,
  workspaceIndex: `${DSH}dsh-client-ui-workspace/src/client/index.ts`,
  settingsAccountIndex: `${DSH}dsh-client-ui-settings-account/src/client/index.ts`,
  sessionClient: `${DSH}dsh-client-ui-session/src/client/index.ts`,
  slotsRenderer: `${DSH}dsh-client-ui-slots/src/client/renderer.ts`,
  agentRuntimeTypes: `${DSH}dsh-agent/src/runtime-types.ts`,
  sessionIndex: `${DSH}dsh-session/src/index.ts`,
  userQuestionsTypes: `${DSH}dsh-user-questions/src/types.ts`,
  userQuestionsIndex: `${DSH}dsh-user-questions/src/index.ts`,
  sessionQueryIndex: `${DSH}dsh-session-query/src/index.ts`,
  sessionQueryPackage: `${DSH}dsh-session-query/package.json`,
  cordisEvents: `${DSH}cordis/src/events.ts`,
  themeCss: `${DSH}dsh-client-ui-theme/src/styles/design-platform.css`,
});

/* ------------------------------------------------------------------ asar reader */

/** Directory tables parsed once per asar path (the host asar is ~250 MB). */
const opened = new Map();

/**
 * Parse and cache one asar directory table.
 * @param {string} asarPath - absolute asar path.
 * @returns {{buffer: Buffer, dataStart: number, index: Map<string, {offset: number, size: number}>}|null}
 */
function openAsar(asarPath) {
  if (opened.has(asarPath)) return opened.get(asarPath);
  if (!existsSync(asarPath)) {
    opened.set(asarPath, null);
    return null;
  }
  const buffer = readFileSync(asarPath);
  const headerSize = buffer.readUInt32LE(4);
  const jsonLength = buffer.readUInt32LE(12);
  const header = JSON.parse(buffer.subarray(16, 16 + jsonLength).toString('utf8'));
  const index = new Map();
  const walk = (node, prefix) => {
    for (const [name, entry] of Object.entries(node.files ?? {})) {
      const path = prefix === '' ? name : `${prefix}/${name}`;
      if (entry.files !== undefined) walk(entry, path);
      else if (entry.unpacked !== true) index.set(path, { offset: Number(entry.offset), size: Number(entry.size) });
    }
  };
  walk(header, '');
  const archive = { buffer, dataStart: 8 + headerSize, index };
  opened.set(asarPath, archive);
  return archive;
}

/**
 * List every regular (non-unpacked) file path in the asar.
 * @param {string} asarPath - absolute asar path.
 * @returns {string[]} paths with `/` separators, no leading slash.
 */
export function listAsarEntries(asarPath = HOST_ASAR) {
  const archive = openAsar(asarPath);
  return archive === null ? [] : [...archive.index.keys()];
}

/**
 * Read one file from the asar.
 * @param {string} asarPath - absolute asar path.
 * @param {string} innerPath - asar-internal path, leading `/` allowed.
 * @returns {Buffer|null} file bytes, or `null` when the asar or file is absent.
 */
export function readAsarFile(asarPath, innerPath) {
  const archive = openAsar(asarPath);
  if (archive === null) return null;
  const key = innerPath.replace(/^\/+|\/+$/g, '');
  const entry = archive.index.get(key);
  if (entry === undefined) return null;
  const start = archive.dataStart + entry.offset;
  return archive.buffer.subarray(start, start + entry.size);
}

/**
 * Read and parse a JSON file from the asar.
 * @param {string} asarPath - absolute asar path.
 * @param {string} innerPath - asar-internal path.
 * @returns {unknown|null} parsed JSON, or `null` when absent/invalid.
 */
export function readAsarJson(asarPath, innerPath) {
  const buffer = readAsarFile(asarPath, innerPath);
  if (buffer === null) return null;
  try {
    return JSON.parse(buffer.toString('utf8'));
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ tiny JS literal parser */

/**
 * Parse a JavaScript literal (object/array/string/number/boolean/null) starting at `start`.
 * Used for the generated slot catalog, whose entries are plain object literals.
 * @param {string} text - source text.
 * @param {number} start - index of the opening `{` or `[`.
 * @returns {unknown} parsed value.
 */
function parseJsLiteral(text, start) {
  let i = start;
  const skip = () => {
    for (;;) {
      while (i < text.length && /\s/.test(text[i])) i += 1;
      if (text.startsWith('//', i)) {
        const nl = text.indexOf('\n', i);
        i = nl < 0 ? text.length : nl + 1;
        continue;
      }
      if (text.startsWith('/*', i)) {
        const end = text.indexOf('*/', i + 2);
        i = end < 0 ? text.length : end + 2;
        continue;
      }
      return;
    }
  };
  const readString = (quote) => {
    let out = '';
    i += 1;
    while (i < text.length) {
      const ch = text[i];
      if (ch === '\\') {
        const next = text[i + 1];
        if (next === 'n') out += '\n';
        else if (next === 't') out += '\t';
        else if (next === 'r') out += '\r';
        else if (next === 'u') {
          out += String.fromCharCode(Number.parseInt(text.slice(i + 2, i + 6), 16));
          i += 4;
        } else out += next;
        i += 2;
        continue;
      }
      if (ch === quote) {
        i += 1;
        break;
      }
      out += ch;
      i += 1;
    }
    return out;
  };
  const readValue = () => {
    skip();
    const ch = text[i];
    if (ch === '{') {
      i += 1;
      const object = {};
      skip();
      while (i < text.length && text[i] !== '}') {
        let key;
        if (text[i] === '\'' || text[i] === '"') key = readString(text[i]);
        else {
          const word = /^[A-Za-z_$][\w$]*/.exec(text.slice(i));
          if (word === null) throw new Error(`expected key at ${i}`);
          key = word[0];
          i += key.length;
        }
        skip();
        if (text[i] !== ':') throw new Error(`expected ':' at ${i}`);
        i += 1;
        object[key] = readValue();
        skip();
        if (text[i] === ',') i += 1;
        skip();
      }
      i += 1;
      return object;
    }
    if (ch === '[') {
      i += 1;
      const array = [];
      skip();
      while (i < text.length && text[i] !== ']') {
        array.push(readValue());
        skip();
        if (text[i] === ',') i += 1;
        skip();
      }
      i += 1;
      return array;
    }
    if (ch === '\'' || ch === '"') return readString(ch);
    if (ch === '`') {
      i += 1;
      let out = '';
      while (i < text.length && text[i] !== '`') {
        if (text[i] === '\\') {
          out += text[i + 1];
          i += 2;
        } else {
          out += text[i];
          i += 1;
        }
      }
      i += 1;
      return out;
    }
    const rest = text.slice(i);
    const number = /^-?\d+(?:\.\d+)?/.exec(rest);
    if (number !== null) {
      i += number[0].length;
      return Number(number[0]);
    }
    const word = /^[A-Za-z_$][\w$]*/.exec(rest);
    if (word !== null) {
      i += word[0].length;
      if (word[0] === 'true') return true;
      if (word[0] === 'false') return false;
      if (word[0] === 'null') return null;
      if (word[0] === 'undefined') return undefined;
      return word[0];
    }
    throw new Error(`unexpected character ${JSON.stringify(ch)} at ${i}`);
  };
  return readValue();
}

/* ------------------------------------------------------------------ extraction helpers */

/**
 * Read one asar text file, or `null`.
 * @param {string} asarPath - asar path.
 * @param {string} file - asar-internal path.
 * @returns {string|null} UTF-8 text.
 */
function readText(asarPath, file) {
  const buffer = readAsarFile(asarPath, file);
  return buffer === null ? null : buffer.toString('utf8');
}

/**
 * Collapse runs of whitespace into single spaces (keeps matched snippets stable).
 * @param {string} value - raw text.
 * @returns {string} normalized text.
 */
function squash(value) {
  return value.replace(/\s+/g, ' ').trim();
}

/**
 * Find one regex match in an asar source file.
 * @param {string} asarPath - asar path.
 * @param {string} file - asar-internal path.
 * @param {RegExp} regex - pattern to search (must not be global).
 * @returns {{found: boolean, matched: string|null, groups: string[], source: {file: string, regex: string}}}
 */
function find(asarPath, file, regex) {
  const text = readText(asarPath, file);
  const source = { file, regex: String(regex) };
  if (text === null) return { found: false, matched: null, groups: [], source };
  const match = regex.exec(text);
  if (match === null) return { found: false, matched: null, groups: [], source };
  return { found: true, matched: squash(match[0]), groups: match.slice(1).map((value) => value ?? ''), source };
}

/**
 * Extract one slot record from the generated client slot catalog.
 * @param {string} asarPath - asar path.
 * @param {string} key - slot name.
 * @returns {object} slot record with `found`, metadata and `source`.
 */
function extractSlot(asarPath, key) {
  const text = readText(asarPath, SOURCES.slotCatalog);
  const source = { file: SOURCES.slotCatalog, selector: `key: '${key}'` };
  if (text === null) return { found: false, value: null, note: `slot catalog missing: ${SOURCES.slotCatalog}`, source };
  const marker = `key: '${key}',`;
  const at = text.indexOf(marker);
  if (at < 0) return { found: false, value: null, note: `slot catalog entry not found: ${key}`, source };
  let entry;
  try {
    entry = parseJsLiteral(text, text.lastIndexOf('{', at));
  } catch (error) {
    return { found: false, value: null, note: `slot catalog entry unparsable: ${error instanceof Error ? error.message : String(error)}`, source };
  }
  return {
    found: true,
    kind: entry.kind ?? null,
    scope: entry.scope ?? null,
    summary: entry.summary ?? null,
    registerOptions: (entry.registerOptions ?? []).map((option) => ({
      name: option.name ?? null,
      requirement: option.requirement ?? null,
      type: option.type ?? null,
    })),
    ownerProps: entry.ownerProps ?? [],
    declaredBy: entry.declaredBy ?? null,
    occupants: entry.occupants ?? [],
    example: entry.example ?? null,
    catalogSource: entry.source ?? null,
    source,
  };
}

/**
 * Search every matching asar text file for a regex.
 * @param {string} asarPath - asar path.
 * @param {(path: string) => boolean} include - file filter.
 * @param {RegExp} regex - pattern to search.
 * @returns {{files: number, matches: number, hits: {file: string, matched: string}[]}} search summary.
 */
function searchFiles(asarPath, include, regex) {
  const hits = [];
  let files = 0;
  let matches = 0;
  for (const path of listAsarEntries(asarPath)) {
    if (!include(path)) continue;
    const text = readText(asarPath, path);
    if (text === null) continue;
    files += 1;
    const global = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : `${regex.flags}g`);
    let count = 0;
    let match;
    while ((match = global.exec(text)) !== null) {
      count += 1;
      if (hits.length < 10) hits.push({ file: path, matched: squash(match[0]) });
      if (match[0].length === 0) global.lastIndex += 1;
    }
    if (count > 0) matches += count;
  }
  return { files, matches, hits };
}

/**
 * Extract the light/dark CSS custom properties from the host theme CSS.
 * Rules are classified by selector: `body` (+ darwin override) is light,
 * `body[data-ds-dark-theme]` (+ darwin override) is dark.
 * @param {string} css - raw CSS text.
 * @returns {object} token record.
 */
function extractTokens(css) {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [];
  let i = 0;
  while (i < text.length) {
    const open = text.indexOf('{', i);
    if (open < 0) break;
    const selector = squash(text.slice(i, open));
    let depth = 1;
    let j = open + 1;
    for (; j < text.length && depth > 0; j += 1) {
      if (text[j] === '{') depth += 1;
      else if (text[j] === '}') depth -= 1;
    }
    const body = text.slice(open + 1, j - 1);
    const declarations = {};
    for (const match of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+)/g)) {
      declarations[match[1]] = squash(match[2]);
    }
    if (Object.keys(declarations).length > 0) rules.push({ selector, declarations });
    i = j;
  }

  const LIGHT = 'body';
  const DARK = 'body[data-ds-dark-theme]';
  const LIGHT_DARWIN = "html[data-platform='darwin'] body";
  const DARK_DARWIN = "html[data-platform='darwin'] body[data-ds-dark-theme]";
  const light = {};
  const dark = {};
  const selectors = [];
  for (const rule of rules) {
    const count = Object.keys(rule.declarations).length;
    if (rule.selector === LIGHT || rule.selector === LIGHT_DARWIN) {
      Object.assign(light, rule.declarations);
      selectors.push({ selector: rule.selector, theme: 'light', declarations: count });
    } else if (rule.selector === DARK || rule.selector === DARK_DARWIN) {
      Object.assign(dark, rule.declarations);
      selectors.push({ selector: rule.selector, theme: 'dark', declarations: count });
    } else {
      selectors.push({ selector: rule.selector, theme: 'other', declarations: count });
    }
  }
  const sorted = (object) => Object.fromEntries(Object.keys(object).sort().map((key) => [key, object[key]]));
  const lightKeys = Object.keys(light);
  const darkKeys = Object.keys(dark);
  const darkSet = new Set(darkKeys);
  const lightSet = new Set(lightKeys);
  return {
    found: lightKeys.length > 0 && darkKeys.length > 0,
    prefix: '--dsw-',
    note: 'host design tokens use the --dsw-* prefix; --dsh-* appears only for a few boot/font/scrollbar variables outside design-platform.css',
    source: {
      file: SOURCES.themeCss,
      selector: `${LIGHT}, ${LIGHT_DARWIN} (light) | ${DARK}, ${DARK_DARWIN} (dark)`,
      regex: '/(--[\\w-]+)\\s*:\\s*([^;]+)/g',
    },
    selectors,
    counts: {
      light: lightKeys.length,
      dark: darkKeys.length,
      shared: lightKeys.filter((key) => darkSet.has(key)).length,
      lightOnly: lightKeys.filter((key) => !darkSet.has(key)).length,
      darkOnly: darkKeys.filter((key) => !lightSet.has(key)).length,
    },
    light: sorted(light),
    dark: sorted(dark),
  };
}

/* ------------------------------------------------------------------ uiSession.adapter.current */

/**
 * Inspect `ctx.uiSession.adapter.current` — whether the adapter's current binding
 * source exposes `subscribe(listener)`, its exact signature, listener shape and
 * return value (an unsubscribe function, not a disposer object).
 *
 * Evidence chain in 0.4.0-rc.1:
 *   SlotScopeAdapter.current: HostObservable<StandardSourceBinding>   (ui-slots renderer.ts)
 *   HostObservable<T> = ObservableSnapshot<T>                          (ui-slots renderer.ts)
 *   ObservableSnapshot<T> { getSnapshot(): T; subscribe(fn: () => void): () => void }  (api-catalog.ts)
 *   UiSession's adapter.current = createBindingSource(...)             (ui-session index.ts)
 *     → subscribe: (listener) => { source.listeners.add(listener); return () => { source.listeners.delete(listener) } }
 *   publishMain() → notifySubscribers(this.current.listeners, '[ui-session] main binding')
 *
 * @param {string} asarPath - host asar path.
 * @returns {{adapter: object, subscribe: object}} adapter type chain and subscribe capability.
 */
function extractUiSessionAdapter(asarPath) {
  const adapterCurrent = find(asarPath, SOURCES.slotsRenderer, /readonly current: HostObservable<StandardSourceBinding>/);
  const slotScopeAdapter = find(asarPath, SOURCES.slotsRenderer, /export interface SlotScopeAdapter \{/);
  const hostObservable = find(asarPath, SOURCES.slotsRenderer, /export type HostObservable<T> = ObservableSnapshot<T>/);
  const observableDecl = find(asarPath, SOURCES.apiCatalog, /declaration: 'export interface ObservableSnapshot<T> \{[^']*'/);
  const subscribeSignature = find(asarPath, SOURCES.apiCatalog, /subscribe\(fn: \(\) => void\): \(\) => void/);
  const bindingSource = find(asarPath, SOURCES.sessionClient, /interface BindingSource extends HostObservable<StandardSourceBinding> \{[^}]*\}/);
  const factory = find(asarPath, SOURCES.sessionClient, /function createBindingSource\(value: StandardSourceBinding\): BindingSource \{[\s\S]*?\n\}/);
  // Scope the subscribe implementation to createBindingSource(): the same file has other
  // `subscribe: (listener) => …` occurrences that belong to different classes.
  let subscribeImpl = {
    found: false,
    matched: null,
    groups: [],
    source: { file: SOURCES.sessionClient, regex: '/function createBindingSource\\(…\\)/ then /subscribe: \\(listener\\) => \\{[\\s\\S]*?\\},/' },
  };
  if (factory.found) {
    const match = /subscribe: \(listener\) => \{[\s\S]*?\},/.exec(factory.matched);
    if (match !== null) subscribeImpl = { found: true, matched: match[0], groups: [], source: subscribeImpl.source };
  }
  const notify = find(asarPath, SOURCES.sessionClient, /notifySubscribers\(this\.current\.listeners, '\[ui-session\] main binding'\)/);
  const changeGate = find(asarPath, SOURCES.sessionClient, /if \(this\.current\.value === value\) return/);
  const dispatch = find(asarPath, SOURCES.clientModulesNotify, /export function notifySubscribers\([\s\S]*?\n\}/);

  const adapter = {
    found: adapterCurrent.found && hostObservable.found,
    type: adapterCurrent.found ? 'HostObservable<StandardSourceBinding>' : null,
    current: adapterCurrent,
    slotScopeAdapter,
    hostObservable,
    bindingSource,
  };
  const found = adapter.found && subscribeSignature.found && subscribeImpl.found;
  const evidence = [adapterCurrent, hostObservable, observableDecl, subscribeSignature, bindingSource, factory, subscribeImpl, notify, changeGate, dispatch];
  const subscribe = {
    found,
    signature: subscribeSignature.found ? subscribeSignature.matched : null,
    listener: subscribeSignature.found
      ? 'fn: () => void — invalidation callback with no arguments; read the current value via getSnapshot()'
      : null,
    returns: subscribeImpl.found
      ? '() => void — unsubscribe function (not a disposer object); calling it removes the listener from the BindingSource listener Set'
      : null,
    declaration: observableDecl,
    implementation: { factory, subscribe: subscribeImpl, notify, changeGate, dispatch },
    source: subscribeSignature.source,
    sources: evidence.filter((item) => item.found).map((item) => ({ file: item.source.file, regex: item.source.regex, matched: item.matched })),
  };
  if (!found) subscribe.note = 'subscribe(listener) was not found on ctx.uiSession.adapter.current in the parsed host sources';
  return { adapter, subscribe };
}

/* ------------------------------------------------------------------ baseline */

/**
 * Build the whole host baseline from the asar.
 * @param {string} asarPath - host asar path.
 * @returns {object} deterministic baseline object (no timestamps).
 */
export function extractBaseline(asarPath = HOST_ASAR) {
  const archive = openAsar(asarPath);
  if (archive === null) throw new Error(`host asar not found: ${asarPath}`);
  const asarSha256 = createHash('sha256').update(archive.buffer).digest('hex');
  const pkg = readAsarJson(asarPath, SOURCES.hostPackage) ?? {};
  const hostVersion = typeof pkg.version === 'string' ? pkg.version : null;

  /* --- slots */
  const slots = {
    'plugins.bundle.config': {
      ...extractSlot(asarPath, 'plugins.bundle.config'),
      declaration: find(asarPath, SOURCES.pluginManagerSlots, /'plugins\.bundle\.config': \{ kind: 'keyed'; scope: 'root'; owner: PluginConfigViewProps \}/),
    },
    'settings.section': {
      ...extractSlot(asarPath, 'settings.section'),
      declaration: find(asarPath, SOURCES.settingsSlots, /'settings\.section': \{ kind: 'list'; scope: 'root'; owner: SettingsSectionOwnerProps \}/),
      registration: find(asarPath, SOURCES.settingsAccountIndex, /ctx\.slots\.register\(\{\s*name: 'settings\.section', id: 'account'[\s\S]*?\}, AccountSection\)/),
    },
    'settings.section.icon': {
      ...extractSlot(asarPath, 'settings.section.icon'),
      declaration: find(asarPath, SOURCES.settingsSlots, /'settings\.section\.icon': \{ kind: 'list'; scope: 'root'; inline: true; owner: SettingsSectionIconOwnerProps \}/),
    },
    'sidebar.workspaces.session.menu.item': {
      ...extractSlot(asarPath, 'sidebar.workspaces.session.menu.item'),
      declaration: find(asarPath, SOURCES.workspaceSlots, /'sidebar\.workspaces\.session\.menu\.item': \{\s*kind: 'list'\s*scope: 'root'\s*owner: SessionRowOwnerProps\s*hookContext: MenuOpenState/),
      registration: {
        found: false,
        matched: null,
        note: 'no shipped package registers this legacy slot; only the contract @example exists (see example)',
        source: { file: SOURCES.workspaceSlots, regex: "/register\\(\\s*\\{\\s*name: 'sidebar\\.workspaces\\.session\\.menu\\.item'/" },
      },
    },
  };

  /* --- host events */
  const event = (file, regex, extra = {}) => {
    const found = find(asarPath, file, regex);
    if (!found.found) return { found: false, value: null, note: `declaration not found in ${file}`, source: found.source, ...extra };
    const text = readText(asarPath, file) ?? '';
    const before = text.slice(Math.max(0, text.search(regex) - 600), Math.max(0, text.search(regex)));
    const mode = /@mode\s+(\w+)/.exec(before);
    return { found: true, signature: found.matched, mode: mode === null ? null : mode[1], source: found.source, ...extra };
  };

  const events = {
    'agent/status': event(SOURCES.agentRuntimeTypes, /'agent\/status'\(this: Scoped<Agent>, payload: \{ agent: Agent; status: AgentStatus \}\): void/, {
      payload: { agent: 'Agent', status: 'AgentStatus' },
      statusType: find(asarPath, SOURCES.agentRuntimeTypes, /export type AgentStatus = 'idle' \| 'running'/).matched,
    }),
    'agent/disposed': event(SOURCES.agentRuntimeTypes, /'agent\/disposed'\(this: Scoped<Agent>, payload: \{ agent: Agent \}\): void/, {
      payload: { agent: 'Agent' },
    }),
    'session/event': event(SOURCES.sessionIndex, /'session\/event'\(this: Scoped<Session>, session: Session, event: SessionEvent\): void/, {
      payload: { session: 'Session', event: 'SessionEvent' },
    }),
    'user-questions/request': {
      ...event(SOURCES.userQuestionsTypes, /'user-questions\/request'\(\s*this: Scoped<Agent>,\s*request: AskUserQuestionRequestEvent,\s*next: \(\) => Promise<AskUserQuestionAnswer>,\s*\): Promise<AskUserQuestionAnswer>/),
      usage: find(asarPath, SOURCES.userQuestionsIndex, /this\.ctx\.waterfall\(\s*'user-questions\/request'/),
      listenerOption: find(asarPath, SOURCES.cordisEvents, /prepend\?: boolean/),
    },
  };

  const sessionQueryPackage = readAsarJson(asarPath, SOURCES.sessionQueryPackage) ?? {};
  const sessionQuery = {
    found: false,
    service: null,
    source: { file: SOURCES.sessionQueryIndex, regex: "/interface Context \\{\\s*sessionQuery: SessionQueryEngine\\s*\\}/" },
  };
  const sqDecl = find(asarPath, SOURCES.sessionQueryIndex, /interface Context \{\s*sessionQuery: SessionQueryEngine\s*\}/);
  if (sqDecl.found) {
    Object.assign(sessionQuery, {
      found: true,
      service: 'ctx.sessionQuery',
      type: 'SessionQueryEngine',
      declaration: sqDecl,
      classDeclaration: find(asarPath, SOURCES.sessionQueryIndex, /export abstract class SessionQueryEngine extends Service/),
      constructor: find(asarPath, SOURCES.sessionQueryIndex, /super\(ctx, 'sessionQuery'\)/),
      inject: find(asarPath, SOURCES.sessionQueryIndex, /static inject = \['sessions', 'sessionProjections'\]/).matched,
      packageVersion: typeof sessionQueryPackage.version === 'string' ? sessionQueryPackage.version : null,
    });
  } else {
    sessionQuery.note = `sessionQuery declaration not found in ${SOURCES.sessionQueryIndex}`;
  }

  /* --- client context */
  const uiWorkspace = {
    found: false,
    service: null,
    source: { file: SOURCES.workspaceNavigation, regex: "/super\\(ctx, 'uiWorkspace'\\)/" },
  };
  const wsCtx = find(asarPath, SOURCES.workspaceNavigation, /interface Context \{\s*\/\*\*[^*]*\*\/\s*uiWorkspace: UiWorkspace\s*\}/);
  const wsSuper = find(asarPath, SOURCES.workspaceNavigation, /super\(ctx, 'uiWorkspace'\)/);
  if (wsSuper.found) {
    Object.assign(uiWorkspace, {
      found: true,
      service: 'ctx.uiWorkspace',
      type: 'UiWorkspace',
      contextMerge: wsCtx,
      constructor: wsSuper,
      openSession: {
        ...find(asarPath, SOURCES.workspaceNavigation, /openSession\(target: SessionTarget\): void/),
        usage: find(asarPath, SOURCES.workspaceIndex, /uiWorkspace\.openSession\(sessionId\)/),
      },
    });
  } else {
    uiWorkspace.note = `uiWorkspace service not found in ${SOURCES.workspaceNavigation}`;
  }

  const activeSessionIdSearch = searchFiles(
    asarPath,
    (path) => /^dsh\/node_modules\/@deepseek-ai\/dsh-(client|api)-[^/]+\/src\/.*\.(ts|tsx)$/.test(path),
    /\bactiveSessionId\b/,
  );
  const uiSessionAdapter = extractUiSessionAdapter(asarPath);
  const clientContext = {
    uiWorkspace,
    activeSessionId: {
      found: activeSessionIdSearch.matches > 0,
      value: activeSessionIdSearch.matches > 0 ? 'see hits' : null,
      note: activeSessionIdSearch.matches > 0
        ? 'symbol found in host sources'
        : 'no symbol named activeSessionId exists in the host sources; use the alternatives below for the currently viewed Session',
      search: {
        scope: 'dsh/node_modules/@deepseek-ai/dsh-{client,api}-*/src/**/*.{ts,tsx}',
        regex: '/\\bactiveSessionId\\b/',
        files: activeSessionIdSearch.files,
        matches: activeSessionIdSearch.matches,
        hits: activeSessionIdSearch.hits,
      },
      alternatives: {
        uiSession: {
          ...find(asarPath, SOURCES.sessionClient, /readonly adapter: SlotScopeAdapter/),
          snapshotKey: find(asarPath, SOURCES.slotsRenderer, /readonly key: string \| undefined/),
          usage: 'ctx.uiSession.adapter.current.getSnapshot().key (SessionId | undefined); observe changes with ctx.uiSession.adapter.current.subscribe(fn)',
          adapter: uiSessionAdapter.adapter,
          subscribe: uiSessionAdapter.subscribe,
        },
        sessionScopeProp: {
          ...find(asarPath, SOURCES.sessionClient, /props: \['sessionId'\]/),
          usage: "slot standard prop `sessionId` in `session` / `session-maybe` scopes",
        },
      },
    },
  };

  /* --- tokens */
  const css = readText(asarPath, SOURCES.themeCss);
  const tokens = css === null
    ? { found: false, note: `theme css missing: ${SOURCES.themeCss}`, light: null, dark: null }
    : extractTokens(css);

  return {
    schemaVersion: 1,
    generatedBy: 'scripts/asar-read.mjs',
    source: {
      asar: 'DeepSeek Harness.app/Contents/Resources/app.asar',
      asarEnvOverride: 'DSH_APP_ASAR',
      asarBytes: archive.buffer.length,
      asarSha256,
    },
    host: {
      package: typeof pkg.name === 'string' ? pkg.name : null,
      version: hostVersion,
      expectedVersion: EXPECTED_HOST_VERSION,
      versionMatchesExpected: hostVersion === EXPECTED_HOST_VERSION,
      source: { file: SOURCES.hostPackage, selector: 'version' },
    },
    slots,
    events,
    sessionQuery,
    clientContext,
    tokens,
  };
}

/* ------------------------------------------------------------------ CLI */

const USAGE = [
  '用法：node scripts/asar-read.mjs [--stdout | --check | --help]',
  `  默认      从本机 app.asar（可用 DSH_APP_ASAR 覆盖）提取基线并写入 ${OUTPUT_REL}`,
  '  --stdout  只把基线 JSON 打印到标准输出，不写文件',
  `  --check   校验 ${OUTPUT_REL} 与本次提取结果一致；不一致 exit 1`,
  '  --help    打印本说明',
].join('\n');

/**
 * Print a compact human-readable summary of a baseline.
 * @param {object} baseline - extracted baseline.
 * @returns {void}
 */
function printSummary(baseline) {
  const slotState = Object.fromEntries(Object.entries(baseline.slots).map(([key, slot]) => [key, slot.found === true]));
  const eventState = Object.fromEntries(Object.entries(baseline.events).map(([key, value]) => [key, value.found === true]));
  console.log(`asar-read: host ${baseline.host.package}@${baseline.host.version} (expected ${baseline.host.expectedVersion}: ${baseline.host.versionMatchesExpected ? 'OK' : 'MISMATCH'})`);
  console.log(`asar-read: slots ${JSON.stringify(slotState)}`);
  console.log(`asar-read: events ${JSON.stringify(eventState)} sessionQuery=${baseline.sessionQuery.found} uiWorkspace=${baseline.clientContext.uiWorkspace.found} activeSessionId=${baseline.clientContext.activeSessionId.found}`);
  console.log(`asar-read: tokens light=${baseline.tokens.counts?.light ?? 0} dark=${baseline.tokens.counts?.dark ?? 0} (${baseline.tokens.prefix ?? 'n/a'})`);
}

function main() {
  const argv = process.argv.slice(2);
  let stdout = false;
  let check = false;
  for (const arg of argv) {
    if (arg === '--stdout') stdout = true;
    else if (arg === '--check') check = true;
    else if (arg === '--help' || arg === '-h') {
      console.log(USAGE);
      return;
    } else {
      console.error(`未知参数 ${JSON.stringify(arg)}\n${USAGE}`);
      process.exit(2);
    }
  }

  const baseline = extractBaseline(HOST_ASAR);
  const text = `${JSON.stringify(baseline, null, 2)}\n`;
  if (stdout) {
    process.stdout.write(text);
    return;
  }
  if (check) {
    if (!existsSync(OUTPUT_PATH)) {
      console.error(`asar-read: FAIL——${OUTPUT_REL} 缺失，请运行 node scripts/asar-read.mjs`);
      process.exit(1);
    }
    const current = readFileSync(OUTPUT_PATH, 'utf8');
    if (current !== text) {
      console.error(`asar-read: FAIL——${OUTPUT_REL} 与本次提取结果不一致，请重新生成`);
      process.exit(1);
    }
    console.log(`asar-read: OK (${OUTPUT_REL} matches the asar)`);
    return;
  }
  mkdirSync(dirname(OUTPUT_PATH), { recursive: true });
  const changed = !existsSync(OUTPUT_PATH) || readFileSync(OUTPUT_PATH, 'utf8') !== text;
  if (changed) writeFileSync(OUTPUT_PATH, text);
  printSummary(baseline);
  console.log(`asar-read: ${changed ? 'wrote' : 'unchanged'} ${OUTPUT_REL} (${Buffer.byteLength(text, 'utf8')} B)`);
}

if (process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    main();
  } catch (error) {
    console.error(`asar-read: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
