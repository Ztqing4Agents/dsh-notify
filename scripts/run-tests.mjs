#!/usr/bin/env node
/**
 * Stable test entry shared by `npm test`.
 *
 * Recursively collects `test/**\/*.test.js` (unit and routes) and
 * `test/**\/*.test.mjs` (client, imports the TypeScript modules under `src/client/**`
 * directly through Node's native type stripping), skipping dot directories,
 * `node_modules`, `fixtures` and `helpers`, sorting by POSIX relative path, and
 * spawning `node --test` with explicit file paths — stable across shells and Node
 * versions that do not expand globs themselves.
 *
 * Extra arguments (for example `--experimental-test-coverage`, or a name
 * pattern `--test-name-pattern=tracker`) are forwarded before the file list.
 */
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const TEST_ROOT = join(ROOT, 'test');
const SKIP_DIRS = new Set(['node_modules', 'fixtures', 'helpers']);

/**
 * Collect test files under one directory, recursively.
 * @param {string} dir - absolute directory.
 * @param {Array<{abs: string, rel: string}>} out - collected files.
 * @returns {void}
 */
function walk(dir, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
      walk(abs, out);
    } else if (entry.isFile() && (entry.name.endsWith('.test.js') || entry.name.endsWith('.test.mjs'))) {
      out.push({ abs, rel: relative(ROOT, abs).split(sep).join('/') });
    }
  }
}

const collected = [];
try {
  walk(TEST_ROOT, collected);
} catch (error) {
  console.error(`run-tests: cannot read test/: ${error?.message ?? error}`);
  process.exit(1);
}
const files = collected
  .sort((left, right) => (left.rel < right.rel ? -1 : left.rel > right.rel ? 1 : 0))
  .map((entry) => entry.abs);

if (files.length === 0) {
  console.error('run-tests: no test files found in test/');
  process.exit(1);
}

const result = spawnSync(process.execPath, ['--test', ...process.argv.slice(2), ...files], {
  cwd: ROOT,
  stdio: 'inherit',
});
if (result.error !== undefined) {
  console.error(`run-tests: failed to spawn node --test: ${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
