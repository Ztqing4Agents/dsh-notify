/**
 * SSR test helpers for the client components (L3).
 *
 * Components are TSX and import `@deepseek-ai/dsh-client-ui-primitives/client`, which
 * only exists as a browser module. So: bundle with the package's own esbuild, alias the
 * host primitives to a shape-faithful stub (`primitives-stub.mjs`), keep
 * react / react-dom external (one React instance shared with the renderer), import the
 * bundle, and render with `react-dom/server` `renderToStaticMarkup`.
 */
import { mkdir, mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Package root: this helper lives two levels down, in test/client/. */
export const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

/** Where the throwaway bundles live (removed after each import). */
const BUILD_ROOT = join(ROOT, 'test', '.build-ssr');

/** Short names → source paths under src/client. */
const SOURCES = {
  section: 'domains/settings/SettingsSection.tsx',
  developer: 'domains/settings/DeveloperPanel.tsx',
  desktopCard: 'domains/settings/DesktopNotifyCard.tsx',
  menubarCard: 'domains/settings/MenubarCard.tsx',
  rulesCard: 'domains/settings/RulesCard.tsx',
  menuItem: 'domains/settings/SessionMenuMuteItem.tsx',
  rowBadge: 'domains/settings/SessionRowMuteBadge.tsx',
  bellGlyph: 'domains/settings/BellGlyph.tsx',
  pure: 'domains/settings/pure.ts',
  runtimeView: 'domains/settings/runtime-view.ts',
  styles: 'host-shell/styles.ts',
  entry: 'app/index.tsx',
  runtime: 'app/runtime.ts',
  validate: 'shared/validate.ts',
  i18n: 'shared/i18n.ts',
};

const cache = new Map();

/**
 * Bundle and import some client modules for SSR tests.
 * @param {string[]} names - keys of SOURCES.
 * @returns {Promise<Record<string, object>>} module namespaces.
 */
export async function loadClientModules(names) {
  const key = [...names].sort().join(',');
  if (cache.has(key)) return cache.get(key);
  const pending = build(names);
  cache.set(key, pending);
  return pending;
}

async function build(names) {
  const { build: esbuild } = await import('esbuild');
  await mkdir(BUILD_ROOT, { recursive: true });
  const dir = await mkdtemp(join(BUILD_ROOT, 'bundle-'));
  try {
    const stub = join(dir, 'primitives-stub.mjs');
    await writeFile(stub, await readFile(join(ROOT, 'test', 'client', 'primitives-stub.mjs'), 'utf8'));
    const lines = names.map((name) => `export * as ${name} from ${JSON.stringify(join(ROOT, 'src', 'client', SOURCES[name]))};`);
    const entry = join(dir, 'entry.mjs');
    await writeFile(entry, `${lines.join('\n')}\n`);
    const outfile = join(dir, 'bundle.mjs');
    await esbuild({
      entryPoints: [entry],
      outfile,
      bundle: true,
      format: 'esm',
      platform: 'node',
      jsx: 'automatic',
      loader: { '.css': 'text', '.json': 'json' },
      external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/server'],
      alias: { '@deepseek-ai/dsh-client-ui-primitives/client': stub },
      logLevel: 'error',
    });
    return await import(pathToFileURL(outfile).href);
  } finally {
    await rm(dir, { recursive: true, force: true });
    // Remove the shared build root once it is empty so the working tree stays clean: a
    // non-recursive rmdir never races a parallel test process that is still bundling.
    await rmdir(BUILD_ROOT).catch(() => {});
  }
}

/**
 * A translator over one locale dictionary with `{name}` interpolation.
 * @param {Record<string, string>} dictionary - parsed locale file.
 * @returns {(key: string, params?: Record<string, unknown>) => string} translator.
 */
export function translator(dictionary) {
  return (key, params = {}) => {
    const value = dictionary[key];
    if (typeof value !== 'string') return key;
    return value.replace(/\{(\w+)\}/g, (whole, name) => (params[name] === undefined ? whole : String(params[name])));
  };
}

/**
 * Read one locale dictionary from the package.
 * @param {'zh'|'en'} language - dictionary to read.
 * @returns {Promise<Record<string, string>>} parsed dictionary.
 */
export async function readDictionary(language) {
  return JSON.parse(await readFile(join(ROOT, 'locale', `${language}.json`), 'utf8'));
}
