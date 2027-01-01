#!/usr/bin/env node
/**
 * i18n gate for the client half.
 *
 *   1. `locale/zh.json` and `locale/en.json` exist, parse as flat string maps plus the
 *      standard top-level `meta` object (`meta.title` / `meta.description`, both required
 *      non-empty strings), carry the IDENTICAL key set, no empty value, and the same
 *      `{placeholder}` set per key;
 *   2. every `t('literal')` (and `labelKey: 'literal'` / `relay: 'literal'` tables used by
 *      the settings page) resolves to an existing key; dynamic keys built as
 *      `` `settings.diag.phase.${phase}` `` are covered by an explicit prefix list below;
 *   3. no hard-coded CJK text anywhere under `src/client/**\/*.{ts,tsx,css}` (comments
 *      included) — every user-visible string lives in locale/*.json.
 *
 * Zero dependencies. Usage: node scripts/check-i18n.mjs (exit 0 clean, 1 listing problems).
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const problems = [];
const fail = (where, detail) => problems.push(`${where}: ${detail}`);

const CJK = /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/;
const LOCALES = ['zh', 'en'];
/** The plugin manifest `meta` object: the only allowed nested block, and its required keys. */
const META_KEYS = ['title', 'description'];

/** Dynamic key prefixes whose full key set is enumerated below. */
const DYNAMIC_PREFIXES = {
  'settings.diag.permission.': ['granted', 'denied', 'default', 'unsupported'],
  'settings.diag.phase.': ['idle', 'polling', 'connected', 'reconnecting'],
  'settings.diag.role.': ['leader', 'follower', 'stopped'],
  'settings.kind.': ['approval', 'choice', 'input', 'completed', 'failed'],
  'settings.reason.': ['disabled', 'kind-off', 'muted', 'subagent-muted', 'policy-never', 'policy-other-session-current', 'policy-background-active', 'notification-unavailable', 'permission-denied'],
  'settings.events.': ['approval', 'question', 'completed', 'failed'],
};

/** Placeholders of a template string, sorted. */
function placeholders(text) {
  return [...text.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]).sort();
}

const dictionaries = {};
for (const locale of LOCALES) {
  const path = join(ROOT, 'locale', `${locale}.json`);
  if (!existsSync(path)) {
    fail(`locale/${locale}.json`, 'missing');
    continue;
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    fail(`locale/${locale}.json`, `invalid JSON: ${error?.message ?? error}`);
    continue;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    fail(`locale/${locale}.json`, 'must be a flat JSON object with an optional top-level meta object');
    continue;
  }
  /** Flattened `key -> copy` view: nested `meta.*` entries join the flat dotted keys. */
  /** @type {Record<string, string>} */
  const flat = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (key === 'meta') {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        fail(`locale/${locale}.json`, 'meta must be an object carrying title and description');
        continue;
      }
      for (const metaKey of Object.keys(value)) {
        if (!META_KEYS.includes(metaKey)) fail(`locale/${locale}.json`, `meta.${metaKey} is not an allowed meta key (allowed: ${META_KEYS.join(', ')})`);
      }
      for (const metaKey of META_KEYS) {
        const metaValue = value[metaKey];
        if (typeof metaValue !== 'string' || metaValue.trim() === '') {
          fail(`locale/${locale}.json`, `meta.${metaKey} must be a non-empty string`);
          continue;
        }
        flat[`meta.${metaKey}`] = metaValue;
      }
      continue;
    }
    if (typeof value !== 'string' || value.trim() === '') fail(`locale/${locale}.json`, `key ${JSON.stringify(key)} must be a non-empty string`);
    else flat[key] = value;
  }
  dictionaries[locale] = flat;
  // JSON.parse silently keeps the last duplicate; scan the raw text so a repeated key fails loudly.
  // Keys inside the `meta` block are tracked as `meta.<key>` so they never collide with flat keys.
  const raw = readFileSync(path, 'utf8');
  const seen = new Set();
  let inMeta = false;
  for (const line of raw.split('\n')) {
    if (/^\s*"meta"\s*:\s*\{/.test(line)) {
      inMeta = true;
      continue;
    }
    if (inMeta && /^\s*\}/.test(line)) {
      inMeta = false;
      continue;
    }
    const match = /^\s*"([^"]+)"\s*:/.exec(line);
    if (match === null) continue;
    const key = inMeta ? `meta.${match[1]}` : match[1];
    if (seen.has(key)) fail(`locale/${locale}.json`, `duplicate key ${JSON.stringify(key)}`);
    seen.add(key);
  }
}

