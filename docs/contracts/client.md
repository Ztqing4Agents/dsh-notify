# 客户端：运行时、投递与原生界面

> 类型：契约
> 读者：改 `src/client/**` 的传输、投递、设置页、样式或诊断逻辑，以及排查实机行为的人
> 真源：`src/client/**`、`locale/{zh,en}.json`、`scripts/build-client.mjs`、`scripts/check-client.mjs`、`scripts/test-compat.mjs`、`scripts/verify-phase2.mjs`、`scripts/verify-phase4.mjs`
> 更新触发：改客户端分层、传输 / 投递规则、设置页控件、样式契约、i18n 键或测试钩子时同步更新本文件
> 规模上限：300

## 范围

浏览器半部的分层与组合根、Single-Leader 与 Long-Poll 传输、原生通知投递链、会话跟随、设置页与右键静音、样式与主题、i18n、权限降级、未知宿主自检以及测试钩子的边界。接口字段见 [data-model.md](data-model.md)，宿主侧契约见 [backend-api.md](backend-api.md)。

## 分层与组合根

`src/client/app/index.tsx` 是浏览器模块入口（`client.js` 以包名 `@ztqing4agents/dsh-notify` 注册到 `window.__ModuleLoader__`）。`apply(ctx)` 每次页面加载执行一次：调用 `createAppRuntime({ ctx })` 建立运行时，把当前实例挂到模块级 `runtimeHolder`，调用 `injectStyles()` 注入插件样式，再通过 `registerSeats()` 注册两个宿主槽位；`ctx.effect` 的回调负责在卸载时释放槽位、移除样式、调用 `runtime.dispose()`。`createRuntime(ctx)` 只建运行时不挂槽位，供 SSR 测试与诊断使用。运行时 Cordis 服务注入为 `export const inject = ['uiSession', 'uiWorkspace', 'locale', 'slots']`。

`createAppRuntime(options)` 是组合根：创建 API 客户端（`shared/api.ts`，同源 `fetch`、`cache: 'no-store'`、普通请求 15s 超时、Long-Poll 35s 一次性超时）、`AppBadge`、`AudioPlayer`、`AttentionGate`、`ClickHandler`、`Notifier`、`Bus`、`SessionWatcher`、`LongPoll` 与 `LeaderElector`。启动握手依次读取 `GET /health`（采纳 `bootId`、`seq`、`pendingCount`、`hostVersion`、`supportedHosts` 作为基线）与 `GET /settings`，随后把 `ready` 置为 `true` 并调用 `leader.start()`。`dispose()` 幂等：中止 Long-Poll、释放 leader 锁、退订总线 / 宿主可观察量 / locale / 窗口事件、关闭全部通知、释放音频上下文，并移除诊断全局。运行时不保存任何全局单例状态，页面卸载后重新 `apply` 会得到全新实例。

`src/client/domains/{transport,delivery,settings}` 三组领域互不 import 对方的内部模块；跨领域协作只在 `app/runtime.ts` 完成。`shared/**` 放协议类型、校验器、i18n 与超时工具。`host-shell/primitives.ts` 是宿主 UI 原语（`Button`、`Input`、`SegmentedControl`、`Switch`）的唯一出口；`host-shell/styles.ts` 是唯一能创建 `<style>` 的模块；`host-shell/tokens.css` 不被 import。

## 传输层：Single-Leader、广播与 Long-Poll

**Single-Leader**：每个窗口向 `navigator.locks` 请求排他锁 `dsh-notify-leader`。拿到锁的窗口是 Leader，只有它运行 Long-Poll 并构造 `Notification`；其余窗口是 Follower，只镜像状态、同步设置、上报 presence。Leader 的请求回调返回一个挂起的 Promise 来持锁，窗口关闭、页面刷新或 `dispose()` 时通过 `AbortController` 与 resolve 释放，Web Locks 按请求顺序把锁交给下一个等待者（实测接管约 12ms）。`navigator.locks` 不可用时窗口永久停留在 Follower（不轮询、不弹通知，静默降级），错误记入 `notes`。

**BroadcastChannel**：通道名 `dsh-notify-bus`，消息统一带 `{ v: 1, windowId }`。Leader 与所有窗口通过它交换四类消息：`state`（`role`、`bootId`、`seq`、`pendingCount`、`activeKeys`、`badgeCount`）、`notification-shown`、`notification-withdrawn`、`settings`。入站消息先过 `asBusMessage` 形状校验，畸形消息直接丢弃；监听器异常相互隔离；`BroadcastChannel` 缺失时总线退化为 no-op。

