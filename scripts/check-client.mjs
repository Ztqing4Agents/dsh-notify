#!/usr/bin/env node
/**
 * Client-half static gate (zero dependencies, lexer based).
 *
 * Answers these questions in order; each is a way the client half could violate the
 * architecture red lines (AGENTS.md) or stop being deliverable:
 *   1. bundle matches sources - rebuild and compare byte for byte;
 *   2. bundle shape - registers under the package name as a single file with a
 *      `__ModuleLoader__.load` wrapper; only the three external specifiers may be
 *      `require`d (react, react/jsx-runtime, host primitives); no React implementation
 *      is inlined; no forbidden runtime construct (eval, HTML sinks, DOM observers,
 *      interval timers, direct `new Notification`, Notification `icon`);
 *   3. source red lines for `src/client/**\/*.{ts,tsx}` (`.d.ts` excluded):
 *        C1 no hard-coded CJK text anywhere, comments included
 *        C2 no hard-coded colour values (hex / rgb() / hsl() literals)
 *        C3 no `any` type token
 *        C4 no eval / new Function / innerHTML / outerHTML / insertAdjacentHTML /
 *           dangerouslySetInnerHTML / MutationObserver
 *        C5 no @ts-nocheck / @ts-ignore / @ts-expect-error / leftover markers
 *        C6 no property key named `icon`; every `new <Ctor>(...)` options object is an
 *           inline literal without spread whose keys are exactly body/tag/renotify/silent
 *        C7 no setInterval
 *        C8 no DOM query / mutation API, with ONE whitelisted module:
 *           `src/client/host-shell/styles.ts` may call document.createElement('style'),
 *           setAttribute, head.appendChild and element.remove() for the plugin's own
 *           <style> tag; querySelector / getElementById / MutationObserver / innerHTML
 *           etc. stay forbidden everywhere
 *        C9 localStorage / sessionStorage / setAppBadge / clearAppBadge sit in try
 *       C10 locale dictionaries carry identical key sets and no empty values
 *       C11 host primitives are imported only by `host-shell/primitives.ts` (the single
 *           re-export whitelist); business files import them from `host-shell/primitives.ts`
 *       C12 `react-dom` / `react-dom/client` never appear in `src/client/**`
 *       C13 CSS files (`src/client/**\/*.css`) pass the ntf_ stylesheet contract:
 *           class selectors only `ntf_*`, no colour literals, no `!important`, every
 *           `--dsw-alias-*` variable exists in the host baseline
 *       C14 the token sheet `host-shell/tokens.css` equals what `sync-host-tokens.mjs`
 *           renders from the baseline and records the host dark selector
 *   4. package.json - exports["./client"], dsh.client.{platform,immediately,inject},
 *      files includes client.js + locale, cordis.patch.yml present.
 *
 * Usage: node scripts/check-client.mjs
 * Exit 0 when clean, 1 listing every violation as `<rel>:<line> [C#] <detail>`.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildClientWithMeta, buildStable, EXTERNAL, OUTPUT, ROOT } from './build-client.mjs';
import { OUTPUT_PATH as TOKENS_PATH, renderTokens } from './sync-host-tokens.mjs';

/** Collected failures, printed together. */
const problems = [];
/**
 * Record one problem.
 * @param {string} where - file or subject.
 * @param {string} detail - what failed.
 */
const fail = (where, detail) => problems.push(`${where}: ${detail}`);

const toPosix = (p) => p.split(sep).join('/');

/* ------------------------------------------------------------------ 1. bundle vs sources */

let committed = null;
try {
  committed = readFileSync(OUTPUT, 'utf8');
} catch {
  fail('client.js', 'missing - run `npm run build`');
}
const expected = await buildStable();
if (committed !== null && committed !== expected) {
  fail('client.js', `does not match src/client/** (committed ${committed.split('\n').length} lines, built ${expected.split('\n').length} lines) - run \`npm run build\``);
}

/* ------------------------------------------------------------------ 2. bundle shape */

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const bundle = committed ?? expected;
const built = await buildClientWithMeta();

const wrapperHeader = 'window.__ModuleLoader__.load({';
if (!bundle.startsWith(wrapperHeader)) fail('client.js', `must start with ${wrapperHeader}`);
if (!bundle.includes(`\tid: ${JSON.stringify(pkg.name)},`)) fail('client.js', `must register under id ${JSON.stringify(pkg.name)}`);
if (!bundle.includes('\tfactory: (require) => {')) fail('client.js', 'missing factory wrapper');
if (!bundle.trimEnd().endsWith('});')) fail('client.js', 'missing closing wrapper lines');
if (!bundle.includes('\t\treturn module.exports;')) fail('client.js', 'factory must return module.exports');

