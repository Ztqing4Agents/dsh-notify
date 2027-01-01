/**
 * Documentation gate (official dev-docs-standards single-track checker), release /
 * publish pipeline, version gate and the GitHub Release body generator.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { releaseBodyOf, versionOfTag } from '../../scripts/release-body.mjs';
import {
  ALLOWED_FILES,
  REQUIRED_FILES,
  checkFilesWhitelist,
  coveredByRange,
  evaluateVersion,
  isValidSemver,
  runCheckVersion,
} from '../../scripts/check-version.mjs';

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const EXPECTED_FILES = ['index.js', 'client.js', 'lib', 'locale', 'assets', 'cordis.patch.yml', 'README.md', 'README.en.md', 'CHANGELOG.md'];

/**
 * Run the vendored official docs gate against a root and parse its JSON report.
 * @param {string} root - repository or fixture root.
 * @returns {{status: number|null, red: object[], warn: object[], skip: object[], stderr: string}} gate result.
 */
function runDocsGate(root) {
  const run = spawnSync(process.execPath, [join(ROOT, 'scripts', 'check-docs.mjs'), '--root', root, '--json'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  let report;
  try {
    report = JSON.parse(run.stdout);
  } catch {
    throw new Error(`docs gate did not return JSON (status ${String(run.status)}): ${run.stdout}\n${run.stderr}`);
  }
  return { status: run.status, red: report.red, warn: report.warn, skip: report.skip, stderr: run.stderr };
}

/**
 * Build a temp copy of the documentation surface so the gate can be exercised on
 * mutated inputs without touching the repository.
 * @returns {string} temp root.
 */
function docsFixture() {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-notify-docs-'));
  for (const rel of [
    '.docs-standards.json',
    'scripts/check-docs.mjs',
    'package.json',
    'README.md',
    'README.en.md',
    'AGENTS.md',
    'CHANGELOG.md',
    'LICENSE',
    'docs/contracts',
    'docs/releases',
    'docs/reference',
  ]) {
    cpSync(join(ROOT, rel), join(tmp, rel), { recursive: true });
  }
  return tmp;
}

test('docs gate: the repository passes the official gate with zero red and zero warn', () => {
  const result = runDocsGate(ROOT);
  assert.equal(result.status, 0, `docs gate failed: ${JSON.stringify([...result.red, ...result.warn], null, 2)}`);
  assert.deepEqual(result.red, []);
  assert.deepEqual(result.warn, []);
  assert.deepEqual(result.skip.map((item) => item.gate), ['G12']);
});

test('docs gate: clean fixture passes; injected defects hit G1, G2, G8, G11 and G14', () => {
  const tmp = docsFixture();
  try {
    const clean = runDocsGate(tmp);
    assert.equal(clean.status, 0, `clean fixture failed: ${JSON.stringify([...clean.red, ...clean.warn], null, 2)}`);
    assert.deepEqual(clean.red, []);
    assert.deepEqual(clean.warn, []);

    const architecture = join(tmp, 'docs', 'contracts', 'architecture.md');
    const original = readFileSync(architecture, 'utf8');
    const withoutReader = original
      .split('\n')
      .filter((line) => !line.startsWith('> 读者：'))
      .join('\n');
    const longLine = 'x'.repeat(500);
    writeFileSync(
      architecture,
      `${withoutReader}\n\n[broken](does-not-exist.md)\n\n后续版本会支持该能力。\n\n共 3 条用例。\n\n${longLine}\n`,
    );
    writeFileSync(join(tmp, 'docs', 'extra.md'), '# Extra\n\nOutside the whitelist.\n');

    const broken = runDocsGate(tmp);
    assert.equal(broken.status, 1, 'fixture with red findings must exit 1');
    const redGates = new Set(broken.red.map((item) => item.gate));
    const warnGates = new Set(broken.warn.map((item) => item.gate));
    assert.ok(redGates.has('G1'), 'whitelist-external docs/extra.md is reported by G1');
    assert.ok(redGates.has('G2'), 'missing header field is reported by G2');
    assert.ok(redGates.has('G8'), 'broken relative link is reported by G8');
    assert.ok(redGates.has('G14'), 'unattributed future promise is reported red by G14');
    assert.ok(warnGates.has('G11'), 'overlong single line is reported by G11');
    assert.ok(warnGates.has('G14'), 'hand-written count is reported by G14');
    assert.ok(
      broken.red.some((item) => item.gate === 'G1' && item.file === 'docs/extra.md'),
      'G1 names the offending extra document',
    );
    assert.ok(
      broken.warn.some((item) => item.gate === 'G14' && /共\s*3\s*条/.test(item.message)),
      'G14 warns on the hand-written count',
    );
    assert.ok(
      broken.red.some((item) => item.gate === 'G14' && item.message.includes('后续版本')),
      'G14 rejects the promise phrase',
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('release docs: READMEs, CHANGELOG and the per-version release note exist and match package.json', () => {
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
  const readmeEn = readFileSync(join(ROOT, 'README.en.md'), 'utf8');
  assert.ok(readme.includes('README.en.md') && readme.includes('CHANGELOG.md'));
  assert.ok(readmeEn.includes('README.md') && readmeEn.includes('CHANGELOG.md'));
  const changelog = readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8');
  assert.ok(changelog.includes(`## [${pkg.version}]`), 'CHANGELOG has the version section');
  const release = readFileSync(join(ROOT, 'docs', 'releases', `v${pkg.version}.md`), 'utf8');
  assert.equal(release.split('\n')[0], `# v${pkg.version}`);
  assert.ok(release.includes('**详细变更日志**') && release.includes('CHANGELOG.md'));
  // The anchor is derived from the current version heading in CHANGELOG: `[x.y.z] - date`
  // becomes `#xyz---date` (Keep a Changelog heading anchor). Must match the release doc.
  const heading = /^## \[(\d+\.\d+\.\d+)\] - (\d{4}-\d{2}-\d{2})$/m.exec(changelog);
  assert.ok(heading !== null, 'CHANGELOG has a dated version heading');
  const anchor = `#${heading[1].replace(/\./g, '')}---${heading[2]}`;
  assert.ok(release.includes(anchor), `CHANGELOG anchor (${anchor}) matches the [${heading[1]}] heading`);
});

test('release docs: the v0.2.2 notes use the final card names and link the compare range and changelog anchor', () => {
  const changelog = readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8');
  const start = changelog.indexOf('## [0.2.2]');
  assert.ok(start >= 0, 'CHANGELOG keeps the v0.2.2 section');
  const nextHeading = changelog.indexOf('\n## [', start + 1);
  const section = changelog.slice(start, nextHeading < 0 ? changelog.length : nextHeading);
  const release = readFileSync(join(ROOT, 'docs', 'releases', 'v0.2.2.md'), 'utf8');
  // Superseded wording from the earlier drafts of this version's notes: the old card name,
  // the old toolbar framing and the old event names must not survive in either document.
  const retired = ['启动菜单栏图标', '底部工具栏', 'macOS 菜单栏', '任务完成', '执行失败'];
  for (const phrase of retired) {
    assert.equal(section.includes(phrase), false, `CHANGELOG [0.2.2] no longer says ${phrase}`);
    assert.equal(release.includes(phrase), false, `docs/releases/v0.2.2.md no longer says ${phrase}`);
  }
  // The release note keeps its footer links: the compare range and the CHANGELOG anchor.
  assert.ok(release.includes('compare/v0.2.1...v0.2.2'), 'release note links the v0.2.1...v0.2.2 compare range');
  assert.ok(release.includes('CHANGELOG.md#022---2027-01-01'), 'release note links the CHANGELOG v0.2.2 anchor');
});

test('publish workflow: tag trigger, OIDC permissions, Node 24, no auth token fields, publish then release', () => {
  const yaml = readFileSync(join(ROOT, '.github', 'workflows', 'publish.yml'), 'utf8');
  for (const needle of [
    "tags:\n      - 'v*'",
    'contents: write',
    'id-token: write',
    'group: publish',
    'cancel-in-progress: false',
    'actions/checkout@11d5960a326750d5838078e36cf38b85af677262',
    'fetch-depth: 0',
    'fetch-tags: true',
    'actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020',
    'node-version: 24',
    'node scripts/check-version.mjs',
    'npm ci',
    'npm publish --provenance --access public',
    'node scripts/release-body.mjs "$tag"',
    'gh release create "$tag" --title "$tag" --notes-file - --verify-tag',
    'Ztqing4Agents/dsh-notify',
    'publish.yml',
    'npm publish',
    'npm >= 11.5.1',
  ]) {
    assert.ok(yaml.includes(needle), `publish.yml must contain ${JSON.stringify(needle)}`);
  }
  for (const forbidden of ['registry-url', 'NODE_AUTH_TOKEN', 'npm run check', 'npm test']) {
    assert.ok(!yaml.includes(forbidden), `publish.yml must not contain ${JSON.stringify(forbidden)}`);
  }
});

test('package.json: strict files whitelist, prepublishOnly chain and the release scripts', () => {
  assert.deepEqual(pkg.files, EXPECTED_FILES);
  assert.deepEqual(checkFilesWhitelist(pkg.files), []);
  assert.deepEqual([...REQUIRED_FILES], ['index.js', 'client.js', 'lib', 'locale', 'cordis.patch.yml']);
  for (const allowed of ['assets', 'README.md', 'README.en.md', 'CHANGELOG.md']) assert.ok(ALLOWED_FILES.includes(allowed));
  assert.deepEqual(checkFilesWhitelist([...REQUIRED_FILES, 'assets']), [], 'assets is optional and whitelisted');
  for (const bad of ['test', 'scripts', 'docs', 'node_modules', '.github', '*.tgz', 'secret.txt']) {
    assert.ok(!pkg.files.includes(bad), `files must not contain ${bad}`);
  }
  assert.ok(checkFilesWhitelist([...REQUIRED_FILES, 'test']).some((p) => p.includes('test')));
  assert.ok(checkFilesWhitelist([...REQUIRED_FILES, '*.tgz']).some((p) => p.includes('*.tgz')));
  assert.ok(checkFilesWhitelist(REQUIRED_FILES.filter((entry) => entry !== 'lib')).some((p) => p.includes('lib')));

  assert.equal(pkg.scripts.prepublishOnly, 'npm run build && npm run check && npm test && node scripts/check-version.mjs');
  assert.equal(pkg.scripts['check:docs:standards'], 'node scripts/check-docs.mjs --root .');
  assert.equal(pkg.scripts['check:host-drift'], 'node scripts/host-drift.mjs');
  assert.equal(pkg.scripts['check:version'], 'node scripts/check-version.mjs');
  assert.equal(pkg.scripts['release:body'], 'node scripts/release-body.mjs');
  assert.ok(/^[\x00-\x7F]+$/.test(pkg.description), 'package description is pure ASCII');
  assert.ok(!pkg.description.includes('—'), 'package description uses an ASCII hyphen');
  const chain = pkg.scripts.check.split('&&').map((part) => part.trim());
  const at = (name) => chain.indexOf(`npm run ${name}`);
  assert.ok(at('check:i18n') >= 0 && at('check:docs:standards') > at('check:i18n'), 'docs gate follows check:i18n');
  assert.ok(at('check:tokens') > at('check:docs:standards'), 'docs gate precedes check:tokens');
  assert.equal(chain[chain.length - 1], 'npm run check:types');
  assert.ok(/^\d+\.\d+\.\d+$/.test(pkg.version), 'package version is a plain semver');
  assert.equal(existsSync(join(ROOT, 'scripts', 'check-docs-standards.mjs')), false, 'legacy docs gate is removed');
  assert.equal(existsSync(join(ROOT, 'docs', 'blueprint.md')), false, 'blueprint is removed');
});

test('release-body: strips the leading title, keeps the body, rejects empty bodies and bad tags', () => {
  const doc = '# v0.1.0\n\n概览段落。\n\n## 新增\n\n- 一项\n\n\n';
  assert.equal(releaseBodyOf(doc), '概览段落。\n\n## 新增\n\n- 一项\n');
  assert.equal(releaseBodyOf('\n\n# v0.1.0\n\n正文\n'), '正文\n');
  assert.equal(releaseBodyOf('概览\n\n## 新增\n\n- 一项\n'), '概览\n\n## 新增\n\n- 一项\n');
  assert.throws(() => releaseBodyOf('# v0.1.0\n\n\n'), /正文为空/);
  assert.equal(versionOfTag('v0.1.0'), '0.1.0');
  assert.equal(versionOfTag('v1.2.3-rc.1'), '1.2.3-rc.1');
  for (const bad of ['0.1.0', 'v1.2', 'v1.2.3.4', 'release-1']) {
    assert.throws(() => versionOfTag(bad), /vX\.Y\.Z/);
  }
  const cli = spawnSync(process.execPath, [join(ROOT, 'scripts', 'release-body.mjs'), `v${pkg.version}`], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  assert.ok(cli.stdout.length > 0);
  assert.ok(!cli.stdout.startsWith(`# v${pkg.version}`));
  assert.ok(cli.stdout.length > 20 && !cli.stdout.startsWith('#'));
  assert.equal(spawnSync(process.execPath, [join(ROOT, 'scripts', 'release-body.mjs'), 'v9.9.9'], { cwd: ROOT, encoding: 'utf8' }).status !== 0, true);
  assert.equal(spawnSync(process.execPath, [join(ROOT, 'scripts', 'release-body.mjs'), 'not-a-tag'], { cwd: ROOT, encoding: 'utf8' }).status !== 0, true);
});

test('check-version: pure assertions for semver, host range, files whitelist and the release checks', () => {
  assert.equal(isValidSemver('0.1.0'), true);
  assert.equal(isValidSemver('0.1.0-rc.1'), true);
  assert.equal(isValidSemver('v0.1.0'), false);
  assert.equal(isValidSemver('0.1'), false);
  assert.equal(isValidSemver(''), false);

  assert.equal(coveredByRange('0.4.0-rc.1'), true);
  assert.equal(coveredByRange('0.4.0'), true);
  assert.equal(coveredByRange('0.4.9'), true);
  assert.equal(coveredByRange('0.5.0-rc.1'), false);
  assert.equal(coveredByRange('0.5.0'), false);
  assert.equal(coveredByRange('0.3.9'), false);
  assert.equal(coveredByRange('not-a-version'), false);

  const clean = evaluateVersion({ pkg, headTags: [], allTags: [], gitAvailable: true, npmTag: '', root: ROOT });
  assert.deepEqual(clean.failures, []);

  const badFiles = evaluateVersion({ pkg: { ...pkg, files: [...pkg.files, 'test'] }, headTags: [], allTags: [], gitAvailable: true, npmTag: '', root: ROOT });
  assert.ok(badFiles.failures.some((f) => f.startsWith('5.') && f.includes('test')));

  const wrongTag = `v${pkg.version.split('.').map((part, i) => (i === 2 ? String(Number(part) + 1) : part)).join('.')}`;
  const badTag = evaluateVersion({ pkg, headTags: [wrongTag], allTags: [wrongTag], gitAvailable: true, npmTag: '', root: ROOT });
  assert.ok(badTag.failures.some((f) => f.startsWith('2.') && f.includes(wrongTag)));

  const badRange = evaluateVersion({ pkg: { ...pkg, engines: { ...pkg.engines, dsh: '>=0.3.0-0 <0.4.0-0' } }, headTags: [], allTags: [], gitAvailable: true, npmTag: '', root: ROOT });
  assert.ok(badRange.failures.some((f) => f.startsWith('3.') && f.includes('engines.dsh')));

  const badName = evaluateVersion({ pkg: { ...pkg, name: 'dsh-notify' }, headTags: [], allTags: [], gitAvailable: true, npmTag: '', root: ROOT });
  assert.ok(badName.failures.some((f) => f.startsWith('7.')));

  const tmp = mkdtempSync(join(tmpdir(), 'dsh-notify-version-'));
  try {
    writeFileSync(join(tmp, 'CHANGELOG.md'), '# Changelog\n\n## [0.1.0-rc.1] - 2026-12-28\n');
    const rcPkg = { ...pkg, version: '0.1.0-rc.1' };
    const noChannel = evaluateVersion({ pkg: rcPkg, headTags: [], allTags: [], gitAvailable: true, npmTag: '', root: tmp, releaseExists: () => true });
    assert.ok(noChannel.failures.some((f) => f.startsWith('6.')), 'prerelease without beta channel fails');
    const beta = evaluateVersion({ pkg: rcPkg, headTags: [], allTags: [], gitAvailable: true, npmTag: 'beta', root: tmp, releaseExists: () => true });
    assert.ok(!beta.failures.some((f) => f.startsWith('6.')), 'prerelease with npm_config_tag=beta passes');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  const run = runCheckVersion({ root: ROOT });
  assert.deepEqual(run.failures, []);
});

test('check-version CLI: exits 0 in the repo and fails on a bad files whitelist in a temp root', () => {
  const inRepo = spawnSync(process.execPath, [join(ROOT, 'scripts', 'check-version.mjs')], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(inRepo.status, 0, inRepo.stderr);
  assert.ok(inRepo.stdout.includes('check-version: OK'));
  assert.ok(inRepo.stdout.includes('7 条断言通过'));

  const tmp = mkdtempSync(join(tmpdir(), 'dsh-notify-version-cli-'));
  try {
    mkdirSync(join(tmp, 'docs', 'releases'), { recursive: true });
    writeFileSync(join(tmp, 'docs', 'releases', `v${pkg.version}.md`), `# v${pkg.version}\n\n正文\n`);
    writeFileSync(join(tmp, 'CHANGELOG.md'), `# Changelog\n\n## [${pkg.version}] - 2027-01-01\n`);
    writeFileSync(join(tmp, 'package.json'), `${JSON.stringify({ ...pkg, files: ['index.js', 'test'] }, null, 2)}\n`);
    const bad = spawnSync(process.execPath, [join(ROOT, 'scripts', 'check-version.mjs'), '--root', tmp], { encoding: 'utf8' });
    assert.equal(bad.status, 1);
    assert.ok(bad.stderr.includes('files'), bad.stderr);

    writeFileSync(join(tmp, 'package.json'), `${JSON.stringify({ ...pkg, files: EXPECTED_FILES }, null, 2)}\n`);
    const good = spawnSync(process.execPath, [join(ROOT, 'scripts', 'check-version.mjs'), '--root', tmp], { encoding: 'utf8' });
    assert.equal(good.status, 0, good.stderr);
    assert.ok(good.stdout.includes('check-version: OK'));
    assert.ok(good.stdout.includes('跳过'), 'non-git temp root skips the tag assertion');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