**Long-Poll 循环**（`domains/transport/longpoll.ts`，仅 Leader 启动）：

- 启动时先读 `GET /health`，把 `bootId` 与 `seq` 作为游标基线；基线之前的历史事件永不重放，只用 `pendingCount` 同步角标。
- 每次请求 `GET /events?after=<cursor>&boot=<bootId>&timeout=25`，单次请求由 API 客户端的 35s 一次性超时兜底。
- 响应 `bootId` 与本地不同（宿主重启）：重置为新的基线并通知 `onBaseline`，不触发任何通知；同一次启动内 `seq > cursor` 的事件按 `seq` 升序交给 `onEvents`，再更新游标。
- 空 `events`（服务端 25s 超时）视为正常心跳，立即发下一次请求。
- 网络失败或超时：进入退避，基数序列 `[500, 1000, 2000, 5000]` ms（最后一步重复），每次延迟 `min(6000, round(step * (0.8 + 0.4 * random())))`，`random()` 夹到 `[0, 1]`；失败计数成功后归零。
- `nudge()` 只在退避等待期间生效：立即结束等待、把失败计数清零后重试。`window` 的 `online` 与 `focus` 事件调用它；在途的 25s Long-Poll 不会被中断（避免惊群）。Follower 没有循环，调用为空操作。
- 响应结构异常（`health` / `events` 信封不合法，或事件数组里有被校验器丢弃的条目）通过 `onMalformed` 计数，喂给未知宿主自检；成功解析后重置计数。
- 连接阶段 `pollPhase`：`idle` → `polling` → `connected` ↔ `reconnecting`，诊断卡与 `window.__dshNotify.state().pollPhase` 读取它。

## 投递层

**Notifier**（`domains/delivery/notifier.ts`）：每次 `show` 动态解析 `Notification` 构造器（默认 `globalThis.Notification`），权限为 `denied` 时返回 `null` 并记 `notification-denied` 诊断。构造调用固定为 `new Ctor(formatted.title, { body, tag, renotify: true, silent })`，options 恰好四个键、内联字面量、无展开，**绝不传 `icon`**（架构红线 1）。活跃通知按 `key` 存在 `activeMap`（强引用，防止实例被 GC 回收）；同 `key` 的新通知会先 `close()` 旧实例，`onclose` / `onerror` 只有在映射仍指向该实例时才删除条目，迟到的旧回调不会误删替换后的新实例。`close(key)` / `closeAll()` 幂等。

**AttentionGate**（`domains/delivery/attention-gate.ts`）：活动监听只有 `pointerdown`、`keydown`、`wheel` 三种（`capture: true, passive: true`），`lastActiveAt` 写入 1 秒节流；没有 `setInterval` 或后台定时器，闲置状态在事件到达时按需计算。窗口失焦或 `idleAwayMinutes > 0` 且距上次活动达到阈值即视为 away；`idleAwayMinutes = 0` 关闭前台闲置规则。测试缝 `idleMsOverride` 可把阈值钉到毫秒级，生产不设置。

**投递判定**（`suppressionReason`）按固定顺序给出抑制原因：总开关关闭 `disabled` → 类型开关关闭 `kind-off` → 会话在 `mutedSessionIds`（按 `sessionId` 或 `key` 匹配）`muted` → 子代理且 `muteSubagents` 为真 `subagent-muted` → 非 `completed` 直接放行 → 完成策略：`never` 抑制为 `policy-never`；`other-session` 仅在非当前会话放行，当前会话抑制为 `policy-other-session-current`；`always` 放行；`background`（默认）只在 away 时放行，否则抑制为 `policy-background-active`。`/test` 的合成通知同样经过这套判定，因此测试按钮也覆盖抑制路径。

**提示音与 `silent` 互斥**：`soundMode = 'system'` 时 `silent: false`，由系统播放提示音，不合成音频；`off` 与 `custom` 时 `silent: true`；`custom` 另由 `AudioPlayer` 用 WebAudio 合成一次轻音（正弦振荡器 880Hz → 1318.5Hz、时长 0.16s、增益 0.05，无音频资源文件），`AudioContext` 不可用、自动播放策略拒绝或创建失败都被吞掉并记诊断，不影响通知本体。

