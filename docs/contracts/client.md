# 客户端：运行时、投递与原生界面

> 类型：契约
> 读者：改 `src/client/**` 的传输、投递、设置页、样式或诊断逻辑，以及排查实机行为的人
> 真源：`src/client/**`、`locale/{zh,en}.json`、`scripts/build-client.mjs`、`scripts/check-client.mjs`
> 更新触发：改客户端分层、传输 / 投递规则、设置页控件、样式契约、i18n 键或测试钩子时同步更新本文件
> 规模上限：300

## 范围

浏览器半部的分层、传输、投递、会话跟随、设置页、样式、i18n、权限降级与测试钩子边界；字段见 [data-model.md](data-model.md)，宿主侧见 [backend-api.md](backend-api.md)。

## 分层与组合根

`src/client/app/index.tsx` 是浏览器入口（`client.js` 以包名注册到 `window.__ModuleLoader__`）。
`apply(ctx)` 每次页面加载执行一次、返回 `void`：`createAppRuntime({ ctx })` 建运行时，`injectStyles()` 注入样式，`registerSeats()` 注册两个槽位；`ctx.effect` 清理时释放槽位、移除样式并 `runtime.dispose()`。

`createAppRuntime(options)` 组装 API 客户端、投递与传输子系统：启动读 `GET /health` 与 `GET /settings` 取基线后 `ready = true` 并 `leader.start()`；
`dispose()` 幂等，中止 Long-Poll、释放 leader 锁、退订监听、关闭通知并移除诊断全局。

## 传输层

**Single-Leader**：每窗口向 `navigator.locks` 请求排他锁 `dsh-notify-leader`；持锁窗口是 Leader，只有它跑 Long-Poll 与构造 `Notification`，Follower 只镜像状态、同步设置、上报 presence；
窗口关闭、刷新或 `dispose()` 时释放锁并按等待顺序交接。
**BroadcastChannel**：通道 `dsh-notify-bus`，消息带 `{ v: 1, windowId }`，四类 `state` / `notification-shown` / `notification-withdrawn` / `settings`，经 `asBusMessage` 校验，畸形丢弃。

**Long-Poll 循环**（仅 Leader）：

- 以 `/health` 的 `bootId` 与 `seq` 为基线，历史永不重放；循环 `GET /events`（参数见 [backend-api.md](backend-api.md)），35s 一次性超时兜底。
- `bootId` 变化时重置基线并通知 `onBaseline`，不触发通知；同启动内 `seq > cursor` 的事件按 `seq` 升序交给 `onEvents` 并更新游标；空 `events` 是心跳，立即再请求。
- 失败或超时退避：基数 `DEFAULT_BACKOFF_MS`（末步重复），每次 ±20% jitter，成功后归零；`nudge()` 只在退避期生效，由 `online` / `focus` 触发，在途请求不中断，Follower 空操作。
- 结构异常经 `onMalformed` 计数供未知宿主自检，解析成功重置；`pollPhase`：`idle` → `polling` → `connected` ↔ `reconnecting`，诊断卡与 `state()` 读它。

## 投递层

**Notifier**：每次 `show` 动态解析 `Notification` 构造器，权限 `denied` 时返回 `null` 并记 `notification-denied`；构造只传 `body`、`tag`、`renotify: true`、`silent`，**绝不传 `icon`**（[AGENTS.md](../../AGENTS.md) 硬约束 1）。
活跃通知按 `key` 存于内部 Map（`activeKeys` / `activeCount` 只读）；`close(key)` / `closeAll()` 幂等。

**AttentionGate**：活动监听只有 `pointerdown`、`keydown`、`wheel`，`lastActiveAt` 1 秒节流；窗口失焦，或 `idleAwayMinutes > 0` 且距上次活动达阈值即 away，`0` 关闭前台闲置规则。

**投递判定**（`suppressionReason`）顺序固定：`disabled` → `kind-off` → `muted`（仅 `muteEnabled !== false` 且 `sessionId` 或 `key` 命中；关闭时旁路、名单保留）→ `subagent-muted` → 非 `completed` 放行 → 完成策略。
完成策略：`never` → `policy-never`；`other-session` 仅非当前会话放行，否则 `policy-other-session-current`；`always` 放行；`background` 默认，仅 away 时放行，否则 `policy-background-active`。
`/test` 合成通知同样经过判定，但 `source === 'test'` 时仍校验 `enabled` / `kind-off` / 静音（同样跟随 `muteEnabled`），跳过前台完成策略抑制（前台也弹窗）。

**ClickHandler**：点击后依次 `window.focus()`、`ctx.uiWorkspace.openSession(sessionId)`（签名见 [host-support.md](host-support.md)；合成测试会话跳过 `openSession`）；
仅当页面像 Windows 时发起 `POST /api/dsh-notify/focus`，错误吞掉并记 `focus-request-failed`。
`focus` 流事件复用 `clickHandler.onClick(event.sessionId)`。

