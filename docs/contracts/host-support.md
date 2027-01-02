# 宿主支持、漂移检测与发布门禁

> 类型：契约
> 读者：升级宿主、判断兼容性、维护漂移守卫或发版的人
> 真源：`package.json`、`scripts/hosts.mjs`、`lib/shared/constants.js`、`docs/reference/host-baseline.json`、`docs/reference/host-baseline-notes.md`、`scripts/host-drift.mjs`、`scripts/check-version.mjs`、`scripts/release-body.mjs`、`.github/workflows/publish.yml`
> 更新触发：改支持区间、已验证宿主、宿主基线、漂移分级规则、发布流程或 trusted publisher 配置时同步更新本文件
> 规模上限：300

## 范围

支持区间与已验证宿主、`0.4.1-alpha.2` 基线要点、漂移分级（L1 / L2 / L3）、版本与发布门禁、真机验收面、不支持的平台与兜底。宿主接口见 [backend-api.md](backend-api.md)，客户端依赖见 [client.md](client.md)。

## 支持区间与已验证宿主

- `engines.dsh` 为 `>=0.4.0-0 <0.5.0-0`，与 `scripts/hosts.mjs` 的 `peerRange` 逐字一致（`check:hosts` 与 `check:version` 双重校验）。下界写成 `0.4.0-0`：semver 只有比较器带预发布标签才接纳预发布版，`>=0.4.0` 会排除 `0.4.0-rc.1`。
- `supportedHosts` 定义在 `lib/shared/constants.js` 的 `SUPPORTED_HOSTS`（当前为 `0.4.0-rc.1` 与 `0.4.1-alpha.2`）；`scripts/hosts.mjs` 再导出同一数组，`/health` 以 `supportedHosts` 上报，`check:hosts` 校验其升序且落在 `peerRange` 内。
- `developmentHost` 为 `0.4.1-alpha.2`（本机 `app.asar` 内版本），必须登记在 `supportedHosts` 中。

## 宿主基线要点（0.4.1-alpha.2）

基线 `docs/reference/host-baseline.json` 由 `scripts/asar-read.mjs` 从本机 `app.asar`（`DSH_APP_ASAR` 可覆盖）确定性提取，含宿主版本、槽位、事件、`sessionQuery`、客户端上下文与主题 token；实测见 [host-baseline-notes.md](../reference/host-baseline-notes.md)。

**强监控槽位**

| 槽位 | 形态 | 本插件用法 |
| --- | --- | --- |
| `plugins.bundle.config` | `kind: 'keyed'`、`scope: 'root'`；`registerOptions` 含必填 `key`；owner props `PluginConfigViewProps` 含 `view: 'summary' \| 'page'` 与可选 `form` | 注册 `key: '@ztqing4agents/dsh-notify'`、`locale: 'pluginManager'`，组件 `SettingsConfigView`；入口「插件 → `@ztqing4agents/dsh-notify` → 设置」 |
| `sidebar.workspaces.session.menu.item` | **Legacy 外部行**：`kind: 'list'`、`scope: 'root'`；owner props `{ sessionId, displayTitle }`，hookContext `MenuOpenState`；宿主无内置注册者 | 注册 `id: 'dsh-notify:session-mute'`、`order: 500`，组件 `SessionMenuMuteItem` |

**非必选宿主上下文**：`settings.section` / `settings.section.icon` 只记录在基线与漂移报告，本插件不注册；其变化只报告 `optionalSlots`，不触发 L3。

**事件与服务**（payload 见基线 JSON）：`agent/status`（emit）`(agent, { agent, status })`，`AgentStatus = 'idle' | 'running'`；`agent/disposed` `(agent, { agent })`；`session/event` `(session, event)`；
`user-questions/request`（waterfall）`(request, next) => Promise<answer>`，`ctx.on` 支持 `{ prepend?: boolean }`，本插件以 `{ prepend: true, global: true }` 做只读旁路；`sessionQuery` 为 `ctx.sessionQuery: SessionQueryEngine`，懒解析，只用于通知补全与 Goal 回填。
`ctx.workspaceRegistry`（可选，懒解析 `ctx.get('workspaceRegistry') ?? ctx.workspaceRegistry`）只用于 `/health` 的 `mutedSessionWorkspaces`：`resolveBySession(sessionId)` 取工作区，`title` 空时回退 `environments.mainDirectory(defaultEnvironmentId)` 的 basename；旧宿主无该服务时静默跳过，不影响其余功能。

**客户端上下文**：

