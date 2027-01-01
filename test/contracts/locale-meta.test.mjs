/**
 * v0.2.2 locale `meta` contract: the plugin manifest name/description live in
 * `locale/{zh,en}.json` as a nested `meta` object (`meta.title` / `meta.description`),
 * are flattened into the client catalogue read by `createI18n`, and are enforced by the
 * `check-i18n` gate — including its defect sensitivity (verified on a temp copy of the
 * script + locale surface, so the repository files are never mutated).
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createI18n } from '../../src/client/shared/i18n.ts';

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const zh = JSON.parse(readFileSync(join(ROOT, 'locale', 'zh.json'), 'utf8'));
const en = JSON.parse(readFileSync(join(ROOT, 'locale', 'en.json'), 'utf8'));

/**
 * Flatten a parsed dictionary into the dotted string map (the same rule the gate and
 * the client catalogue use: nested objects fold to dotted keys, non-strings drop).
 * @param {Record<string, unknown>} raw - parsed locale JSON.
 * @param {string} [prefix] - dotted prefix of the current level.
 * @returns {Record<string, string>} flat key -> copy map.
 */
function flatten(raw, prefix = '') {
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    const full = prefix === '' ? key : `${prefix}.${key}`;
    if (typeof value === 'string') out[full] = value;
    else if (value !== null && typeof value === 'object' && !Array.isArray(value)) Object.assign(out, flatten(value, full));
  }
  return out;
}

