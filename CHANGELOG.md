# Changelog

本项目的所有重要变更都记录在此文件中。

格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本 2.0.0](https://semver.org/lang/zh-CN/)。

## [Unreleased]

## [0.2.0] - 2027-01-01

`dsh-notify` 为 macOS 带来菜单栏未读角标：菜单栏常驻一枚纯色 Template 鲸鱼图标与未读会话数，左键拉起 DeepSeek Harness，右键展开未读列表并快速跳转；设置页重排为一屏三卡片，桌面弹窗与菜单栏各有独立开关。已验证宿主仍为 DeepSeek Harness Desktop `0.4.0-rc.1`（macOS arm64），支持区间 `>=0.4.0-0 <0.5.0-0`。

### Added

- **macOS 原生菜单栏未读角标**：新增随插件内置的 JXA 菜单栏助手（`assets/menubar-darwin.js`），由 Host 的 `lib/menubar.js` 生命周期管理；菜单栏显示未读会话数（按会话去重，最多「99+」），图标为纯色 Template 鲸鱼轮廓，自动适配浅色/深色菜单栏。
- **未读会话账本**：`lib/unread.js` 维护按 `sessionId` 去重的未读表，支持高优先级不被低覆盖、聚焦/静音/菜单栏开关/全部已读清零、隐私模式隐藏标题；新增 `/api/dsh-notify/health` 的 `menubar: { supported, enabled, active, unreadCount }` 字段与 `focus` 流事件。
- **左键拉起 + 右键菜单交互**：左键默认拉起 DSH 主窗口（含红叉隐藏的窗口），可按 `menubarLeftClick` 改为展开菜单，右键与 Ctrl+左键始终展开未读会话列表，点击即跳转到对应会话；菜单提供「打开 DeepSeek Harness」「全部标记已读」「暂停桌面弹窗 / 恢复桌面弹窗」，弹窗暂停时菜单状态行带「 · 弹窗已暂停」后缀；`menubarShowCount` 可让图标只留鲸鱼不显示数字。
- **桌面弹窗与菜单栏双开关解耦**：`settings.enabled` 只控制桌面弹窗，`settings.menubarEnabled` 独立控制菜单栏助手与未读会话账本；入账判定只依赖 `menubarEnabled`、事件开关、会话静音、子代理静音与非正在查看会话，关闭桌面弹窗不再清空未读。
- **插件设置与诊断**：设置页重构为一屏可见的三张卡片（桌面通知 / macOS 菜单栏 / 提醒规则）加底部工具栏（开发者与诊断、恢复默认行内二次确认），对齐宿主卡片规范；「已静音会话」列表改由 `/health` 的只读 `mutedSessionTitles` 显示会话标题，移除会话 ID 输入框与静音当前会话按钮；通知提示音改由系统设置控制（移除 `soundMode` 与插件侧合成提示音），`badgeEnabled` 与应用角标一并移除，旧配置由 `DEPRECATED_KEYS` 静默剥离零报错升级；运行诊断增加菜单栏状态；高优先级通知的未读条目会异步补全会话标题。

## [0.1.0] - 2026-12-28

`dsh-notify` 的首个公开版本。它把 DeepSeek Harness 的审批、提问、回合完成与失败事件转成操作系统原生通知，并在点击后回到对应会话；已验证宿主为 DeepSeek Harness Desktop `0.4.0-rc.1`（macOS arm64），支持区间 `>=0.4.0-0 <0.5.0-0`。

平台与边界：已完成验证的平台是 macOS Desktop `0.4.0-rc.1`；Windows 与 Linux 走渲染层通知路线，Windows 便携版未实测，不引入外部二进制助手或 WinRT 兜底。Goal 阶段重启回填在没有 live Session 时回退 `sessionQuery.readEvent`，受宿主 `readWindowMax` 限制，只覆盖日志尾部有限窗口。`completed` 的标题与摘要补全有 80ms 预算，超时后通知仍会弹出，正文可能为空。

### Added

- **五类原生通知**：审批请求、需要选择、需要输入、回复完成、任务中断。通知在宿主 Electron 渲染层以 `{ body, tag, renotify: true, silent }` 构造，不传 `icon`，沿用 DeepSeek Harness 的应用图标与归属；同一会话的新通知替换旧通知。
- **事件状态机与降噪**：`SessionTracker` 把 `agent/status`、`agent/disposed`、`session/event` 与 `user-questions/request` 折算为通知效果，覆盖 `approval/asked|decided`、`ask_user_question` 的 `choice` / `input` 分类、`tool/result` 结算、`goal/change` 的 `active` 静默与 `complete` / `blocked` 转换、`turn/end` 的完成与失败判定；`NoticeQueue` 实现单会话单通知（`tag = dsh-notify:<sessionId>`）、连续完成 2 秒突发合并摘要、高优先级不延迟不合并与 `events.burst` 开关。
  按类型开关、会话静音、子代理静音、前台闲置判定与完成通知策略（默认仅在失焦或闲置时提醒）抑制打扰，审批、选择、输入与失败通知从不延迟、从不合并。
- **多窗口单 Leader 与事件流**：Web Locks 选出唯一负责 Long-Poll 与弹通知的窗口（`dsh-notify-leader`），其余窗口通过 `BroadcastChannel`（`dsh-notify-bus`）镜像状态、角标与设置；Leader 关闭后自动接管，双窗口只触发一次原生通知。`GET /api/dsh-notify/events` 提供 Long-Poll 主链（`after`、`boot`、`timeout=25`），`bootId` 变化返回空基线，不补弹历史；断线按 `[500, 1000, 2000, 5000]` ms 加 ±20% jitter 退避，`online` / `focus` 时仅在退避期间快速校正。
- **安全路由与设置存储**：`/api/dsh-notify/{health,settings,events,presence,focus,test}` 全部以 `auth: 'anonymous'` 注册并配 `webserver/authorize` 预置钩子；请求级守卫依次检查回环 socket、代理转发头、`Host`、跨站标记与写路由 `Origin`；未声明方法回 405 并带 `Allow`。`settings.json` 以 schemaVersion 1 严格校验、默认值合并、写锁加临时文件重命名的原子写，校验失败回 422，成功广播 `settings` 事件。
- **插件详情页设置与会话右键静音**：入口为「插件 → `@ztqing4agents/dsh-notify` → 设置」，只挂载 `plugins.bundle.config`（`key: '@ztqing4agents/dsh-notify'`、`locale: 'pluginManager'`），组件适配 `PluginConfigViewProps`（`view: 'summary' | 'page'`），提供通知行为、事件类型、免打扰与静音、一键测试与运行诊断五个分组；Legacy 槽位 `sidebar.workspaces.session.menu.item` 挂载会话右键静音 / 取消静音。界面只使用宿主原语与 `ntf_*` 类名、宿主 `--dsw-*` token，`tokens.css` 以 `.ntf_tokens` 作用域静态生成且不进入 bundle。
- **跨平台抬窗与自愈诊断**：`POST /api/dsh-notify/focus` 跨平台回 200，Windows Desktop 通过 Electron 单实例抬窗，macOS / Linux 由渲染层 `window.focus()` 处理；`/health` 上报 `hostVersion` 与 `supportedHosts`；权限被拒时诊断卡显示「未授权」并记录 `permission-denied`；未知宿主（版本严格高于已验证版本且连续 3 次事件结构异常）给出 `unknown-host` 温和提示；宿主重启后按 `bootId` 重置游标不补弹历史；`Notification` 权限被拒、音频不可用、`completed` 补全超时、`settings.json` 损坏或不可写等异常路径均安全降级，不产生未捕获异常。
- **发布门禁与文档体系**：契约文档（`docs/contracts/architecture.md`、`backend-api.md`、`client.md`、`data-model.md`、`host-support.md`）接入官方单轨文档门禁 `scripts/check-docs.mjs` 与根目录 `.docs-standards.json`；`scripts/host-drift.mjs` 提供 L1 / L2 / L3 宿主漂移分级，`plugins.bundle.config` 为 L3 强监控、Legacy 槽位 `sidebar.workspaces.session.menu.item` 重点监控；
  `scripts/check-version.mjs`、`scripts/release-body.mjs`、`.github/workflows/publish.yml` 的 npm trusted publishing（OIDC）发布、严格 `files` 白名单与 `prepublishOnly` 串联 build、check、test 与 check-version。
- **实机验真**：在真实 DSH Desktop `0.4.0-rc.1` 通过 macOS `usernoted` 日志确认原生图标归属 `com.deepseek.dsh`、后台可弹、红叉关窗后仍可弹、同 `tag` 覆盖替换旧通知；Long-Poll 与 SSE 实测延迟均远低于 100ms，选定 Long-Poll 为主链；完成工具审批与后台完成全链路实测，点击通知回到对应会话且无错误日志。
