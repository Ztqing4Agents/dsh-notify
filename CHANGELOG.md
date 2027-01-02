# Changelog

本项目的所有重要变更都记录在此文件中。

格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本 2.0.0](https://semver.org/lang/zh-CN/)。

## [Unreleased]

## [0.2.3] - 2027-01-03

`dsh-notify` 的静音体验完善与代码收口版本：新增会话静音总开关、侧边栏静音徽标、已静音会话所属工作区展示与点击直达会话，同时修复了静音列表标题退化为会话 ID、列表展开抖动、右键图标错位及测试期间误拉起 macOS 菜单栏等问题。

### Added

- **会话静音总开关**：新增 `settings.muteEnabled`（默认 `true`，`schemaVersion` 保持 1 向后兼容）；关闭后保留 `mutedSessionIds`，隐藏侧边栏右键静音项与行内徽标，跳过 Host/Client 静音过滤与 `/health` 标题查询；重新开启时自动清理已静音会话的菜单栏未读条目。
- **侧边栏会话行静音徽标**：新增 `SessionRowMuteBadge`，注册到宿主官方槽位 `sidebar.session.row.trailing`（`id: 'dsh-notify:session-mute-badge'`、`order: 500`），为已静音会话展示 `12×12` 静音图标（`--dsw-alias-label-tertiary`）。
- **已静音列表工作区标识与点击直达**：`/health` 同步通过宿主 `ctx.workspaceRegistry.resolveBySession` 解析 `mutedSessionWorkspaces`（无名称时回退默认环境主目录名）；已静音列表按最新静音倒序排列，点击会话标题可直接调用 `ctx.uiWorkspace.openSession` 跳转到对应会话。

### Changed

- **静音列表与右键菜单视觉对齐**：已静音会话改为固定高度折叠摘要行 + 内部滚动列表（最大高度 `220px`）+ 非滚动底部操作栏，消除展开收起时的布局抖动；提取共享 `BellGlyph` 组件（菜单 `14×14`、行徽标 `12×12`），对齐宿主右键菜单行高与配色 token。
- **代码收口与去冗余**：移除未使用的 `src/client/shared/storage.ts`、`StorageLike`、3 个零引用常量、3 个遗留纯函数及冗余快照字段 `mutedSessionIdSet`；合并 Host 侧服务解析为 `resolveHostService(name)`；收窄 18 个零外部引用常量的 `export`；更新 `docs/contracts/data-model.md`。

### Fixed

- **静音会话标题退化为原始 ID**：抽离 `createSessionTitleResolver`（正缓存 TTL、单飞去重与 `/health` 500ms / 并发 4 预算），客户端统一 `applyHealthSnapshot` 并引入 `healthRefreshSeq` 乱序保护与基于原始 `displayTitle` 的乐观标题缓存，避免标题退化或回退文案污染。
- **右键静音图标状态反转**：修正静音菜单项斜线判定条件，与当前静音状态一致。
- **测试与验证脚本误拉起 macOS 菜单栏**：`test/helpers/harness.js` 默认隔离菜单栏 spawn 并补齐路由直调隔离，Host 与验证脚本支持 `DSH_NOTIFY_NO_MENUBAR=1` 静默禁用菜单栏，消除 `npm test` 期间的 `osascript` 弹窗刷屏。

## [0.2.2] - 2027-01-01

`dsh-notify` 的体验收口版本：插件在宿主里有了正式名称「原生通知」，菜单栏随界面语言热切换，设置页重构为开关展开式卡片并统一了字重层级，同时修复了重启后插件未同步、设置页空白与菜单栏停启竞态等一批问题。

### Added

- **插件正式命名**：`locale/zh.json` 与 `locale/en.json` 顶部新增标准 `meta` 对象（「原生通知」/「Native Notifications」及一句描述），客户端构建时扁平化进 `CATALOGUES`；`check:i18n` 严格校验双语 `meta.title` / `meta.description` 为非空字符串且占位符一致。
- **菜单栏语言热切换**：`POST /presence` 接受可选 `locale`（仅 `'zh'` / `'en'` 生效，缺省或其它值静默忽略，不报 400），`RouteDeps` 新增 `onLocaleChange`；客户端每次 presence 上报附带当前 `locale`，界面语言切换时立即补发一次，菜单栏图标与菜单文案随 DSH 界面即时切换。

### Changed

- **设置页交互与视觉重构**：桌面通知、菜单栏、开发者模式改为开关展开式卡片（首行开关即卡片头，关闭时收起子项，不再有置灰行），提醒规则卡片保留标题与 2×2 事件网格；卡片内部统一「左文案 + 右开关」，全页建立 14px/600、13px/400、12px/400 三档排版（卡片标题与主开关 14px/600，子选项 13px/400，说明 12px/400）；「恢复默认」独立为卡片下方的无边框页脚；非 macOS 不渲染菜单栏卡片，桌面通知与隐私模式副标题随之去掉菜单栏字样；开发者模式展开期间切回窗口自动刷新 `/health` 诊断；删除已无引用的 `.ntf_labelButton` 样式。
- **文案统一**：双语词典统一为一致的短句与术语——卡片名「桌面通知」「菜单栏」「提醒规则」「开发者模式」，触发事件「审批请求 / 需要回复或选择 / 回复完成 / 任务中断」，菜单栏摘要与诊断行同步去掉「图标」字样；新增 `settings.rules.subagent.hintNoMenubar` 供非 macOS 使用；开发者模式测试提示改为描述当前规则与通道效果。控件与行为不变。
- **客户端入口不再返回运行时对象**：`apply(ctx)` 返回类型改为 `void`，运行实例仍挂在 `runtimeHolder.current` 与 `window.__dshNotify`，供设置页与测试取用。

### Fixed

- **`apply()` 返回值导致 `Invalid effect` 与设置页空白**：客户端 `apply(ctx)` 返回普通对象，Cordis 校验插件返回值时抛 `TypeError: Invalid effect` 并回滚整个客户端作用域，设置页槽位随之注销、页面空白；现改为返回 `undefined`，重启后插件正常同步、设置页恢复渲染。
- **菜单栏停启竞态**：`lib/menubar.js` 引入 `instanceId` 隔离实例，停启串行（等旧 `quit` 写入完成 → 先写非 quit 新视图 → 再 spawn），`assets/menubar-darwin.js` 只认本实例的退出信号，`statKey` 加入 inode 防止等长同秒写入漏检，优雅退出先移除图标再终止进程；反复停启不再偶发启动失败或残留双图标。
- **测试通知与诊断修正**：`POST /test` 把本地化测试标题作为 `sessionTitle` 写入，测试通知与「最近一次投递」不再显示「未命名会话」；`show-app` 清空测试未读；`status().active` 在写盘在途时即为 `true`，开启瞬间不再瞬态显示未运行。
- **非 macOS 设置页不再闪现菜单栏卡片**：`/health` 尚未返回时按 `navigator.platform` / `userAgent` 粗判平台（SSR / Node 保持显示），摘要行同步采用同一判定。

## [0.2.1] - 2027-01-01

`dsh-notify` 的体验收口版本：设置页重排为一屏可见的三张卡片，桌面弹窗与菜单栏角标各有独立开关，提示音与 PWA 应用角标退场；测试通知真实写入菜单栏未读，诊断信息实时对齐。

### Added

- **单页三卡片设置页**：设置页重建为桌面通知、macOS 菜单栏、提醒规则三张卡片加底部工具栏（「开发者与诊断」与行内二次确认的「恢复默认」），对齐宿主「包含的组件」卡片规范；「离开多久后仍提醒」改为四档分段选择，事件开关收进 2×2 网格，已静音会话直接显示会话标题（`/health` 只读字段 `mutedSessionTitles`），不再需要手动输入会话 ID。
- **桌面通知与菜单栏双开关解耦**：`settings.enabled` 只控制桌面弹窗，`settings.menubarEnabled` 独立控制 macOS 菜单栏助手与未读会话账本；关闭桌面弹窗不再清空未读。新增 `menubarLeftClick`（左键唤起应用或展开菜单）与 `menubarShowCount`（图标旁是否显示未读数），旧配置缺省自动补默认值，`schemaVersion` 保持 1。
- **菜单栏交互细化**：暂停/恢复项改为「暂停桌面弹窗 / 恢复桌面弹窗」，弹窗暂停时菜单顶部状态行追加「 · 弹窗已暂停」；左键默认拉起 DSH，可在设置中改为展开菜单，右键与 Ctrl+左键始终展开菜单。
- **测试通知闭环**：`POST /test` 在菜单栏开启时真实写入未读账本（本地化测试标题「测试通知」），`withdrawAfterMs` 到期同步清理；点击菜单栏里的测试项只清理并唤起 DSH，不再尝试打开不存在的会话；关闭桌面通知时可从菜单栏卡片的测试结果看到未读数变化。

### Changed

- **提示音与 PWA 应用角标退场**：提示音改由操作系统通知设置统一控制（移除 `soundMode` 与客户端合成提示音模块），移除空转的 PWA `navigator.setAppBadge`（`badgeEnabled` 一并移除）；旧版配置由 `DEPRECATED_KEYS` 静默剥离，升级零报错。
- **诊断与刷新**：运行诊断移到「开发者与诊断」面板，用 6px 语义状态点展示通知权限、长轮询连接、窗口身份、最近一次投递与菜单栏角标状态；打开设置页、展开诊断面板、保存设置或触发测试后会自动刷新 `/health`，静音标题与未读计数实时对齐。
- **健康时零占位**：权限被拒、未知宿主兼容提示、设置保存失败三类异常改为顶部紧凑提示条；全通道关闭时在提醒规则卡片顶部给出弱化说明，测试按钮同步禁用并提示。

### Fixed

- 修复诊断栏「最近一次投递」被早期抑制记录永久遮盖的问题：成功投递会清除旧的抑制记录，新的抑制也会清掉旧的投递记录。
- 修复「恢复默认」会清空已静音会话的问题，默认恢复只重置偏好开关，已静音会话由「全部取消静音」单独处理。
- 修复 `/health` 未返回 `menubar` 块时诊断栏出现孤立灰点配空文本的问题，此时不渲染该行。
- 修复测试事件在前台窗口被「任务完成」策略拦截的问题：测试通知仍校验总开关、类型开关与静音，但不受前台策略抑制。
- 修复路由测试在非 macOS（GitHub Actions `ubuntu-latest`）上因不启动菜单栏助手而失败的跨平台守卫缺失问题。

## [0.2.0] - 2027-01-01

`dsh-notify` 为 macOS 带来菜单栏未读角标：菜单栏常驻一枚纯色 Template 鲸鱼图标与未读会话数，左键拉起 DeepSeek Harness，右键展开未读列表并快速跳转。已验证宿主仍为 DeepSeek Harness Desktop `0.4.0-rc.1`（macOS arm64），支持区间 `>=0.4.0-0 <0.5.0-0`。

### Added

- **macOS 原生菜单栏未读角标**：新增随插件内置的 JXA 菜单栏助手（`assets/menubar-darwin.js`），由 Host 的 `lib/menubar.js` 生命周期管理；菜单栏显示未读会话数（按会话去重，最多「99+」），图标为纯色 Template 鲸鱼轮廓，自动适配浅色/深色菜单栏。
- **未读会话账本**：`lib/unread.js` 维护按 `sessionId` 去重的未读表，支持高优先级不被低覆盖、聚焦/静音/总开关/全部已读清零、隐私模式隐藏标题；新增 `/api/dsh-notify/health` 的 `menubar: { supported, enabled, active, unreadCount }` 字段与 `focus` 流事件。
- **左键拉起 + 右键菜单交互**：左键直接拉起 DSH 主窗口（含红叉隐藏的窗口），右键展开未读会话列表，点击即跳转到对应会话；菜单提供「打开 DeepSeek Harness」「全部标记已读」「暂停 / 恢复通知」。
- **插件设置与诊断**：设置页「通知行为」新增「macOS 菜单栏未读角标」开关（`settings.menubarEnabled`，向后兼容、不升 `schemaVersion`）；运行诊断卡增加菜单栏状态；高优先级通知的未读条目会异步补全会话标题。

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
