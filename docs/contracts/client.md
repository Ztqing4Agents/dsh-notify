# 客户端：运行时、投递与原生界面

> 类型：契约
> 读者：改 `src/client/**` 的传输、投递、设置页、样式或诊断逻辑，以及排查实机行为的人
> 真源：`src/client/**`、`locale/{zh,en}.json`、`scripts/build-client.mjs`、`scripts/check-client.mjs`、`scripts/test-compat.mjs`、`scripts/verify-phase2.mjs`、`scripts/verify-phase4.mjs`
> 更新触发：改客户端分层、传输 / 投递规则、设置页控件、样式契约、i18n 键或测试钩子时同步更新本文件
> 规模上限：300

## 范围

浏览器半部的分层、传输、投递、会话跟随、设置页、样式、i18n、权限降级与测试钩子边界。字段见 [data-model.md](data-model.md)，宿主侧见 [backend-api.md](backend-api.md)。

## 分层与组合根

`src/client/app/index.tsx` 是浏览器入口（`client.js` 以包名 `@ztqing4agents/dsh-notify` 注册到 `window.__ModuleLoader__`）。`apply(ctx)` 每次页面加载执行一次：`createAppRuntime({ ctx })` 建运行时并挂到 `runtimeHolder`，`injectStyles()` 注入样式，`registerSeats()` 注册两个槽位；`ctx.effect` 清理时释放槽位、移除样式并调用 `runtime.dispose()`。
Cordis 注入为 `export const inject = ['uiSession', 'uiWorkspace', 'locale', 'slots']`。

`createAppRuntime(options)` 组装 API 客户端、投递与传输子系统。启动握手读 `GET /health`（采纳 `bootId`、`seq`、`pendingCount`、`hostVersion`、`supportedHosts` 基线）与 `GET /settings`，然后 `ready = true` 并 `leader.start()`。
`dispose()` 幂等：中止 Long-Poll、释放 leader 锁、退订全部监听、关闭通知、释放音频上下文、移除诊断全局。

`domains` 三组互不 import 对方内部模块，跨领域协作只在 `app/runtime.ts`；`shared/**` 放类型、校验器、i18n 与超时工具；`host-shell/primitives.ts` 是宿主原语唯一出口；`styles.ts` 是唯一能创建 `<style>` 的模块。

## 传输层

**Single-Leader**：每个窗口向 `navigator.locks` 请求排他锁 `dsh-notify-leader`。持锁窗口是 Leader，只有它运行 Long-Poll 并构造 `Notification`；其余 Follower 只镜像状态、同步设置、上报 presence。窗口关闭、刷新或 `dispose()` 时释放锁，按请求顺序交给下一个等待者。`navigator.locks` 不可用时窗口永久停留在 Follower（不轮询、不弹通知），错误记入 `notes`。

**BroadcastChannel**：通道名 `dsh-notify-bus`，消息统一带 `{ v: 1, windowId }`，共四类：`state`、`notification-shown`、`notification-withdrawn`、`settings`。消息经 `asBusMessage` 校验，畸形丢弃；缺失时退化为 no-op。

**Long-Poll 循环**（仅 Leader 启动）：

- 启动时读 `GET /health`，以 `bootId` 与 `seq` 为基线；基线之前的历史永不重放，只用 `pendingCount` 同步角标。
- 每次请求 `GET /events?after=<cursor>&boot=<bootId>&timeout=25`，由 35s 一次性超时兜底。
- 响应 `bootId` 变化（宿主重启）时重置为新基线并通知 `onBaseline`，不触发通知；同一启动内 `seq > cursor` 的事件按 `seq` 升序交给 `onEvents`，再更新游标。
- 空 `events` 是正常心跳，立即发下一次请求。
- 网络失败或超时进入退避：基数 `DEFAULT_BACKOFF_MS`（`[500, 1000, 2000, 5000]`，最后一步重复），每次延迟 `min(MAX_BACKOFF_MS, round(step * (0.8 + 0.4 * random())))`；成功后失败计数归零。
- `nudge()` 只在退避等待期间生效：结束等待、清零计数后重试；`online` 与 `focus` 调用它，在途的 Long-Poll 不被中断。Follower 调用为空操作。
- 响应结构异常（信封不合法或事件数组含被丢弃条目）经 `onMalformed` 计数，供未知宿主自检；成功解析后重置。
- `pollPhase`：`idle` → `polling` → `connected` ↔ `reconnecting`；诊断卡与 `window.__dshNotify.state().pollPhase` 读取它。

## 投递层

**Notifier**（`domains/delivery/notifier.ts`）：每次 `show` 动态解析 `Notification` 构造器，权限 `denied` 时返回 `null` 并记 `notification-denied`。
构造固定为 `new Ctor(formatted.title, { body, tag, renotify: true, silent })`，options 恰好四键，**绝不传 `icon`**（[AGENTS.md](../../AGENTS.md) 硬约束 1）。活跃通知按 `key` 存于 `activeMap`（强引用）；同 `key` 先 `close()` 旧实例，`onclose` / `onerror` 仅当映射仍指向该实例时删除。`close(key)` / `closeAll()` 幂等。

