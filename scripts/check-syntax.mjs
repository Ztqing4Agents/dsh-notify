#!/usr/bin/env node
/**
 * Zero-dependency syntax gate: `node --check` over every node-executable source file:
 *   - `index.js`
 *   - `lib/**\/*.js`
 *   - `scripts/*.mjs`
 *   - `test/**\/*.js` (unit and route tests)
 *
 * Exit 0 when everything parses, exit 1 listing every offending file and its stderr.
 */
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

/**
 * Collect files under one directory recursively matching an extension.
 * @param {string} dir - absolute directory path.
 * @param {string} suffix - filename suffix, e.g. `.js` or `.mjs`.
 * @returns {string[]} absolute paths in directory order.
 */
function filesUnder(dir, suffix) {
  /** @type {readdirSync(dir, {withFileTypes: true})} */
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  /** @type {string[]} */
  const files = [];
  for (const entry of entries) {
    if (entry.name === 'node_modules') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...filesUnder(full, suffix));
    else if (entry.isFile() && entry.name.endsWith(suffix)) files.push(full);
  }
  return files;
}

const files = [
  join(ROOT, 'index.js'),
  ...filesUnder(join(ROOT, 'lib'), '.js'),
  ...filesUnder(join(ROOT, 'scripts'), '.mjs'),
  ...filesUnder(join(ROOT, 'test'), '.js'),
  ...filesUnder(join(ROOT, 'test'), '.mjs'),
].sort((left, right) => relative(ROOT, left).localeCompare(relative(ROOT, right)));

const failures = [];
for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (result.error !== undefined || result.status !== 0) {
    failures.push({ file: relative(ROOT, file), detail: result.error?.message ?? (result.stderr ?? '') });
  }
}

if (failures.length > 0) {
  for (const failure of failures) {
    console.error(`check-syntax: FAIL ${failure.file}`);
    if (failure.detail.trim() !== '') console.error(failure.detail.trimEnd());
  }
  process.exit(1);
}
console.log(`check:syntax OK (${files.length} files)`);