- `uiWorkspace.openSession(target: SessionTarget): void`，用法 `uiWorkspace.openSession(sessionId)`。
- 宿主没有 `activeSessionId` 符号；当前会话读 `ctx.uiSession.adapter.current.getSnapshot().key`（`SessionId | undefined`），或使用槽位标准 prop `sessionId`。
- `ctx.uiSession.adapter.current` 是 `HostObservable<StandardSourceBinding>`，暴露 `subscribe(fn: () => void): () => void`：`fn` 是无参失效回调，返回退订函数；N3 自动撤回与切回检测直接订阅它，不轮询。
- `ctx.get('profileContext')?.runtimeVersion` 提供运行中的宿主版本，`/health` 以 `hostVersion` 上报；取不到时为 `null`。

**主题 token**：前缀 `--dsw-*`（不是 `--dsh-*`），来源 `dsh-client-ui-theme/src/styles/design-platform.css`。light / dark 的数量与值以基线 JSON 为准；暗色由宿主在 `body` 上切换 `data-ds-dark-theme`；本插件不定义同名变量，只在 `settings.css` 引用已有 token。

## 漂移分级与 host-drift

`scripts/host-drift.mjs` 零依赖、不联网：读入库基线（`--baseline` / `DSH_HOST_BASELINE`，默认 `docs/reference/host-baseline.json`），用 `extractBaseline()` 从本机 asar（`--asar` / `DSH_APP_ASAR`）重新提取，再 `classifyDrift(baseline, current)` 分级；缺基线或缺 asar 打印 `SKIP` 并 exit 3，`--json` 输出机器可读结果。

| 级别 | 退出码 | 判定规则 |
| --- | --- | --- |
| L1 兼容 | 0 | 宿主版本变化但仍在 `peerRange` 内；asar 字节数 / sha256 变化；新增 token、槽位、事件或 payload 字段。 |
| L2 需关注 | 2 | `--dsw-*` token 值变化或非关键 token 移除；槽位描述 / 示例 / 声明文本变化；`registerOptions` 新增可选字段；occupants / declaration / registration 变化；事件 payload 新增字段或 `AgentStatus` / `user-questions` 文本变化。 |
| L3 破坏性 | 1 | 强监控槽位缺失或 `kind` / `scope` / `ownerProps` / `registerOptions` 变化；宿主事件缺失或 signature / mode / payload 变化；`sessionQuery`、`uiSession.adapter.current.subscribe`、`uiWorkspace.openSession` 缺失或签名变化；暗色选择器或 `CRITICAL_TOKENS` 变化；宿主版本缺失或超出 `peerRange`。 |
| SKIP | 3 | 缺基线、缺 asar，或 asar 无法解析。 |

**Legacy 风险**：单独输出 `LEGACY 风险` 段，列出 `sidebar.workspaces.session.menu.item` 是否存在、summary 是否带 Legacy 标记、occupants 数量与内置注册者情况，并汇总带 `[LEGACY]` 标记的变化项；该槽位缺失按 L3，Legacy 标记或槽位描述变化、occupants / registration 变化按 L2 并显式标注。

`npm run check:host-drift` 是本地 Exit Gate 与升级宿主的第一道检查，不串入 `npm run check`（CI 没有 `app.asar`）。升级顺序：跑 `node scripts/host-drift.mjs` 看分级 → L2 逐条核对 → L3 修代码或收窄支持区间 →
更新 `supportedHosts` 与基线（`node scripts/asar-read.mjs`，维护者确认后执行）→ 跑 `test:compat` 与 `verify-phase4`。

## 版本与发布门禁

**`scripts/check-version.mjs`**（`prepublishOnly` 最后一关）断言：`version` 合法 semver；HEAD 有 `v*` tag 时须含 `v<version>`；`engines.dsh` 与 `peerRange` 一致、`supportedHosts` 在区间内且含 `developmentHost`；每个 `vX.Y.Z` tag 有 `docs/releases/<tag>.md` 与 `CHANGELOG.md` 的 `## [<version>]`；
`files` 严格白名单（`index.js`、`client.js`、`lib`、`locale`、`cordis.patch.yml` 必选，可加 `assets`（插件图标，`package.json` 的 `icon` 指向其中 SVG，宿主读成 data URI 渲染，因此图标须自着色、不得依赖 `currentColor`）、
README / CHANGELOG / LICENSE，无开发目录 / 通配 / `*.tgz`）；预发布要求 `npm_config_tag=beta`；包名 `@ztqing4agents/dsh-notify`。