**AttentionGate**：活动监听只有 `pointerdown`、`keydown`、`wheel`，`lastActiveAt` 写入 1 秒节流；无 `setInterval`，闲置状态在事件到达时按需计算。窗口失焦，或 `idleAwayMinutes > 0` 且距上次活动达到阈值，即视为 away；`idleAwayMinutes = 0` 关闭前台闲置规则。

**投递判定**（`suppressionReason`）顺序固定：`disabled`（总开关）→ `kind-off`（类型开关）→ `muted`（`mutedSessionIds` 按 `sessionId` 或 `key` 匹配）→ `subagent-muted`（子代理且 `muteSubagents`）→ 非 `completed` 放行 → 完成策略：`never` → `policy-never`；`other-session` 仅非当前会话放行，当前会话 → `policy-other-session-current`；`always` 放行；`background`（默认）仅 away 时放行，否则 `policy-background-active`。`/test` 合成通知同样经过判定。

**提示音与 `silent` 互斥**：`system` 时 `silent: false`，由系统播放；`off` 与 `custom` 时 `silent: true`；`custom` 另由 `AudioPlayer` 用 WebAudio 合成一次轻音，失败吞掉并记诊断。

**AppBadge**：值 `badgeEnabled ? pendingCount : 0`，只在变化时调用 `setAppBadge` / `clearAppBadge`；`navigator` 每次重新解析；`try/catch` + `.catch`，失败记诊断。

**ClickHandler**：点击后依次 `window.focus()`、`ctx.uiWorkspace.openSession(sessionId)`；仅当页面看起来是 Windows（`navigator.platform` / `userAgent` 命中 `win` / `windows`）时发起 `POST /api/dsh-notify/focus`。`/focus` 是 fire-and-forget，所有错误吞掉并记 `focus-request-failed`；macOS / Linux 不发起。

**Formatter**：纯函数 `formatNotice(event, settings, t)`。标题全部来自 i18n：五类通知各有带 `{session}` 的标题键，会话标题为空时用 `notice.unknownSession`；突发摘要用 `notice.burst.title`（`{count}`）。
`completed` 的 `source === 'burst'`、`key === 'summary'` 或 `meta.summaryCount` 为正数任一成立即判为摘要。正文取 `event.detail`，`privacyMode` 为真时为空串；`silent = settings.soundMode !== 'system'`；`tag` 沿用 Host 的 `dsh-notify:<key>`。

## 会话跟随与 Presence

`SessionWatcher` 通过 `ctx.uiSession.adapter.current.subscribe(fn: () => void): () => void` 订阅宿主可观察量：`fn` 是无参失效回调，回调内重新读 `getSnapshot().key` 并只在值变化时响应，返回的退订函数在 `dispose()` 中调用；不轮询。窗口 `focus` / `blur` 与 `document` 的 `visibilitychange` 也触发 presence 评估；只有 `focused` 或 `activeSessionId` 相对上次变化才 `POST /presence`。

切回会话时，若 `keepOnReturn === false` 且 `notifier.activeKeys` 含该会话 key，立即本地 `notifier.close(key)` 并广播 `notification-withdrawn`（`reason: 'local-return'`），不等 Host 往返；Host 的 `withdraw('return')` 到达后再关一次，幂等。测试全局 `__DSH_NOTIFY_TEST_SESSION__` 覆盖当前会话读数，`window.__dshNotify.simulateSessionSwitch(key)` 写入它并调用同一 `refresh()` 回调。

## 设置页与右键静音

**入口与槽位**：插件 → `@ztqing4agents/dsh-notify` → 设置。配置界面只挂 `plugins.bundle.config`（`key: '@ztqing4agents/dsh-notify'`）；状态只保存在 `$DSH_HOME/dsh-notify/settings.json`，经 `POST /api/dsh-notify/settings` 写入。
组件适配 `PluginConfigViewProps`（`view: 'summary' | 'page'`、忽略 `form`）：`summary` 输出一行紧凑状态摘要，`page` 渲染完整分组配置。

**完整设置页**无自身业务状态：读运行时快照、写经 `runtime.updateSettings(patch)`、测试经 `runtime.triggerTest(kind)`。五个内嵌分组：

- **通知行为**：总开关 `enabled`；提示音 `soundMode` 三选（系统 / 静音 / 轻音）；前台闲置阈值 `idleAwayMinutes`（整数 0–60，0 关闭）。
- **事件类型**：五个开关 `approval`、`question`、`completed`、`failed`、`burst`。`question` 合并 Host 的 `choice` 与 `input`（两者都真才显示开，切换时双写）；`burst` 控制连续完成折叠。
- **免打扰与静音**：`privacyMode`；静音会话列表，上限与单条长度以 `MAX_MUTED_SESSION_IDS` / `MAX_SESSION_ID_LENGTH` 为准，去重、忽略空白。
- **一键测试**：`approval` / `completed` / `failed` 三个按钮调用 `POST /test`；状态行显示最近结果（成功带 `seq`，失败带错误码）。
- **运行诊断**：四行字段——通知权限、长轮询连接（`pollPhase`）、窗口身份（`leader` / `follower` / `stopped`）、最近投递或抑制（类型 + 原因）；`privacyMode` 开启时最近投递只显示占位文案。`compatHint === 'unknown-host'` 时在卡片底部额外渲染温和提示。

