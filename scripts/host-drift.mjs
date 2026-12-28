#!/usr/bin/env node
/**
 * 宿主漂移检查：把本机 `app.asar` 重新提取的宿主基线，与入库的
 * `docs/reference/host-baseline.json` 对比，给出 L1 / L2 / L3 分级与变化项清单。
 * 零依赖、只读、不联网。
 *
 * 对比面（与本插件实际依赖面一一对应）：
 *   - 宿主版本是否仍在 `scripts/hosts.mjs` 的 `peerRange` 内；
 *   - asar 字节数与 sha256（仅提示）；
 *   - 2 个强监控槽位：`plugins.bundle.config`、`sidebar.workspaces.session.menu.item`；
 *     另把 `settings.section`、`settings.section.icon` 作为非必选宿主上下文记录
 *     （本插件已移除对它们的依赖，宿主修改或移除不再触发 L3）；
 *   - 4 个宿主事件：`agent/status`、`agent/disposed`、`session/event`、`user-questions/request`；
 *   - `sessionQuery` 服务与 `uiWorkspace.openSession`、`uiSession.adapter.current.subscribe`；
 *   - 主题 token：`--dsw-*` 的 light / dark 值、数量与暗色选择器 `body[data-ds-dark-theme]`。
 *
 * 分级规则（写死在这里，不靠感觉）：
 *   L1（exit 0，兼容）：宿主版本变化（仍在 peerRange 内）、asar 字节/sha 变化、新增 token、
 *                       新增槽位/事件/occupants/事件 payload 字段、新增 registerOptions 可选字段
 *                       之外的一切「只增不改」变化，以及未影响本插件依赖面的实现细节变化。
 *   L2（exit 2，需关注）：非破坏性的契约变化——
 *                       · token 值变化（--dsw-* 的 light / dark 值）、非关键 token 被移除；
 *                       · 槽位 summary / declaredBy / example / catalogSource 文本变化；
 *                       · registerOptions 新增可选字段；declaration / registration 状态变化；
 *                       · occupants 新增或移除（含 Legacy 槽位）；
 *                       · 事件 payload 新增字段、statusType 文本变化、user-questions 的
 *                         usage / prepend 选项文本变化；
 *                       · Legacy 槽位 `sidebar.workspaces.session.menu.item` 的 catalog 描述、
 *                         Legacy 标记、occupants、registration 变化（始终显式标 LEGACY）。
 *   L3（exit 1，破坏性）：关键依赖面被移除 / 改名 / 改签名——
 *                       · 2 个强监控槽位任一缺失，或 kind / scope / ownerProps / 已有 registerOptions
 *                         的 name / requirement / type 变化，或新增 required 选项；
 *                       · 事件缺失，或 signature / mode / payload 字段被移除或改类型；
 *                       · AgentStatus 不再包含 idle / running；`prepend` 监听选项消失；
 *                       · `sessionQuery` 缺失或 service / type / inject 变化；
 *                       · `uiSession.adapter.current.subscribe` 缺失，signature 或返回值变化；
 *                       · `uiWorkspace.openSession` 缺失或签名变化；
 *                       · 暗色选择器不再是 `body[data-ds-dark-theme]`，或本插件实际使用的
 *                         关键 token（CRITICAL_TOKENS）在 light / dark 任一缺失；
 *                       · 宿主版本缺失或超出 peerRange。
 *   SKIP（exit 3）：缺基线或缺 asar（或 asar 无法解析）——打印 SKIP，不抛裸异常。
 *
 * 用法：
 *   node scripts/host-drift.mjs [--baseline <path>] [--asar <path>] [--json] [--help]
 * 环境变量：DSH_HOST_BASELINE 覆盖基线；DSH_APP_ASAR 覆盖 asar 路径。
 *
 * 导出 `classifyDrift(baseline, current)` 供单测用合成数据覆盖 L1 / L2 / L3。
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { HOST_ASAR, extractBaseline } from './asar-read.mjs';
import { peerRange, supportedHosts } from './hosts.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

/** 默认基线路径；`DSH_HOST_BASELINE` 或 `--baseline` 可覆盖。 */
export const DEFAULT_BASELINE = join(ROOT, 'docs', 'reference', 'host-baseline.json');