**AppBadge**：角标值 `badgeEnabled ? pendingCount : 0`，只在值变化时调用 `navigator.setAppBadge(count)` / `clearAppBadge()`；`navigator` 每次调用重新解析；所有调用包在 `try/catch` 中，返回的 Promise 另有 `.catch`，失败只记诊断（`badge-set-failed` / `badge-clear-failed`）。

**ClickHandler**：点击通知后依次执行 `window.focus()`、`ctx.uiWorkspace.openSession(sessionId)`（每次点击重新读取属性，不缓存绑定方法），随后仅当页面看起来是 Windows（`navigator.platform` / `userAgent` 命中 `win` / `windows`）时发起 `POST /api/dsh-notify/focus`。`/focus` 是 fire-and-forget：同步抛错、Promise 拒绝、HTTP 4xx/5xx 与网络错误全部吞掉并记 `focus-request-failed`，不产生未捕获异常；macOS / Linux 不发起该请求。

**Formatter**（`domains/delivery/formatter.ts`）：纯函数 `formatNotice(event, settings, t)`。标题全部来自 i18n：五类通知各有一个带 `{session}` 的标题键，会话标题为空时用 `notice.unknownSession`；突发摘要用 `notice.burst.title`（`{count}`）。对 `completed` 通知，`source === 'burst'`、`key === 'summary'` 或 `meta.summaryCount` 为正数任一成立即判为摘要。正文取 `event.detail`（清洗后纯文本，防御性截断到 200 字符），`privacyMode` 为真时正文为空串；`silent = settings.soundMode !== 'system'`；`tag` 原样沿用 Host 的 `dsh-notify:<key>`。

## 会话跟随与 Presence

`SessionWatcher`（`domains/delivery/session-watcher.ts`）通过 `ctx.uiSession.adapter.current.subscribe(fn: () => void): () => void` 订阅宿主可观察量：`fn` 是无参失效回调，回调里重新读 `getSnapshot().key`（`SessionId | undefined`）并只在值真的变化时响应，返回的退订函数在 `dispose()` 中调用——不轮询、不 `setInterval`。窗口的 `focus` / `blur` 与 `document` 的 `visibilitychange` 也触发一次 presence 评估。Presence 上报做去重：只有 `focused` 或 `activeSessionId` 相对上次上报发生变化才 `POST /presence`。

切回会话时（`onSessionChange`），若 `keepOnReturn === false` 且 `notifier.activeKeys` 含该会话 key，立即本地 `notifier.close(key)` 并广播 `notification-withdrawn`（`reason: 'local-return'`），不等 Host 往返；Host 的 `/presence` 随后广播的 `withdraw('return')` 到达时再关一次，幂等。测试用全局 `__DSH_NOTIFY_TEST_SESSION__`（字符串，空串表示「无会话」）可覆盖当前会话读数，`window.__dshNotify.simulateSessionSwitch(key)` 写入它并调用同一个 `refresh()` 失效回调；生产不设该全局时没有任何副作用。

## 设置页与右键静音

**入口与槽位**：插件 → `@ztqing4agents/dsh-notify` → 设置（Plugins → `@ztqing4agents/dsh-notify` → Settings）。配置界面只挂 `plugins.bundle.config`（`key: '@ztqing4agents/dsh-notify'`、`locale: 'pluginManager'`），不再注册全局设置侧的 `settings.section` / `settings.section.icon`；状态仍只保存在 `$DSH_HOME/dsh-notify/settings.json`，经 `POST /api/dsh-notify/settings` 写入，不迁移到 Cordis `Config` Schema。组件适配宿主 `PluginConfigViewProps`（`view: 'summary' | 'page'`、忽略 `form`）：`view === 'summary'` 只输出一行紧凑状态摘要（启用状态与提示音模式），`view === 'page'` 渲染完整内嵌分组配置；`SettingsSection` 与 `SettingsConfigView` 是同一实现的两个导出名。

**完整设置页**（`SettingsSection.tsx`）没有自己的业务状态：读运行时快照、写经 `runtime.updateSettings(patch)`、测试经 `runtime.triggerTest(kind)`。页面按五个内嵌分组组织（分组标题 + 细底线，无大顶栏与厚重外层卡片边框，紧凑「项名 + 控件 + 辅助说明」行布局）：

