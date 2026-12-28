#!/usr/bin/env node
/**
 * 文档门禁（`check:docs:standards`）：零依赖 ESM，只读本仓库文件。
 *
 * 校验项：
 *   1. 5 篇契约文档 `docs/contracts/{architecture,backend-api,client,data-model,host-support}.md`
 *      存在；每篇有头部元信息块（`> 类型：契约`、`> 读者：`、`> 真源：`、`> 更新触发：`、
 *      `> 规模上限：`）与 `## 范围`，且至少 4 个 `##` 章节；行数不超过头部声明的规模上限
 *      （上限 300 行）且不超过字节上限；
 *   2. 契约文档 / README / Release 文档里的相对链接（`[..](..)` 指向仓库内文件）都能解析到
 *      存在的文件；外部 URL 与页内锚点跳过；
 *   3. 5 篇契约文档合集中齐备关键事实：`Long-Poll`、`/focus`、`200`、`question`、`choice`、
 *      `input`、`--dsw-`、`body[data-ds-dark-theme]`、`window.__dshNotify`、`unknown-host`、
 *      `0.4.0-rc.1`、`plugins.bundle.config`、`view: 'summary' | 'page'`；
 *   4. 无陈旧断言：任何一行同时出现 `/focus` 与 `501` 即报错，除非该行带有明确的否定 /
 *      历史语境（如「不再返回 501」「曾返回 501」「no longer」）——见 STALE_FOCUS_EXEMPT；
 *      不得把本插件描述为仍挂载 `settings.section` / `settings.section.icon`，
 *      且入口说明须统一为「插件 → `@ztqing4agents/dsh-notify` → 设置」与
 *      「Plugins → `@ztqing4agents/dsh-notify` → Settings」；
 *   5. README.md、README.en.md、CHANGELOG.md、`docs/releases/v<version>.md` 存在；CHANGELOG
 *      含 `## [<version>]`；Release 文档首行为 `# v<version>`，文末含「详细变更日志」与
 *      `CHANGELOG.md` 链接；版本号与 `package.json` 一致；README 互相链接并链接 CHANGELOG；
 *   6. 文件规模上限：契约文档 ≤ 300 行 / 30 KB；README ≤ 300 行 / 24 KB。
 *
 * 失败打印具体文件与原因并 exit 1；成功打印 OK 与摘要 exit 0。
 *
 * 用法：node scripts/check-docs-standards.mjs [--root <dir>]
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

/** 5 篇契约文档（文件名，位于 docs/contracts/）。 */
export const CONTRACT_DOCS = Object.freeze([
  'architecture.md',
  'backend-api.md',
  'client.md',
  'data-model.md',
  'host-support.md',
]);

/** 头部元信息块必须出现的字段（顺序不强制，但每项必须独占一行 `> ` 开头）。 */
export const META_FIELDS = Object.freeze([
  { label: '类型', pattern: /^>\s*类型：契约\s*$/ },
  { label: '读者', pattern: /^>\s*读者：\S/ },
  { label: '真源', pattern: /^>\s*真源：\S/ },
  { label: '更新触发', pattern: /^>\s*更新触发：\S/ },
  { label: '规模上限', pattern: /^>\s*规模上限：\d+\s*$/ },
]);

/** 5 篇契约文档合集中必须出现的关键事实。 */
export const REQUIRED_FACTS = Object.freeze([
  'Long-Poll',
  '/focus',
  '200',
  'question',
  'choice',
  'input',
  '--dsw-',
  'body[data-ds-dark-theme]',
  'window.__dshNotify',
  'unknown-host',
  '0.4.0-rc.1',
  'plugins.bundle.config',
  "view: 'summary' | 'page'",
]);

/** 方案 A 的唯一入口说明（中英双语），须出现在文档入口与 README 中。 */
export const REQUIRED_ENTRY = Object.freeze([
  '插件 → `@ztqing4agents/dsh-notify` → 设置',
  'Plugins → `@ztqing4agents/dsh-notify` → Settings',
]);

/** 已移除的全局设置槽位：文档只允许在明确否定 / 历史语境中提到。 */
export const STALE_SECTION_EXEMPT = Object.freeze([
  '不再',
  '移除',
  '已迁',
  '旧',
  '历史',
  '曾',
  'no longer',
  'removed',
  'instead of',
  'not ',
  'retired',
]);

/**
 * 找出把本插件描述为仍挂载旧 `settings.section` / `settings.section.icon` 的行。
 * @param {string} text - 文档全文。
 * @returns {{line: number, text: string}[]} offending lines (1-based line numbers).
 */
