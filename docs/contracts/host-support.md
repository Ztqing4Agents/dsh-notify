# 宿主支持、漂移检测与发布门禁

> 类型：契约
> 读者：升级 DSH 宿主、判断兼容性、维护漂移守卫或执行发版的人
> 真源：`package.json`、`scripts/hosts.mjs`、`lib/shared/constants.js`、`docs/reference/host-baseline.json`、`docs/reference/phase0-decision.md`、`scripts/host-drift.mjs`、`scripts/check-version.mjs`、`scripts/release-body.mjs`、`.github/workflows/publish.yml`
> 更新触发：改支持区间、已验证宿主、宿主基线、漂移分级规则、发布流程或 trusted publisher 配置时同步更新本文件
> 规模上限：300

## 范围

宿主支持区间与已验证宿主、`0.4.0-rc.1` 基线要点、漂移分级（L1 / L2 / L3）与 `host-drift` 用法、版本与发布门禁、真机验收面、不支持的平台与兜底策略。宿主接口见 [backend-api.md](backend-api.md)，客户端依赖见 [client.md](client.md)。

## 支持区间与已验证宿主

- `engines.dsh` 为 `>=0.4.0-0 <0.5.0-0`，与 `scripts/hosts.mjs` 的 `peerRange` 逐字一致（`check:hosts` 与 `check:version` 双重校验）。
- `supportedHosts` 定义在 `lib/shared/constants.js` 的 `SUPPORTED_HOSTS`（当前仅 `0.4.0-rc.1`）；`scripts/hosts.mjs` 再导出同一数组，`/health` 以 `supportedHosts` 上报，`check:hosts` 校验其升序且全部落在 `peerRange` 内。当前没有声明任何 `@deepseek-ai/dsh-*` `peerDependencies`。
- `developmentHost` 为 `0.4.0-rc.1`（本机 `app.asar` 内的宿主版本），必须登记在 `supportedHosts` 中。
- 下界写成 `0.4.0-0` 而非 `0.4.0`：semver 只有在比较器携带预发布标签时才接纳目标版本的预发布版，`>=0.4.0` 会把 `0.4.0-rc.1` 排除在外。

## 宿主基线要点（0.4.0-rc.1）

基线文件 `docs/reference/host-baseline.json` 由 `scripts/asar-read.mjs` 从本机 `DeepSeek Harness.app/Contents/Resources/app.asar`（`DSH_APP_ASAR` 可覆盖）确定性提取，不手抄；基线含宿主版本、槽位、事件、`sessionQuery`、客户端上下文与主题 token。完整实测与选型依据见 [phase0-decision.md](../reference/phase0-decision.md)。

**强监控槽位**

| 槽位 | 形态 | 本插件用法 |
| --- | --- | --- |
| `plugins.bundle.config` | `kind: 'keyed'`、`scope: 'root'`；`registerOptions` 含必填 `key`；owner props `PluginConfigViewProps` 含 `view: 'summary' \| 'page'` 与可选 `form` | 注册 `key: '@ztqing4agents/dsh-notify'`、`locale: 'pluginManager'`，组件 `SettingsConfigView`；入口「插件 → `@ztqing4agents/dsh-notify` → 设置」 |
| `sidebar.workspaces.session.menu.item` | **Legacy 外部行**：`kind: 'list'`、`scope: 'root'`；owner props `{ sessionId, displayTitle }`，hookContext `MenuOpenState`；宿主无内置注册者 | 注册 `id: 'dsh-notify:session-mute'`、`order: 500`，组件 `SessionMenuMuteItem` |

**非必选宿主上下文**：`settings.section` 与 `settings.section.icon` 仍记录在基线与漂移报告中，但本插件不注册它们；宿主变更或移除这两个槽位不触发 L3（报告 `optionalSlots` 仅作观察）。

**事件与服务**（名称与关键签名，完整 payload 以基线 JSON 为准）：

- `agent/status`（emit）：`(agent, { agent, status })`，`AgentStatus = 'idle' | 'running'`。
- `agent/disposed`（emit）：`(agent, { agent })`。
- `session/event`（emit）：`(session, event)`。
- `user-questions/request`（waterfall）：`(request, next) => Promise<answer>`；`ctx.on` 支持 `{ prepend?: boolean }`，本插件以 `{ prepend: true, global: true }` 做只读旁路。
- `sessionQuery`：`ctx.sessionQuery: SessionQueryEngine`，懒解析，只用于通知补全与 Goal 回填。

**客户端上下文**：

- `uiWorkspace.openSession(target: SessionTarget): void`，用法 `uiWorkspace.openSession(sessionId)`。
- 宿主没有 `activeSessionId` 符号；当前会话读 `ctx.uiSession.adapter.current.getSnapshot().key`（`SessionId | undefined`），或使用槽位标准 prop `sessionId`。
- `ctx.uiSession.adapter.current` 是 `HostObservable<StandardSourceBinding>`，暴露 `subscribe(fn: () => void): () => void`：`fn` 是无参失效回调，返回值是退订函数；N3 自动撤回与切回检测直接订阅它，不轮询。
- `ctx.get('profileContext')?.runtimeVersion` 提供运行中的宿主版本，`/health` 以 `hostVersion` 上报；取不到时为 `null`。