/** 退出码约定。 */
export const EXIT_CODES = Object.freeze({ L1: 0, L3: 1, L2: 2, SKIP: 3 });

/** 本插件强监控的 2 个宿主槽位。 */
export const REQUIRED_SLOTS = Object.freeze(['plugins.bundle.config', 'sidebar.workspaces.session.menu.item']);

/** 仅记录、不再作为必选依赖的宿主设置槽位（方案 A 已从这两个槽位迁移）。 */
export const OPTIONAL_SLOTS = Object.freeze(['settings.section', 'settings.section.icon']);

/** 重点监控的 Legacy 槽位（宿主标为 Legacy 外部行、无内置注册者）。 */
export const LEGACY_SLOT = 'sidebar.workspaces.session.menu.item';

/** 本插件订阅的 4 个宿主事件。 */
export const REQUIRED_EVENTS = Object.freeze(['agent/status', 'agent/disposed', 'session/event', 'user-questions/request']);

/** 本插件 settings.css 实际使用的关键主题 token（light / dark 都必须存在）。 */
export const CRITICAL_TOKENS = Object.freeze([
  '--dsw-alias-bg-base',
  '--dsw-alias-card-fill',
  '--dsw-alias-label-primary',
  '--dsw-alias-label-secondary',
  '--dsw-alias-label-tertiary',
  '--dsw-alias-border-l2',
  '--dsw-alias-interactive-bg-hover',
  '--dsw-alias-state-error-primary',
  '--dsw-alias-state-success-primary',
]);

/** 宿主暗色主题选择器。 */
export const DARK_SELECTOR = 'body[data-ds-dark-theme]';

/** 宿主区间形态：`>=X.Y.Z-0 <A.B.C-0`。 */
const RANGE = /^>=(\d+)\.(\d+)\.(\d+)-0 <(\d+)\.(\d+)\.(\d+)-0$/;

/**
 * 解析语义化版本。
 * @param {unknown} value - 版本文本。
 * @returns {{core: number[]}|null} parsed core, or null.
 */
export function parseVersion(value) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(typeof value === 'string' ? value.trim() : '');
  if (match === null) return null;
  return { core: [Number(match[1]), Number(match[2]), Number(match[3])] };
}

/**
 * 版本是否落在 `peerRange` 内。
 * @param {unknown} version - 宿主版本。
 * @param {string} [range] - 区间字符串。
 * @returns {boolean} true when covered.
 */
export function inPeerRange(version, range = peerRange) {
  const match = RANGE.exec(range);
  const parsed = parseVersion(version);
  if (match === null || parsed === null) return false;
  const lower = [Number(match[1]), Number(match[2]), Number(match[3])];
  const upper = [Number(match[4]), Number(match[5]), Number(match[6])];
  const cmp = (a, b) => {
    for (let index = 0; index < 3; index += 1) {
      if (a[index] !== b[index]) return a[index] - b[index];
    }
    return 0;
  };
  return cmp(parsed.core, lower) >= 0 && cmp(parsed.core, upper) < 0;
}

/**
 * 截断长文本用于报告。
 * @param {unknown} value - 任意值。
 * @param {number} [max] - 最大长度。
 * @returns {string} display text.
 */
