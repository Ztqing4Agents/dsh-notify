/**
 * v0.2.2 locale `meta` contract: the plugin manifest name/description live in
 * `locale/{zh,en}.json` as a nested `meta` object (`meta.title` / `meta.description`)
 * and are flattened into the client catalogue read by `createI18n`.
 *
 * Key-set parity, placeholder alignment and the gate's defect sensitivity belong to
 * `scripts/check-i18n.mjs`; this file keeps only the `meta` shape and its catalogue read.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createI18n } from '../../src/client/shared/i18n.ts';

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const zh = JSON.parse(readFileSync(join(ROOT, 'locale', 'zh.json'), 'utf8'));
const en = JSON.parse(readFileSync(join(ROOT, 'locale', 'en.json'), 'utf8'));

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