export function findStaleSettingsSection(text) {
  const hits = [];
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!/settings\.section(?:\.icon)?/.test(line)) continue;
    const lower = line.toLowerCase();
    if (STALE_SECTION_EXEMPT.some((token) => lower.includes(token))) continue;
    hits.push({ line: index + 1, text: line.trim() });
  }
  return hits;
}

/** 规模上限。 */
export const MAX_CONTRACT_LINES = 300;
export const MAX_CONTRACT_BYTES = 30_000;
export const MAX_README_LINES = 300;
export const MAX_README_BYTES = 24_000;

/** 命中任一豁免词的行不视为陈旧断言（否定 / 历史语境）。 */
export const STALE_FOCUS_EXEMPT = Object.freeze([
  '不再',
  '不是',
  '并非',
  '而非',
  '而不是',
  '曾',
  '此前',
  '原先',
  '原来',
  '历史',
  'phase 1',
  'no longer',
  'not ',
  'rather than',
  'instead of',
]);

/**
 * 找出一行同时出现 `/focus` 与 `501` 且没有否定 / 历史语境的陈旧断言。
 *
 * @param {string} text - 文档全文。
 * @returns {{line: number, text: string}[]} offending lines (1-based line numbers).
 */
export function findStaleFocus501(text) {
  const hits = [];
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.includes('/focus')) continue;
    if (!/\b501\b/.test(line)) continue;
    const lower = line.toLowerCase();
    if (STALE_FOCUS_EXEMPT.some((token) => lower.includes(token))) continue;
    hits.push({ line: index + 1, text: line.trim() });
  }
  return hits;
}

/**
 * 提取 Markdown 里的相对链接目标（跳过页内锚点与带 scheme 的外部链接）。
 *
 * @param {string} text - Markdown 全文。
 * @returns {string[]} relative targets.
 */
export function extractRelativeLinks(text) {
  const links = [];
  const re = /!?\[[^\]]*\]\(\s*(<[^>]+>|[^)\s]+)(?:\s+["'][^"']*["'])?\s*\)/g;
  let match;
  while ((match = re.exec(text)) !== null) {
    let target = match[1].trim();
    if (target.startsWith('<') && target.endsWith('>')) target = target.slice(1, -1).trim();
    if (target === '' || target.startsWith('#')) continue;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target)) continue; // http:, https:, mailto: ...
    if (target.startsWith('//')) continue;
    links.push(target);
  }
  return links;
}

/**
 * 校验一份文档内的相对链接都可解析。
 *
 * @param {string} root - 仓库根。
 * @param {string} relPath - 文档相对路径。
 * @param {string} text - 文档全文。
 * @returns {{problems: string[], resolved: number}} problems and how many links were checked.
 */
export function checkLinks(root, relPath, text) {
  const problems = [];
  const rootAbs = resolve(root);
  const docDir = dirname(join(rootAbs, relPath));
  let resolved = 0;
  for (const target of extractRelativeLinks(text)) {
    const clean = target.split('#')[0].split('?')[0];
    if (clean === '') continue;
    let decoded = clean;
    try {
      decoded = decodeURIComponent(clean);
    } catch {
      // keep raw text
    }
    const abs = resolve(docDir, decoded);
    if (abs !== rootAbs && !abs.startsWith(`${rootAbs}${process.platform === 'win32' ? '\\' : '/'}`)) {
      problems.push(`${relPath}: 相对链接指向仓库之外 ${JSON.stringify(target)}`);
      continue;
    }
    resolved += 1;
    if (!existsSync(abs)) problems.push(`${relPath}: 相对链接无法解析 ${JSON.stringify(target)}`);
  }
  return { problems, resolved };
}

/**
 * 校验一篇契约文档。
 *
 * @param {string} root - 仓库根。
 * @param {string} name - 文件名（位于 docs/contracts/）。
 * @returns {{problems: string[], headings: number, links: number}} result.
 */
