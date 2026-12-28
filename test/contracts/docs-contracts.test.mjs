/**
 * Phase 5 contracts: documentation gate, release / publish pipeline, version gate
 * and the GitHub Release body generator.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CONTRACT_DOCS,
  META_FIELDS,
  REQUIRED_ENTRY,
  REQUIRED_FACTS,
  findStaleFocus501,
  findStaleSettingsSection,
  runChecks,
} from '../../scripts/check-docs-standards.mjs';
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
const EXPECTED_FILES = ['index.js', 'client.js', 'lib', 'locale', 'cordis.patch.yml', 'README.md', 'README.en.md', 'CHANGELOG.md'];

/**
 * Build a temp copy of the documentation surface so the gate can be exercised on
 * mutated inputs without touching the repository.
 * @returns {string} temp root.
 */
function docsFixture() {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-notify-docs-'));
  for (const rel of ['package.json', 'README.md', 'README.en.md', 'CHANGELOG.md', 'docs/contracts', 'docs/releases', 'docs/reference']) {
    cpSync(join(ROOT, rel), join(tmp, rel), { recursive: true });
  }
  return tmp;
}

test('contract docs: five files carry the meta block, scope, enough sections and no stale /focus 501', () => {
  for (const name of CONTRACT_DOCS) {
    const file = join(ROOT, 'docs', 'contracts', name);
    assert.ok(existsSync(file), `missing docs/contracts/${name}`);
    const text = readFileSync(file, 'utf8');
    const lines = text.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n');
    for (const field of META_FIELDS) {
      assert.ok(lines.some((line) => field.pattern.test(line.trim())), `${name}: missing meta field ${field.label}`);
    }
    assert.ok(/^## 范围$/m.test(text), `${name}: missing "## 范围"`);
    assert.ok(lines.filter((line) => /^## \S/.test(line)).length >= 4, `${name}: needs at least 4 "##" sections`);
    assert.ok(lines.length <= 300, `${name}: ${lines.length} lines exceeds 300`);
    assert.deepEqual(findStaleFocus501(text), [], `${name}: stale /focus 501 claim`);
  }
  const combined = CONTRACT_DOCS.map((name) => readFileSync(join(ROOT, 'docs', 'contracts', name), 'utf8')).join('\n');
  for (const fact of REQUIRED_FACTS) {
    assert.ok(combined.includes(fact), `contract docs are missing the key fact ${JSON.stringify(fact)}`);
  }
  for (const entry of REQUIRED_ENTRY) {
    assert.ok(combined.includes(entry), `contract docs are missing the entry ${JSON.stringify(entry)}`);
  }
  assert.deepEqual(findStaleSettingsSection(combined), [], 'no stale settings.section mount claim in contracts');
  assert.deepEqual(runChecks(ROOT).problems, []);
});

test('docs gate: stale /focus 501 is detected unless the line carries a negation or history marker', () => {
  assert.equal(findStaleFocus501('POST /focus 返回 501。').length, 1);
  assert.equal(findStaleFocus501('`/focus` 路由当前返回 501').length, 1);
  assert.equal(findStaleFocus501('`/focus` 不再返回 501。').length, 0);
  assert.equal(findStaleFocus501('Phase 1 时期 /focus 曾返回 501').length, 0);
  assert.equal(findStaleFocus501('The /focus route no longer answers 501.').length, 0);
  assert.equal(findStaleFocus501('`/focus` 在 Phase 4 改为 200 响应').length, 0);
});

test('docs gate: a broken fixture fails on missing header, broken relative link, stale claim and missing facts', () => {
  const tmp = docsFixture();
  try {
    assert.deepEqual(runChecks(tmp).problems, []);
    const architecture = join(tmp, 'docs', 'contracts', 'architecture.md');
    const original = readFileSync(architecture, 'utf8');
    const withoutSource = original.split('\n').filter((line) => !line.startsWith('> 真源：')).join('\n');
    writeFileSync(architecture, `${withoutSource}\n\n[broken](does-not-exist.md)\n\nPOST /focus 返回 501。\n挂载 settings.section 作为设置入口。\n`);
    const { problems } = runChecks(tmp);
    assert.ok(problems.some((p) => p.includes('真源')), 'missing meta field reported');
    assert.ok(problems.some((p) => p.includes('does-not-exist.md')), 'broken relative link reported');
    assert.ok(problems.some((p) => p.includes('陈旧断言')), 'stale /focus 501 reported');
    assert.ok(problems.some((p) => p.includes('陈旧入口')), 'stale settings.section mount reported');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  // A fixture whose five contract docs are valid in shape but omit every key fact.
  const tmp2 = docsFixture();
  try {
    const minimal = (title) => [
      `# ${title}`,
      '',
      '> 类型：契约',
      '> 读者：x',
      '> 真源：x',
      '> 更新触发：x',
      '> 规模上限：300',
      '',
      '## 范围',
      '',
      'x',
      '',
      '## 一',
      '',
      'x',
      '',
      '## 二',
      '',
      'x',
      '',
      '## 三',
      '',
      'x',
      '',
    ].join('\n');
    for (const name of CONTRACT_DOCS) writeFileSync(join(tmp2, 'docs', 'contracts', name), minimal(name));
    const { problems } = runChecks(tmp2);
    assert.ok(problems.some((p) => p.includes('关键事实')), 'missing key facts reported');
  } finally {
    rmSync(tmp2, { recursive: true, force: true });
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
  assert.ok(release.includes('#010---2026-12-28'), 'CHANGELOG anchor matches the [0.1.0] heading');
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

test('package.json: strict files whitelist, prepublishOnly chain and the Phase 5 scripts', () => {
  assert.deepEqual(pkg.files, EXPECTED_FILES);
  assert.deepEqual(checkFilesWhitelist(pkg.files), []);
  assert.deepEqual([...REQUIRED_FILES], ['index.js', 'client.js', 'lib', 'locale', 'cordis.patch.yml']);
  for (const allowed of ['README.md', 'README.en.md', 'CHANGELOG.md']) assert.ok(ALLOWED_FILES.includes(allowed));
  for (const bad of ['test', 'scripts', 'docs', 'node_modules', '.github', '*.tgz', 'secret.txt']) {
    assert.ok(!pkg.files.includes(bad), `files must not contain ${bad}`);
  }
  assert.ok(checkFilesWhitelist([...REQUIRED_FILES, 'test']).some((p) => p.includes('test')));
  assert.ok(checkFilesWhitelist([...REQUIRED_FILES, '*.tgz']).some((p) => p.includes('*.tgz')));
  assert.ok(checkFilesWhitelist(REQUIRED_FILES.filter((entry) => entry !== 'lib')).some((p) => p.includes('lib')));

  assert.equal(pkg.scripts.prepublishOnly, 'npm run build && npm run check && npm test && node scripts/check-version.mjs');
  assert.equal(pkg.scripts['check:docs:standards'], 'node scripts/check-docs-standards.mjs');
  assert.equal(pkg.scripts['check:host-drift'], 'node scripts/host-drift.mjs');
  assert.equal(pkg.scripts['check:version'], 'node scripts/check-version.mjs');
  assert.equal(pkg.scripts['release:body'], 'node scripts/release-body.mjs');
  const chain = pkg.scripts.check.split('&&').map((part) => part.trim());
  const at = (name) => chain.indexOf(`npm run ${name}`);
  assert.ok(at('check:i18n') >= 0 && at('check:docs:standards') > at('check:i18n'), 'docs gate follows check:i18n');
  assert.ok(at('check:tokens') > at('check:docs:standards'), 'docs gate precedes check:tokens');
  assert.equal(chain[chain.length - 1], 'npm run check:types');
  assert.equal(pkg.version, '0.1.0');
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
  const cli = spawnSync(process.execPath, [join(ROOT, 'scripts', 'release-body.mjs'), 'v0.1.0'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  assert.ok(cli.stdout.length > 0);
  assert.ok(!cli.stdout.startsWith('# v0.1.0'));
  assert.ok(cli.stdout.startsWith('`dsh-notify` 的首个公开版本'));
  assert.equal(spawnSync(process.execPath, [join(ROOT, 'scripts', 'release-body.mjs'), 'v9.9.9'], { cwd: ROOT, encoding: 'utf8' }).status !== 0, true);
  assert.equal(spawnSync(process.execPath, [join(ROOT, 'scripts', 'release-body.mjs'), 'not-a-tag'], { cwd: ROOT, encoding: 'utf8' }).status !== 0, true);
});

test('check-version: pure assertions for semver, host range, files whitelist and the seven checks', () => {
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

  const badTag = evaluateVersion({ pkg, headTags: ['v0.2.0'], allTags: ['v0.2.0'], gitAvailable: true, npmTag: '', root: ROOT });
  assert.ok(badTag.failures.some((f) => f.startsWith('2.') && f.includes('v0.2.0')));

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
    writeFileSync(join(tmp, 'docs', 'releases', 'v0.1.0.md'), '# v0.1.0\n\n正文\n');
    writeFileSync(join(tmp, 'CHANGELOG.md'), '# Changelog\n\n## [0.1.0] - 2026-12-28\n');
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
