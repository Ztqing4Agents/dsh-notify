#!/usr/bin/env node
/**
 * Static red-line gate for the Host half (zero dependencies, lexer based).
 *
 * Scope: `index.js` and every `.js` under `lib/` (the Pure ESM Host source; tests and
 * scripts are not shipped and are not scanned). Comments, string literals, template
 * literals and regex literals are tokenized out before matching, so a rule only fires
 * on real code — a comment mentioning a banned API is fine.
 *
 * Rules (AGENTS.md red lines, blueprint section 5):
 *   R1  no hard-coded CJK text in code or string literals (UI copy belongs to locale files)
 *   R2  no hard-coded colour values (hex, rgb()/rgba()/hsl()/hsla() literals)
 *   R3  no `any` type token (TypeScript `any`, JSDoc `{any}` / `@type {any}`, `: any`)
 *   R4  no `eval` / `new Function` / `Function(` constructor
 *   R5  no `innerHTML` / `outerHTML` / `dangerouslySetInnerHTML` / `insertAdjacentHTML` / `document.write`
 *   R6  no `@ts-nocheck` / `@ts-ignore`
 *   R7  no `MutationObserver` / `querySelector` / `querySelectorAll` / `getElementById` / `document.` DOM access
 *   R8  no `new Notification(` construction on the Host side (delivery is the renderer's job)
 *   R9  no `localStorage` / `sessionStorage` / `navigator.setAppBadge` access on the Host side
 *   R10 no `icon` option passed to a Notification constructor (`options.icon` / `icon:` inside a Notification call)
 *   R11 no external binary helper names (swift / powershell / pwsh / osascript / dbus-next / terminal-notifier)
 *       exempt: `lib/menubar.js` is the single macOS menu-bar module and legitimately
 *       names `osascript` to run the shipped JXA asset (`assets/menubar-darwin.js`) via
 *       `/usr/bin/osascript -l JavaScript`; the other helper names stay banned there too,
 *       and every other file stays strictly under R11.
 *   R12 `lib/shared/*` and other lib modules depend only on node built-ins and each other (no bare third-party imports)
 *   R13 no leftover `TODO` / `FIXME` / `XXX` markers
 *
 * Usage: node scripts/check-arch.mjs [--root <dir>] [--help]
 * Exit 0 when clean, exit 1 listing every violation as `<rel>:<line> [R#] <detail>`.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Parse `--root` / `--help` and return the package root to scan.
 * @returns {string} absolute root directory.
 */
function parseRoot() {
  const args = process.argv.slice(2);
  let rootArg = dirname(dirname(fileURLToPath(import.meta.url)));
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/check-arch.mjs [--root <dir>]');
      process.exit(0);
    }
    if (arg === '--root' && args[index + 1] && !args[index + 1].startsWith('--')) {
      rootArg = args[++index];
      continue;
    }
    console.error(arg === '--root' ? 'check-arch: --root needs a directory argument' : `check-arch: unknown argument ${JSON.stringify(arg)}`);
    process.exit(1);
  }
  const root = resolve(rootArg);
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    console.error(`check-arch: root directory does not exist or is not a directory: ${root}`);
    process.exit(1);
  }
  return root;
}

const ROOT = parseRoot();

/**
 * Recursively list `.js` files under a directory (missing directory → []).
 * @param {string} dir - absolute directory.
 * @returns {string[]} absolute file paths.
 */