function short(value, max = 48) {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * 对比两份基线并分级（纯函数，无 I/O）。
 *
 * @param {Record<string, any>} baseline - 入库基线（docs/reference/host-baseline.json）。
 * @param {Record<string, any>} current - 本次从 asar 重新提取的基线。
 * @returns {{level: 'L1'|'L2'|'L3', exitCode: number, findings: {level: string, code: string, message: string, legacy?: boolean, details?: string[]}[], legacy: Record<string, unknown>, summary: Record<string, number>}} drift report.
 */
export function classifyDrift(baseline, current) {
  /** @type {{level: string, code: string, message: string, legacy?: boolean, details?: string[]}[]} */
  const findings = [];
  const add = (level, code, message, extra = {}) => {
    findings.push({ level, code, message, ...extra });
  };

  /* ---------------------------------------------------------- 1. 宿主版本 */
  const baseVersion = baseline?.host?.version ?? null;
  const currentVersion = current?.host?.version ?? null;
  if (typeof currentVersion !== 'string' || currentVersion === '') {
    add('L3', 'host-version-missing', '当前 asar 无法读出宿主版本（@deepseek-ai/dsh package.json 缺失或 version 非字符串）');
  } else if (!inPeerRange(currentVersion, peerRange)) {
    add('L3', 'host-version-out-of-range', `宿主版本 ${currentVersion} 超出支持区间 ${peerRange}`);
  } else if (currentVersion !== baseVersion) {
    const registered = supportedHosts.includes(currentVersion);
    add(
      'L1',
      'host-version-changed',
      `宿主版本 ${String(baseVersion)} → ${currentVersion}（仍在 ${peerRange} 内${registered ? '' : '；未登记在 supportedHosts，建议补测后加入'}）`,
    );
  }

  /* ---------------------------------------------------------- 2. asar 字节 / sha */
  if (baseline?.source?.asarBytes !== current?.source?.asarBytes) {
    add('L1', 'asar-bytes-changed', `asar 字节数 ${String(baseline?.source?.asarBytes)} → ${String(current?.source?.asarBytes)}`);
  }
  if (baseline?.source?.asarSha256 !== current?.source?.asarSha256) {
    add('L1', 'asar-sha-changed', `asar sha256 ${short(baseline?.source?.asarSha256, 16)} → ${short(current?.source?.asarSha256, 16)}`);
  }

  /* ---------------------------------------------------------- 3. 槽位 */
  const baseSlots = baseline?.slots ?? {};
  const currentSlots = current?.slots ?? {};
  for (const key of REQUIRED_SLOTS) {
    const legacy = key === LEGACY_SLOT;
    const bs = baseSlots[key];
    const cs = currentSlots[key];
    const flag = legacy ? '（LEGACY）' : '';
    if (bs === undefined || bs.found !== true) {
      add('L3', 'baseline-slot-missing', `基线缺少槽位 ${key}${flag}`, legacy ? { legacy: true } : {});
      continue;
    }
    if (cs === undefined || cs.found !== true) {
      add('L3', 'slot-missing', `槽位 ${key} 缺失${flag}`, legacy ? { legacy: true } : {});
      continue;
    }
    if (cs.kind !== bs.kind) add('L3', 'slot-kind-changed', `槽位 ${key} 的 kind ${String(bs.kind)} → ${String(cs.kind)}${flag}`, legacy ? { legacy: true } : {});
    if (cs.scope !== bs.scope) add('L3', 'slot-scope-changed', `槽位 ${key} 的 scope ${String(bs.scope)} → ${String(cs.scope)}${flag}`, legacy ? { legacy: true } : {});

    // registerOptions：已有条目改名/改类型/改必填 → L3；新增 optional → L2；新增 required → L3。
    const bOpts = new Map((Array.isArray(bs.registerOptions) ? bs.registerOptions : []).map((opt) => [opt?.name, opt]));
    const cOpts = new Map((Array.isArray(cs.registerOptions) ? cs.registerOptions : []).map((opt) => [opt?.name, opt]));
    for (const [name, bOpt] of bOpts) {
      const cOpt = cOpts.get(name);
      if (cOpt === undefined) {
        add('L3', 'slot-register-option-removed', `槽位 ${key} 的 registerOptions 移除了 ${String(name)}${flag}`, legacy ? { legacy: true } : {});
      } else if (cOpt.requirement !== bOpt.requirement || cOpt.type !== bOpt.type) {
        add(
          'L3',
          'slot-register-option-changed',
          `槽位 ${key} 的 registerOptions.${String(name)} 变化：${String(bOpt.requirement)}/${String(bOpt.type)} → ${String(cOpt.requirement)}/${String(cOpt.type)}${flag}`,
          legacy ? { legacy: true } : {},
        );
      }
    }
    for (const [name, cOpt] of cOpts) {
      if (bOpts.has(name)) continue;
      if (cOpt?.requirement === 'optional') {
        add('L2', 'slot-register-option-added', `槽位 ${key} 的 registerOptions 新增可选字段 ${String(name)}（${String(cOpt.type)}）${flag}`, legacy ? { legacy: true } : {});
      } else {
        add('L3', 'slot-required-option-added', `槽位 ${key} 的 registerOptions 新增必填字段 ${String(name)}（${String(cOpt?.type)}）${flag}`, legacy ? { legacy: true } : {});
      }
    }

    // ownerProps：任何文本变化都按破坏性处理。
    if (JSON.stringify(bs.ownerProps ?? []) !== JSON.stringify(cs.ownerProps ?? [])) {
      add('L3', 'slot-owner-props-changed', `槽位 ${key} 的 ownerProps 变化${flag}`, legacy ? { legacy: true } : {});
    }

    // 描述性元数据：非破坏性变化 → L2；Legacy 槽位单独标记。
    if (cs.summary !== bs.summary) {
      add('L2', 'slot-summary-changed', `槽位 ${key} 的 summary 变化${flag}：${short(bs.summary)} → ${short(cs.summary)}`, legacy ? { legacy: true } : {});
      if (legacy && /legacy/i.test(String(bs.summary ?? '')) && !/legacy/i.test(String(cs.summary ?? ''))) {
        add('L2', 'legacy-marker-lost', `Legacy 槽位 ${key} 的 summary 不再标注 Legacy：${short(cs.summary, 80)}`, { legacy: true });
      }
    }
    if (cs.declaredBy !== bs.declaredBy) {
      add('L2', 'slot-declared-by-changed', `槽位 ${key} 的 declaredBy 变化${flag}：${short(bs.declaredBy)} → ${short(cs.declaredBy)}`, legacy ? { legacy: true } : {});
    }
    if (cs.example !== bs.example) {
      add('L2', 'slot-example-changed', `槽位 ${key} 的 example 变化${flag}`, legacy ? { legacy: true } : {});
    }
    if (cs.catalogSource !== bs.catalogSource) {
      add('L2', 'slot-catalog-source-changed', `槽位 ${key} 的 catalogSource 变化${flag}：${short(bs.catalogSource)} → ${short(cs.catalogSource)}`, legacy ? { legacy: true } : {});
    }

    // 契约声明（slots.ts 里的类型声明）。
    const bDecl = bs.declaration?.found === true;
    const cDecl = cs.declaration?.found === true;
    if (bDecl && !cDecl) {
      add('L3', 'slot-declaration-missing', `槽位 ${key} 的 slots.ts 类型声明缺失${flag}`, legacy ? { legacy: true } : {});
    } else if (bDecl && cDecl && cs.declaration?.matched !== bs.declaration?.matched) {
      add('L2', 'slot-declaration-changed', `槽位 ${key} 的 slots.ts 类型声明文本变化${flag}：${short(bs.declaration?.matched)} → ${short(cs.declaration?.matched)}`, legacy ? { legacy: true } : {});
    }

    // 内置注册者（registration）。
    const bReg = bs.registration?.found === true;
    const cReg = cs.registration?.found === true;
    if (bReg !== cReg) {
      add(
        'L2',
        cReg ? 'slot-registration-appeared' : 'slot-registration-missing',
        `槽位 ${key} 的内置 registration found ${String(bReg)} → ${String(cReg)}${flag}`,
        legacy ? { legacy: true } : {},
      );
    }

    // occupants：新增 / 移除都列清单（L2）。
    const bOcc = Array.isArray(bs.occupants) ? bs.occupants : [];
    const cOcc = Array.isArray(cs.occupants) ? cs.occupants : [];
    const addedOcc = cOcc.filter((item) => !bOcc.includes(item));
    const removedOcc = bOcc.filter((item) => !cOcc.includes(item));
    if (addedOcc.length > 0) {
      add('L2', 'slot-occupants-added', `槽位 ${key} 新增 occupants${flag}：${addedOcc.join('；')}`, legacy ? { legacy: true } : {});
    }
    if (removedOcc.length > 0) {
      add('L2', 'slot-occupants-removed', `槽位 ${key} 移除 occupants${flag}：${removedOcc.join('；')}`, legacy ? { legacy: true } : {});
    }
  }
  for (const key of Object.keys(currentSlots)) {
    if (!(key in baseSlots)) add('L1', 'slot-added', `宿主新增槽位 ${key}`);
  }

  /* ---------------------------------------------------------- 3b. 非必选设置槽位 */
  const optionalState = Object.fromEntries(OPTIONAL_SLOTS.map((key) => [key, currentSlots[key]?.found === true]));

  /* ---------------------------------------------------------- 4. 宿主事件 */
  const baseEvents = baseline?.events ?? {};
  const currentEvents = current?.events ?? {};
  for (const key of REQUIRED_EVENTS) {
    const bs = baseEvents[key];
    const cs = currentEvents[key];
    if (bs === undefined || bs.found !== true) {
      add('L3', 'baseline-event-missing', `基线缺少事件 ${key}`);
      continue;
    }
    if (cs === undefined || cs.found !== true) {
      add('L3', 'event-missing', `宿主事件 ${key} 缺失`);
      continue;
    }
    if (cs.signature !== bs.signature) {
      add('L3', 'event-signature-changed', `事件 ${key} 签名变化：${short(bs.signature, 90)} → ${short(cs.signature, 90)}`);
    }
    if ((cs.mode ?? null) !== (bs.mode ?? null)) {
      add('L3', 'event-mode-changed', `事件 ${key} 的派发模式 ${String(bs.mode)} → ${String(cs.mode)}`);
    }
    if (bs.payload !== undefined) {
      if (cs.payload === undefined || cs.payload === null) {
        add('L3', 'event-payload-missing', `事件 ${key} 的 payload 描述缺失`);
      } else {
        for (const field of Object.keys(bs.payload)) {
          if (!(field in cs.payload)) add('L3', 'event-payload-removed', `事件 ${key} 的 payload 移除字段 ${field}`);
          else if (cs.payload[field] !== bs.payload[field]) {
            add('L3', 'event-payload-changed', `事件 ${key} 的 payload.${field} 类型 ${String(bs.payload[field])} → ${String(cs.payload[field])}`);
          }
        }
        for (const field of Object.keys(cs.payload)) {
          if (!(field in bs.payload)) add('L2', 'event-payload-added', `事件 ${key} 的 payload 新增字段 ${field}（${String(cs.payload[field])}）`);
        }
      }
    }
    if (bs.statusType !== undefined) {
      const next = cs.statusType;
      if (typeof next !== 'string' || !next.includes('idle') || !next.includes('running')) {
        add('L3', 'event-status-type-broken', `AgentStatus 不再是 idle | running：${short(next)}`);
      } else if (next !== bs.statusType) {
        add('L2', 'event-status-type-changed', `AgentStatus 文本变化：${short(bs.statusType)} → ${short(next)}`);
      }
    }
    if (key === 'user-questions/request') {
      if (bs.listenerOption?.found === true) {
        if (cs.listenerOption?.found !== true) {
          add('L3', 'question-prepend-option-missing', 'ctx.on 不再声明 prepend?: boolean（只读旁路订阅失去依据）');
        } else if (cs.listenerOption?.matched !== bs.listenerOption?.matched) {
          add('L2', 'question-prepend-option-changed', `prepend 选项声明文本变化：${short(bs.listenerOption?.matched)} → ${short(cs.listenerOption?.matched)}`);
        }
      }
      if (bs.usage?.found === true) {
        if (cs.usage?.found !== true) {
          add('L2', 'question-usage-missing', 'user-questions 的 ctx.waterfall(\'user-questions/request\') 用法不再命中');
        } else if (cs.usage?.matched !== bs.usage?.matched) {
          add('L2', 'question-usage-changed', `user-questions 的 waterfall 用法文本变化：${short(bs.usage?.matched)} → ${short(cs.usage?.matched)}`);
        }
      }
    }
  }
  for (const key of Object.keys(currentEvents)) {
    if (!(key in baseEvents)) add('L1', 'event-added', `宿主新增事件 ${key}`);
  }

  /* ---------------------------------------------------------- 5. sessionQuery */
  if (baseline?.sessionQuery?.found === true) {
    const bs = baseline.sessionQuery;
    const cs = current?.sessionQuery;
    if (cs === undefined || cs.found !== true) {
      add('L3', 'session-query-missing', 'ctx.sessionQuery（SessionQueryEngine）缺失');
    } else {
      for (const field of ['service', 'type', 'inject']) {
        if ((cs[field] ?? null) !== (bs[field] ?? null)) {
          add('L3', 'session-query-signature-changed', `sessionQuery.${field} ${String(bs[field])} → ${String(cs[field])}`);
        }
      }
      for (const field of ['declaration', 'classDeclaration', 'constructor']) {
        if (bs[field]?.found === true && cs[field]?.found !== true) {
          add('L3', 'session-query-declaration-missing', `sessionQuery 的 ${field} 声明不再命中`);
        }
      }
      if ((cs.packageVersion ?? null) !== (bs.packageVersion ?? null)) {
        add('L1', 'session-query-version-changed', `sessionQuery 包版本 ${String(bs.packageVersion)} → ${String(cs.packageVersion)}`);
      }
    }
  }

  /* ---------------------------------------------------------- 6. 客户端上下文 */
  const bUi = baseline?.clientContext?.activeSessionId?.alternatives?.uiSession;
  const cUi = current?.clientContext?.activeSessionId?.alternatives?.uiSession;
  if (bUi !== undefined) {
    if (cUi === undefined) {
      add('L3', 'uisession-missing', 'uiSession.adapter.current 的基线信息缺失');
    } else {
      if (bUi.adapter?.found === true && (cUi.adapter?.found !== true || cUi.adapter?.type !== bUi.adapter?.type)) {
        add('L3', 'uisession-adapter-changed', `uiSession.adapter.current 类型 ${String(bUi.adapter?.type)} → ${String(cUi.adapter?.type)}`);
      }
      const bSub = bUi.subscribe ?? {};
      const cSub = cUi.subscribe ?? {};
      if (bSub.found === true) {
        if (cSub.found !== true) {
          add('L3', 'uisession-subscribe-missing', 'uiSession.adapter.current.subscribe 缺失（N3 自动撤回与切回检测失去依据）');
        } else {
          if (cSub.signature !== bSub.signature) {
            add('L3', 'uisession-subscribe-signature-changed', `subscribe 签名变化：${short(bSub.signature, 80)} → ${short(cSub.signature, 80)}`);
          }
          if (cSub.returns !== bSub.returns) {
            add('L3', 'uisession-subscribe-returns-changed', `subscribe 返回值契约变化：${short(bSub.returns, 80)} → ${short(cSub.returns, 80)}`);
          }
        }
      }
    }
  }
  const bWs = baseline?.clientContext?.uiWorkspace;
  const cWs = current?.clientContext?.uiWorkspace;
  if (bWs?.found === true) {
    if (cWs === undefined || cWs.found !== true) {
      add('L3', 'uiworkspace-missing', 'ctx.uiWorkspace 服务缺失');
    } else if (bWs.openSession?.found === true) {
      if (cWs.openSession?.found !== true) {
        add('L3', 'uiworkspace-open-session-missing', 'uiWorkspace.openSession 缺失');
      } else if (cWs.openSession?.matched !== bWs.openSession?.matched) {
        add('L3', 'uiworkspace-open-session-changed', `uiWorkspace.openSession 签名变化：${short(bWs.openSession?.matched, 80)} → ${short(cWs.openSession?.matched, 80)}`);
      }
    }
  }

  /* ---------------------------------------------------------- 7. 主题 token */
  const bt = baseline?.tokens;
  const ct = current?.tokens;
  if (bt?.found === true) {
    if (ct === undefined || ct.found !== true) {
      add('L3', 'tokens-missing', '宿主主题 token 无法提取（design-platform.css 缺失或选择器不再命中）');
    } else {
      if (ct.prefix !== bt.prefix) {
        add('L3', 'token-prefix-changed', `主题 token 前缀 ${String(bt.prefix)} → ${String(ct.prefix)}`);
      }
      const selectors = Array.isArray(ct.selectors) ? ct.selectors : [];
      if (!selectors.some((item) => item?.selector === DARK_SELECTOR && item?.theme === 'dark')) {
        add('L3', 'dark-selector-missing', `暗色选择器不再是 ${DARK_SELECTOR}（现有选择器：${selectors.map((item) => item?.selector).join(' | ')}）`);
      }
      for (const token of CRITICAL_TOKENS) {
        if (!(token in (ct.light ?? {}))) add('L3', 'critical-token-missing', `关键 token ${token} 在 light 缺失`);
        if (!(token in (ct.dark ?? {}))) add('L3', 'critical-token-missing', `关键 token ${token} 在 dark 缺失`);
      }
      const changed = [];
      for (const theme of ['light', 'dark']) {
        const bMap = bt[theme] ?? {};
        const cMap = ct[theme] ?? {};
        for (const token of Object.keys(bMap)) {
          if (token in cMap && cMap[token] !== bMap[token]) {
            changed.push(`${theme} ${token}: ${short(bMap[token], 36)} → ${short(cMap[token], 36)}`);
          }
        }
      }
      if (changed.length > 0) {
        add('L2', 'token-value-changed', `${changed.length} 个 --dsw-* token 值变化（light / dark）`, { details: changed });
      }
      for (const theme of ['light', 'dark']) {
        const bMap = bt[theme] ?? {};
        const cMap = ct[theme] ?? {};
        const added = Object.keys(cMap).filter((token) => !(token in bMap));
        const removed = Object.keys(bMap).filter((token) => !(token in cMap));
        if (added.length > 0) add('L1', 'token-added', `${theme} 新增 ${added.length} 个 token`);
        const nonCritical = removed.filter((token) => !CRITICAL_TOKENS.includes(token));
        if (nonCritical.length > 0) {
          add('L2', 'token-removed', `${theme} 移除 ${nonCritical.length} 个非关键 token：${nonCritical.slice(0, 8).join(', ')}${nonCritical.length > 8 ? ' …' : ''}`);
        }
      }
    }
  }

  /* ---------------------------------------------------------- 汇总 */
  const summary = {
    L1: findings.filter((item) => item.level === 'L1').length,
    L2: findings.filter((item) => item.level === 'L2').length,
    L3: findings.filter((item) => item.level === 'L3').length,
  };
  const level = summary.L3 > 0 ? 'L3' : summary.L2 > 0 ? 'L2' : 'L1';
  const legacySlot = currentSlots[LEGACY_SLOT] ?? null;
  const legacySummary = legacySlot === null
    ? { slot: LEGACY_SLOT, present: false, findings: [] }
    : {
        slot: LEGACY_SLOT,
        present: legacySlot.found === true,
        summary: legacySlot.summary ?? null,
        legacyMarker: /legacy/i.test(String(legacySlot.summary ?? '')),
        occupants: Array.isArray(legacySlot.occupants) ? legacySlot.occupants : [],
        registered: legacySlot.registration?.found === true,
        declared: legacySlot.declaration?.found === true,
        findings: findings.filter((item) => item.legacy === true),
      };
  return { level, exitCode: EXIT_CODES[level], findings, legacy: legacySummary, optionalSlots: optionalState, summary };
}

/* ------------------------------------------------------------------ CLI */

const USAGE = [
  '用法：node scripts/host-drift.mjs [--baseline <path>] [--asar <path>] [--json] [--help]',
  '  --baseline <path>  基线 JSON（默认 docs/reference/host-baseline.json；也可用 DSH_HOST_BASELINE）',
  '  --asar <path>      宿主 app.asar（默认本机 DSH Desktop；也可用 DSH_APP_ASAR）',
  '  --json             输出机器可读 JSON',
  '退出码：0 L1 兼容 / 2 L2 需关注 / 1 L3 破坏性 / 3 SKIP 缺基线或缺 asar',
].join('\n');

function parseArgs(argv) {
  const options = { baseline: process.env.DSH_HOST_BASELINE ?? DEFAULT_BASELINE, asar: process.env.DSH_APP_ASAR ?? HOST_ASAR, json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      console.log(USAGE);
      process.exit(0);
    }
    if (arg === '--json') {
      options.json = true;
      continue;
    }
    if (arg === '--baseline' || arg === '--asar') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) {
        console.error(`host-drift: ${arg} 需要一个路径参数`);
        process.exit(2);
      }
      options[arg === '--baseline' ? 'baseline' : 'asar'] = resolve(value);
      index += 1;
      continue;
    }
    console.error(`host-drift: 未知参数 ${JSON.stringify(arg)}\n${USAGE}`);
    process.exit(2);
  }
  return options;
}

