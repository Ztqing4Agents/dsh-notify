# 客户端：运行时、投递与原生界面

> 类型：契约
> 读者：改 `src/client/**` 的传输、投递、设置页、样式或诊断逻辑，以及排查实机行为的人
> 真源：`src/client/**`、`locale/{zh,en}.json`、`scripts/build-client.mjs`、`scripts/check-client.mjs`、`scripts/test-compat.mjs`、`scripts/verify-phase2.mjs`、`scripts/verify-phase4.mjs`
> 更新触发：改客户端分层、传输 / 投递规则、设置页控件、样式契约、i18n 键或测试钩子时同步更新本文件
> 规模上限：300

## 范围

浏览器半部的分层、传输、投递、会话跟随、设置页、样式、i18n、权限降级与测试钩子边界。字段见 [data-model.md](data-model.md)，宿主侧见 [backend-api.md](backend-api.md)。

## 分层与组合根

`src/client/app/index.tsx` 是浏览器入口（`client.js` 以包名注册到 `window.__ModuleLoader__`）。`apply(ctx)` 每次页面加载执行一次、返回 `void`：`createAppRuntime({ ctx })` 建运行时，`injectStyles()` 注入样式，`registerSeats()` 注册两个槽位；`ctx.effect` 清理时释放槽位、移除样式并 `runtime.dispose()`。

`createAppRuntime(options)` 组装 API 客户端、投递与传输子系统：启动读 `GET /health`（采纳 `bootId`、`seq`、`pendingCount`、`hostVersion`、`supportedHosts`、`mutedSessionTitles` 基线）与 `GET /settings`，再 `ready = true` 并 `leader.start()`；`dispose()` 幂等，中止 Long-Poll、释放 leader 锁、退订监听、关闭通知并移除诊断全局。

## 传输层

**Single-Leader**：每窗口向 `navigator.locks` 请求排他锁 `dsh-notify-leader`。持锁窗口是 Leader，只有它运行 Long-Poll 并构造 `Notification`；Follower 只镜像状态、同步设置、上报 presence；窗口关闭、刷新或 `dispose()` 时释放锁并按等待顺序交接。

**BroadcastChannel**：通道名 `dsh-notify-bus`，消息带 `{ v: 1, windowId }`，四类：`state`、`notification-shown`、`notification-withdrawn`、`settings`；经 `asBusMessage` 校验，畸形丢弃。

**Long-Poll 循环**（仅 Leader 启动）：

- 启动读 `GET /health`，以 `bootId` 与 `seq` 为基线，历史永不重放，只用 `pendingCount` 同步活跃数；每次 `GET /events?after=<cursor>&boot=<bootId>&timeout=25`，35s 一次性超时兜底。
- 响应 `bootId` 变化时重置为新基线并通知 `onBaseline`，不触发通知；同启动内 `seq > cursor` 的事件按 `seq` 升序交给 `onEvents` 并更新游标；空 `events` 是心跳，立即再请求。
- 网络失败或超时退避：基数 `DEFAULT_BACKOFF_MS`（`[500, 1000, 2000, 5000]`，末步重复），每次 ±20% jitter；成功后计数归零。`nudge()` 只在退避期生效：结束等待、清零计数后重试，由 `online` / `focus` 触发，在途请求不中断；Follower 空操作。
- 结构异常经 `onMalformed` 计数供未知宿主自检，解析成功重置。`pollPhase` 为 `idle` → `polling` → `connected` ↔ `reconnecting`，诊断卡与 `__dshNotify.state().pollPhase` 读取它。

## 投递层

**Notifier**：每次 `show` 动态解析 `Notification` 构造器，权限 `denied` 时返回 `null` 并记 `notification-denied`。构造固定为 `new Ctor(formatted.title, { body, tag, renotify: true, silent })`，**绝不传 `icon`**（[AGENTS.md](../../AGENTS.md) 硬约束 1）。活跃通知按 `key` 存于 `activeMap`；同 `key` 先 `close()` 旧实例；`close(key)` / `closeAll()` 幂等。
**提示音与角标归属**：`Formatter` 固定 `silent: false`，提示音交系统通知设置，客户端无音频模块；应用角标（`navigator.setAppBadge`）不在职责内，未读数只在菜单栏。

