#!/usr/bin/env node
/**
 * 发布前版本门禁：`prepublishOnly` 的最后一关（不联网、不装依赖）。
 *
 * 七条断言：
 *   1. `package.json` 的 `version` 是合法 semver（三段号，可带预发布后缀）；
 *   2. HEAD 上有 `v*` tag 时必须包含 `v<version>`（`git tag --points-at HEAD`）；
 *      无 tag 或不在 git 仓库里跳过并说明，不失败；
 *   3. `engines.dsh` 与 `scripts/hosts.mjs` 的 `peerRange` 完全一致，且
 *      `supportedHosts` 每一版都落在该区间内（同时确认 `developmentHost` 已登记）；
 *   4. `docs/releases/<tag>.md`：存在的每个 `vX.Y.Z` tag 都要有对应文件；没有 tag 时
 *      至少校验 `docs/releases/v<version>.md` 存在；`CHANGELOG.md` 含 `## [<version>]`；
 *   5. `package.json` `files` 严格白名单：必含 `index.js`、`client.js`、`lib`、`locale`、
 *      `cordis.patch.yml`；不得含 `test`、`scripts`、`docs`、`node_modules`、`*.tgz`
 *      或任何白名单之外的条目（README / CHANGELOG / LICENSE / assets 允许）；
 *   6. 版本号带预发布后缀时，发布通道 `npm_config_tag` 必须是 `beta`；
 *   7. `package.json` 的 `name` 为 `@ztqing4agents/dsh-notify`。
 *
 * 任何断言失败 exit 1 并打印原因；成功打印 OK 摘要 exit 0。
 *
 * 用法：node scripts/check-version.mjs [--root <dir>]
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { developmentHost, peerRange, supportedHosts } from './hosts.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

/** 包名（scoped，发布到 npmjs.com）。 */
export const PACKAGE_NAME = '@ztqing4agents/dsh-notify';

/** `files` 白名单必须包含的条目。 */
export const REQUIRED_FILES = Object.freeze(['index.js', 'client.js', 'lib', 'locale', 'cordis.patch.yml']);

/** `files` 白名单允许出现的全部条目（README / CHANGELOG / LICENSE 可随包发布）。 */
export const ALLOWED_FILES = Object.freeze([
  ...REQUIRED_FILES,
  'assets',
  'README.md',
  'README.en.md',
  'CHANGELOG.md',
  'LICENSE',
  'LICENSE.md',
]);

/** 语义化版本（三段号 + 可选预发布 + 可选构建元数据）。 */
export const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/** 宿主区间形态：`>=X.Y.Z-0 <A.B.C-0`。 */
export const RANGE = /^>=(\d+)\.(\d+)\.(\d+)-0 <(\d+)\.(\d+)\.(\d+)-0$/;

/** 形如 `vX.Y.Z` 的 release tag（预发布 tag 不进 release 文档断言）。 */
export const RELEASE_TAG = /^v\d+\.\d+\.\d+$/;

/**
 * 是否为合法 semver。
 * @param {unknown} version - 版本号文本。
 * @returns {boolean} true when valid.
 */
export function isValidSemver(version) {
  return typeof version === 'string' && SEMVER.test(version);
}

/**
 * 解析版本号的核心三段与预发布标识。
 * @param {string} version - 版本号文本。
 * @returns {{core: number[], pre: string[]}|null} parsed version, or null.
 */
export function parseVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(typeof version === 'string' ? version.trim() : '');
  if (match === null) return null;
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    pre: match[4] === undefined ? [] : match[4].split('.').filter((part) => part !== ''),
  };
}

/**
 * 核心三段比较。
 * @param {number[]} a - first core.
 * @param {number[]} b - second core.
 * @returns {number} negative / zero / positive.
 */
function compareCore(a, b) {
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] - b[index];
  }
  return 0;
}

/**
 * 版本是否落在 `>=X.Y.Z-0 <A.B.C-0` 区间内。
 *
 * 下界是 `X.Y.Z-0`：核心等于下界的任何预发布版本与正式版都被接纳（semver 的预发布
 * 准入规则正是 `-0` 存在的理由）；上界不含。
 *
 * @param {string} version - 候选版本。
 * @param {string} [range] - 区间字符串，默认 `peerRange`。
 * @returns {boolean} true when covered.
 */
export function coveredByRange(version, range = peerRange) {
  const match = RANGE.exec(range);
  if (match === null) return false;
  const parsed = parseVersion(version);
  if (parsed === null) return false;
  const lower = [Number(match[1]), Number(match[2]), Number(match[3])];
  const upper = [Number(match[4]), Number(match[5]), Number(match[6])];
  return compareCore(parsed.core, lower) >= 0 && compareCore(parsed.core, upper) < 0;
}