/** Sorted `{placeholder}` names of one template string. */
const placeholders = (text) => [...text.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((match) => match[1]).sort().join(',');

test('locale meta: both locales carry a non-empty meta.title and meta.description', () => {
  for (const [locale, dict] of [['zh', zh], ['en', en]]) {
    assert.equal(typeof dict.meta, 'object', `${locale} has a top-level meta object`);
    assert.equal(dict.meta !== null && !Array.isArray(dict.meta), true, `${locale}.meta is a plain object`);
    for (const key of ['title', 'description']) {
      assert.equal(typeof dict.meta[key], 'string', `${locale} meta.${key} is a string`);
      assert.ok(dict.meta[key].trim().length > 0, `${locale} meta.${key} is non-empty`);
    }
  }
  // The nested block never shadows a flat key of the same name.
  assert.equal('meta.title' in zh, false, 'no flat meta.title key alongside the nested block');
  assert.equal('meta.title' in en, false);
  assert.equal('meta.description' in zh, false);
  assert.equal('meta.description' in en, false);
});

test('locale meta: zh and en carry the same flattened key set with aligned placeholders', () => {
  const zhFlat = flatten(zh);
  const enFlat = flatten(en);
  assert.deepEqual(Object.keys(zhFlat).sort(), Object.keys(enFlat).sort(), 'zh/en flattened key sets match');
  for (const key of ['meta.title', 'meta.description']) {
    assert.ok(key in zhFlat && key in enFlat, `${key} is present in both locales`);
    assert.equal(placeholders(zhFlat[key]), placeholders(enFlat[key]), `placeholders of ${key} align`);
  }
  for (const key of Object.keys(zhFlat)) {
    assert.equal(placeholders(zhFlat[key]), placeholders(enFlat[key]), `placeholders of ${key} align`);
  }
});

test('locale meta: createI18n reads the flattened meta.title / meta.description for both locales', () => {
  const zhT = createI18n('zh');
  const enT = createI18n('en');
  assert.equal(zhT('meta.title'), zh.meta.title);
  assert.equal(enT('meta.title'), en.meta.title);
  assert.equal(zhT('meta.description'), zh.meta.description);
  assert.equal(enT('meta.description'), en.meta.description);
  // The plugin name is a real translation, not the key or an empty string.
  assert.notEqual(enT('meta.title'), 'meta.title');
  assert.notEqual(enT('meta.title'), zh.meta.title, 'the English title is its own copy');
  // Flattening did not disturb the flat keys next to the meta block.
  assert.equal(enT('notice.unknownSession'), 'Untitled session');
  assert.equal(zhT('notice.unknownSession'), '未命名会话');
});

test('check:i18n passes on the shipped locale files', () => {
  const run = spawnSync(process.execPath, [join(ROOT, 'scripts', 'check-i18n.mjs')], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(run.status, 0, `check-i18n must exit 0:\n${run.stdout}\n${run.stderr}`);
  assert.match(run.stdout, /check:i18n OK/);
});

/**
 * Build a temp copy of the i18n gate surface (the script derives its ROOT from its own
 * location, so a copy under `<tmp>/scripts/` checks `<tmp>/locale/` + `<tmp>/src/client/`).
 * @returns {string} temp root.
 */
function gateFixture() {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-notify-i18n-'));
  for (const rel of ['scripts/check-i18n.mjs', 'locale', 'src/client']) {
    cpSync(join(ROOT, rel), join(tmp, rel), { recursive: true });
  }
  return tmp;
}

/** Run the gate script copied into a fixture root. */
function runGate(root) {
  return spawnSync(process.execPath, [join(root, 'scripts', 'check-i18n.mjs')], { cwd: root, encoding: 'utf8' });
}

/** Read / write one locale dictionary inside a fixture root. */
function readLocale(root, locale) {
  return JSON.parse(readFileSync(join(root, 'locale', `${locale}.json`), 'utf8'));
}
function writeLocale(root, locale, dict) {
  writeFileSync(join(root, 'locale', `${locale}.json`), `${JSON.stringify(dict, null, 2)}\n`);
}

test('check:i18n is defect-sensitive: a missing/empty meta key or a placeholder drift turns the gate red', () => {
  const tmp = gateFixture();
  try {
    // Baseline: the untouched copy is green.
    const clean = runGate(tmp);
    assert.equal(clean.status, 0, `the fixture copy must start green:\n${clean.stdout}\n${clean.stderr}`);

    // 1. A missing meta.description fails.
    const missing = readLocale(tmp, 'zh');
    delete missing.meta.description;
    writeLocale(tmp, 'zh', missing);
    const missingRun = runGate(tmp);
    assert.equal(missingRun.status, 1, 'a missing meta.description fails the gate');
    assert.match(missingRun.stderr, /meta\.description must be a non-empty string/);

    // 2. An empty (whitespace) meta.title fails.
    const blank = readLocale(tmp, 'zh');
    blank.meta.title = '   ';
    writeLocale(tmp, 'zh', blank);
    const blankRun = runGate(tmp);
    assert.equal(blankRun.status, 1, 'a blank meta.title fails the gate');
    assert.match(blankRun.stderr, /meta\.title must be a non-empty string/);

    // Restore zh, then inject a placeholder drift into en.meta.description.
    writeLocale(tmp, 'zh', JSON.parse(readFileSync(join(ROOT, 'locale', 'zh.json'), 'utf8')));
    const drifted = readLocale(tmp, 'en');
    drifted.meta.description = `${drifted.meta.description} {count}`;
    writeLocale(tmp, 'en', drifted);
    const driftRun = runGate(tmp);
    assert.equal(driftRun.status, 1, 'a placeholder drift in meta.description fails the gate');
    assert.match(driftRun.stderr, /"meta\.description" placeholders differ/);

    // Restore en, then add an unknown key inside meta.
    writeLocale(tmp, 'en', JSON.parse(readFileSync(join(ROOT, 'locale', 'en.json'), 'utf8')));
    const extra = readLocale(tmp, 'en');
    extra.meta.author = 'Ztqing';
    writeLocale(tmp, 'en', extra);
    const extraRun = runGate(tmp);
    assert.equal(extraRun.status, 1, 'an unknown meta key fails the gate');
    assert.match(extraRun.stderr, /meta\.author is not an allowed meta key/);

    // Restore en, then make meta a plain string instead of an object.
    const scalar = readLocale(tmp, 'en');
    scalar.meta = 'Native Notifications';
    writeLocale(tmp, 'en', scalar);
    const scalarRun = runGate(tmp);
    assert.equal(scalarRun.status, 1, 'a non-object meta fails the gate');
    assert.match(scalarRun.stderr, /meta must be an object carrying title and description/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