- **通知行为**：总开关 `enabled`（Switch）；提示音 `soundMode`（SegmentedControl 三选：系统 / 静音 / 轻音）；前台闲置阈值 `idleAwayMinutes`（数字输入，0–60 的整数，0 关闭；非法草稿不提交，失焦复位）。
- **事件类型**：五个可见开关，顺序为 `approval`、`question`、`completed`、`failed`、`burst`。`question` 是「需要选择 / 需要输入」的合并开关，读写时同时映射 Host 的 `choice` 与 `input` 两个键（`eventSwitchKeys('question') = ['choice','input']`，两者都为真才显示为开，切换时双写）；`burst` 控制连续完成是否折叠为摘要。
- **免打扰与静音**：`privacyMode`（Switch）；静音会话列表（逐条显示 session id 与移除按钮）、手动添加输入框与「添加」「添加当前会话」按钮，上限 200 条、单条 ≤ 256 字符、去重、忽略空白。
- **一键测试**：三个按钮 `approval` / `completed` / `failed`，调用 `POST /test`；状态行显示最近一次触发结果（成功带 `seq`，失败带错误码）。
- **运行诊断**：`<dl>` 四行字段——通知权限（`granted` / `denied` / `default` / `unsupported`）、长轮询连接（`pollPhase`）、窗口身份（`leader` / `follower` / `stopped`）、最近投递或抑制（类型 + 原因，或「暂无」）；`privacyMode` 开启时最近投递只显示占位文案，不泄露会话标题。`compatHint === 'unknown-host'` 时在卡片底部额外渲染一条温和提示，正常宿主不渲染。

设置页共 7 个 Switch（总开关 1、类型开关 5、隐私模式 1）、1 个三选 SegmentedControl、1 个数字输入、静音列表、测试区与诊断卡。所有控件是宿主原语（`Switch`、`SegmentedControl`、`Input`、`Button`）或语义化元素，带 `aria-label` / `aria-describedby` / `aria-live` 与 `data-dsh-notify-*` 定位属性；无横向溢出（700px 视口由 H12 断言）。宿主传入的 `close` 与 `form` 均不使用（页面不离开插件详情、也不使用宿主表单写入）。

**会话右键静音**（`SessionMenuMuteItem.tsx`，Legacy 槽位 `sidebar.workspaces.session.menu.item`，id `dsh-notify:session-mute`，order 500）：宿主传入 `{ sessionId, displayTitle, useMenuOpenState }`；组件渲染 `<button type="button" role="menuitem">`，标签在「静音此会话 / 取消静音」之间切换，点击先 `setMenuOpen(false)` 关闭菜单（失败不阻塞保存），再把 `sessionId` 在 `mutedSessionIds` 中切换后整体提交。组件订阅运行时快照，其他窗口保存设置后重新打开菜单能看到最新状态；`displayTitle` 为空时使用本地化的无标题占位。

## 样式与主题

`settings.css` 只使用 `ntf_*` 类选择器；颜色全部引用宿主 `--dsw-*` token（`--dsw-alias-bg-base`、`--dsw-alias-label-primary` / `secondary` / `tertiary`、`--dsw-alias-border-l1` / `l2`、`--dsw-alias-interactive-bg-hover`、`--dsw-alias-state-error-primary` / `success-primary`）与宿主基础字体变量；分组标题配 0.5px 细底线，行与行之间用浅分隔线，紧凑排布；不写颜色字面量、不用 `!important`、不引用未知 token、不硬编码 CJK。暗色由宿主在 `body` 上切换 `data-ds-dark-theme` 完成，插件不自己判断主题，也不覆盖任何宿主 token。

`tokens.css` 是 `scripts/sync-host-tokens.mjs` 从 `docs/reference/host-baseline.json` 确定性生成的静态参考表：全部规则作用域为 `.ntf_tokens`（该 class 不挂到任何宿主节点或插件 DOM 上），记录宿主暗色选择器 `body[data-ds-dark-theme]`，light 240 / dark 238 个 `--dsw-*` 变量；`check:client` C14 校验生成物一致、作用域与暗色选择器记录。`host-shell/styles.ts` 注入的 `<style data-plugin-css="dsh-notify/client.css">` 只包含 `settings.css`，按模块级标志保证每个文档一份，`remove()` 幂等；不查询宿主节点、不观察 DOM。

## i18n 与文案