/**
 * 校验 `package.json` `files` 白名单。
 * @param {unknown} files - `pkg.files`。
 * @returns {string[]} problems (empty when safe).
 */
export function checkFilesWhitelist(files) {
  const problems = [];
  if (!Array.isArray(files) || files.some((item) => typeof item !== 'string')) {
    return ['files 必须是字符串数组'];
  }
  for (const required of REQUIRED_FILES) {
    if (!files.includes(required)) problems.push(`files 缺少必需条目 ${JSON.stringify(required)}`);
  }
  for (const entry of files) {
    const normalized = entry.replace(/^\.\//, '').replace(/\/+$/, '');
    if (/\*/.test(entry) || /\.tgz$/i.test(entry)) {
      problems.push(`files 不得包含通配或打包产物 ${JSON.stringify(entry)}`);
      continue;
    }
    if (['test', 'scripts', 'docs', 'node_modules', '.github'].some((dir) => normalized === dir || normalized.startsWith(`${dir}/`))) {
      problems.push(`files 不得包含开发目录 ${JSON.stringify(entry)}`);
      continue;
    }
    if (!ALLOWED_FILES.includes(normalized)) {
      problems.push(`files 条目 ${JSON.stringify(entry)} 不在白名单内（允许：${ALLOWED_FILES.join(', ')}）`);
    }
  }
  return problems;
}

/**
 * 在给定根目录跑一条只读 git 命令；失败（不是仓库 / 没有匹配）返回 `null`。
 * @param {string} root - 仓库根。
 * @param {string[]} args - git 子命令与参数。
 * @returns {string[]|null} 按行切好的输出。
 */
function gitLines(root, args) {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return null;
  }
}

/**
 * 纯函数：按已收集的事实评估七条断言。
 *
 * @param {{pkg: Record<string, unknown>, headTags: string[], allTags: string[], gitAvailable: boolean, npmTag: string, root: string, releaseExists?: (relPath: string) => boolean}} input - facts.
 * @returns {{failures: string[], lines: string[]}} failures and per-assertion output lines.
 */
