/**
 * `package.json` 的 `icon` 与 `assets/icon*.{svg,png}` — the artwork the Host puts on this plugin's card.
 *
 * Contract: the Host reads `icon` as a package-relative path and inlines it as `data:…;base64,…`
 * into an `<img>` (single file ≤ 256 KiB). Inside an `<img>` there is no theme context, so a
 * `currentColor` paint resolves to black and vanishes on a dark card. These assertions are cheap
 * and fail the moment someone swaps in a themed outline or an oversized file.
 *
 * `assets/icon-180.png` is the raster the awesome-dsh-plugin submission points at via raw GitHub.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, win32 } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

/** Package root: this file lives two levels down, in test/contracts/. */
const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));

/** The ceiling the Host applies to one plugin icon. */
const MAX_ICON_BYTES = 262144;

/** The image kinds the Host will render. */
const RENDERABLE = ['.svg', '.png', '.jpg', '.jpeg', '.webp'];

/** Every paint an element declares, as written. */
const paints = (svg) => [...svg.matchAll(/\s(fill|stroke)="([^"]*)"/g)].map((match) => match[2].trim());

/**
 * Minimal well-formedness pass: every element that is not self-closing must be closed by the
 * matching tag, in order. Catches a hand-edited file with a forgotten `/>`, which the browser turns
 * into "no icon at all" without a console message.
 * @param {string} svg - the file's text.
 * @returns {string[]} one problem per broken pair.
 */
function tagBalance(svg) {
  const stack = [];
  const problems = [];
  for (const match of svg.matchAll(/<\/?([A-Za-z][\w:.-]*)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>/g)) {
    const [raw, name, , selfClose] = match;
    if (raw.startsWith('</')) {
      const open = stack.pop();
      if (open !== name) problems.push(`</${name}> 收的不是 <${open ?? '(空)'}>`);
    } else if (selfClose !== '/') stack.push(name);
  }
  if (stack.length > 0) problems.push(`未闭合：${stack.join(', ')}`);
  return problems;
}

test('package.json 的 icon 是包内相对路径，指向存在的可渲染图片，并且随包发布', () => {
  const icon = manifest.icon;
  assert.equal(typeof icon === 'string' && icon.trim() !== '', true, 'package.json 声明了 icon');
  assert.equal(isAbsolute(icon), false, 'icon 不是绝对路径');
  assert.equal(win32.isAbsolute(icon), false, 'icon 不是 Windows 绝对路径');
  assert.equal(/^[A-Za-z]:/.test(icon), false, 'icon 不带盘符');
  assert.equal(icon.split(/[\\/]/).includes('..'), false, 'icon 不靠 .. 跳出包目录');
  assert.equal(existsSync(join(ROOT, icon)), true, `icon 指向的文件存在：${icon}`);
  assert.equal(relative(ROOT, join(ROOT, icon)).startsWith('..'), false, '解析后仍在包内');
  assert.equal(RENDERABLE.some((extension) => icon.toLowerCase().endsWith(extension)), true,
    `icon 是宿主认得的图片类型（${RENDERABLE.join(' / ')}）`);
  // `files` 决定哪些路径进 tarball：图标掉出去，装到本机的副本就没有图标。
  const files = manifest.files;
  assert.equal(Array.isArray(files), true, 'package.json 有 files 白名单');
  assert.equal(files.some((entry) => icon === entry || icon.startsWith(`${entry}/`)), true, `files 覆盖 icon（${icon}）`);
  assert.equal(files.includes('assets'), true, 'files 含 assets 目录（icon-180.png 同目录随包发布）');
});

test('assets/icon.svg 自着色：不靠 currentColor 或继承式画法，并且真的写了颜色', () => {
  const svg = readFileSync(join(ROOT, manifest.icon), 'utf8');
  assert.equal(/currentcolor/i.test(svg), false, '图标里不出现 currentColor');
  const declared = paints(svg);
  const inherited = declared.filter((value) => /^(currentcolor|inherit|context-fill|context-stroke)$/i.test(value));
  assert.deepEqual(inherited, [], 'fill/stroke 不出现继承式取值');
  const literals = declared.filter((value) => /^#[0-9A-Fa-f]{3,8}$/.test(value));
  assert.equal(literals.length > 0, true, `至少一处字面颜色（实测 ${literals.length} 处）`);
  const allowed = declared.filter((value) => !/^#[0-9A-Fa-f]{3,8}$/.test(value)
    && !/^(none|url\(#[^)]+\))$/.test(value));
  assert.deepEqual(allowed, [], 'fill/stroke 只用字面色、none 或渐变引用');
});

test('assets/icon.svg 结构可解析：根是带命名空间、viewBox 与固有宽高的 svg，标签成对闭合', () => {
  const svg = readFileSync(join(ROOT, manifest.icon), 'utf8');
  const trimmed = svg.trimStart();
  assert.equal(/^<svg[\s>]/.test(trimmed), true, '根元素是 svg');
  const root = /^<svg([^>]*)>/.exec(trimmed)?.[1] ?? '';
  assert.equal(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/.test(root), true, '带 svg 命名空间');
  assert.equal(/\sviewBox="[-\d.]+[,\s]+[-\d.]+[,\s]+[-\d.]+[,\s]+[-\d.]+"/.test(root), true, '带 viewBox');
  assert.equal(/\swidth="[\d.]+"/.test(root) && /\sheight="[\d.]+"/.test(root), true, '声明了固有宽高');
  assert.deepEqual(tagBalance(svg), [], '标签成对闭合');
});

test('assets/icon.svg 与 assets/icon-180.png 都在宿主 256 KiB 闸之内', () => {
  for (const rel of [manifest.icon, 'assets/icon-180.png']) {
    const abs = join(ROOT, rel);
    assert.equal(existsSync(abs), true, `${rel} 存在`);
    const bytes = statSync(abs).size;
    assert.equal(bytes > 0 && bytes <= MAX_ICON_BYTES, true, `${rel}：${bytes} B ≤ ${MAX_ICON_BYTES} B`);
  }
  const svgBytes = readFileSync(join(ROOT, manifest.icon));
  const payload = svgBytes.toString('base64');
  assert.equal(payload.length, 4 * Math.ceil(svgBytes.length / 3), 'base64 载荷长度与字节数一致（没有换行或截断）');
  assert.equal(payload.length <= MAX_ICON_BYTES, true, `data URI 载荷 ${payload.length} 字符仍在上限内`);
  // 投稿 awesome-dsh-plugin 用的 raw 地址指向这张 PNG，缺了就是 404 破图。
  const png = readFileSync(join(ROOT, 'assets/icon-180.png'));
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'icon-180.png 是 PNG');
});