控件带 `aria-*` 与 `data-dsh-notify-*`；700px 视口无横向溢出（H12）；宿主 `close` 与 `form` 不使用。

**会话右键静音**（`SessionMenuMuteItem.tsx`，Legacy 槽位 `sidebar.workspaces.session.menu.item`，id `dsh-notify:session-mute`，order 500）：宿主传入 `{ sessionId, displayTitle, useMenuOpenState }`；组件渲染 `role="menuitem"` 按钮，标签在「静音此会话 / 取消静音」间切换，点击先 `setMenuOpen(false)`，再切换 `mutedSessionIds` 中的 `sessionId` 并整体提交。`displayTitle` 为空时用本地化占位。

## 样式与主题

`settings.css` 只用 `ntf_*` 类选择器；颜色只引用宿主 `--dsw-*` token；分组标题配 0.5px 细底线；不写颜色字面量、不用 `!important`、不引用未知 token、不硬编码 CJK。暗色由宿主在 `body` 上切换 `data-ds-dark-theme`，插件不判断主题。

`tokens.css` 由 `scripts/sync-host-tokens.mjs` 从 `docs/reference/host-baseline.json` 生成，作用域 `.ntf_tokens`，记录暗色选择器，不参与级联；`check:client` C14 校验。`host-shell/styles.ts` 注入 `<style data-plugin-css="dsh-notify/client.css">`，只含 `settings.css`，模块级标志保证每文档一份，`remove()` 幂等；不查询宿主节点、不观察 DOM。

## i18n 与文案

`locale/zh.json` 与 `locale/en.json` 键集、占位符集合一致，扁平点号键；构建期内联进 `client.js`，运行时不拉取语言包。`check:i18n` 校验键集、占位符、静态键、动态前缀与 `src/client/**` 不出现 CJK。语言顺序：显式 `options.locale` → `ctx.locale.getLocale()?.active` → `navigator.language` → `zh`；`ctx.locale.subscribe` 触发时重建翻译器并重渲染。缺失键回退英文再回退键名。当前翻译器挂到 `globalThis.__dshNotifyI18n`。

## 权限降级与未知宿主自检

**权限降级**：`Notification.permission === 'denied'` 时 `Notifier.show` 返回 `null`，不抛错、不重试，`lastSuppressed` 记为 `{ seq, notice, reason: 'permission-denied' }`，诊断卡显示「未授权」；权限恢复后下一次事件正常投递。

**未知宿主自检**：`hostVersion` 严格高于 `supportedHosts` 最高版本（按语义化版本比较），且连续结构异常计数达到 `COMPAT_MALFORMED_THRESHOLD`（信封畸形、事件数组含被丢弃条目、`settings` 事件不合法各计一次；结构合法事件清零）时，`compatHint` 置为 `'unknown-host'` 并记 `unknown-host-compat`。提示不改变投递逻辑；`compatHint` 一旦置位在本页生命周期内保持。`hostVersion` 为 `null`、不可解析或 `supportedHosts` 为空时永不触发。

## 测试钩子边界

运行时在页面上暴露 `window.__dshNotify`（`globalThis.__dshNotify`）：

| 成员 | 说明 |
| --- | --- |
| `state()` | `RuntimeState` 快照 |
| `setTestIdleMs(ms \| null)` | 设置 / 清除闲置阈值覆盖（毫秒），等价于全局 `__DSH_NOTIFY_TEST_IDLE_MS__`，只影响 `AttentionGate` |
| `simulateSessionSwitch(key \| null)` | 写入 / 清除 `__DSH_NOTIFY_TEST_SESSION__` 并调用 watcher 的同一失效回调 |
| `parts` 等 | 另有 `ctx`、`settings`、`ready`、`notes` 与底层子系统 `parts` |

这些全局在生产环境同样可访问，但未调用测试钩子、也未设置对应全局时无可见副作用。测试钩子只供测试与自动化门禁使用；N1–N6 实机断言依赖它们。`dispose()` 时若全局仍指向本实例则删除 `__dshNotify` 与 `__dshNotifyI18n`。

## 验收

- `npm test` 退出 0（含 runtime、transport、delivery 与 SSR 设置页测试）。
- `node scripts/test-compat.mjs --host 0.4.0-rc.1` 退出 0。
- `node scripts/verify-phase2.mjs` 退出 0；`node scripts/verify-phase4.mjs` 退出 0。

