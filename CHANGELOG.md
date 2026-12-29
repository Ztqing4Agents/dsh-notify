# Changelog

本项目的所有重要变更都记录在此文件中。

格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本 2.0.0](https://semver.org/lang/zh-CN/)。

## [Unreleased]

### Changed

- **文档体系接入官方单轨门禁**：文档门禁改用 `scripts/check-docs.mjs` 与根目录 `.docs-standards.json`，入口、契约、参考、README 与发布文档按 `dev-docs-standards` 重写；自研文档脚本与蓝图文档移除。
- **设置入口迁移到插件详情页（方案 A）**：入口统一为「插件 → `@ztqing4agents/dsh-notify` → 设置」（Plugins → `@ztqing4agents/dsh-notify` → Settings）。仅挂载 `plugins.bundle.config`（`key: '@ztqing4agents/dsh-notify'`、`locale: 'pluginManager'`），组件适配 `PluginConfigViewProps`（`view: 'summary' | 'page'`）；移除 `settings.section` 与 `settings.section.icon` 注册及 `SectionIcon.tsx`。页面改为插件详情页内嵌分组风格（通知行为 / 事件类型 / 免打扰与静音 / 一键测试 / 运行诊断），去大顶栏与厚重外层卡片边框，分组标题配细底线。唯一状态源 `$DSH_HOME/dsh-notify/settings.json` 与 `/api/dsh-notify/settings` 不变，右键静音持久化不变。
- **宿主漂移基线同步**：`docs/reference/host-baseline.json` 纳入 `plugins.bundle.config` 并作为 L3 强监控；`settings.section` / `settings.section.icon` 降为非必选宿主上下文，不再因它们变化报 L3；继续重点监控 Legacy 槽位 `sidebar.workspaces.session.menu.item`。

## [0.1.0] - 2026-12-28

首个公开版本：为 DeepSeek Harness 提供原生桌面通知的完整插件，包含 Host 事件状态机、Long-Poll 事件流、Single-Leader 客户端投递引擎、原生设置页、会话右键静音与发布门禁。已验证宿主为 DeepSeek Harness Desktop `0.4.0-rc.1`（macOS arm64），支持区间 `>=0.4.0-0 <0.5.0-0`。

### Added

- **Host 事件状态机（Phase 1）**：`SessionTracker` 把 `agent/status`、`agent/disposed`、`session/event` 与 `user-questions/request` 折算为通知效果，覆盖 `approval/asked|decided`、`ask_user_question` 的 `choice` / `input` 分类、`tool/result` 结算、`goal/change` 的 `active` 静默与 `complete` / `blocked` 转换、`turn/end` 的完成与失败判定；子代理默认静音且不误报父会话，Goal 处于 `active` 时中间回合保持静默。
- **通知队列与事件流**：`NoticeQueue` 实现单会话单通知（`tag = dsh-notify:<sessionId>`）、连续完成 2 秒突发合并摘要、高优先级不延迟不合并、`events.burst` 开关、固定容量环形缓冲与单调递增的 `seq`；`GET /api/dsh-notify/events` 提供 Long-Poll 主链（`after`、`boot`、`timeout=25`），`bootId` 变化返回空基线，不补弹历史。
- **安全路由与设置存储**：`/api/dsh-notify/{health,settings,events,presence,focus,test}` 全部以 `auth: 'anonymous'` 注册并配 `webserver/authorize` 预置钩子，仅放行本插件路径；请求级守卫依次检查回环 socket、拒绝 `X-Forwarded-For` / `CF-Connecting-IP`、回环或缺失 `Host`、非 `cross-site`、写路由 `Origin`（放行 `dsh-app://app` 与回环 http，缺省放行）；未声明方法回 405 并带 `Allow`。`settings.json` 使用 schemaVersion 1 严格校验、默认值合并、写锁加临时文件重命名的原子写，校验失败回 422，成功广播 `settings` 事件。
- **Client 投递引擎（Phase 2）**：严格 TypeScript 的客户端半部由 esbuild 打成单文件 `client.js`，只将 `react`、`react/jsx-runtime`、`@deepseek-ai/dsh-client-ui-primitives/client` 作为 external。Web Locks 选主（`dsh-notify-leader`）加 `BroadcastChannel('dsh-notify-bus')` 状态扇出；Long-Poll 单次 35 秒超时、退避 `[500, 1000, 2000, 5000]` ms 加 ±20% jitter、`online` / `focus` 时仅在退避期间 `nudge()`；`Notification` 选项固定为 `{ body, tag, renotify: true, silent }` 且不传 `icon`；`activeMap` 条件释放；`AttentionGate` 按需闲置判定（`pointerdown` / `keydown` / `wheel`，1 秒写节流，无 `setInterval`）；`Audio` 与 `silent` 互斥；`AppBadge` 全部 try/catch；点击通知打开对应会话。
- **原生设置页与会话右键静音（Phase 3）**：`settings.section`（id `dsh-notify`，后于 Unreleased 迁至 `plugins.bundle.config`）挂载 7 个 Switch、提示音三选 SegmentedControl、闲置阈值输入、静音会话列表、测试区与诊断卡（通知权限、长轮询连接、窗口身份、最近投递或抑制）；`settings.section.icon` 挂载导航图标（后于 Unreleased 移除）；Legacy 槽位 `sidebar.workspaces.session.menu.item` 挂载会话静音菜单项。界面只使用宿主原语与 `ntf_*` 类名、宿主 `--dsw-*` token（light 240 / dark 238，暗色选择器 `body[data-ds-dark-theme]`），`tokens.css` 以 `.ntf_tokens` 作用域静态生成且不进入 bundle。
- **跨平台鲁棒性与自愈（Phase 4）**：新增 `POST /api/dsh-notify/focus`（跨平台 200 响应；Windows Desktop 通过 Electron 单实例抬窗，macOS / Linux 返回 `raised: false, method: 'renderer', reason: 'renderer-only'`，Windows 非桌面返回 `not-desktop`，spawn 失败返回 `spawn-failed`）；`/health` 新增 `hostVersion` 与 `supportedHosts`；权限被拒时诊断卡显示「未授权」并记录 `permission-denied` 抑制原因；未知宿主自检在 `hostVersion` 严格高于已验证版本且连续 3 次事件结构异常时给出 `unknown-host` 温和提示；`completed` 发布前有 80ms 预算的标题与摘要补全，超时后按无摘要发布；Goal 重启回填优先读 live Session 日志（上限 `GOAL_BACKFILL_LIMIT` 事件），回退 `sessionQuery.readEvent` 时受 `readWindowMax = 50` 限制。
- **测试与门禁（Phase 5）**：新增契约文档（`docs/contracts/architecture.md`、`backend-api.md`、`client.md`、`data-model.md`、`host-support.md`）与 `check:docs:standards` 文档门禁；新增 `scripts/host-drift.mjs`（L1 / L2 / L3 宿主漂移分级，重点监控 Legacy 槽位）、`scripts/check-version.mjs`（版本发布断言）、`scripts/release-body.mjs`（由逐版文档生成 GitHub Release 正文）；`.github/workflows/publish.yml` 使用 npm trusted publishing（OIDC）发布；`package.json` `files` 收敛为严格白名单；`prepublishOnly` 串联 build、check、test 与 check-version。
- **实机验真**：Phase 0 在真实 DSH Desktop `0.4.0-rc.1` 通过 macOS `usernoted` 日志确认原生图标归属 `com.deepseek.dsh`、后台可弹、红叉关窗后仍可弹、同 `tag` 覆盖替换旧通知；Long-Poll 与 SSE 实测延迟均远低于 100ms，选定 Long-Poll 为主链。Phase 4 在真实 Desktop 完成工具审批与后台完成全链路实测，点击通知回到对应会话且无错误日志。

### Changed

- **`/focus` 契约**：Phase 1 时期的占位响应被跨平台 200 响应取代（不再返回 501）；无焦点服务或服务抛错时降级为 `{ ok: true, raised: false, method: 'none', reason: 'unavailable' }`。
- **`SUPPORTED_HOSTS` 单一真源**：已验证宿主列表收敛到 `lib/shared/constants.js`，`scripts/hosts.mjs` 再导出，`/health` 以 `supportedHosts` 上报，避免门禁与运行时漂移。
- **Host 侧 `settings.events` 新增 `burst`**：默认 `true`；设为 `false` 时 `completed` 逐条发布，不开启合并窗口、不产生摘要。
- **设置页「提问」开关**：界面把「需要选择」与「需要输入」合并为一个开关，读写时同时映射 Host 的 `choice` 与 `input` 两个键。

### Fixed

- 宿主重启后客户端按 `bootId` 变化重置游标并重连，不补弹旧进程的历史通知；同端口重启自愈由 `verify-phase4` 覆盖。
- Leader 窗口关闭后 Follower 在约 12ms 内接管连接并继续投递；双窗口只触发一次原生通知。
- `Notification` 权限被拒、`nudge()` 与退避、`completed` 补全超时、`settings.json` 损坏或不可读等异常路径均降级处理，不产生未捕获异常，故障码经 `/health` 的 `faults` 上报。
- 未知宿主自检只在「严格更高版本 + 连续 3 次结构异常」同时成立时触发，正常 `0.4.0-rc.1` 宿主永不显示该提示。
