# 客户端：运行时、投递与原生界面

> 类型：契约
> 读者：改 `src/client/**` 的传输、投递、设置页、样式或诊断逻辑，以及排查实机行为的人
> 真源：`src/client/**`、`locale/{zh,en}.json`、`scripts/build-client.mjs`、`scripts/check-client.mjs`、`scripts/test-compat.mjs`、`scripts/verify-phase2.mjs`、`scripts/verify-phase4.mjs`
> 更新触发：改客户端分层、传输 / 投递规则、设置页控件、样式契约、i18n 键或测试钩子时同步更新本文件
> 规模上限：300

## 范围

浏览器半部的分层、传输、投递、会话跟随、设置页、样式、i18n、权限降级与测试钩子边界。字段见 [data-model.md](data-model.md)，宿主侧见 [backend-api.md](backend-api.md)。

## 分层与组合根

`src/client/app/index.tsx` 是浏览器入口（`client.js` 以包名 `@ztqing4agents/dsh-notify` 注册到 `window.__ModuleLoader__`）。`apply(ctx)` 每次页面加载执行一次：`createAppRuntime({ ctx })` 建运行时，`injectStyles()` 注入样式，`registerSeats()` 注册两个槽位；`ctx.effect` 清理时释放槽位、移除样式并调用 `runtime.dispose()`。

`createAppRuntime(options)` 组装 API 客户端、投递与传输子系统：启动时读 `GET /health`（采纳 `bootId`、`seq`、`pendingCount`、`hostVersion`、`supportedHosts` 基线）与 `GET /settings`，然后 `ready = true` 并 `leader.start()`；`dispose()` 幂等，中止 Long-Poll、释放 leader 锁、退订监听、关闭通知、释放音频上下文、移除诊断全局。

## 传输层

**Single-Leader**：每个窗口向 `navigator.locks` 请求排他锁 `dsh-notify-leader`。持锁窗口是 Leader，只有它运行 Long-Poll 并构造 `Notification`；其余 Follower 只镜像状态、同步设置、上报 presence；窗口关闭、刷新或 `dispose()` 时释放锁并按等待顺序交接。

**BroadcastChannel**：通道名 `dsh-notify-bus`，消息带 `{ v: 1, windowId }`，四类：`state`、`notification-shown`、`notification-withdrawn`、`settings`；经 `asBusMessage` 校验，畸形丢弃。

**Long-Poll 循环**（仅 Leader 启动）：

- 启动读 `GET /health`，以 `bootId` 与 `seq` 为基线，历史永不重放，只用 `pendingCount` 同步角标；每次请求 `GET /events?after=<cursor>&boot=<bootId>&timeout=25`，35s 一次性超时兜底。
- 响应 `bootId` 变化时重置为新基线并通知 `onBaseline`，不触发通知；同一启动内 `seq > cursor` 的事件按 `seq` 升序交给 `onEvents` 并更新游标；空 `events` 是正常心跳，立即发下一次请求。
- 网络失败或超时进入退避：基数 `DEFAULT_BACKOFF_MS`（`[500, 1000, 2000, 5000]`，最后一步重复），每次加 ±20% jitter；成功后计数归零。`nudge()` 只在退避期间生效：结束等待、清零计数后重试；`online` 与 `focus` 调用它，在途 Long-Poll 不被中断；Follower 为空操作。
- 响应结构异常经 `onMalformed` 计数供未知宿主自检，成功解析后重置。`pollPhase` 为 `idle` → `polling` → `connected` ↔ `reconnecting`，诊断卡与 `window.__dshNotify.state().pollPhase` 读取它。

## 投递层

**Notifier**：每次 `show` 动态解析 `Notification` 构造器，权限 `denied` 时返回 `null` 并记 `notification-denied`。构造固定为 `new Ctor(formatted.title, { body, tag, renotify: true, silent })`，**绝不传 `icon`**（[AGENTS.md](../../AGENTS.md) 硬约束 1）。活跃通知按 `key` 存于 `activeMap`；同 `key` 先 `close()` 旧实例；`close(key)` / `closeAll()` 幂等。

**AttentionGate**：活动监听只有 `pointerdown`、`keydown`、`wheel`，`lastActiveAt` 写入 1 秒节流；无 `setInterval`，闲置状态按需计算。窗口失焦，或 `idleAwayMinutes > 0` 且距上次活动达到阈值，即视为 away；`0` 关闭前台闲置规则。

