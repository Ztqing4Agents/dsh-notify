#!/usr/bin/env node
/**
 * Client-half static gate (zero dependencies, lexer based).
 *
 * Answers these questions in order; each is a way the client half could violate the
 * architecture red lines (AGENTS.md) or stop being deliverable:
 *   1. bundle matches sources - rebuild and compare byte for byte, so "edited the
 *      source, forgot to build" fails here instead of in a browser;
 *   2. bundle shape - registers itself under the package name as a single
 *      self-contained file with a `__ModuleLoader__.load` wrapper, and carries none
 *      of the forbidden runtime constructs (Node require, eval, HTML sinks, DOM
 *      observers, interval timers, Notification `icon`);
 *   3. source red lines for `src/client/**\/*.ts`:
 *        C1 no hard-coded CJK text anywhere, comments included (all copy lives in locale/*.json)
 *        C2 no hard-coded colour values (hex / rgb() / hsl() literals)
 *        C3 no `any` type token
 *        C4 no eval / new Function / innerHTML / outerHTML / insertAdjacentHTML /
 *           dangerouslySetInnerHTML / MutationObserver
 *        C5 no @ts-nocheck / @ts-ignore / @ts-expect-error
 *        C6 no property key named `icon` (Notification options are exactly body, tag,
 *           renotify, silent) and every `new <Ctor>(...)` constructor call takes either
 *           no options or an inline object literal with no spread and no `icon` key
 *        C7 no setInterval (zero background timers; activity/idle is decision-time only)
 *        C8 DOM query / mutation APIs are not used at all
 *        C9 localStorage / sessionStorage / setAppBadge / clearAppBadge accesses sit
 *           inside a `try { ... }` block (except the NavigatorLike type declaration)
 *       C10 locale dictionaries carry identical key sets and no empty values
 *   4. package.json - exports["./client"], dsh.client.{platform,immediately,inject},
 *      files includes client.js + locale, cordis.patch.yml present;
 *      every dsh.client.inject package is a real @deepseek-ai client package name.
 *
 * Usage: node scripts/check-client.mjs
 * Exit 0 when clean, 1 listing every violation as `<rel>:<line> [C#] <detail>`.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildStable, OUTPUT, ROOT } from './build-client.mjs';

/** Collected failures, printed together. */
const problems = [];
/**
 * Record one problem.
 * @param {string} where - file or subject.
 * @param {string} detail - what failed.
 */
const fail = (where, detail) => problems.push(`${where}: ${detail}`);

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

const wrapperHeader = 'window.__ModuleLoader__.load({';
if (!bundle.startsWith(wrapperHeader)) fail('client.js', `must start with ${wrapperHeader}`);
if (!bundle.includes(`\tid: ${JSON.stringify(pkg.name)},`)) fail('client.js', `must register under id ${JSON.stringify(pkg.name)}`);
if (!bundle.includes('\tfactory: (require) => {')) fail('client.js', 'missing factory wrapper');
if (!bundle.trimEnd().endsWith('});')) fail('client.js', 'missing closing wrapper lines');
if (!bundle.includes('\t\treturn module.exports;')) fail('client.js', 'factory must return module.exports');

