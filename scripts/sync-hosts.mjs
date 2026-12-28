#!/usr/bin/env node
/**
 * `check:hosts` — verify that `package.json` agrees with `scripts/hosts.mjs`.
 *
 * Checks:
 *   1. `engines.dsh` is exactly `peerRange`;
 *   2. every `@deepseek-ai/dsh-*` peer (when declared) carries the same range;
 *   3. `developmentHost` is listed in `supportedHosts`, and `supportedHosts` is ascending and
 *      covered by `peerRange` (a simple tuple comparison, no semver dependency).
 *
 * Exit 0 when consistent, exit 1 with an explicit diff otherwise. `--write` rewrites
 * `engines.dsh` (and host peers) from `hosts.mjs`; the default is check-only.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { developmentHost, peerRange, supportedHosts } from './hosts.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PKG_PATH = join(ROOT, 'package.json');

/**
 * Parse a `major.minor.patch[-prerelease]` version into comparable parts.
 * @param {string} value - version text.
 * @returns {{core: number[], pre: string|undefined}|null} parsed version.
 */
function parse(value) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(value);
  if (match === null) return null;
  return { core: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] };
}

/**
 * Whether `version` falls inside `<lower> <upper` where the lower bound is `X.Y.Z-0`.
 * @param {string} version - candidate version.
 * @param {number[]} lower - lower bound core tuple.
 * @param {number[]} upper - exclusive upper bound core tuple.
 * @returns {boolean} true when covered.
 */
function covered(version, lower, upper) {
  const parsed = parse(version);
  if (parsed === null) return false;
  for (let index = 0; index < 3; index += 1) {
    const bound = /** @type {number} */ (lower[index]);
    if (parsed.core[index] !== bound) return /** @type {number} */ (parsed.core[index]) > bound;
  }
  // Equal core to the lower bound: the lower bound is a prerelease of that core, so every
  // prerelease and the release itself are admitted.
  const upperParsed = upper;
  for (let index = 0; index < 3; index += 1) {
    if (parsed.core[index] !== upperParsed[index]) return /** @type {number} */ (parsed.core[index]) < upperParsed[index];
  }
  return false;
}

const argv = process.argv.slice(2);
const write = argv.includes('--write');
const unknown = argv.filter((arg) => arg !== '--write');
if (unknown.length > 0) {
  console.error(`sync-hosts: unknown argument(s): ${unknown.join(' ')}`);
  process.exit(2);
}

const raw = readFileSync(PKG_PATH, 'utf8');
/** @type {Record<string, any>} */
const pkg = JSON.parse(raw);
const problems = [];

const actualRange = pkg?.engines?.dsh;
if (actualRange !== peerRange) {
  problems.push(`engines.dsh: expected ${JSON.stringify(peerRange)}, found ${JSON.stringify(actualRange)}`);
  if (write) {
    pkg.engines = { ...(pkg.engines ?? {}), dsh: peerRange };
  }
}

const peers = pkg?.peerDependencies ?? {};
for (const [name, range] of Object.entries(peers)) {
  if (!name.startsWith('@deepseek-ai/dsh-')) continue;
  if (range !== peerRange) {
    problems.push(`peerDependencies["${name}"]: expected ${JSON.stringify(peerRange)}, found ${JSON.stringify(range)}`);
    if (write) peers[name] = peerRange;
  }
}

const rangeMatch = /^>=(\d+)\.(\d+)\.(\d+)-0 <(\d+)\.(\d+)\.(\d+)-0$/.exec(peerRange);
if (rangeMatch === null) {
  console.error(`sync-hosts: FAIL host range is not in ">=X.Y.Z-0 <A.B.C-0" form: ${JSON.stringify(peerRange)}`);
  process.exit(1);
}
const lower = rangeMatch.slice(1, 4).map(Number);
const upper = rangeMatch.slice(4, 7).map(Number);
if (!supportedHosts.includes(developmentHost)) {
  problems.push(`developmentHost ${JSON.stringify(developmentHost)} is not listed in supportedHosts`);
}
const sorted = [...supportedHosts].sort((left, right) => {
  const a = parse(left);
  const b = parse(right);
  if (a === null || b === null) return 0;
  for (let index = 0; index < 3; index += 1) {
    if (a.core[index] !== b.core[index]) return /** @type {number} */ (a.core[index]) - /** @type {number} */ (b.core[index]);
  }
  if (a.pre === b.pre) return 0;
  if (a.pre === undefined) return 1;
  if (b.pre === undefined) return -1;
  return a.pre < b.pre ? -1 : 1;
});
if (sorted.join(',') !== supportedHosts.join(',')) {
  problems.push(`supportedHosts must be ascending: ${supportedHosts.join(', ')}`);
}
for (const host of supportedHosts) {
  if (!covered(host, lower, upper)) problems.push(`supportedHosts entry ${JSON.stringify(host)} is outside ${peerRange}`);
}

if (problems.length > 0) {
  if (write) {
    writeFileSync(PKG_PATH, `${JSON.stringify(pkg, null, 2)}\n`);
    console.log(`sync-hosts: rewrote package.json from scripts/hosts.mjs (${problems.length} drift item(s) fixed)`);
    process.exit(0);
  }
  for (const problem of problems) console.error(`sync-hosts: FAIL ${problem}`);
  process.exit(1);
}
console.log(`check:hosts OK (peerRange=${peerRange}, developmentHost=${developmentHost}, supportedHosts=${supportedHosts.join(',')})`);