function printReport(baseline, current, report) {
  console.log(`host-drift: baseline ${baseline?.host?.package ?? '?'}@${baseline?.host?.version ?? '?'} (sha ${short(baseline?.source?.asarSha256, 12)}) → current ${current?.host?.package ?? '?'}@${current?.host?.version ?? '?'} (sha ${short(current?.source?.asarSha256, 12)})`);
  if (report.findings.length === 0) {
    console.log('host-drift: 未发现漂移（L1 兼容）');
  }
  for (const finding of report.findings) {
    console.log(`host-drift: [${finding.level}]${finding.legacy ? ' [LEGACY]' : ''} ${finding.code} — ${finding.message}`);
    if (Array.isArray(finding.details)) {
      for (const detail of finding.details.slice(0, 20)) console.log(`    ${detail}`);
      if (finding.details.length > 20) console.log(`    … 另有 ${finding.details.length - 20} 项`);
    }
  }
  const legacy = report.legacy;
  console.log('host-drift: LEGACY 风险（sidebar.workspaces.session.menu.item，宿主标为 Legacy 外部行、无内置注册者）');
  if (legacy.present !== true) {
    console.log('host-drift: LEGACY 风险：槽位缺失（见上方 L3）');
  } else {
    console.log(`host-drift: LEGACY 风险：槽位存在；Legacy 标记=${legacy.legacyMarker ? '保留' : '丢失'}；occupants=${legacy.occupants.length}；内置注册者=${legacy.registered ? '出现' : '无'}；声明=${legacy.declared ? '命中' : '缺失'}`);
    const legacyFindings = report.findings.filter((item) => item.legacy === true);
    if (legacyFindings.length === 0) {
      console.log('host-drift: LEGACY 风险：无变化');
    } else {
      for (const finding of legacyFindings) console.log(`host-drift: LEGACY 风险：[${finding.level}] ${finding.code} — ${finding.message}`);
    }
  }
  const label = report.level === 'L1' ? 'L1（兼容）' : report.level === 'L2' ? 'L2（需关注）' : 'L3（破坏性）';
  console.log(`host-drift: 结论 ${label}，exit ${report.exitCode}（L1 ${report.summary.L1} / L2 ${report.summary.L2} / L3 ${report.summary.L3}；非必选设置槽位 ${JSON.stringify(report.optionalSlots)}）`);
}