**主题 token**：前缀 `--dsw-*`（不是 `--dsh-*`），来源 `dsh-client-ui-theme/src/styles/design-platform.css`。light / dark 的数量与值以基线 JSON 为准；暗色由宿主在 `body` 上切换 `data-ds-dark-theme`；本插件不定义同名变量，只在 `settings.css` 中引用已存在的 token。

## 漂移分级与 host-drift

`scripts/host-drift.mjs` 零依赖、只读、不联网：读取入库基线（`--baseline <path>` 或 `DSH_HOST_BASELINE`，默认 `docs/reference/host-baseline.json`），用 `extractBaseline()` 从本机 asar（`--asar <path>` 或 `DSH_APP_ASAR`）重新提取，再用 `classifyDrift(baseline, current)` 分级。缺基线或缺 asar 打印 `SKIP` 并 exit 3，不抛裸异常；`--json` 输出机器可读结果。

| 级别 | 退出码 | 判定规则 |
| --- | --- | --- |
| L1 兼容 | 0 | 宿主版本变化但仍在 `peerRange` 内；asar 字节数 / sha256 变化；新增 token、槽位、事件或 payload 字段；无破坏性变化 |
| L2 需关注 | 2 | `--dsw-*` token 值变化或非关键 token 被移除；槽位 `summary` / `declaredBy` / `example` / `catalogSource` 文本变化；`registerOptions` 新增可选字段；declaration / registration 状态变化；occupants 新增或移除；事件 payload 新增字段、`AgentStatus` 文本变化、`user-questions` 的 usage / prepend 选项文本变化 |
| L3 破坏性 | 1 | 强监控槽位任一缺失，或 `kind` / `scope` / `ownerProps` / `registerOptions` 契约变化；宿主事件缺失或 signature / mode / payload 变化、`AgentStatus` 缺值、`prepend` 消失；`sessionQuery` 缺失或类型变化；`uiSession.adapter.current.subscribe` 缺失或签名 / 返回值变化；`uiWorkspace.openSession` 缺失或签名变化；暗色选择器变化；`CRITICAL_TOKENS` 任一缺失；宿主版本缺失或超出 `peerRange` |
| SKIP | 3 | 缺基线、缺 asar，或 asar 无法解析 |

**Legacy 风险**：输出单独一段 `LEGACY 风险`，列出 `sidebar.workspaces.session.menu.item` 是否仍存在、summary 是否仍带 Legacy 标记、occupants 数量、是否有内置注册者出现、slots.ts 类型声明是否仍命中，并汇总所有带 `[LEGACY]` 标记的变化项。该槽位缺失按 L3；Legacy 标记丢失、summary / declaredBy / example / catalogSource 变化、occupants 或 registration 变化按 L2 并显式标注。

`npm run check:host-drift` 是本地 Exit Gate 与升级宿主时的第一道检查，不串入 `npm run check`（CI 没有 `app.asar`）。升级宿主后的推荐顺序：先跑 `node scripts/host-drift.mjs` 看分级 → L2 逐条核对文案 / token 值 → L3 立即修代码或收窄支持区间 → 更新 `supportedHosts` 与基线（`node scripts/asar-read.mjs`，仅由维护者确认后执行）→ 跑 `test:compat` 与 `verify-phase4`。

## 版本与发布门禁

**`scripts/check-version.mjs`**（`npm run check:version`，`prepublishOnly` 最后一关，不联网、不装依赖）断言：`package.json` 的 `version` 是合法 semver；HEAD 上有 `v*` tag 时必须包含 `v<version>`（无 tag 或不在 git 仓库时跳过）；
`engines.dsh` 与 `scripts/hosts.mjs` 的 `peerRange` 逐字一致，`supportedHosts` 每版落在区间内且 `developmentHost` 已登记；存在的每个 `vX.Y.Z` tag 都有 `docs/releases/<tag>.md`，`CHANGELOG.md` 含 `## [<version>]`；`files` 严格白名单（必含 `index.js`、`client.js`、`lib`、`locale`、`cordis.patch.yml`，只允许再加 README / CHANGELOG / LICENSE，不得出现开发目录、通配或 `*.tgz`）；版本带预发布后缀时 `npm_config_tag` 必须是 `beta`；包名是 `@ztqing4agents/dsh-notify`。