function walk(dir) {
  if (!existsSync(dir)) return [];
  /** @type {string[]} */
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

/**
 * Lightweight lexer: drop comments and numbers, keep string / template / regex / word / punct tokens.
 * Template literal interpolations `${…}` are kept as code tokens inside the template.
 * @param {string} src - source text.
 * @returns {{tokens: {type: string, value: string, line: number}[], comments: {value: string, line: number}[]}} tokens and comments.
 */
function lex(src) {
  /** @type {{type: string, value: string, line: number}[]} */
  const tokens = [];
  /** @type {{value: string, line: number}[]} */
  const comments = [];
  let i = 0;
  let line = 1;
  /**
   * @param {string} type - token type.
   * @param {string} value - token text.
   * @param {number} at - 1-based line.
   */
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
        if (ch === '`' && src[j - 1] === undefined) break;
        if (ch === c) {
          j += 1;
          break;
        }
        if (c === '`' && ch === '$' && src[j + 1] === '{') {
          // Template interpolation: lex the expression as code until the matching '}'.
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

/** Files to scan: index.js plus every lib/**\/*.js. */
const files = [join(ROOT, 'index.js'), ...walk(join(ROOT, 'lib'))].filter((file) => existsSync(file)).sort((a, b) => relative(ROOT, a).localeCompare(relative(ROOT, b)));
if (files.length === 0) {
  console.error('check-arch: no files found (index.js / lib/**)');
  process.exit(1);
}

/** @type {string[]} */
const violations = [];
/**
 * @param {string} rel - relative file path.
 * @param {number} line - 1-based line.
 * @param {string} rule - rule id.
 * @param {string} detail - what matched.
 */
const hit = (rel, line, rule, detail) => violations.push(`${rel}:${line} [${rule}] ${detail}`);

const CJK = /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/;
const HEX_COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const COLOR_FN = /^(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\s*\(/i;
const BANNED_WORDS = new Set(['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'dangerouslySetInnerHTML', 'MutationObserver', 'querySelector', 'querySelectorAll', 'getElementById', 'getElementsByClassName', 'getElementsByTagName', 'localStorage', 'sessionStorage', 'eval']);
const BANNED_EXTERNALS = new Set(['swift', 'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe', 'osascript', 'dbus-next', 'terminal-notifier']);

/**
 * R11 exemptions: file (relative, posix) -> helper names allowed in that file only.
 * `lib/menubar.js` runs the shipped JXA asset through the macOS system `osascript`
 * interpreter (no compiled helper, no third-party binary); nothing else is exempt.
 * @type {Map<string, ReadonlySet<string>>}
 */
const R11_EXEMPT = new Map([['lib/menubar.js', new Set(['osascript'])]]);

for (const file of files) {
  const rel = relative(ROOT, file).split(sep).join('/');
  const text = readFileSync(file, 'utf8');
  const { tokens, comments } = lex(text);
  const allComments = comments.map((comment) => comment.value).join('\n');

  // R6 / R13: marker directives live in comments.
  // R3 (JSDoc side): `any` used as a type inside a `{...}` type expression or `any[]` / `: any`.
  for (const comment of comments) {
    for (const directive of ['@ts-nocheck', '@ts-ignore']) {
      if (comment.value.includes(directive)) hit(rel, comment.line, 'R6', `banned directive ${directive}`);
    }
    if (/\b(?:TODO|FIXME|XXX)\b/.test(comment.value)) hit(rel, comment.line, 'R13', 'leftover marker comment');
    for (const typeExpr of comment.value.match(/\{[^{}]*\}/g) ?? []) {
      if (/\bany\b/.test(typeExpr)) {
        hit(rel, comment.line, 'R3', `\`any\` type token in ${JSON.stringify(typeExpr.slice(0, 48))}`);
      }
    }
    if (/\bany\[\]|:\s*any\b|\bas\s+any\b/.test(comment.value)) hit(rel, comment.line, 'R3', '`any` type token in comment');
  }

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    const next = tokens[index + 1];
    const prev = tokens[index - 1];

    // R1: CJK anywhere in code or literals.
    if (token.type !== 'regex' && CJK.test(token.value)) hit(rel, token.line, 'R1', `CJK text in ${token.type}: ${JSON.stringify(token.value.slice(0, 24))}`);

    // R2: colour literals in strings/templates.
    if ((token.type === 'string' || token.type === 'template') && (HEX_COLOR.test(token.value) || COLOR_FN.test(token.value))) {
      hit(rel, token.line, 'R2', `hard-coded colour ${JSON.stringify(token.value.slice(0, 24))}`);
    }

    // R3: `any` type token (code or JSDoc comments).
    if (token.type === 'word' && token.value === 'any' && next && next.type === 'punct' && (next.value === ']' || next.value === '}' || next.value === '>' || next.value === ',')) {
      // `{any}` / `any[]` / `any,` / `any}` shapes only.
      const isTypePosition = prev && ((prev.type === 'punct' && prev.value === '{') || (prev.type === 'word' && ['as', 'is', 'keyof', 'typeof'].includes(prev.value)));
      if (isTypePosition) hit(rel, token.line, 'R3', '`any` type token');
    }
    if (token.type === 'word' && token.value === 'any' && next && next.type === 'punct' && next.value === '[' && tokens[index + 2]?.value === ']') {
      hit(rel, token.line, 'R3', '`any[]` type token');
    }

    // R4: eval / Function constructor.
    if (token.type === 'word' && token.value === 'eval') hit(rel, token.line, 'R4', 'eval');
    if (token.type === 'word' && token.value === 'Function' && next && next.type === 'punct' && next.value === '(') hit(rel, token.line, 'R4', 'Function constructor');

    // R5 / R7 / R9: banned DOM / storage identifiers in code.
    if (token.type === 'word' && BANNED_WORDS.has(token.value)) {
      const rule = ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'dangerouslySetInnerHTML'].includes(token.value) ? 'R5'
        : ['localStorage', 'sessionStorage'].includes(token.value) ? 'R9' : token.value === 'eval' ? 'R4' : 'R7';
      if (rule !== 'R4' || token.value !== 'eval') hit(rel, token.line, rule, `banned identifier ${token.value}`);
    }
    if (token.type === 'word' && token.value === 'document' && next && next.type === 'punct' && next.value === '.') hit(rel, token.line, 'R7', 'DOM document access');
    if (token.type === 'word' && token.value === 'navigator' && next && next.type === 'punct' && next.value === '.') hit(rel, token.line, 'R9', 'navigator access on Host');

    // R8 / R10: Notification construction with an icon option.
    if (token.type === 'word' && token.value === 'Notification' && prev && prev.type === 'word' && prev.value === 'new') {
      hit(rel, token.line, 'R8', 'Notification construction on Host');
    }
    if (token.type === 'word' && token.value === 'icon' && next && next.type === 'punct' && next.value === ':') {
      hit(rel, token.line, 'R10', 'icon option near Notification');
    }

    // R11: external binary helper names in string literals only.
    const r11Exempt = R11_EXEMPT.get(rel);
    if ((token.type === 'string' || token.type === 'template') && BANNED_EXTERNALS.has(token.value.trim().toLowerCase())
      && !(r11Exempt !== undefined && r11Exempt.has(token.value.trim().toLowerCase()))) {
      hit(rel, token.line, 'R11', `external helper ${JSON.stringify(token.value)}`);
    }

    // R12: no bare third-party imports.
    if (token.type === 'word' && (token.value === 'import' || token.value === 'from') && next) {
      let spec = null;
      if (next.type === 'string') spec = next.value;
      if (spec !== null && !spec.startsWith('./') && !spec.startsWith('../') && !spec.startsWith('node:')) {
        hit(rel, token.line, 'R12', `bare import ${JSON.stringify(spec)}`);
      }
    }
  }

  // R10 extra: `icon:` anywhere in a Notification building chain is caught above; a plain
  // settings/diagnostic key named `icon` is not expected on the Host side either, so any
  // remaining `icon:` property is reported by the token rule above.
  void allComments;
}

if (violations.length > 0) {
  for (const violation of violations) console.error(violation);
  console.error(`check-arch: FAIL (${violations.length} violation(s) in ${files.length} files)`);
  process.exit(1);
}
console.log(`check:arch OK (${files.length} files scanned, 0 violations)`);