if (dictionaries.zh && dictionaries.en) {
  const zh = dictionaries.zh;
  const en = dictionaries.en;
  const zhKeys = Object.keys(zh).sort();
  const enKeys = Object.keys(en).sort();
  for (const key of zhKeys) if (!(key in en)) fail('locale', `key ${JSON.stringify(key)} exists in zh but not in en`);
  for (const key of enKeys) if (!(key in zh)) fail('locale', `key ${JSON.stringify(key)} exists in en but not in zh`);
  for (const key of zhKeys) {
    if (!(key in en)) continue;
    if (typeof zh[key] !== 'string' || typeof en[key] !== 'string') continue;
    const a = placeholders(zh[key]).join(',');
    const b = placeholders(en[key]).join(',');
    if (a !== b) fail('locale', `key ${JSON.stringify(key)} placeholders differ: zh={${a}} en={${b}}`);
  }
  console.log(`check-i18n: ${zhKeys.length} keys in both zh and en, placeholders aligned`);

  // Static keys referenced as t('...') across the client sources.
  const clientDir = join(ROOT, 'src', 'client');
  const files = [];
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && /\.(?:ts|tsx|css)$/.test(entry.name)) files.push(full);
    }
  };
  walk(clientDir);
  files.sort();
  const referenced = new Set();
  for (const file of files) {
    const rel = relative(ROOT, file).split(sep).join('/');
    const text = readFileSync(file, 'utf8');
    // CJK anywhere (comments, strings, JSX text, CSS).
    text.split('\n').forEach((lineText, index) => {
      if (CJK.test(lineText)) fail(rel, `line ${index + 1}: hard-coded CJK text (move it to locale/*.json)`);
    });
    if (!/\.(?:ts|tsx)$/.test(file)) continue;
    const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/[^\n]*/g, '$1');
    // Direct translator calls: t('key') / translate('key').
    for (const match of code.matchAll(/\bt\(\s*['"]([^'"]+)['"]/g)) referenced.add(match[1]);
    // Key tables: labelKey: 'settings.x' (also relayKey / hintKey).
    for (const match of code.matchAll(/\b(?:labelKey|hintKey|titleKey)\s*:\s*['"]([^'"]+)['"]/g)) referenced.add(match[1]);
    // Fixed template keys: `settings.kind.${...}` style — checked against DYNAMIC_PREFIXES.
    for (const match of code.matchAll(/`([A-Za-z][A-Za-z0-9_.-]*\.)\$\{/g)) {
      const prefix = match[1];
      const allowed = DYNAMIC_PREFIXES[prefix];
      if (allowed === undefined) {
        fail(rel, `dynamic locale key prefix ${JSON.stringify(prefix)} is not enumerated in check-i18n DYNAMIC_PREFIXES`);
      } else {
        for (const suffix of allowed) referenced.add(`${prefix}${suffix}`);
      }
    }
  }
  for (const key of referenced) {
    if (!(key in zh)) fail('locale', `referenced key ${JSON.stringify(key)} is missing from locale/zh.json`);
  }
  console.log(`check-i18n: ${referenced.size} referenced keys resolved, ${files.length} source files scanned for CJK`);
}

if (problems.length > 0) {
  for (const problem of problems) console.error(`check-i18n: ${problem}`);
  console.error(`check-i18n: FAIL (${problems.length} problem(s))`);
  process.exit(1);
}
console.log('check:i18n OK');
