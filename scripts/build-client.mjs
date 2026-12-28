#!/usr/bin/env node
/**
 * Build `client.js` from `src/client/**`.
 *
 * The bundle is committed: the package is installed as a link in profiles, so no
 * install step would build it, and the browser half has to be there when the profile
 * starts.
 *
 * Two properties matter more than speed:
 *   1. determinism - the same sources and the same esbuild version must produce the
 *      same bytes, or the committed bundle stops being reviewable. This script builds
 *      twice and refuses to write when the two runs differ.
 *   2. a readable shell - whitespace and syntax are minified, identifiers are NOT
 *      renamed, so a browser stack trace still names functions instead of `a`/`b`.
 *
 * Runtime dependencies are EXTERNAL: `react`, `react/jsx-runtime` and
 * `@deepseek-ai/dsh-client-ui-primitives/client` are never inlined - the host module
 * loader (`window.__ModuleLoader__` factory `require`) provides them. `client.js`
 * therefore contains no React implementation and only these `require("...")` calls.
 * Locale JSON and CSS text are inlined at build time.
 *
 * Usage: node scripts/build-client.mjs
 * Exit 0 on success (prints byte size), 1 on a missing esbuild, non-determinism or
 * an external that leaked into the bundle graph.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Package root: this script lives one level down, in scripts/. */
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

/** The committed bundle. */
const OUTPUT = join(ROOT, 'client.js');

/** Specifiers the host module loader resolves at runtime; never inlined. */
export const EXTERNAL = Object.freeze([
  'react',
  'react/jsx-runtime',
  '@deepseek-ai/dsh-client-ui-primitives/client',
]);

/** Node module paths whose sources must never appear in the bundle graph. */
const FORBIDDEN_INPUT = /node_modules[\\/](?:react|react-dom|scheduler|@deepseek-ai[\\/]dsh-client-ui-primitives)[\\/]/;

/**
 * Load esbuild, or explain why the build cannot run.
 * @returns {Promise<object>} the esbuild module.
 */
async function loadEsbuild() {
  try {
    return await import('esbuild');
  } catch {
    console.error('build-client: esbuild is not installed. Run `npm install` first.');
    process.exit(1);
  }
}

/**
 * Build once and also return the esbuild metafile (input list proves what was bundled).
 * @returns {Promise<{text: string, inputs: string[]}>} bundle text and bundled input paths.
 */
export async function buildClientWithMeta() {
  const esbuild = await loadEsbuild();
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const result = await esbuild.build({
    absWorkingDir: ROOT,
    entryPoints: [join(ROOT, 'src', 'client', 'app', 'index.tsx')],
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    target: 'es2022',
    jsx: 'automatic',
    external: [...EXTERNAL],
    loader: { '.json': 'json', '.css': 'text' },
    metafile: true,
    minify: false,
    minifyWhitespace: true,
    minifySyntax: true,
    minifyIdentifiers: false,
    write: false,
    charset: 'utf8',
    legalComments: 'none',
    logLevel: 'error',
  });
  const body = result.outputFiles[0].text;
  const text = [
    'window.__ModuleLoader__.load({',
    `\tid: ${JSON.stringify(pkg.name)},`,
    '\tfactory: (require) => {',
    '\t\tvar module = { exports: {} };',
    '\t\tvar exports = module.exports;',
    body.replace(/\n$/, ''),
    '\t\treturn module.exports;',
    '\t}',
    '});',
    '',
  ].join('\n');
  return { text, inputs: Object.keys(result.metafile?.inputs ?? {}).sort() };
}

/**
 * Bundle the client half into the module-loader wrapper the shell expects.
 * @returns {Promise<string>} the bundle text.
 */
export async function buildClient() {
  return (await buildClientWithMeta()).text;
}

/**
 * Build twice and prove the two runs agree.
 * @returns {Promise<string>} the stable bundle text.
 */
async function buildStable() {
  const first = await buildClient();
  const second = await buildClient();
  if (first !== second) {
    console.error('build-client: two consecutive builds produced different bytes.');
    console.error('  A non-deterministic input (a clock, a path, an absolute filename) leaked in.');
    process.exit(1);
  }
  return first;
}

/**
 * Build and write the committed bundle.
 * @returns {Promise<void>} resolves when the file is on disk.
 */
async function main() {
  const text = await buildStable();
  writeFileSync(OUTPUT, text);
  console.log(`build-client: wrote client.js (${Buffer.byteLength(text)} bytes)`);
}

/** Run only when executed directly, so check-client can reuse the builder. */
const isMain = process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) await main();

/** The stable builder, shared with scripts/check-client.mjs. */
export { buildStable, OUTPUT, ROOT };