**AttentionGate**：活动监听只有 `pointerdown`、`keydown`、`wheel`，`lastActiveAt` 1 秒节流；无 `setInterval`，闲置按需计算。窗口失焦，或 `idleAwayMinutes > 0` 且距上次活动达阈值即 away；`0` 关闭前台闲置规则。

**投递判定**（`suppressionReason`）顺序固定：`disabled` → `kind-off` → `muted`（按 `sessionId` 或 `key`）→ `subagent-muted` → 非 `completed` 放行 → 完成策略：`never` → `policy-never`；
`other-session` 仅非当前会话放行（当前会话 → `policy-other-session-current`）；`always` 放行；`background`（默认）仅 away 时放行，否则 `policy-background-active`。
`/test` 合成通知同样经过判定，但 `source === 'test'` 时仍校验 `enabled` / `kind-off` / 静音，跳过前台完成的策略抑制（前台也会弹窗）。

**ClickHandler**：点击后依次 `window.focus()`、`ctx.uiWorkspace.openSession(sessionId)`（签名见 [host-support.md](host-support.md)；合成测试会话跳过 `openSession`）；仅当页面像 Windows 时发起 `POST /api/dsh-notify/focus`，错误吞掉并记 `focus-request-failed`；macOS / Linux 不发起。`focus` 流事件（菜单栏点击会话）复用同一路径 `clickHandler.onClick(event.sessionId)`，不构造通知。

**Formatter**：纯函数 `formatNotice(event, settings, t)`；标题来自 i18n（键见 `locale/*.json`，空标题用 `notice.unknownSession`）。`completed` 的 `source === 'burst'`、`key === 'summary'` 或 `meta.summaryCount` 为正数任一成立即判摘要；正文取 `event.detail`，`privacyMode` 为真时为空串；`silent` 恒 `false`；`tag` 沿用 `dsh-notify:<key>`。

## 会话跟随与 Presence

`SessionWatcher` 订阅 `ctx.uiSession.adapter.current`（`activeSessionId` 约定与订阅签名见 [host-support.md](host-support.md)），回调内重读 `getSnapshot().key`，不轮询。窗口 `focus` / `blur` 与 `document` 的 `visibilitychange` 也触发评估；只有 `focused` 或 `activeSessionId` 变化才 `POST /presence`。上报附带当前 `locale`，`ctx.locale.subscribe` 检测到切换时按上次焦点与会话补发一次，热同步菜单栏文案。

切回会话时，若 `keepOnReturn === false` 且 `notifier.activeKeys` 含该会话 key，立即本地 `notifier.close(key)` 并广播 `notification-withdrawn`（`reason: 'local-return'`），不等 Host 往返；Host 的 `withdraw('return')` 到达后再关一次，幂等。

## 设置页与右键静音

**入口与槽位**：插件 → `@ztqing4agents/dsh-notify` → 设置。只挂 `plugins.bundle.config`（`key` 同包名）；状态只保存在 `$DSH_HOME/dsh-notify/settings.json`，经 `POST /api/dsh-notify/settings` 写入。组件适配 `PluginConfigViewProps`（`view: 'summary' | 'page'`、忽略 `form`）：`summary` 输出一行紧凑状态摘要，`page` 渲染完整设置页。

**完整设置页**无自身业务状态：读运行时快照、写经 `runtime.updateSettings(patch)`、测试经 `runtime.triggerTest(kind)`；挂载、展开开发者面板、写设置或测试成功后调用 `runtime.refreshHealth()` 刷新 `/health`（`mutedSessionTitles` 与诊断栏 `menubar`），开发者面板展开期间页面 `focus` / `visibilitychange`（visible）也刷新。组件拆为 `DesktopNotifyCard` / `MenubarCard` / `RulesCard` / `DeveloperPanel`；
体例对齐宿主「包含的组件」卡片规范——纯 `--dsw-*` token、`1px solid var(--dsw-alias-border-l2)` 边框、`10px` 圆角、`4px 16px` 内边距、标题 14px/600、子项 13px/400，不用页签，一屏见全部配置。
顶部异常提示横幅只在 `Notification.permission === 'denied'`、`compatHint === 'unknown-host'`、`settingsError`（保存失败）时渲染，健康时零占位。