export function evaluateVersion(input) {
  const { pkg, headTags, allTags, gitAvailable, npmTag, root } = input;
  const releaseExists = input.releaseExists ?? ((relPath) => existsSync(join(root, relPath)));
  const failures = [];
  const lines = [];
  const version = typeof pkg?.version === 'string' ? pkg.version : '';
  const expectedTag = `v${version}`;

  /* 1. version */
  if (!isValidSemver(version)) {
    failures.push(`1. 版本号：${JSON.stringify(pkg?.version)} 不是合法 semver`);
  } else {
    lines.push(`1. 版本号：${version} ✓`);
  }

  /* 2. HEAD tag */
  if (!gitAvailable) {
    lines.push('2. tag ↔ 版本号：git 不可用（不是 git 仓库或 git 不在 PATH），跳过');
  } else if (headTags.length === 0) {
    lines.push('2. tag ↔ 版本号：HEAD 上没有 tag，跳过');
  } else if (headTags.includes(expectedTag)) {
    lines.push(`2. tag ↔ 版本号：${headTags.join('、')} 包含 ${expectedTag} ✓`);
    const extra = headTags.filter((tag) => tag !== expectedTag);
    if (extra.length > 0) lines.push(`   注意：HEAD 上还有别的 tag（${extra.join('、')}），确认不是误打`);
  } else {
    failures.push(`2. tag ↔ 版本号：HEAD 上的 tag 是 ${headTags.join('、')}，与 package.json 版本 ${version} 不符（期望 ${expectedTag}）`);
  }

  /* 3. engines.dsh / peerRange / supportedHosts */
  const enginesDsh = pkg?.engines?.dsh;
  if (enginesDsh !== peerRange) {
    failures.push(`3. engines.dsh：期望 ${JSON.stringify(peerRange)}，实际 ${enginesDsh === undefined ? '(缺失)' : JSON.stringify(enginesDsh)}`);
  }
  if (RANGE.exec(peerRange) === null) {
    failures.push(`3. peerRange 不是 ">=X.Y.Z-0 <A.B.C-0" 形态：${JSON.stringify(peerRange)}`);
  }
  if (!Array.isArray(supportedHosts) || supportedHosts.length === 0) {
    failures.push('3. supportedHosts 为空');
  } else {
    for (const host of supportedHosts) {
      if (!coveredByRange(host, peerRange)) failures.push(`3. supportedHosts 里的 ${host} 不在 ${peerRange} 内`);
    }
    if (!supportedHosts.includes(developmentHost)) {
      failures.push(`3. developmentHost ${developmentHost} 未登记在 supportedHosts`);
    }
    if (enginesDsh === peerRange) lines.push(`3. 宿主声明：engines.dsh = ${peerRange}，supportedHosts [${supportedHosts.join(', ')}] 全部在区间内 ✓`);
  }

  /* 4. release docs + CHANGELOG */
  const releaseRel = `docs/releases/${expectedTag}.md`;
  if (gitAvailable && allTags.length > 0) {
    const releaseTags = allTags.filter((tag) => RELEASE_TAG.test(tag));
    for (const tag of releaseTags) {
      const rel = `docs/releases/${tag}.md`;
      if (releaseExists(rel)) lines.push(`4. release 文档：${rel} ✓`);
      else failures.push(`4. release 文档：缺 ${rel}（tag ${tag} 已存在）`);
    }
  }
  if (releaseExists(releaseRel)) {
    lines.push(`4. release 文档：${releaseRel} ✓`);
  } else {
    failures.push(`4. release 文档：缺 ${releaseRel}`);
  }
  let changelog = '';
  try {
    changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
  } catch {
    failures.push('4. CHANGELOG.md 缺失或不可读');
  }
  if (changelog !== '') {
    if (changelog.includes(`## [${version}]`)) lines.push(`4. CHANGELOG.md 含 ## [${version}] ✓`);
    else failures.push(`4. CHANGELOG.md 缺少 "## [${version}]" 小节`);
  }

  /* 5. files whitelist */
  const fileProblems = checkFilesWhitelist(pkg?.files);
  if (fileProblems.length > 0) {
    for (const problem of fileProblems) failures.push(`5. files 白名单：${problem}`);
  } else {
    lines.push(`5. files 白名单：${pkg.files.length} 项，无开发目录或打包产物 ✓`);
  }

  /* 6. prerelease channel */
  if (version.includes('-')) {
    if (npmTag.trim() === 'beta') {
      lines.push(`6. 发布通道：${version} 是预发布版本，npm_config_tag=beta ✓`);
    } else {
      failures.push(`6. 发布通道：${version} 是预发布版本，npm_config_tag 必须是 beta（当前 ${npmTag.trim() === '' ? '空' : JSON.stringify(npmTag)}）`);
    }
  } else {
    lines.push(`6. 发布通道：${version} 是稳定版，跳过`);
  }

  /* 7. package name */
  if (pkg?.name === PACKAGE_NAME) {
    lines.push(`7. 包名：${PACKAGE_NAME} ✓`);
  } else {
    failures.push(`7. 包名：期望 ${PACKAGE_NAME}，实际 ${JSON.stringify(pkg?.name)}`);
  }

  return { failures, lines };
}

/**
 * 读取 `root` 的 package.json 与 git 状态并评估七条断言。
 * @param {{root?: string, env?: Record<string, string|undefined>}} [options] - root and env.
 * @returns {{failures: string[], lines: string[], pkg: Record<string, unknown>}} result.
 */
export function runCheckVersion(options = {}) {
  const root = resolve(options.root ?? ROOT);
  const env = options.env ?? process.env;
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const headTags = gitLines(root, ['tag', '--points-at', 'HEAD']);
  const allTags = gitLines(root, ['tag', '-l']);
  const gitAvailable = headTags !== null && allTags !== null;
  const npmTag = env.npm_config_tag ?? env.NPM_CONFIG_TAG ?? '';
  const result = evaluateVersion({
    pkg,
    headTags: headTags ?? [],
    allTags: allTags ?? [],
    gitAvailable,
    npmTag,
    root,
  });
  return { ...result, pkg };
}

/* ------------------------------------------------------------------ CLI */

function main(argv) {
  let root = ROOT;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      console.log('用法：node scripts/check-version.mjs [--root <dir>]');
      return 0;
    }
    if (arg === '--root' && argv[index + 1] !== undefined && !argv[index + 1].startsWith('--')) {
      root = resolve(argv[++index]);
      continue;
    }
    console.error(`check-version: 未知参数 ${JSON.stringify(arg)}`);
    return 2;
  }
  if (!existsSync(join(root, 'package.json'))) {
    console.error(`check-version: 找不到 ${join(root, 'package.json')}`);
    return 1;
  }
  let result;
  try {
    result = runCheckVersion({ root });
  } catch (error) {
    console.error(`check-version: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  for (const line of result.lines) console.log(`check-version: ${line}`);
  if (result.failures.length > 0) {
    console.error(`\ncheck-version: ${result.failures.length} 条断言失败`);
    for (const failure of result.failures) console.error(`  ✗ ${failure}`);
    return 1;
  }
  console.log('\ncheck-version: OK（7 条断言通过）');
  return 0;
}

if (process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.exit(main(process.argv.slice(2)));
}