const BANNED_BUNDLE = [
  [/\brequire\s*\(/, 'require( call in a self-contained bundle'],
  [/node:/, 'node: builtin reference'],
  [/\beval\s*\(/, 'eval( in bundle'],
  [/\bnew Function\b/, 'new Function in bundle'],
  [/innerHTML/, 'innerHTML in bundle'],
  [/dangerouslySetInnerHTML/, 'dangerouslySetInnerHTML in bundle'],
  [/MutationObserver/, 'MutationObserver in bundle'],
  [/\bsetInterval\b/, 'setInterval in bundle'],
  [/\bicon\b/, 'icon identifier/key in bundle (Notification options must not carry icon)'],
];
for (const [pattern, detail] of BANNED_BUNDLE) {
  if (pattern.test(bundle)) fail('client.js', detail);
}

/* ------------------------------------------------------------------ 3. source red lines */

/**
 * Recursively list `.ts` files under a directory (missing directory -> []).
 * @param {string} dir - absolute directory.
 * @returns {string[]} absolute paths.
 */
function walkTs(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTs(full));
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

/**
 * Lightweight TS lexer: comments recorded separately; strings / templates / regexes
 * kept as tokens so code rules only fire on real code.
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
    const regexOk = !prev || (prev.type === 'punct' && !')]}'.includes(prev.value)) || (prev.type === 'word' && REGEX_OK_WORDS.has(prev.value));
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
const sources = walkTs(CLIENT_DIR).sort((a, b) => relative(ROOT, a).localeCompare(relative(ROOT, b)));
if (sources.length === 0) fail('src/client', 'no TypeScript sources found');

const CJK = /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/;
const HEX_COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const COLOR_FN = /^(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\s*\(/i;
const BANNED_CODE_WORDS = new Set(['eval', 'innerHTML', 'outerHTML', 'insertAdjacentHTML', 'dangerouslySetInnerHTML', 'MutationObserver', 'setInterval', 'querySelector', 'querySelectorAll', 'getElementById', 'getElementsByClassName', 'getElementsByTagName', 'createElement', 'appendChild', 'removeChild', 'setAttribute', 'insertAdjacentElement', 'insertAdjacentText']);
const TRY_GUARDED = new Set(['localStorage', 'sessionStorage', 'setAppBadge', 'clearAppBadge']);
const NOTIFICATION_OPTION_KEYS = new Set(['body', 'tag', 'renotify', 'silent']);

/**
 * Index of the token closing the bracket opened at `open`.
 * @param {{value: string}[]} tokens - token list.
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
  const rel = relative(ROOT, file).split(sep).join('/');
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

    // C2: colour literals in strings/templates.
    if ((token.type === 'string' || token.type === 'template') && (HEX_COLOR.test(token.value.trim()) || COLOR_FN.test(token.value.trim()))) {
      fail(rel, `[C2] line ${token.line}: hard-coded colour ${JSON.stringify(token.value.slice(0, 24))}`);
    }

    // C3: `any` as a type token (not the English word in a comment or a string).
    if (token.type === 'word' && token.value === 'any') {
      const prevPunct = prev?.type === 'punct' ? prev.value : '';
      const nextPunct = next?.type === 'punct' ? next.value : '';
      const typeContext = prevPunct === ':' || prevPunct === '<' || prevPunct === '|' || prevPunct === '&'
        || (prev?.type === 'word' && ['as', 'is', 'keyof', 'typeof'].includes(prev.value))
        || nextPunct === '>' || nextPunct === ']' || nextPunct === ',' || nextPunct === ')' || nextPunct === ';';
      if (typeContext) fail(rel, `[C3] line ${token.line}: \`any\` type token`);
    }

    // C4 / C7 / C8: banned identifiers.
    if (token.type === 'word' && BANNED_CODE_WORDS.has(token.value)) {
      fail(rel, `[C4] line ${token.line}: banned identifier ${token.value}`);
    }
    if (token.type === 'word' && token.value === 'Function' && next?.value === '(') {
      fail(rel, `[C4] line ${token.line}: Function constructor`);
    }
    if (token.type === 'word' && token.value === 'Function' && prev?.type === 'word' && prev.value === 'new') {
      fail(rel, `[C4] line ${token.line}: new Function`);
    }

    // C6: `icon` must never appear as a property key in client sources.
    if ((token.type === 'word' || token.type === 'string') && token.value === 'icon' && next?.type === 'punct' && next.value === ':') {
      fail(rel, `[C6] line ${token.line}: property key \`icon\` is forbidden in the client half`);
    }

    // C6: every `new <Ident>(` call: no `new Notification(`, and a second argument, when
    // present, must be an inline object literal without spread whose keys are exactly
    // the four allowed Notification option keys (or a documented non-options literal).
    if (token.type === 'word' && token.value === 'new' && next?.type === 'word') {
      const callee = next.value;
      const open = index + 2;
      if (tokens[open]?.type === 'punct' && tokens[open].value === '(') {
        if (callee === 'Notification') fail(rel, `[C6] line ${token.line}: construct Notification through the injected resolver, not directly`);
        const close = matchBracket(tokens, open);
        if (close > 0) {
          // Split top-level arguments.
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
          // Options-shape rule applies to notification constructors (named ...Notification
          // or a constructor injected under a `...Ctor` name); other classes' arguments
          // are ordinary constructor parameters.
          const isNotificationCtor = /Notification$/.test(callee) || /Ctor$/.test(callee);
          if (isNotificationCtor && args.length >= 2) {
            const [argStart, argEnd] = args[1];
            const isObjectLiteral = tokens[argStart]?.type === 'punct' && tokens[argStart].value === '{' && matchBracket(tokens, argStart) === argEnd;
            if (!isObjectLiteral) {
              // A variable / expression building options is not reviewable by this gate.
              fail(rel, `[C6] line ${token.line}: options of \`new ${callee}\` must be an inline object literal so the icon red line is provable`);
            } else {
              // Collect top-level keys of the object literal.
              let d = 0;
              for (let k = argStart + 1; k < argEnd; k += 1) {
                const tk = tokens[k];
                if (tk.type === 'punct' && '({['.includes(tk.value)) d += 1;
                else if (tk.type === 'punct' && ')}]'.includes(tk.value)) d -= 1;
                else if (d === 0 && tk.type === 'punct' && tk.value === '.' && tokens[k + 1]?.value === '.' && tokens[k + 2]?.value === '.') {
                  fail(rel, `[C6] line ${tk.line}: spread in options of \`new ${callee}\` hides the option keys`);
                } else if (d === 0 && (tk.type === 'word' || tk.type === 'string') && tokens[k + 1]?.value === ':' && (k - 1 === argStart || tokens[k - 1]?.value === ',')) {
                  if (tk.value !== 'icon' && !NOTIFICATION_OPTION_KEYS.has(tk.value)) {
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
  const zhKeys = Object.keys(dictionaries.zh).sort();
  const enKeys = Object.keys(dictionaries.en).sort();
  if (JSON.stringify(zhKeys) !== JSON.stringify(enKeys)) {
    fail('locale', `zh/en key sets differ: zh=[${zhKeys.join(',')}] en=[${enKeys.join(',')}]`);
  }
  for (const locale of LOCALES) {
    for (const [key, value] of Object.entries(dictionaries[locale])) {
      if (typeof value !== 'string' || value.trim() === '') fail(`locale/${locale}.json`, `key ${JSON.stringify(key)} must be a non-empty string`);
    }
  }
  for (const key of ['notice.approval.title', 'notice.choice.title', 'notice.input.title', 'notice.completed.title', 'notice.failed.title', 'notice.burst.title', 'notice.unknownSession']) {
    if (!(key in dictionaries.zh) || !(key in dictionaries.en)) fail('locale', `required key ${key} missing from zh/en`);
  }
  // The formatted title keys must interpolate the session name / count placeholder.
  for (const key of ['notice.approval.title', 'notice.choice.title', 'notice.input.title', 'notice.completed.title', 'notice.failed.title']) {
    if (typeof dictionaries.zh[key] === 'string' && !dictionaries.zh[key].includes('{session}')) fail('locale/zh.json', `${key} must interpolate {session}`);
    if (typeof dictionaries.en[key] === 'string' && !dictionaries.en[key].includes('{session}')) fail('locale/en.json', `${key} must interpolate {session}`);
  }
  if (typeof dictionaries.zh['notice.burst.title'] === 'string' && !dictionaries.zh['notice.burst.title'].includes('{count}')) fail('locale/zh.json', 'notice.burst.title must interpolate {count}');
  if (typeof dictionaries.en['notice.burst.title'] === 'string' && !dictionaries.en['notice.burst.title'].includes('{count}')) fail('locale/en.json', 'notice.burst.title must interpolate {count}');
}

/* ------------------------------------------------------------------ 4. package.json */

if (pkg.exports?.['./client'] !== './client.js') {
  fail('package.json', `exports["./client"] must be "./client.js", found ${JSON.stringify(pkg.exports?.['./client'])}`);
}
if (pkg.dsh?.client?.platform !== 'web') fail('package.json', 'dsh.client.platform must be "web"');
if (pkg.dsh?.client?.immediately !== true) fail('package.json', 'dsh.client.immediately must be true');
if (!Array.isArray(pkg.dsh?.client?.inject) || pkg.dsh.client.inject.length === 0) {
  fail('package.json', 'dsh.client.inject must list the host client packages that provide uiSession / uiWorkspace / locale');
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

// Only the whitelisted browser artifacts may sit at the package root.
if (existsSync(join(ROOT, 'client.js')) && !statSync(join(ROOT, 'client.js')).isFile()) fail('client.js', 'must be a single file');
for (const extra of ['client.js.map', 'client.mjs', 'client.cjs']) {
  if (existsSync(join(ROOT, extra))) fail(extra, 'only client.js is allowed as the browser bundle');
}

/* ------------------------------------------------------------------ report */

if (problems.length > 0) {
  for (const problem of problems) console.error(`check-client: ${problem}`);
  console.error(`check-client: FAIL (${problems.length} problem(s))`);
  process.exit(1);
}
console.log(`check:client OK (client.js ${Buffer.byteLength(bundle)} bytes, ${sources.length} TS files scanned, 0 violations)`);