**投递判定**（`suppressionReason`）顺序固定：`disabled` → `kind-off` → `muted`（按 `sessionId` 或 `key`）→ `subagent-muted` → 非 `completed` 放行 → 完成策略：`never` → `policy-never`；`other-session` 仅非当前会话放行（当前会话 → `policy-other-session-current`）；`always` 放行；`background`（默认）仅 away 时放行，否则 `policy-background-active`。`/test` 合成通知同样经过判定。

**提示音与 `silent` 互斥**：`system` 时 `silent: false` 由系统播放；`off` / `custom` 时 `silent: true`，`custom` 另由 `AudioPlayer` 用 WebAudio 合成一次轻音，失败吞掉并记诊断。

**AppBadge**：值 `badgeEnabled ? pendingCount : 0`，只在变化时调用 `setAppBadge` / `clearAppBadge`；`try/catch` + `.catch`。

**ClickHandler**：点击后依次 `window.focus()`、`ctx.uiWorkspace.openSession(sessionId)`（签名见 [host-support.md](host-support.md)）；仅当页面看起来是 Windows 时发起 `POST /api/dsh-notify/focus`，错误吞掉并记 `focus-request-failed`；macOS / Linux 不发起。`handleEvent` 收到 `focus` 事件（菜单栏点击某会话）时复用同一路径：`clickHandler.onClick(event.sessionId)`，不构造通知。

**Formatter**：纯函数 `formatNotice(event, settings, t)`；标题来自 i18n（键见 `locale/*.json`，空标题用 `notice.unknownSession`）。`completed` 的 `source === 'burst'`、`key === 'summary'` 或 `meta.summaryCount` 为正数任一成立即判为摘要；正文取 `event.detail`，`privacyMode` 为真时为空串；`silent = settings.soundMode !== 'system'`；`tag` 沿用 `dsh-notify:<key>`。

## 会话跟随与 Presence

`SessionWatcher` 订阅 `ctx.uiSession.adapter.current`（宿主 0.4.0-rc.1 的无 `activeSessionId` 约定与订阅签名见 [host-support.md](host-support.md)），回调内重读 `getSnapshot().key`，不轮询。窗口 `focus` / `blur` 与 `document` 的 `visibilitychange` 也触发 presence 评估；只有 `focused` 或 `activeSessionId` 变化才 `POST /presence`。

切回会话时，若 `keepOnReturn === false` 且 `notifier.activeKeys` 含该会话 key，立即本地 `notifier.close(key)` 并广播 `notification-withdrawn`（`reason: 'local-return'`），不等 Host 往返；Host 的 `withdraw('return')` 到达后再关一次，幂等。

## 设置页与右键静音

**入口与槽位**：插件 → `@ztqing4agents/dsh-notify` → 设置。配置界面只挂 `plugins.bundle.config`（`key: '@ztqing4agents/dsh-notify'`）；状态只保存在 `$DSH_HOME/dsh-notify/settings.json`，经 `POST /api/dsh-notify/settings` 写入。组件适配 `PluginConfigViewProps`（`view: 'summary' | 'page'`、忽略 `form`）：`summary` 输出一行紧凑状态摘要，`page` 渲染完整分组配置。

**完整设置页**无自身业务状态：读运行时快照、写经 `runtime.updateSettings(patch)`、测试经 `runtime.triggerTest(kind)`。五个内嵌分组：通知行为（`enabled`、`menubarEnabled`、`soundMode` 三选、`idleAwayMinutes` 0–60）、事件类型（`approval`、`question`、`completed`、`failed`、`burst`；`question` 合并 `choice` 与 `input`，两者都真才开、切换双写）、免打扰与静音（`privacyMode`、`mutedSessionIds`）、
一键测试（`POST /test`，状态行显示最近结果）、运行诊断（权限、`pollPhase`、窗口身份、最近投递或抑制、菜单栏角标状态；`compatHint === 'unknown-host'` 时显示提示）。

**菜单栏角标开关**：`settings.group.behavior` 卡片里的「macOS 菜单栏未读角标」开关，绑定 `settings.menubarEnabled`（默认 `true`），标签 `settings.menubar.label`、提示 `settings.menubar.hint`；非 macOS 上只是保存一个布尔值，Host 不会拉起助手。

**诊断卡菜单栏字段**：`describeDiagnostics` 读 `state.menubar`（来自 `/health` 的可选 `menubar` 块，Host 不提供时为 `null` → 空串）：`!supported` → 「当前平台不支持」，`!enabled` → 「已关闭」，`active` → 「运行中 · {count} 个未读会话」，否则「未运行 · {count} 个未读会话」（键见 `settings.diag.menubar.*`）。