**Formatter**：纯函数 `formatNotice(event, settings, t)`；标题来自 i18n（空标题用 `notice.unknownSession`）；`completed` 的 `source === 'burst'`、`key === 'summary'` 或 `meta.summaryCount` 为正数任一成立即判摘要。
正文取 `event.detail`，`privacyMode` 为真时为空串；`silent` 恒 `false`（声音由系统通知设置决定）；`tag` 沿用 `dsh-notify:<key>`。

## 会话跟随与 Presence

`SessionWatcher` 订阅 `ctx.uiSession.adapter.current`，回调内重读 `getSnapshot().key`，不轮询；窗口 `focus` / `blur` 与 `document` 的 `visibilitychange` 也触发评估，只有 `focused` 或 `activeSessionId` 变化才 `POST /presence`（请求体见 [backend-api.md](backend-api.md)）。
上报附带当前 `locale`，`ctx.locale.subscribe` 检测到切换时按上次焦点与会话补发一次。
切回会话时，若 `keepOnReturn === false` 且 `notifier.activeKeys` 含该会话 key，立即本地 `notifier.close(key)` 并广播 `notification-withdrawn`（`reason: 'local-return'`），不等 Host 往返。

## 设置页与右键静音

**入口**：插件 → `@ztqing4agents/dsh-notify` → 设置，只挂 `plugins.bundle.config`；状态只存 `$DSH_HOME/dsh-notify/settings.json`，经 `POST /api/dsh-notify/settings` 写入。
适配 `PluginConfigViewProps`（`view: 'summary' | 'page'`、忽略 `form`）：`summary` 一行摘要，`page` 完整设置页。

**页面**无自身业务状态：读快照、写经 `runtime.updateSettings(patch)`、测试经 `runtime.triggerTest(kind)`；挂载、展开开发者面板、写设置或测试成功后调 `runtime.refreshHealth()`，展开期间页面 `focus` / `visibilitychange`（visible）也刷新。
只导出宿主原语 `Button` / `SegmentedControl` / `Switch`；不用页签、一屏见全部配置；顶部横幅只在 `Notification.permission === 'denied'`、`compatHint === 'unknown-host'`、`settingsError` 时渲染，健康时零占位。
样式真源见「样式与主题」。

**卡片头**：桌面通知、菜单栏与开发者模式以首行主开关为头（无 h3），提醒规则卡片保留标题；三处副文案按 `menubarVisible` 取 `settings.enabled.hint` / `settings.rules.privacy.hint` / `settings.rules.subagent.hint`，否则取各自 `hintNoMenubar`。

- **桌面通知**：`enabled` Switch；`enabled === true` 才展开 `idleAwayMinutes` SegmentedControl（关闭 0 / 1 / 3 / 5 分钟四档）。
- **菜单栏**：`menubarEnabled` Switch；仅 `health.menubar.supported !== false` 时渲染，非 macOS 整卡隐藏，`menubar` 未返回时按 `navigator` 粗判 macOS（不闪现整卡）；`menubarEnabled === true` 才展开 `menubarLeftClick` SegmentedControl 与 `menubarShowCount` Switch。
- **提醒规则**：四类事件 2×2 网格，每格「文案按钮在左 + Switch 在右」（四键见 [data-model.md](data-model.md)；`events.burst` 恒开无控件；点文案同步切换）；全通道关闭时顶部给 `settings.rules.allChannelsOff` 说明，控件仍可编辑。
  `privacyMode` 与 `muteSubagents` 为 Switch；静音汇总行带 `muteEnabled` Switch（关闭时收起列表、副文案取 `summaryDisabled` / `summaryDisabledKept`）与「管理 / 收起」按钮（`data-dsh-notify-muted-toggle`，仅开启时显示）；`mutedSessionIds` 列表按最近静音在前倒序，无输入框与「静音当前会话」按钮，空时给轻提示，有项时优先 `mutedSessionTitles[id]`、查不到截断 ID 并以 `title` 悬浮完整 ID，标题下附 `mutedSessionWorkspaces[id]` 工作区名，每项右侧取消静音，≥2 项时右侧全部取消静音。
- **开发者模式**（`data-dsh-notify-card="developer"`，`data-dsh-notify-toolbar` 钩子）：顶部 `SettingsRow`（Switch，默认关闭）；展开后 `DeveloperPanel` 同卡片内以 `border-top` 细线分隔——一键测试（`approval` / `completed` / `failed` 三按钮；两通道全关时禁用并提示 `settings.test.channelsOff`，`enabled === false && menubarEnabled === true` 时保留按钮并提示只写菜单栏未读）与运行诊断（6px 状态点；非 macOS 显示 `settings.diag.menubar.unsupported`）。
- **页脚**（`.ntf_footer`）：`恢复默认`（`Button variant="ghost"`，与默认值一致时禁用，首次点击进入确认态、3 秒复原，二次点击提交；补丁只重置偏好开关，保留 `mutedSessionIds`）。