- **桌面通知卡片**（首行开关即卡片头）：`桌面通知` Switch → `enabled`；仅 `enabled === true` 时展开 `前台闲置后提醒` SegmentedControl → `idleAwayMinutes`（关闭 0 / 1 / 3 / 5 分钟四档），`false` 直接收起；副文案按 `menubarVisible` 取 `settings.enabled.hint` 或 `settings.enabled.hintNoMenubar`。
- **macOS 菜单栏卡片**（同为无标题首行开关卡片头；仅 `health.menubar.supported !== false` 时渲染，非 macOS 整卡隐藏；`menubar` 未返回时按 `navigator` 粗判 macOS，非 macOS 不闪现整卡）：`macOS 菜单栏` Switch → `menubarEnabled`；
  仅 `menubarEnabled === true` 时展开 `左键点击` SegmentedControl → `menubarLeftClick`（唤起应用 / 展开菜单，副文案注明右键始终展开菜单）与 `显示未读数` Switch → `menubarShowCount`；`false` 收起。
- **提醒规则卡片**：触发事件 2×2 网格，每格「文案按钮在左 + Switch 在右」（审批请求 `approval` / 需要回复或选择 `choice` + `input` 联动 / 任务完成 `completed` / 执行失败 `failed`；`events.burst` 默认开启、无开关；文字点击同步切换）；
  两通道均关闭时，卡片顶部给出「当前所有提醒通道已关闭，以下规则将在重新开启后生效」说明，控件仍可编辑；
  `隐私模式` Switch → `privacyMode`（副文案按 `menubarVisible` 取 `settings.rules.privacy.hint` 或 `settings.rules.privacy.hintNoMenubar`）；`忽略子代理提醒` Switch → `muteSubagents`；`已静音会话` 列表 → `mutedSessionIds`：无输入框与「静音当前会话」按钮，为空显示轻提示，
  非空时优先显示 `mutedSessionTitles[id]`，查不到时截断 ID 并以 `title` 悬浮完整 ID，每项右侧「取消静音」，≥2 项时标题右侧「全部取消静音」。
- **开发者卡片**（`data-dsh-notify-card="developer"`，保留 `data-dsh-notify-toolbar` 钩子）：顶部 `SettingsRow`（左 `开发者模式` + 副文案，右 Switch，本地态默认关闭）；展开时 `DeveloperPanel` 渲染在同一卡片内、以 `border-top` 细线分隔——一键测试（审批 / 完成 / 中断三按钮；
  `enabled === false && menubarEnabled === true` 时保留按钮并提示测试只写菜单栏未读；两通道全关时禁用三按钮并提示「提醒通道均已关闭，请先开启桌面通知或菜单栏图标」）
  与运行诊断（6px 状态点，通知权限、`pollPhase`、窗口身份、最近一次投递、菜单栏图标状态，非 macOS 显示「当前平台不支持」）。
- **页脚**（`.ntf_footer`，无边框无背景，右对齐）：`恢复默认`（`Button variant="ghost"`，与默认值一致时禁用，首次点击变「确认恢复默认？」3 秒复原，二次点击提交；补丁只重置偏好开关，保留 `mutedSessionIds`，该列表由「全部取消静音」处理）。

**设置摘要**：`SettingsSummaryView`（`view === 'summary'`）反映桌面通知与菜单栏状态（如「桌面通知已开启 · 菜单栏图标已开启」），非 macOS 只显示桌面通知。
**诊断行顺序**：permission / connection / role / last，`menubar` 行仅在 `state.menubar` 非空时追加。

**诊断卡**：`describeDiagnostics` 读 `state.menubar`（`/health` 可选 `menubar` 块）；`null` / `undefined` 时不渲染该行，避免孤立灰点。
有值时 `!supported` → 「当前平台不支持」，`!enabled` → 「已关闭」，`active` → 「运行中 · {count} 个未读会话」，否则「未运行 · {count} 个未读会话」（键见 `settings.diag.menubar.*`）。
「最近一次投递」只反映真正最近的事件：投递成功清 `lastSuppressed`，抑制清 `lastNotification`。

**只读宿主原语**：客户端只导出 `Button`、`SegmentedControl`、`Switch`（`host-shell/primitives.ts` 的 `PRIMITIVE_NAMES` 与 [architecture.md](architecture.md) 一致）；`Input` 已移除，静音会话不再手工输入 ID。