function main(argv) {
  const options = parseArgs(argv);
  if (!existsSync(options.baseline)) {
    console.log(`host-drift: SKIP——基线缺失：${options.baseline}（可用 --baseline 或 DSH_HOST_BASELINE 指定）`);
    return EXIT_CODES.SKIP;
  }
  if (!existsSync(options.asar)) {
    console.log(`host-drift: SKIP——宿主 app.asar 不存在：${options.asar}（可用 --asar 或 DSH_APP_ASAR 指定）`);
    return EXIT_CODES.SKIP;
  }
  let baseline;
  try {
    baseline = JSON.parse(readFileSync(options.baseline, 'utf8'));
  } catch (error) {
    console.error(`host-drift: 基线无法解析：${options.baseline}（${error instanceof Error ? error.message : String(error)}）`);
    return EXIT_CODES.L3;
  }
  let current;
  try {
    current = extractBaseline(options.asar);
  } catch (error) {
    console.log(`host-drift: SKIP——无法从 asar 提取基线：${options.asar}（${error instanceof Error ? error.message : String(error)}）`);
    return EXIT_CODES.SKIP;
  }
  const report = classifyDrift(baseline, current);
  if (options.json) {
    console.log(JSON.stringify({ ...report, baseline: options.baseline, asar: options.asar }, null, 2));
  } else {
    printReport(baseline, current, report);
  }
  return report.exitCode;
}

if (process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.exit(main(process.argv.slice(2)));
}