`locale/zh.json` 与 `locale/en.json` 各有 95 个扁平点号键，键集、占位符集合完全一致；构建期静态内联进 `client.js`，运行时不拉取任何语言包。`check:i18n` 校验两语键集与占位符、`t('…')` 与 `labelKey` 表中的静态键可解析、动态前缀在 `DYNAMIC_PREFIXES` 中枚举、`src/client/**`（含注释与 CSS）不出现 CJK。语言选择顺序：显式 `options.locale` → `ctx.locale.getLocale()?.active` → `navigator.language` → `zh`；`ctx.locale.subscribe` 触发时重建翻译器并重渲染。缺失键回退英文，再回退键名本身。运行时把当前翻译器挂到 `globalThis.__dshNotifyI18n` 供设置组件与自动化脚本读取。

## 权限降级与未知宿主自检

**权限降级**：`Notification.permission === 'denied'` 时 `Notifier.show` 返回 `null`，运行时不抛错、不重试，把 `lastSuppressed` 记为 `{ seq, notice, reason: 'permission-denied' }`，诊断卡的通知权限显示「未授权」（英文 "Not authorized"），最近投递行显示被抑制的类型与原因。权限恢复为 `granted` 后下一次事件正常投递。`Notification` 构造器缺失或构造抛错分别记 `notification-unsupported` / `notification-construct-failed`，不产生未捕获异常。

**未知宿主自检**：`hostVersion` 严格高于 `supportedHosts` 中最高版本（按语义化版本比较，`0.4.0-rc.1` 这类已验证版本永不触发），且连续的结构异常计数达到 `COMPAT_MALFORMED_THRESHOLD = 3`（`health` 信封畸形、`events` 信封畸形、事件数组中出现被丢弃的畸形事件、`settings` 事件不合法各计一次，任何一次结构合法的事件都会把计数清零）时，`compatHint` 置为 `'unknown-host'` 并记一条 `unknown-host-compat` 诊断。此后诊断卡渲染温和的兼容性提示，投递逻辑不做任何改变。`hostVersion` 为 `null`、无法解析或 `supportedHosts` 为空时永远不触发。

## 测试钩子边界

运行时在页面上暴露 `window.__dshNotify`（`globalThis.__dshNotify`），字段与 `RuntimeDiag` 一致：

| 成员 | 说明 |
| --- | --- |
| `state()` | 返回 `RuntimeState` 快照：`ready`、`role`、`bootId`、`seq`、`pendingCount`、`badgeCount`、`activeKeys`、`currentSessionKey`、`settings`、`lastNotification`、`lastSuppressed`、`showCount`、`lastEventSeq`、`pollPhase`、`permission`、`testOutcome`、`settingsError`、`locale`、`hostVersion`、`supportedHosts`、`compatHint`、`malformedEvents` |
| `setTestIdleMs(ms \| null)` | 设置 / 清除闲置阈值覆盖（毫秒）；与全局 `__DSH_NOTIFY_TEST_IDLE_MS__` 等价，只影响 `AttentionGate` |
| `simulateSessionSwitch(key \| null)` | 写入 / 清除 `__DSH_NOTIFY_TEST_SESSION__` 并调用 watcher 的同一个失效回调，走真实切回路径 |
| `ctx`、`settings`、`ready`、`notes` | 宿主上下文、当前设置克隆、握手是否完成、诊断备注（去重、最多 200 条） |
| `parts` | 底层子系统：`leader`、`notifier`、`gate`、`badge`、`audio`、`watcher`、`bus`、`longPoll`、`clickHandler` |

这些全局在生产环境同样存在且可访问，但在没有调用 `setTestIdleMs` / `simulateSessionSwitch`、也没有设置 `__DSH_NOTIFY_TEST_IDLE_MS__` / `__DSH_NOTIFY_TEST_SESSION__` 时不产生任何可见副作用：闲置阈值仍由 `settings.idleAwayMinutes` 决定，当前会话仍读宿主可观察量。`setTestIdleMs` 与 `simulateSessionSwitch` 只供测试与自动化门禁使用，界面不暴露入口。N1–N6 实机断言依赖这些钩子：N1 检查 `options.icon === undefined`，N2 检查 `silent` 与 `soundMode` 的互斥，N3 通过 `simulateSessionSwitch` 触发切回并断言 `close()`，N4 触发 `onclick` 断言 `openSession(sessionId)`，N5 双窗口只产生一次 `new Notification`，N6 通过 `setTestIdleMs(1000)` 验证按需闲置判定。`dispose()` 时若全局仍指向本实例则删除 `__dshNotify` 与 `__dshNotifyI18n`。