**`scripts/release-body.mjs`**（`npm run release:body`）：`releaseBodyOf(docText)` 去掉 `docs/releases/<tag>.md` 首行 `# vX.Y.Z` 与紧随空行，保留正文、清理末尾空行并以单个换行结束；`versionOfTag(tag)` 只接受 `vX.Y.Z`（可带预发布后缀）；CLI 在非法 tag、缺文件或空正文时非零退出。

**`prepublishOnly`**：`npm run build && npm run check && npm test && node scripts/check-version.mjs`；`npm publish` 时自动执行，workflow 不再重复 `check` / `test`。

**`.github/workflows/publish.yml`**（OIDC trusted publishing）：`push` tag `v*` 触发；`permissions: contents: write, id-token: write`；`concurrency: group: publish, cancel-in-progress: false`；`fetch-depth: 0`、`fetch-tags: true`，Node 24，**不写 `registry-url`**。
步骤为 `node scripts/check-version.mjs` → `npm ci` → `npm publish --provenance --access public` → `node scripts/release-body.mjs "$GITHUB_REF_NAME" | gh release create "$GITHUB_REF_NAME" --title "$GITHUB_REF_NAME" --notes-file - --verify-tag`；不出现 `NODE_AUTH_TOKEN`、`npm run check`、`npm test`。

npmjs.com 的 trusted publisher 配置：repository `Ztqing4Agents/dsh-notify`、workflow `publish.yml`、允许动作 `npm publish`；改 workflow 名会破坏发布。npm OIDC 要求 npm ≥ 11.5.1，Node 固定 24；`registry-url` 与 `NODE_AUTH_TOKEN` 会跳过 OIDC。
若 `@ztqing4agents/dsh-notify` 尚未在 npm 存在，首次需由维护者手动执行 `npm publish --access public` 建包，之后才能配置 OIDC Trusted Publisher（repository `Ztqing4Agents/dsh-notify`、workflow `publish.yml`、允许动作 `npm publish`）；此后推送 `v*` tag 触发发布流水线。

GitHub Release 在发布成功后创建：未到达 npm 的版本不应留下 Release；已发布版本无法靠重跑补建 Release，需手工执行同一条 `release-body` 命令补建。

## 真机验收面

- Long-Poll / SSE 实测、macOS `usernoted` 实证与宿主基线发现见 [host-baseline-notes.md](../reference/host-baseline-notes.md)。
- `test-compat.mjs --host 0.4.1-alpha.2` 覆盖真实宿主兼容套件（H1–H12、N1–N6）；`verify:phase4` 覆盖同端口重启自愈、权限降级、Leader 故障转移、未知宿主自检与 `/focus`；`verify-phase1` / `verify-phase2` 覆盖路由、持久化与投递。

## 不支持的平台与兜底

- **宿主版本**：低于 `0.4.0-0` 或高于等于 `0.5.0-0` 的宿主不在支持区间；`0.4.0-rc.1` 与 `0.4.1-alpha.2` 之外的 0.4 版本未经实机验证，`supportedHosts` 只登记这两版。未知宿主自检规则见 [client.md](client.md) 的「权限降级与未知宿主自检」。
- **Windows 便携版**：未实测；不引入 WinRT 纯通知开关或外部二进制助手（Swift `.app`、PowerShell COM、外来 AUMID、`dbus-next`、`terminal-notifier`）。
- **抬窗**：Windows + Desktop 经 Electron 单实例 `second-instance` 抬窗；macOS 经 `/usr/bin/open dsh://open`（`method: 'dsh-url'`）拉起最小化或红叉隐藏的主窗口；Linux 等其它平台为幂等 `renderer-only`（渲染层 `window.focus()`）；Windows 非 Desktop 返回 `not-desktop`。
平台矩阵与失败分支见 [backend-api.md](backend-api.md) 的 `POST /focus` 节。
- **传输**：只有 Long-Poll 一条主链；SSE 仅作为对照测量。
- **回填**：没有 live Session 时 `sessionQuery.readEvent` 回退受宿主 `readWindowMax` 限制，只覆盖日志尾部有限窗口；更早的 `goal/change` 在重启后可能读不到。

## 验收

- `npm run check:host-drift` 基线一致时输出 L1 并退出 0；缺 asar 时打印 SKIP 并退出 3。
- `node scripts/asar-read.mjs --check` 退出 0（入库基线与本机 asar 一致）。
- `npm run check:version` 退出 0。
- `node scripts/test-compat.mjs --host 0.4.1-alpha.2` 退出 0。
- `node scripts/verify-phase4.mjs` 退出 0。
- `npm pack --dry-run` 的文件清单不含 `.docs-standards.json`、`scripts/`、`docs/` 与测试目录。