export function checkContractDoc(root, name) {
  const rel = `docs/contracts/${name}`;
  const abs = join(root, rel);
  const problems = [];
  if (!existsSync(abs)) {
    problems.push(`${rel}: 文件缺失`);
    return { problems, headings: 0, links: 0 };
  }
  const text = readFileSync(abs, 'utf8');
  const lines = text.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n');
  const bytes = Buffer.byteLength(text, 'utf8');
  if (lines.length > MAX_CONTRACT_LINES) problems.push(`${rel}: ${lines.length} 行，超过上限 ${MAX_CONTRACT_LINES}`);
  if (bytes > MAX_CONTRACT_BYTES) problems.push(`${rel}: ${bytes} 字节，超过上限 ${MAX_CONTRACT_BYTES}`);
  for (const field of META_FIELDS) {
    if (!lines.some((line) => field.pattern.test(line.trim()))) {
      problems.push(`${rel}: 头部元信息缺少「> ${field.label}：…」行`);
    }
  }
  const capLine = lines.find((line) => /^>\s*规模上限：\d+\s*$/.test(line.trim()));
  if (capLine !== undefined) {
    const cap = Number(/规模上限：(\d+)/.exec(capLine)?.[1] ?? '0');
    if (cap <= 0 || cap > MAX_CONTRACT_LINES) problems.push(`${rel}: 规模上限 ${cap} 不合法（1..${MAX_CONTRACT_LINES}）`);
    else if (lines.length > cap) problems.push(`${rel}: ${lines.length} 行，超过头部声明的规模上限 ${cap}`);
  }
  if (!lines.some((line) => /^## 范围\s*$/.test(line.trim()))) problems.push(`${rel}: 缺少「## 范围」章节`);
  const headings = lines.filter((line) => /^## \S/.test(line)).length;
  if (headings < 4) problems.push(`${rel}: 仅 ${headings} 个二级章节，至少需要 4 个`);
  for (const hit of findStaleFocus501(text)) {
    problems.push(`${rel}:${hit.line}: 陈旧断言（把 /focus 描述为 501）：${hit.text.slice(0, 80)}`);
  }
  for (const hit of findStaleSettingsSection(text)) {
    problems.push(`${rel}:${hit.line}: 陈旧入口（把本插件描述为挂载 settings.section）：${hit.text.slice(0, 80)}`);
  }
  const linkResult = checkLinks(root, rel, text);
  problems.push(...linkResult.problems);
  return { problems, headings, links: linkResult.resolved };
}

/**
 * 对给定仓库根跑完整文档门禁。
 *
 * @param {string} [root] - 仓库根，默认本仓库。
 * @returns {{problems: string[], summary: {contracts: number, links: number, facts: number, version: string}}} result.
 */
export function runChecks(root = ROOT) {
  const rootAbs = resolve(root);
  const problems = [];
  let version = '';
  try {
    const pkg = JSON.parse(readFileSync(join(rootAbs, 'package.json'), 'utf8'));
    version = typeof pkg.version === 'string' ? pkg.version : '';
    if (version === '') problems.push('package.json: 缺少 version');
  } catch {
    problems.push('package.json: 缺失或无法解析');
  }

  /* 1. 契约文档 */
  let headings = 0;
  let links = 0;
  const docTexts = [];
  for (const name of CONTRACT_DOCS) {
    const result = checkContractDoc(rootAbs, name);
    problems.push(...result.problems);
    headings += result.headings;
    links += result.links;
    const abs = join(rootAbs, 'docs', 'contracts', name);
    if (existsSync(abs)) docTexts.push(readFileSync(abs, 'utf8'));
  }

  /* 2. 关键事实与统一入口 */
  const combined = docTexts.join('\n');
  let facts = 0;
  for (const fact of REQUIRED_FACTS) {
    if (combined.includes(fact)) facts += 1;
    else problems.push(`docs/contracts: 5 篇契约文档合集中缺少关键事实 ${JSON.stringify(fact)}`);
  }
  for (const entry of REQUIRED_ENTRY) {
    if (!combined.includes(entry)) problems.push(`docs/contracts: 缺少方案 A 入口说明 ${JSON.stringify(entry)}`);
  }

  /* 3. README / CHANGELOG / Release 文档 */
  const readmeSpecs = [
    { rel: 'README.md', other: 'README.en.md', entry: REQUIRED_ENTRY[0] },
    { rel: 'README.en.md', other: 'README.md', entry: REQUIRED_ENTRY[1] },
  ];
  for (const spec of readmeSpecs) {
    const abs = join(rootAbs, spec.rel);
    if (!existsSync(abs)) {
      problems.push(`${spec.rel}: 文件缺失`);
      continue;
    }
    const text = readFileSync(abs, 'utf8');
    const lines = text.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n');
    const bytes = Buffer.byteLength(text, 'utf8');
    if (lines.length > MAX_README_LINES) problems.push(`${spec.rel}: ${lines.length} 行，超过上限 ${MAX_README_LINES}`);
    if (bytes > MAX_README_BYTES) problems.push(`${spec.rel}: ${bytes} 字节，超过上限 ${MAX_README_BYTES}`);
    if (!text.includes(spec.other)) problems.push(`${spec.rel}: 缺少指向 ${spec.other} 的链接`);
    if (!text.includes('CHANGELOG.md')) problems.push(`${spec.rel}: 缺少指向 CHANGELOG.md 的链接`);
    if (!text.includes(spec.entry)) problems.push(`${spec.rel}: 缺少方案 A 入口说明 ${JSON.stringify(spec.entry)}`);
    for (const hit of findStaleFocus501(text)) {
      problems.push(`${spec.rel}:${hit.line}: 陈旧断言（把 /focus 描述为 501）：${hit.text.slice(0, 80)}`);
    }
    for (const hit of findStaleSettingsSection(text)) {
      problems.push(`${spec.rel}:${hit.line}: 陈旧入口（把本插件描述为挂载 settings.section）：${hit.text.slice(0, 80)}`);
    }
    const linkResult = checkLinks(rootAbs, spec.rel, text);
    problems.push(...linkResult.problems);
    links += linkResult.resolved;
  }

  const changelogRel = 'CHANGELOG.md';
  if (!existsSync(join(rootAbs, changelogRel))) {
    problems.push(`${changelogRel}: 文件缺失`);
  } else {
    const text = readFileSync(join(rootAbs, changelogRel), 'utf8');
    if (version !== '' && !text.includes(`## [${version}]`)) {
      problems.push(`${changelogRel}: 缺少 "## [${version}]" 小节（版本号须与 package.json 一致）`);
    }
    for (const hit of findStaleFocus501(text)) {
      problems.push(`${changelogRel}:${hit.line}: 陈旧断言（把 /focus 描述为 501）：${hit.text.slice(0, 80)}`);
    }
    for (const hit of findStaleSettingsSection(text)) {
      problems.push(`${changelogRel}:${hit.line}: 陈旧入口（把本插件描述为挂载 settings.section）：${hit.text.slice(0, 80)}`);
    }
    const linkResult = checkLinks(rootAbs, changelogRel, text);
    problems.push(...linkResult.problems);
  }

  const releaseRel = `docs/releases/v${version}.md`;
  if (!existsSync(join(rootAbs, releaseRel))) {
    problems.push(`${releaseRel}: 文件缺失（版本号取自 package.json）`);
  } else {
    const text = readFileSync(join(rootAbs, releaseRel), 'utf8');
    const lines = text.replace(/\r\n?/g, '\n').split('\n');
    if (lines[0]?.trim() !== `# v${version}`) {
      problems.push(`${releaseRel}: 首行必须是 "# v${version}"，实际是 ${JSON.stringify(lines[0] ?? '')}`);
    }
    if (!text.includes('**详细变更日志**') || !text.includes('CHANGELOG.md')) {
      problems.push(`${releaseRel}: 文末缺少「**详细变更日志**」与 CHANGELOG.md 链接`);
    }
    for (const hit of findStaleFocus501(text)) {
      problems.push(`${releaseRel}:${hit.line}: 陈旧断言（把 /focus 描述为 501）：${hit.text.slice(0, 80)}`);
    }
    for (const hit of findStaleSettingsSection(text)) {
      problems.push(`${releaseRel}:${hit.line}: 陈旧入口（把本插件描述为挂载 settings.section）：${hit.text.slice(0, 80)}`);
    }
    const linkResult = checkLinks(rootAbs, releaseRel, text);
    problems.push(...linkResult.problems);
    links += linkResult.resolved;
  }

  return {
    problems,
    summary: {
      contracts: docTexts.length,
      headings,
      links,
      facts,
      version,
    },
  };
}

/* ------------------------------------------------------------------ CLI */

function main(argv) {
  let root = ROOT;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      console.log('用法：node scripts/check-docs-standards.mjs [--root <dir>]');
      return 0;
    }
    if (arg === '--root' && argv[index + 1] !== undefined && !argv[index + 1].startsWith('--')) {
      root = resolve(argv[++index]);
      continue;
    }
    console.error(`check:docs:standards: 未知参数 ${JSON.stringify(arg)}`);
    return 2;
  }
  const { problems, summary } = runChecks(root);
  if (problems.length > 0) {
    for (const problem of problems) console.error(`check-docs-standards: ${problem}`);
    console.error(`check:docs:standards FAIL（${problems.length} 个问题）`);
    return 1;
  }
  console.log(`check:docs:standards OK（契约文档 ${summary.contracts}/5，${summary.headings} 个二级章节，${summary.links} 条相对链接可解析，关键事实 ${summary.facts}/${REQUIRED_FACTS.length}，入口 ${REQUIRED_ENTRY.length}/${REQUIRED_ENTRY.length}，版本 v${summary.version}）`);
  return 0;
}

if (process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.exit(main(process.argv.slice(2)));
}