**会话右键静音**（`SessionMenuMuteItem.tsx`，Legacy 槽位 `sidebar.workspaces.session.menu.item`，id `dsh-notify:session-mute`，order 500）：宿主传入 `{ sessionId, displayTitle, useMenuOpenState }`；组件渲染 `role="menuitem"` 按钮，标签在「静音此会话 / 取消静音」间切换，点击先 `setMenuOpen(false)` 再切换 `mutedSessionIds` 并整体提交。

## 样式与主题

`settings.css` 只用 `ntf_*` 类选择器；不写颜色字面量、不用 `!important`、不引用未知 token、不硬编码 CJK。颜色只引用宿主 token、暗色由宿主切换；前缀与暗色选择器见 [host-support.md](host-support.md)。
`tokens.css` 由 `scripts/sync-host-tokens.mjs` 从 `docs/reference/host-baseline.json` 生成，作用域 `.ntf_tokens`，不参与级联。
`host-shell/styles.ts` 注入 `<style data-plugin-css="dsh-notify/client.css">`，只含 `settings.css`，模块级标志保证每文档一份，`remove()` 幂等；不查询宿主节点、不观察 DOM。

## i18n 与文案

`locale/zh.json` 与 `locale/en.json` 键集、占位符一致，扁平点号键；顶部另有标准 `meta` 对象（`title` / `description`），构建时扁平化为 `meta.*` 键。`check:i18n` 校验键集、占位符、静态键、动态前缀与 `src/client/**` 无 CJK。语言顺序：`options.locale` → `ctx.locale.getLocale()?.active` → `navigator.language` → `zh`；`ctx.locale.subscribe` 触发时重建翻译器并重渲染。

`menubar.*` 键是 `lib/menubar.js` 生成 `menubar-view.json` 时读取的同一批文案（含 `menubar.kind.*`），不进入客户端 bundle 的引用表；断言见 `test/unit/menubar.test.js`。

## 权限降级与未知宿主自检

**权限降级**：`Notification.permission === 'denied'` 时 `Notifier.show` 返回 `null`，不抛错不重试，`lastSuppressed` 记 `{ seq, notice, reason: 'permission-denied' }`，诊断卡显示「未授权」；权限恢复后下一事件正常投递。

**版本比较**：版本形如 `major.minor.patch[-prerelease][+build]`，可带前导 `v`；先按核心三段数值比较，再按预发布标识：数字按数值且低于字母，字母按字典序，短前缀更小；正式版高于同核心任意预发布版。

`isVersionAboveSupported(hostVersion, supportedHosts)` 仅当两者可解析且 `hostVersion` 严格大于最高支持版本时返回 `true`；相等、更低、缺失或不可解析返回 `false`。

**未知宿主自检**：`unknown-host` 需要 `hostVersion` 严格高于 `supportedHosts` 最高版本，且连续结构异常计数达到 `COMPAT_MALFORMED_THRESHOLD`（信封畸形、事件数组含被丢弃条目、`settings` 事件不合法各计一次，合法事件清零）；`compatHint` 一旦置位在本页内保持。不改投递逻辑；`hostVersion` 为 `null`、不可解析或 `supportedHosts` 为空时永不触发。

## 测试钩子边界

运行时暴露 `window.__dshNotify`（`globalThis.__dshNotify`）：`state()` 返回 `RuntimeState` 快照（含 `menubar`：`/health` 的菜单栏状态或 `null`）。
`setTestIdleMs(ms | null)` 设置闲置阈值覆盖（等价于 `__DSH_NOTIFY_TEST_IDLE_MS__`，只影响 `AttentionGate`）；`simulateSessionSwitch(key | null)` 写入/清除 `__DSH_NOTIFY_TEST_SESSION__` 并调用 watcher 的同一失效回调；另有 `ctx`、`settings`、`ready`、`notes` 与 `parts`。
测试钩子只供测试与自动化门禁使用，未调用时无可见副作用；`dispose()` 时若全局仍指向本实例则删除 `__dshNotify` 与 `__dshNotifyI18n`。

## 验收

- `npm test` 退出 0（含 runtime、transport、delivery 与 SSR 设置页测试）。
- `node scripts/test-compat.mjs --host 0.4.0-rc.1` 退出 0。
- `node scripts/verify-phase2.mjs` 退出 0；`node scripts/verify-phase4.mjs` 退出 0。