**会话右键静音**（`SessionMenuMuteItem.tsx`，Legacy 槽位 `sidebar.workspaces.session.menu.item`，id `dsh-notify:session-mute`，order 500）：宿主传入 `{ sessionId, displayTitle, useMenuOpenState }`；组件渲染 `role="menuitem"` 按钮，标签在「静音此会话 / 取消静音」间切换，点击先 `setMenuOpen(false)`，再切换 `mutedSessionIds` 中的 `sessionId` 并整体提交。

## 样式与主题

`settings.css` 只用 `ntf_*` 类选择器；不写颜色字面量、不用 `!important`、不引用未知 token、不硬编码 CJK。颜色只引用宿主 token、暗色由宿主切换；token 前缀、来源与暗色选择器见 [host-support.md](host-support.md)。
`tokens.css` 由 `scripts/sync-host-tokens.mjs` 从 `docs/reference/host-baseline.json` 生成，作用域 `.ntf_tokens`，不参与级联。
`host-shell/styles.ts` 注入 `<style data-plugin-css="dsh-notify/client.css">`，只含 `settings.css`，模块级标志保证每文档一份，`remove()` 幂等；不查询宿主节点、不观察 DOM。

## i18n 与文案

`locale/zh.json` 与 `locale/en.json` 键集、占位符一致，扁平点号键，构建期内联进 `client.js`。`check:i18n` 校验键集、占位符、静态键、动态前缀与 `src/client/**` 不出现 CJK。语言顺序：显式 `options.locale` → `ctx.locale.getLocale()?.active` → `navigator.language` → `zh`；`ctx.locale.subscribe` 触发时重建翻译器并重渲染。

`menubar.*` 键是 `lib/menubar.js` 生成 `menubar-view.json` 时读取的同一批文案（含 `menubar.kind.*`），不进入客户端 bundle 的引用表；断言见 `test/unit/menubar.test.js`。

## 权限降级与未知宿主自检

**权限降级**：`Notification.permission === 'denied'` 时 `Notifier.show` 返回 `null`，不抛错、不重试，`lastSuppressed` 记为 `{ seq, notice, reason: 'permission-denied' }`，诊断卡显示「未授权」；权限恢复后下一次事件正常投递。

**版本比较**：版本形如 `major.minor.patch[-prerelease][+build]`，可带前导 `v`；先按核心三段数值比较，再按预发布标识比较：数字标识按数值、低于字母标识，字母标识按字典序，较短前缀更小；正式版高于同核心的任意预发布版。

`isVersionAboveSupported(hostVersion, supportedHosts)` 仅当两者可解析且 `hostVersion` 严格大于最高支持版本时返回 `true`；相等、更低、缺失或不可解析都返回 `false`。

**未知宿主自检**：`unknown-host` 需要 `hostVersion` 严格高于 `supportedHosts` 最高版本，且连续结构异常计数达到 `COMPAT_MALFORMED_THRESHOLD`（信封畸形、事件数组含被丢弃条目、`settings` 事件不合法各计一次；结构合法事件清零）；`compatHint` 一旦置位在本页生命周期内保持。提示不改变投递逻辑；`hostVersion` 为 `null`、不可解析或 `supportedHosts` 为空时永不触发。

## 测试钩子边界

运行时在页面上暴露 `window.__dshNotify`（`globalThis.__dshNotify`）：`state()` 返回 `RuntimeState` 快照（含 `menubar`：`/health` 的菜单栏状态或 `null`）。
`setTestIdleMs(ms | null)` 设置闲置阈值覆盖（等价于 `__DSH_NOTIFY_TEST_IDLE_MS__`，只影响 `AttentionGate`）；`simulateSessionSwitch(key | null)` 写入/清除 `__DSH_NOTIFY_TEST_SESSION__` 并调用 watcher 的同一失效回调；另有 `ctx`、`settings`、`ready`、`notes` 与 `parts`。
测试钩子只供测试与自动化门禁使用，未调用时无可见副作用；`dispose()` 时若全局仍指向本实例则删除 `__dshNotify` 与 `__dshNotifyI18n`。

## 验收

- `npm test` 退出 0（含 runtime、transport、delivery 与 SSR 设置页测试）。
- `node scripts/test-compat.mjs --host 0.4.0-rc.1` 退出 0。
- `node scripts/verify-phase2.mjs` 退出 0；`node scripts/verify-phase4.mjs` 退出 0。