**摘要与诊断**：`SettingsSummaryView`（`view === 'summary'`）反映桌面通知与菜单栏状态（`settings.summary.*`），非 macOS 只显示桌面通知。
`describeDiagnostics` 读 `state.menubar`（`/health` 可选 `menubar` 块，结构见 [backend-api.md](backend-api.md)），`null` / `undefined` 时不渲染该行，否则按 `supported` / `enabled` / `active` 取 `settings.diag.menubar.*` 四态。
诊断行序 permission / connection / role / last，`menubar` 行仅在 `state.menubar` 非空时追加；「最近一次投递」只反映真正最近的事件（投递成功清 `lastSuppressed`，抑制清 `lastNotification`）。

**会话右键静音**（`SessionMenuMuteItem.tsx`，Legacy 槽位 `sidebar.workspaces.session.menu.item`，id `dsh-notify:session-mute`，order 500）：宿主传入 `{ sessionId, displayTitle, useMenuOpenState }`；渲染 `role="menuitem"` 按钮，标签在「静音此会话 / 取消静音」间切换，点击先 `setMenuOpen(false)` 再切换 `mutedSessionIds` 并整体提交。

**会话行静音徽标**（`SessionRowMuteBadge.tsx`，槽位 `sidebar.session.row.trailing`，id `dsh-notify:session-mute-badge`，order 500）：宿主传入 `{ sessionId }`；`muteEnabled !== false` 且该会话已静音时渲染非交互 `<span className="ntf_rowMuteBadge" data-dsh-notify-row-muted={sessionId}>`（12×12 斜线铃铛 SVG，`aria-hidden`），否则 `null`；`muteEnabled === false` 时右键菜单静音项同样返回 `null`。

## 样式与主题

`settings.css` 是视觉层级、边框、间距与颜色 token 的真源：只用 `ntf_*` 类选择器，零颜色字面量、零 `!important`、仅引 `--dsw-*` token，不硬编码 CJK。
`tokens.css` 由 `scripts/sync-host-tokens.mjs` 从基线生成，作用域 `.ntf_tokens`，不参与级联；`host-shell/styles.ts` 是唯一注入器（`<style data-plugin-css="dsh-notify/client.css">`，只含 `settings.css`，每文档一份、`remove()` 幂等），不查询宿主节点、不观察 DOM。

## i18n 与文案

`locale/zh.json` 与 `locale/en.json` 键集、占位符一致，扁平点号键，顶部另有 `meta` 对象（`title` / `description`，构建时扁平化为 `meta.*`）。`check:i18n` 校验键集、占位符、静态键、动态前缀与 `src/client/**` 无 CJK。
语言顺序：`options.locale` → `ctx.locale.getLocale()?.active` → `navigator.language` → `zh`；`ctx.locale.subscribe` 触发时重建翻译器并重渲染。`menubar.*` 键由 `lib/menubar.js` 生成 `menubar-view.json` 时读取（不进 bundle），断言见 `test/unit/menubar.test.js`。

## 权限降级与未知宿主自检

**权限降级**：`Notification.permission === 'denied'` 时 `Notifier.show` 返回 `null`，不抛错不重试，`lastSuppressed` 记 `{ seq, notice, reason: 'permission-denied' }`，诊断卡显示 `settings.diag.permission.denied`；权限恢复后下一事件正常投递。

**版本比较**：`src/client/shared/validate.ts` 为真源（semver 比较：数字标识低于字母、短前缀更小、正式版高于同核心预发布版）；`isVersionAboveSupported` 仅当两者可解析且 `hostVersion` 严格大于最高支持版本时为 `true`，其余为 `false`。

**未知宿主自检**：`unknown-host` 需要 `hostVersion` 严格高于 `supportedHosts` 最高版本，且连续结构异常计数达到 `COMPAT_MALFORMED_THRESHOLD`（信封畸形、事件数组含被丢弃条目、`settings` 事件不合法各计一次，合法事件清零）；
`compatHint` 一旦置位在本页内保持，不改投递逻辑；`hostVersion` 为 `null`、不可解析或 `supportedHosts` 为空时永不触发。

## 测试钩子边界

`window.__dshNotify`（`globalThis.__dshNotify`）：`state()` 返回 `RuntimeState` 快照（含 `menubar`）；`setTestIdleMs(ms | null)` 设置闲置阈值覆盖（等价 `__DSH_NOTIFY_TEST_IDLE_MS__`，只影响 `AttentionGate`）；
`simulateSessionSwitch(key | null)` 写入/清除 `__DSH_NOTIFY_TEST_SESSION__` 并调用 watcher 的同一失效回调；另有 `ctx`、`settings`、`ready`、`notes`、`parts`。
测试钩子只供测试与自动化门禁使用，未调用时无可见副作用；`dispose()` 时若全局仍指向本实例则删除 `__dshNotify` 与 `__dshNotifyI18n`。

## 验收

- `npm test` 退出 0（runtime / transport / delivery / SSR 设置页）。
- `node scripts/test-compat.mjs --host 0.4.1-alpha.2` 退出 0。
- `node scripts/verify-phase2.mjs` 退出 0；`node scripts/verify-phase4.mjs` 退出 0。