**`scripts/release-body.mjs`**（`npm run release:body`）：`releaseBodyOf(docText)` 去掉 `docs/releases/<tag>.md` 的首行 `# vX.Y.Z` 标题与紧随空行，保留其余正文原样，只清理末尾多余空行并以单个换行结束；不追加收尾句。`versionOfTag(tag)` 只接受 `vX.Y.Z`（可带预发布后缀）。CLI `node scripts/release-body.mjs <tag> [docs/releases/<tag>.md]` 在 tag 非法、文件缺失或正文为空时非零退出。

**`prepublishOnly`**：`npm run build && npm run check && npm test && node scripts/check-version.mjs`。`npm publish` 时自动执行，因此 workflow 不再重复 `check` / `test`。

**`.github/workflows/publish.yml`**（OIDC trusted publishing）：`push` tag `v*` 触发；`permissions: contents: write, id-token: write`；`concurrency: group: publish, cancel-in-progress: false`；`actions/checkout` 与 `actions/setup-node` 按 SHA 固定，`fetch-depth: 0`、`fetch-tags: true`，Node 24，**不写 `registry-url`**；
步骤依次为 `node scripts/check-version.mjs`（fail-fast）→ `npm ci` → `npm publish --provenance --access public` → 用 `node scripts/release-body.mjs "$GITHUB_REF_NAME" | gh release create "$GITHUB_REF_NAME" --title "$GITHUB_REF_NAME" --notes-file - --verify-tag` 创建 GitHub Release（已存在则跳过）。workflow 中不出现 `NODE_AUTH_TOKEN`，也不出现 `npm run check` / `npm test`。

三项发布事实必须写进 npmjs.com 的 trusted publisher 记录：repository `Ztqing4Agents/dsh-notify`、workflow `publish.yml`、允许动作 `npm publish`。改 workflow 文件名会破坏发布（失败表现为 publish 步骤的普通 404，日志里不会指向 workflow 名）。
npm 的 OIDC 交换要求 npm ≥ 11.5.1，所以 Node 固定为 24。`registry-url` 会写入空 token 的 `.npmrc`，`NODE_AUTH_TOKEN` 即使为空也会让 npm 走 token 路径而跳过 OIDC，两者都禁止出现。
GitHub Release 在发布成功之后创建：未到达 npm 的版本不应留下 Release；已发布版本无法靠重跑补建 Release，需手工执行同一条 `release-body` 命令补建。首次发布由维护者打 `v0.1.0` tag 触发。

## 真机验收面

- Phase 0 的 Long-Poll / SSE 延迟实测、macOS `usernoted` 原生通知实证与宿主基线发现见 [phase0-decision.md](../reference/phase0-decision.md)。
- 自动化侧：`node scripts/test-compat.mjs --host 0.4.0-rc.1` 覆盖真实宿主兼容套件（H1–H12 与 N1–N6）；`npm run verify:phase4` 覆盖宿主同端口重启自愈、权限拒绝降级与恢复、双标签 Leader 故障转移、未知宿主自检与 `/focus` 幂等；`verify-phase1` / `verify-phase2` 覆盖路由、持久化、Long-Poll 与投递契约。

## 不支持的平台与兜底

- **宿主版本**：低于 `0.4.0-0` 或高于等于 `0.5.0-0` 的宿主不在支持区间；`0.4.0-rc.1` 之外的 0.4 版本未经实机验证，`supportedHosts` 只登记 `0.4.0-rc.1`。宿主版本严格高于已登记最高版本且连续出现结构异常时，客户端只在诊断卡显示温和的 `unknown-host` 提示，不改变投递行为。
- **Windows 便携版**：未实测；不引入默认关闭的 DSH-AUMID WinRT 纯通知开关，也不引入任何外部二进制助手（Swift `.app`、PowerShell COM 激活器、外来 AUMID、`dbus-next`、`terminal-notifier`）。
- **抬窗**：只有 Windows + Desktop 使用 `/focus` 的 Electron 单实例 `second-instance` 抬窗；macOS / Linux 的 `/focus` 是幂等 no-op（`raised: false, method: 'renderer', reason: 'renderer-only'`），由渲染层 `window.focus()` 处理；Windows 非 Desktop 宿主返回 `not-desktop`。
- **传输**：只有 Long-Poll 一条主链；SSE 仅作为 Phase 0 的对照测量。
- **回填**：没有 live Session 时 `sessionQuery.readEvent` 回退受宿主 `readWindowMax` 限制，只覆盖日志尾部有限窗口；更早的 `goal/change` 在重启后可能读不到，此时 Goal 阶段按未恢复处理。

## 验收

- `npm run check:host-drift` 在基线一致时输出 L1 并退出 0；缺 asar 时打印 SKIP 并退出 3。
- `node scripts/asar-read.mjs --check` 退出 0（入库基线与本机 asar 一致）。
- `npm run check:version` 退出 0。
- `node scripts/test-compat.mjs --host 0.4.0-rc.1` 退出 0。
- `node scripts/verify-phase4.mjs` 退出 0。
- `npm pack --dry-run` 的文件清单不含 `.docs-standards.json`、`scripts/`、`docs/` 与测试目录。