/** The only specifiers the bundle may require at runtime. */
const ALLOWED_EXTERNAL = [...EXTERNAL].sort();
{
  const required = [...bundle.matchAll(/\brequire\s*\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1]);
  const distinct = [...new Set(required)].sort();
  for (const name of distinct) {
    if (!ALLOWED_EXTERNAL.includes(name)) fail('client.js', `require("${name}") is not an allowed external (allowed: ${ALLOWED_EXTERNAL.join(', ')})`);
  }
  for (const name of ['react/jsx-runtime', '@deepseek-ai/dsh-client-ui-primitives/client']) {
    if (!distinct.includes(name)) fail('client.js', `missing external require("${name}") - the host module loader must provide it`);
  }
  if (!distinct.includes('react') && !distinct.includes('react/jsx-runtime')) fail('client.js', 'no react external require found');
  // Any other bare `require(` (dynamic or non-literal) would escape the allowlist.
  const bareRequires = [...bundle.matchAll(/\brequire\s*\(/g)].length;
  if (bareRequires !== required.length) fail('client.js', 'non-literal or dynamic require( call in bundle');
  console.log(`check-client: bundle externals = [${distinct.join(', ')}]`);
}

const REACT_IMPL_MARKERS = [
  [/__SECRET_INTERNALS/, 'React internals marker __SECRET_INTERNALS'],
  [/ReactSharedInternals/, 'ReactSharedInternals implementation'],
  [/react\.transitional\.element/, 'react.element symbol implementation'],
  [/\breact\.element\b/, 'react.element symbol implementation'],
  [/function createElement\s*\(/, 'inlined createElement implementation'],
  [/\bcreateElement\s*=\s*function/, 'inlined createElement implementation'],
  [/scheduler\.unstable_/, 'scheduler implementation'],
  [/\breact-dom\b/, 'react-dom reference in the bundle'],
  [/node_modules/, 'node_modules path leaked into the bundle'],
];
for (const [pattern, detail] of REACT_IMPL_MARKERS) {
  if (pattern.test(bundle)) fail('client.js', `React/Node implementation leaked: ${detail}`);
}

// Metafile inputs: only this package's own sources, locale JSON and CSS; nothing from node_modules.
for (const input of built.inputs) {
  if (input.includes('node_modules')) fail('client.js', `bundle graph includes node_modules input: ${input}`);
  else if (!input.startsWith('src/client/') && !input.startsWith('locale/')) fail('client.js', `unexpected bundle input: ${input}`);
}

const BANNED_BUNDLE = [
  [/\brequire\s*\(\s*["'](?!react(?:\/jsx-runtime)?["']|@deepseek-ai\/dsh-client-ui-primitives\/client["'])/, 'require( of a non-whitelisted module'],
  [/node:/, 'node: builtin reference'],
  [/\beval\s*\(/, 'eval( in bundle'],
  [/\bnew Function\b/, 'new Function in bundle'],
  [/innerHTML/, 'innerHTML in bundle'],
  [/dangerouslySetInnerHTML/, 'dangerouslySetInnerHTML in bundle'],
  [/MutationObserver/, 'MutationObserver in bundle'],
  [/\bsetInterval\b/, 'setInterval in bundle'],
  [/querySelector|\bgetElementById\b|\bgetElementsBy/, 'DOM query in bundle'],
  [/\bnew Notification\b/, 'direct new Notification in bundle (constructor must be injected)'],
  [/(?<![A-Za-z0-9_$-])icon\s*:/, '`icon:` key in bundle (Notification options must not carry icon)'],
  [/["']icon["']\s*:/, '`"icon":` key in bundle (Notification options must not carry icon)'],
];
for (const [pattern, detail] of BANNED_BUNDLE) {
  if (pattern.test(bundle)) fail('client.js', detail);
}

/* ------------------------------------------------------------------ 3. source red lines */

/**
 * Recursively list `.ts` / `.tsx` files under a directory (missing directory -> []).
 * `.d.ts` ambient declarations are returned separately (`declarations`).
 * @param {string} dir - absolute directory.
 * @param {{sources?: string[], declarations?: string[]}} out - collected lists.
 * @returns {{sources: string[], declarations: string[]}} absolute paths.
 */
function walk(dir, out = { sources: [], declarations: [] }) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile() && (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx'))) {
      if (entry.name.endsWith('.d.ts')) out.declarations.push(full);
      else out.sources.push(full);
    }
  }
  return out;
}

/**
 * Lightweight TS/TSX lexer: comments recorded separately; strings / templates / regexes
 * kept as tokens so code rules only fire on real code. JSX tags tokenize into the same
 * words/punct/strings as TS, which is enough for every rule here (CJK is scanned on the
 * raw lines; colour literals live inside quoted strings).
 * @param {string} src - source text.
 * @returns {{tokens: {type: string, value: string, line: number}[], comments: {value: string, line: number}[]}} tokens and comments.
 */
function lex(src) {
  const tokens = [];
  const comments = [];
  let i = 0;
  let line = 1;
  const push = (type, value, at) => tokens.push({ type, value, line: at });
  const REGEX_OK_WORDS = new Set(['return', 'case', 'throw', 'else', 'do', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'yield', 'await']);
  while (i < src.length) {
    const c = src[i];
    if (c === '\n') {
      line += 1;
      i += 1;
      continue;
    }
    if (/\s/.test(c)) {
      i += 1;
      continue;
    }
    if (c === '/' && src[i + 1] === '/') {
      const end = src.indexOf('\n', i);
      const stop = end < 0 ? src.length : end;
      comments.push({ value: src.slice(i + 2, stop), line });
      i = stop;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end < 0 ? src.length : end + 2;
      const body = src.slice(i + 2, end < 0 ? src.length : end);
      comments.push({ value: body, line });
      line += body.split('\n').length - 1;
      i = stop;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      const startLine = line;
      let j = i + 1;
      let value = '';
      while (j < src.length) {
        const ch = src[j];
        if (ch === '\\') {
          value += src[j + 1] ?? '';
          if (src[j + 1] === '\n') line += 1;
          j += 2;
          continue;
        }
        if (ch === c) {
          j += 1;
          break;
        }
        if (c === '`' && ch === '$' && src[j + 1] === '{') {
          push('template', value, startLine);
          value = '';
          let depth = 1;
          let k = j + 2;
          const exprStart = k;
          while (k < src.length && depth > 0) {
            if (src[k] === '{') depth += 1;
            else if (src[k] === '}') depth -= 1;
            if (depth === 0) break;
            if (src[k] === '\n') line += 1;
            k += 1;
          }
          for (const inner of lex(src.slice(exprStart, k)).tokens) push(inner.type, inner.value, startLine);
          j = k + 1;
          continue;
        }
        if (ch === '\n') line += 1;
        value += ch;
        j += 1;
      }
      push(c === '`' ? 'template' : 'string', value, startLine);
      i = j;
      continue;
    }
    const prev = tokens[tokens.length - 1];
    // `<` is never a regex context here: it precedes JSX closing tags (`</h2>`).
    const regexOk = !prev || (prev.type === 'punct' && prev.value !== '<' && !')]}'.includes(prev.value)) || (prev.type === 'word' && REGEX_OK_WORDS.has(prev.value));
    if (c === '/' && regexOk) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      for (; j < src.length; j += 1) {
        const ch = src[j];
        if (ch === '\\') {
          j += 1;
          continue;
        }
        if (ch === '\n') break;
        if (inClass) {
          if (ch === ']') inClass = false;
          continue;
        }
        if (ch === '[') inClass = true;
        else if (ch === '/') {
          closed = true;
          j += 1;
          break;
        }
      }
      if (closed) {
        push('regex', src.slice(i, j), line);
        i = j;
        continue;
      }
    }
    if (/[A-Za-z_$]/.test(c)) {
      let j = i + 1;
      while (j < src.length && /[A-Za-z0-9_$]/.test(src[j])) j += 1;
      push('word', src.slice(i, j), line);
      i = j;
      continue;
    }
    if (/[0-9]/.test(c)) {
      let j = i + 1;
      while (j < src.length && /[0-9A-Za-z_.]/.test(src[j])) j += 1;
      push('number', src.slice(i, j), line);
      i = j;
      continue;
    }
    push('punct', c, line);
    i += 1;
  }
  return { tokens, comments };
}

const CLIENT_DIR = join(ROOT, 'src', 'client');
const walked = walk(CLIENT_DIR);
const sources = walked.sources.sort((a, b) => relative(ROOT, a).localeCompare(relative(ROOT, b)));
if (sources.length === 0) fail('src/client', 'no TypeScript sources found');

const CJK = /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/;
const HEX_COLOR = /^(?:#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})|(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\s*\([^)]*\))$/;
const COLOR_FN = /^(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\s*\(/i;
const DOM_API_WORDS = new Set(['querySelector', 'querySelectorAll', 'getElementById', 'getElementsByClassName', 'getElementsByTagName', 'createElement', 'createElementNS', 'appendChild', 'insertBefore', 'removeChild', 'replaceChild', 'setAttribute', 'setAttributeNS', 'removeAttribute', 'insertAdjacentElement', 'insertAdjacentText', 'insertAdjacentHTML', 'ownerDocument', 'documentElement', 'MutationObserver', 'queryCommandSupported']);
/** The single module allowed to create the plugin's own style element. */
const STYLE_MODULE = 'src/client/host-shell/styles.ts';
/** DOM calls allowed in STYLE_MODULE only (they create and detach the plugin's own <style>). */
const STYLE_MODULE_ALLOWED = new Set(['createElement', 'appendChild', 'setAttribute']);
const BANNED_CODE_WORDS = new Set(['eval', 'innerHTML', 'outerHTML', 'insertAdjacentHTML', 'dangerouslySetInnerHTML', 'MutationObserver', 'setInterval']);
const TRY_GUARDED = new Set(['localStorage', 'sessionStorage', 'setAppBadge', 'clearAppBadge']);
const NOTIFICATION_OPTION_KEYS = new Set(['body', 'tag', 'renotify', 'silent']);
const PRIMITIVES_SPECIFIER = '@deepseek-ai/dsh-client-ui-primitives/client';
const PRIMITIVES_MODULE = 'src/client/host-shell/primitives.ts';

/**
 * Index of the token closing the bracket opened at `open`.
 * @param {{value: string, type: string}[]} tokens - token list.
 * @param {number} open - index of the opening bracket token.
 * @returns {number} index of the matching closing bracket, or -1.
 */
function matchBracket(tokens, open) {
  const pairs = { '(': ')', '{': '}', '[': ']' };
  const stack = [];
  for (let index = open; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.type !== 'punct') continue;
    if (token.value === '(' || token.value === '{' || token.value === '[') stack.push(pairs[token.value]);
    else if (token.value === ')' || token.value === '}' || token.value === ']') {
      if (stack.pop() !== token.value) return -1;
      if (stack.length === 0) return index;
    }
  }
  return -1;
}

for (const file of sources) {
  const rel = toPosix(relative(ROOT, file));
  const text = readFileSync(file, 'utf8');
  const { tokens, comments } = lex(text);

  // C1: CJK anywhere, comments included.
  const lines = text.split('\n');
  lines.forEach((lineText, index) => {
    if (CJK.test(lineText)) fail(rel, `[C1] line ${index + 1}: CJK text (all copy belongs to locale/*.json)`);
  });

  // C5: marker directives live in comments.
  for (const comment of comments) {
    for (const directive of ['@ts-nocheck', '@ts-ignore', '@ts-expect-error']) {
      if (comment.value.includes(directive)) fail(rel, `[C5] line ${comment.line}: banned directive ${directive}`);
    }
    if (/\b(?:TODO|FIXME|XXX)\b/.test(comment.value)) fail(rel, `[C5] line ${comment.line}: leftover marker comment`);
  }

  // C2 raw pass: a quoted colour literal (#fff, #rrggbb, rgb(...), hsl(...)).
  for (let index = 0; index < lines.length; index += 1) {
    const lineText = lines[index];
    const trimmed = lineText.trim();
    if (trimmed.startsWith('*') || trimmed.startsWith('//') || trimmed.startsWith('/*')) continue;
    for (const match of lineText.matchAll(/(['"])((?:#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})|(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\s*\([^'"]*\)))\1/g)) {
      fail(rel, `[C2] line ${index + 1}: hard-coded colour ${JSON.stringify(match[2].slice(0, 24))}`);
    }
  }

  // C11 / C12: static import specifiers (raw text is fine: imports are not in comments).
  const codeNoComments = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/[^\n]*/g, '$1');
  for (const match of codeNoComments.matchAll(/\b(?:import|export)\b[^;]*?\bfrom\s+['"]([^'"]+)['"]/g)) {
    const spec = match[1];
    if (spec === PRIMITIVES_SPECIFIER && rel !== PRIMITIVES_MODULE) {
      fail(rel, `[C11] imports ${PRIMITIVES_SPECIFIER} directly; use host-shell/primitives.ts (the single whitelist exit)`);
    }
    if (spec === 'react-dom' || spec.startsWith('react-dom/')) {
      fail(rel, `[C12] imports ${spec}; the client half never uses react-dom`);
    }
    if (spec.startsWith('@deepseek-ai/') && spec !== PRIMITIVES_SPECIFIER) {
      fail(rel, `[C11] imports host package ${spec}; only ${PRIMITIVES_SPECIFIER} via host-shell/primitives.ts is allowed`);
    }
  }
  for (const match of codeNoComments.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    if (match[1].startsWith('.') === false) fail(rel, `[C11] dynamic import of ${match[1]} is not allowed in the client half`);
  }

  // Ranges of `try { ... }` blocks (for C9).
  const tryRanges = [];
  for (let index = 0; index < tokens.length; index += 1) {
    if (tokens[index].type === 'word' && tokens[index].value === 'try' && tokens[index + 1]?.value === '{') {
      const close = matchBracket(tokens, index + 1);
      if (close > 0) tryRanges.push([index + 1, close]);
    }
  }
  const inTry = (index) => tryRanges.some(([start, end]) => index >= start && index <= end);

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    const next = tokens[index + 1];
    const prev = tokens[index - 1];

    // C2: colour literals in strings/templates (whole value or function prefix).
    if ((token.type === 'string' || token.type === 'template') && (HEX_COLOR.test(token.value.trim()) || COLOR_FN.test(token.value.trim()))) {
      fail(rel, `[C2] line ${token.line}: hard-coded colour ${JSON.stringify(token.value.slice(0, 24))}`);
    }

    // C3: `any` as a type token.
    if (token.type === 'word' && token.value === 'any') {
      const prevPunct = prev?.type === 'punct' ? prev.value : '';
      const nextPunct = next?.type === 'punct' ? next.value : '';
      const typeContext = prevPunct === ':' || prevPunct === '<' || prevPunct === '|' || prevPunct === '&'
        || (prev?.type === 'word' && ['as', 'is', 'keyof', 'typeof'].includes(prev.value))
        || nextPunct === '>' || nextPunct === ']' || nextPunct === ',' || nextPunct === ')' || nextPunct === ';';
      if (typeContext) fail(rel, `[C3] line ${token.line}: \`any\` type token`);
    }

    // C4 / C7: banned identifiers.
    if (token.type === 'word' && BANNED_CODE_WORDS.has(token.value)) {
      fail(rel, `[C4] line ${token.line}: banned identifier ${token.value}`);
    }
    if (token.type === 'word' && token.value === 'Function' && (next?.value === '(' || prev?.value === 'new')) {
      fail(rel, `[C4] line ${token.line}: Function constructor`);
    }

    // C8: DOM query / mutation APIs; only the style installer module may create its own <style>.
    if (token.type === 'word' && DOM_API_WORDS.has(token.value)) {
      const allowed = rel === STYLE_MODULE && STYLE_MODULE_ALLOWED.has(token.value);
      if (!allowed) fail(rel, `[C8] line ${token.line}: banned DOM API ${token.value}`);
    }
    if (token.type === 'word' && token.value === 'document' && next?.type === 'punct' && next.value === '.') {
      const member = tokens[index + 2];
      const memberName = member?.type === 'word' ? member.value : '';
      const allowed = (rel === STYLE_MODULE && ['head', 'createElement'].includes(memberName))
        || (rel === 'src/client/host-shell/styles.ts' && memberName === 'head');
      if (!allowed) fail(rel, `[C8] line ${token.line}: document.${memberName} access is not allowed`);
    }
    // `document.hasFocus` inside a type-only cast in attention-gate/session-watcher is fine (not a word-dot form there).

    // C6: `icon` must never appear as a property key in client sources.
    if ((token.type === 'word' || token.type === 'string') && token.value === 'icon' && next?.type === 'punct' && next.value === ':') {
      fail(rel, `[C6] line ${token.line}: property key \`icon\` is forbidden in the client half`);
    }

    // C6: every `new <Ident>(` call: no `new Notification(`; options of notification constructors
    // must be an inline object literal without spread whose keys are the four allowed ones.
    if (token.type === 'word' && token.value === 'new' && next?.type === 'word') {
      const callee = next.value;
      const open = index + 2;
      if (tokens[open]?.type === 'punct' && tokens[open].value === '(') {
        if (callee === 'Notification') fail(rel, `[C6] line ${token.line}: construct Notification through the injected resolver, not directly`);
        const close = matchBracket(tokens, open);
        if (close > 0) {
          const args = [];
          let depth = 0;
          let start = open + 1;
          for (let k = open + 1; k < close; k += 1) {
            const tk = tokens[k];
            if (tk.type === 'punct' && '({['.includes(tk.value)) depth += 1;
            else if (tk.type === 'punct' && ')}]'.includes(tk.value)) depth -= 1;
            else if (tk.type === 'punct' && tk.value === ',' && depth === 0) {
              args.push([start, k - 1]);
              start = k + 1;
            }
          }
          if (start <= close - 1) args.push([start, close - 1]);
          const isNotificationCtor = /Notification$/.test(callee) || /Ctor$/.test(callee);
          if (isNotificationCtor && args.length >= 2) {
            const [argStart, argEnd] = args[1];
            const isObjectLiteral = tokens[argStart]?.type === 'punct' && tokens[argStart].value === '{' && matchBracket(tokens, argStart) === argEnd;
            if (!isObjectLiteral) {
              fail(rel, `[C6] line ${token.line}: options of \`new ${callee}\` must be an inline object literal so the icon red line is provable`);
            } else {
              let d = 0;
              for (let k = argStart + 1; k < argEnd; k += 1) {
                const tk = tokens[k];
                if (tk.type === 'punct' && '({['.includes(tk.value)) d += 1;
                else if (tk.type === 'punct' && ')}]'.includes(tk.value)) d -= 1;
                else if (d === 0 && tk.type === 'punct' && tk.value === '.' && tokens[k + 1]?.value === '.' && tokens[k + 2]?.value === '.') {
                  fail(rel, `[C6] line ${tk.line}: spread in options of \`new ${callee}\` hides the option keys`);
                } else if (d === 0 && (tk.type === 'word' || tk.type === 'string') && tokens[k + 1]?.value === ':' && (k - 1 === argStart || tokens[k - 1]?.value === ',')) {
                  if (!NOTIFICATION_OPTION_KEYS.has(tk.value)) {
                    fail(rel, `[C6] line ${tk.line}: unexpected option key \`${tk.value}\` on \`new ${callee}\` (allowed: body, tag, renotify, silent)`);
                  }
                }
              }
            }
          }
        }
      }
    }

    // C9: storage / badge access must sit inside a try block.
    if (token.type === 'word' && TRY_GUARDED.has(token.value)) {
      const isTypeDeclaration = rel.endsWith('/shared/types.ts');
      if (!isTypeDeclaration && !inTry(index)) {
        fail(rel, `[C9] line ${token.line}: ${token.value} must be accessed inside a try { ... } block`);
      }
    }
  }
}

/* ------------------------------------------------------------------ C11 primitives whitelist */

let primitiveNames = [];
{
  const primitivesFile = join(ROOT, PRIMITIVES_MODULE);
  if (!existsSync(primitivesFile)) {
    fail(PRIMITIVES_MODULE, 'missing primitives whitelist module');
  } else {
    const text = readFileSync(primitivesFile, 'utf8');
    const reexport = /export\s*\{([^}]*)\}\s*from\s*['"]@deepseek-ai\/dsh-client-ui-primitives\/client['"]/.exec(text);
    if (reexport === null) {
      fail(PRIMITIVES_MODULE, `must re-export its whitelist from ${PRIMITIVES_SPECIFIER}`);
    } else {
      const names = reexport[1].split(',').map((part) => part.trim().split(/\s+as\s+/).pop()?.trim() ?? '').filter((n) => n !== '');
      primitiveNames = names;
      const listed = /PRIMITIVE_NAMES[^=]*=\s*Object\.freeze\(\[([^\]]*)\]\)/.exec(text);
      if (listed === null) {
        fail(PRIMITIVES_MODULE, 'must freeze PRIMITIVE_NAMES');
      } else {
        const declared = [...listed[1].matchAll(/['"]([A-Za-z0-9_]+)['"]/g)].map((m) => m[1]);
        if (JSON.stringify([...names].sort()) !== JSON.stringify([...declared].sort())) {
          fail(PRIMITIVES_MODULE, `PRIMITIVE_NAMES [${declared.join(', ')}] differs from the re-export list [${names.join(', ')}]`);
        }
      }
      // Every bundled primitive member access must be inside the whitelist.
      for (const match of bundle.matchAll(/import_client\.([A-Za-z0-9_]+)/g)) {
        if (!names.includes(match[1])) fail('client.js', `uses host primitive ${match[1]} outside the primitives whitelist`);
      }
    }
    const other = walked.sources.concat(walked.declarations).filter((f) => toPosix(relative(ROOT, f)) !== PRIMITIVES_MODULE && !toPosix(relative(ROOT, f)).endsWith('/dsh-primitives.d.ts'));
    for (const f of other) {
      if (readFileSync(f, 'utf8').includes(PRIMITIVES_SPECIFIER)) {
        fail(toPosix(relative(ROOT, f)), `[C11] names ${PRIMITIVES_SPECIFIER}; only host-shell/primitives.ts and its ambient d.ts may`);
      }
    }
  }
}

/* ------------------------------------------------------------------ C13 CSS contract */

const cssFiles = [];
{
  const collectCss = (dir) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) collectCss(full);
      else if (entry.isFile() && entry.name.endsWith('.css')) cssFiles.push(full);
    }
  };
  collectCss(CLIENT_DIR);
}
const baseline = JSON.parse(readFileSync(join(ROOT, 'docs', 'reference', 'host-baseline.json'), 'utf8'));
const baselineVars = new Set([...Object.keys(baseline.tokens.light ?? {}), ...Object.keys(baseline.tokens.dark ?? {})]);
/** Non-alias --dsw- variables defined by the host outside design-platform.css (base.css). */
const HOST_BASE_VARS = new Set(['--dsw-radius-xs', '--dsw-radius-sm', '--dsw-radius-md', '--dsw-radius-lg', '--dsw-radius-xl', '--dsw-radius-panel', '--dsw-font-family']);
const COLOR_LITERAL_CSS = /(?:#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\s*\()/;
const NAMED_COLORS = /\b(?:white|black|red|blue|green|gray|grey|yellow|orange|purple|pink|silver|maroon|navy|teal|olive|aqua|fuchsia|lime)\b/i;
let cssRules = 0;
for (const file of cssFiles.sort()) {
  const rel = toPosix(relative(ROOT, file));
  if (rel === 'src/client/host-shell/tokens.css') continue; // generated sheet checked by C14
  const text = readFileSync(file, 'utf8');
  if (CJK.test(text)) fail(rel, '[C13] CJK text in stylesheet');
  const noComments = text.replace(/\/\*[\s\S]*?\*\//g, '');
  if (COLOR_LITERAL_CSS.test(noComments)) fail(rel, `[C13] hard-coded colour literal ${JSON.stringify(COLOR_LITERAL_CSS.exec(noComments)?.[0])}`);
  if (/!important/.test(noComments)) fail(rel, '[C13] !important is not allowed');
  if (NAMED_COLORS.test(noComments.replace(/var\([^)]*\)/g, ''))) fail(rel, `[C13] named colour ${JSON.stringify(NAMED_COLORS.exec(noComments)?.[0])}`);
  for (const match of noComments.matchAll(/var\(\s*(--[a-z0-9-]+)/g)) {
    const name = match[1];
    if (!name.startsWith('--dsw-')) {
      if (!['--dsh-scrollbar-thumb'].includes(name)) fail(rel, `[C13] references non --dsw-* custom property ${name}`);
    } else if (!baselineVars.has(name) && !HOST_BASE_VARS.has(name)) {
      fail(rel, `[C13] references unknown host token ${name}`);
    }
  }
  for (const match of noComments.matchAll(/([^{}]+)\{/g)) {
    const prelude = match[1].trim();
    if (prelude.startsWith('@') || prelude === '' || prelude.startsWith('from') || prelude.startsWith('to') || /^\d+%$/.test(prelude)) continue;
    cssRules += 1;
    for (const cls of prelude.matchAll(/\.([A-Za-z0-9_-]+)/g)) {
      if (!cls[1].startsWith('ntf_')) fail(rel, `[C13] class selector .${cls[1]} must use the ntf_ prefix`);
    }
  }
}

/* ------------------------------------------------------------------ C14 token sheet */

{
  const generated = renderTokens(baseline);
  if (!existsSync(TOKENS_PATH)) {
    fail('src/client/host-shell/tokens.css', 'missing - run `npm run sync:host-tokens`');
  } else {
    const current = readFileSync(TOKENS_PATH, 'utf8');
    if (current !== generated) fail('src/client/host-shell/tokens.css', 'differs from the output of scripts/sync-host-tokens.mjs - run `npm run sync:host-tokens`');
    if (!current.includes('/* Host dark selector: body[data-ds-dark-theme] ')) fail('src/client/host-shell/tokens.css', 'must record the host dark selector body[data-ds-dark-theme]');
    if (/\r/.test(current)) fail('src/client/host-shell/tokens.css', 'must use LF line endings');
    // Scope guard: every rule is scoped under .ntf_tokens so the sheet can never shadow host tokens.
    for (const prelude of current.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{/g)) {
      if (!prelude[1].includes('.ntf_tokens')) fail('src/client/host-shell/tokens.css', `rule ${JSON.stringify(prelude[1].trim().slice(0, 60))} is not scoped under .ntf_tokens`);
    }
    const lightCount = Object.keys(baseline.tokens.light).length;
    const darkCount = Object.keys(baseline.tokens.dark).length;
    console.log(`check-client: tokens.css scoped under .ntf_tokens (light ${lightCount} / dark ${darkCount} --dsw-* variables, dark selector body[data-ds-dark-theme])`);
  }
}

/* ------------------------------------------------------------------ C10 locale dictionaries */

const localeDir = join(ROOT, 'locale');
const LOCALES = ['zh', 'en'];
const dictionaries = {};
for (const locale of LOCALES) {
  const path = join(localeDir, `${locale}.json`);
  if (!existsSync(path)) {
    fail(`locale/${locale}.json`, 'missing');
    continue;
  }
  try {
    dictionaries[locale] = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    fail(`locale/${locale}.json`, `invalid JSON: ${error?.message ?? error}`);
  }
}
if (dictionaries.zh && dictionaries.en) {
  // Nested blocks (the plugin `meta` object) flatten to dotted keys (`meta.title`) so the
  // key-set and non-empty checks cover them without treating the object as a string.
  const flattenLocale = (raw, prefix = '') => {
    const out = {};
    for (const [key, value] of Object.entries(raw)) {
      const full = prefix === '' ? key : `${prefix}.${key}`;
      if (typeof value === 'string') out[full] = value;
      else if (value !== null && typeof value === 'object' && !Array.isArray(value)) Object.assign(out, flattenLocale(value, full));
    }
    return out;
  };
  const zh = flattenLocale(dictionaries.zh);
  const en = flattenLocale(dictionaries.en);
  const zhKeys = Object.keys(zh).sort();
  const enKeys = Object.keys(en).sort();
  if (JSON.stringify(zhKeys) !== JSON.stringify(enKeys)) {
    fail('locale', `zh/en key sets differ: zh-only=[${zhKeys.filter((k) => !(k in en)).join(',')}] en-only=[${enKeys.filter((k) => !(k in zh)).join(',')}]`);
  }
  for (const locale of LOCALES) {
    const flat = locale === 'zh' ? zh : en;
    for (const [key, value] of Object.entries(flat)) {
      if (typeof value !== 'string' || value.trim() === '') fail(`locale/${locale}.json`, `key ${JSON.stringify(key)} must be a non-empty string`);
    }
  }
  for (const key of ['notice.approval.title', 'notice.choice.title', 'notice.input.title', 'notice.completed.title', 'notice.failed.title', 'notice.burst.title', 'notice.unknownSession']) {
    if (!(key in zh) || !(key in en)) fail('locale', `required key ${key} missing from zh/en`);
  }
  for (const key of ['notice.approval.title', 'notice.choice.title', 'notice.input.title', 'notice.completed.title', 'notice.failed.title']) {
    if (typeof zh[key] === 'string' && !zh[key].includes('{session}')) fail('locale/zh.json', `${key} must interpolate {session}`);
    if (typeof en[key] === 'string' && !en[key].includes('{session}')) fail('locale/en.json', `${key} must interpolate {session}`);
  }
}

/* ------------------------------------------------------------------ 4. package.json */

if (pkg.exports?.['./client'] !== './client.js') {
  fail('package.json', `exports["./client"] must be "./client.js", found ${JSON.stringify(pkg.exports?.['./client'])}`);
}
if (pkg.dsh?.client?.platform !== 'web') fail('package.json', 'dsh.client.platform must be "web"');
if (pkg.dsh?.client?.immediately !== true) fail('package.json', 'dsh.client.immediately must be true');
if (!Array.isArray(pkg.dsh?.client?.inject) || pkg.dsh.client.inject.length === 0) {
  fail('package.json', 'dsh.client.inject must list the host client packages that provide uiSession / uiWorkspace / locale / slots');
} else {
  for (const name of pkg.dsh.client.inject) {
    if (typeof name !== 'string' || !/^@deepseek-ai\/dsh-client-[a-z0-9-]+$/.test(name)) {
      fail('package.json', `dsh.client.inject entry ${JSON.stringify(name)} must be a host client package name`);
    }
  }
}
const files = Array.isArray(pkg.files) ? pkg.files : [];
for (const required of ['client.js', 'index.js', 'lib', 'locale', 'cordis.patch.yml']) {
  if (!files.includes(required)) fail('package.json', `files must include ${JSON.stringify(required)}`);
}
if (!existsSync(join(ROOT, 'cordis.patch.yml'))) fail('cordis.patch.yml', 'missing');
if (pkg.scripts?.build === undefined || pkg.scripts?.['check:client'] === undefined) fail('package.json', 'scripts.build and scripts["check:client"] must be defined');
if (pkg.devDependencies?.esbuild === undefined) fail('package.json', 'esbuild must be a devDependency');
for (const dep of ['react', 'react-dom', '@types/react']) {
  if (pkg.devDependencies?.[dep] === undefined) fail('package.json', `${dep} must be a devDependency (type check + SSR tests only; never bundled)`);
}
if (pkg.dependencies !== undefined && Object.keys(pkg.dependencies).length > 0) fail('package.json', 'the client half has no runtime npm dependencies; keep dependencies empty');

/* ------------------------------------------------------------------ report */

if (problems.length > 0) {
  for (const problem of problems) console.error(`check-client: ${problem}`);
  console.error(`check-client: FAIL (${problems.length} problem(s))`);
  process.exit(1);
}
console.log(`check:client OK (client.js ${Buffer.byteLength(bundle)} bytes, ${sources.length} TS/TSX files scanned, ${cssFiles.length} CSS files, ${cssRules} rules, 0 violations)`);
