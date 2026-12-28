# `@ztqing4agents/dsh-notify` 完整架构与分阶段实施方案

> **定位**：面向 DeepSeek Harness（DSH）Desktop `0.4.x` 的纯粹、原生桌面通知插件。  
> **核心理念**：借宿主自身签名身份走系统原生通知链路——通知图标、应用归属、专注模式与通知中心设置完全归属 **DeepSeek Harness**，零外来助手应用、零注册表污染、零非通知功能蔓延。  
> **工程基线**：对齐 `@ztqing4agents/dsh-skill-panel` v2.0.1（严格 TypeScript 前端 + Pure ESM 后端 + 宿主 Primitives/Token 同步 + L1–L4 测试与 `host-drift` / `test:compat` 门禁）。

---

## 1. 产品原则与范围边界

### 1.1 五条核心原则

1. **宿主原生身份优先**：通知由 Electron 渲染层 `new Notification()` 发出，**严禁传入 `icon` 参数**（由自动化断言守护 `options.icon === undefined`），确保 macOS / Windows / Linux 自动渲染 DeepSeek Harness 原生应用图标，并归入系统的「DeepSeek Harness」通知设置与专注/勿扰模式。
2. **通知只负责叫人，裁决回到对话**：不在系统通知栏里硬造「同意 / 拒绝」按钮，从而彻底免除 macOS 自建 ad-hoc `.app` 助手（规避 macOS 新版拒权问题）以及 Windows 伪造外来 AUMID + COM 激活器 + `conhost --headless` + PowerShell 链条。
3. **Host 权威感知，Client 轻量投递**：会话与审批状态在 Host 侧通过核心事件流权威追踪，不依赖易变的前端 store 结构；投递、角标、闲置判定与跳转在 Client 侧完成。
4. **视觉与交互零入侵**：仅挂载宿主标准槽位（`plugins.bundle.config`、`sidebar.workspaces.session.menu.item`），完全复用 `@deepseek-ai/dsh-client-ui-primitives/client` 与宿主 CSS Token，**禁止任何 DOM 补丁或 `MutationObserver` 魔改宿主结构**。
5. **每步可由本地 Agent 实机验真**：每个开发阶段都绑定明确的可执行验证脚本与 PASS/FAIL 判据，未全绿不进入下一阶段。

### 1.2 明确的非目标（Non-Goals）

- 不做 Token 计费、账本、模型单价或套餐额度查询。
- 不做 macOS 菜单栏 / Linux 系统托盘常驻图标进程。
- 不做外部推送（飞书、Telegram、Bark、Discord、Webhook 等）及同源中继/守护进程。
- 不做独立主侧栏面板（不占 `sidebar.panellist`），不做通知栏快捷审批按钮。
- 不向下兼容 DSH `0.1.x`–`0.3.x`，聚焦 `>=0.4.0-0 <0.5.0-0`。

---

## 2. 系统总体架构

### 2.1 分层数据流

```mermaid
flowchart LR
  subgraph Host["DSH Host (Node Pure ESM)"]
    EV["session/event & agent/status & user-questions/request"] --> TR["SessionTracker (纯状态机)"]
    TR --> NQ["NoticeQueue (去重/合并/撤回)"]
    TR --> SN["SnippetReader (ctx.sessionQuery)"]
    SN --> NQ
    SS["SettingsStore ($DSH_HOME/dsh-notify/settings.json)"] --> NQ
    NQ --> API["Loopback Routes (/api/dsh-notify/*)"]
    SS --> API
  end

  subgraph Client["DSH Desktop Renderer (Strict TypeScript)"]
    LE["Single-Leader (navigator.locks)"] -->|"唯一长连接 (Long-Poll / SSE)"| API
    LE -->|"BroadcastChannel 扇出"| FW["Follower Windows (角标/设置页同步)"]
    LE --> AG["AttentionGate (焦点/按需闲置/静音)"]
    AG --> NF["Notifier (new Notification, 无 icon)"]
    AG --> BD["AppBadge (navigator.setAppBadge)"]
    AG --> AU["Audio (系统音/静音/WebAudio互斥)"]
    NF -->|"onclick"| CL["ClickHandler (openSession + 轻量抬窗)"]
  end
```

### 2.2 通信链路设计（吸收主流非 DSH 开源项目实践）

借鉴 **Syncthing**（`/rest/events?since=`）、**OpenCode**（SSE 重连丢事件与休眠假死教训）、**Cloudflare Agents**（可恢复流）以及 **Linear / Slack / RxDB**（多窗口单 Leader 选举）的成熟模式：

1. **单 Leader 连接 + `BroadcastChannel` 扇出（必选）**：
   - 使用 Chromium 原生 `navigator.locks.request('dsh-notify-leader', () => new Promise(() => {}))` 在所有同源 DSH 窗口中选出**唯一 Leader**。
   - 仅 Leader 维持与 Host 的事件连接并执行 `new Notification()`；收到事件后通过 `BroadcastChannel('dsh-notify-bus')` 广播给其他窗口，用于同步 Dock 角标、设置页状态与连接诊断。
   - **收益**：规避 HTTP/1.1 的 6 连接/域名上限；彻底消除多窗口 `localStorage` 竞态去重；Leader 窗口关闭或崩溃时浏览器自动释放锁，Follower 毫秒级无缝接管。
2. **默认推荐 Syncthing 式 HTTP Long-Polling（备选可恢复 SSE）**：
   - **首选方案（Long-Poll）**：`GET /api/dsh-notify/events?after=<seq>&boot=<bootId>&timeout=25`。
     - 行为：若 `after < currentSeq`，Host 从内存环形缓冲（容量 100）立即返回增量 JSON 数组；若已是最新，Host 挂起请求至多 25s，**一旦有新事件毫秒级立刻响应**，超时则返回空数组 `[]`。
     - 优势：与 SSE 同样毫秒级实时，但**完全规避 `dsh-app://app` 自定义协议缓冲流式响应的风险**；前端每次请求带 `AbortSignal.timeout(35_000)`，彻底免疫笔记本休眠唤醒后的半开僵尸 TCP 连接；Node 与 CDP 单测极易编写。
   - **备选方案（可恢复 SSE）**：若 Phase 0 实测确认 SSE 在 `dsh-app://app` 下零缓冲且表现更优，则必须同时满足：每帧带标准 `id: <seq>`、Host 尊重 `Last-Event-ID`（兼顾 `?after=`）从环形缓冲补发、服务端每 20s 发 `: ping\n\n`、前端挂 **45s Watchdog 定时器**（超时无字节强制 `close()` 重连）。
3. **事件驱动的状态上报**：
   - 不使用高频定时心跳，仅在 `focus`、`blur`、`visibilitychange`、切换当前会话时调用 `POST /api/dsh-notify/presence`。

---

## 3. 核心数据模型与接口契约

### 3.1 Host 事件源与 `SessionTracker` 状态机

Host 入口声明 `inject = ['webServer', 'agents', 'sessions']`（`sessionQuery` 惰性读取），冷启动先 `tracker.seed(ctx.agents.list())` 同步已在运行中的任务，随后订阅四类事件：

| 宿主事件 / 钩子 | 处理逻辑 | 产出的通知类型 |
| --- | --- | --- |
| `agent/status` / `agent/disposed` | 追踪顶层会话 `running` 状态与释放清理 | 无直接通知（用于辅助状态与清理） |
| `session/event` → `approval/asked` / `approval/decided` | 记录工具名与理由；裁决后结算撤回 | `approval`（高优，立即触发） |
| `session/event` → `tool/call`（`ask_user_question`） | 解析问题 JSON：含 `plan-review` 或 `options` 判为 `choice`，否则判为 `input` | `choice` / `input`（高优，立即触发） |
| `user-questions/request`（`{ prepend: true }` 只读旁路） | 监听 Computer Use 键鼠/应用授权请求，在 `finally` 或 `signal.abort` 时自动结算撤回，绝不拦截 `next()` | `approval`（高优，立即触发） |
| `session/event` → `goal/change` | 追踪会话 Goal 阶段（`active` / `paused` / `blocked` / `complete` / `null`）；重启后倒查最近 50,000 条日志恢复阶段 | 无直接通知（用于过滤中间轮次） |
| `session/event` → `turn/end` | `completed` 且非活跃 Goal 且无运行中直属子代理 → `completed`；`error` / `max-tokens` / `blocked` → `failed`；`aborted` / `interrupted` / `forked` → 静默 | `completed`（常规） / `failed`（高优） |

**子代理与 Goal 降噪规则**：
- `header.origin === 'subagent'` 或 `header.delegationDepth > 0` 的子代理会话后台默认静默，同时记录其 `parentSession` 归属。
- 主会话在仍有直属子代理运行期间，正常的 `turn/end (completed)` 不提前误报；异常失败（`failed`）不受此限。
- Goal 处于 `active` 阶段时，中间轮次的 `turn/end (completed)` 静默，仅在 Goal 离开 `active` 或发生异常时通知。

### 3.2 `NoticeQueue` 调度与防风暴规则

- **单会话单通知（`key = sessionId`）**：同一会话的后续通知携带相同 `tag: dsh-notify:<sessionId>`，由操作系统自动替换旧横幅，不堆叠轰炸。
- **自动撤回（`settle`）**：当某会话不再处于等待态（审批已决、问题已答、请求超时/取消）或用户切回该会话且未开启「返回后保留」时，队列发射 `{ kind: 'withdraw', key: sessionId }`，前端调用 `notification.close()`。
- **完成突发合并（Burst Folding）**：`completed` 事件触发后开启 2 秒合并窗口（Phase 1 合同值；`notices.js` 的 `BURST_WINDOW_MS = 2000`，可注入覆盖）——首条立即弹出，窗口内后续连续完成的会话合并为一条摘要（如「另有 2 个后台任务已完成」）；`approval` / `choice` / `input` / `failed` 永不延迟合并。
- **完成通知的补全时序（Phase 1 契约）**：`completed` 的 `show` 事件发布前，Host 以有界超时（`ENRICH_TIMEOUT_MS = 80`，可注入）等待 `sessionQuery` 读取会话标题与清洗后的 80 字摘要；挂起 Long-Poll 的**首个唤醒事件即携带 `sessionTitle` / `detail`**，不依赖事后重放。`sessionQuery` 挂起或失败时超时降级为空串（仍发布通知，`/health.faults` 不因此报错）；`approval` / `choice` / `input` / `failed` 同步发布、绝不等待补全。补全等待期间（≤80 ms）若同一会话出现更高优的新效果，旧的 `completed` 按代际丢弃（不覆盖新通知）；紧接着的第二次 `completed` 同样按代际只保留后者。
- **Goal 阶段重启回填（Phase 1 契约）**：启动后异步倒查最近 50,000 条日志（主路径 `session.readEvents(max(0, seq-50000), seq)`；live 读取失败或会话无 live 对象时回退 `sessionQuery.readEvent`，回退受宿主 `readWindowMax`（0.4.0-rc.1 默认 50）限制，**只覆盖尾部约 50 条事件，不是 50,000**）恢复 `goalPhase`；启动批次与 `agent/created` 路径都受 `GOAL_BACKFILL_TIMEOUT_MS = 1500` 有界约束、不阻塞启动，失败/超时记 fault `goal_backfill_unreadable` / `goal_backfill_timeout`。
- **冷启动防通知风暴**：客户端首次建立连接时采用当前 `currentSeq` 作为游标基线，**历史积压只同步为准确的 `pendingCount` 角标数字，不补弹历史横幅**。

### 3.3 `settings.json` Schema（Host 侧原子存储）

存储路径：`$DSH_HOME/dsh-notify/settings.json`，写操作统一走 `lib/shared/write-lock.js`（临时文件 + `rename` 原子替换）。

```json
{
  "schemaVersion": 1,
  "enabled": true,
  "events": {
    "approval": true,
    "choice": true,
    "input": true,
    "failed": true,
    "completed": true
  },
  "completedPolicy": "background",
  "idleAwayMinutes": 3,
  "keepOnReturn": false,
  "privacyMode": false,
  "soundMode": "system",
  "badgeEnabled": true,
  "muteSubagents": true,
  "mutedSessionIds": []
}
```

关键枚举与约束：
- `completedPolicy`：`'background'`（仅窗口不在前台或已闲置，默认）| `'other-session'`（仅非当前查看会话）| `'always'` | `'never'`。
- `idleAwayMinutes`：`0`（关闭前台闲置判定）或 `1..60` 整数（默认 `3`）。
- `soundMode`：`'system'`（默认，传 `silent: false`，天然尊重 OS 专注/勿扰模式）| `'off'`（传 `silent: true`）| `'custom'`（WebAudio 轻音 + 传 `silent: true`，设置页提示不受系统勿扰控制）。
- `privacyMode`：`true` 时隐藏回复摘要与具体工具理由，仅显示事件类型与会话名。
- `mutedSessionIds`：最多保留 200 条有效会话 ID，由 Host 侧直接过滤。

### 3.4 `/api/dsh-notify/*` HTTP 接口契约

所有路由经 `lib/routes.js` + `lib/loopback.js` 守卫：
- 强制本机 loopback socket（`127.0.0.1` / `::1`），拒绝携带 `X-Forwarded-For` / `CF-Connecting-IP` 的代理请求。
- 拒绝非 loopback 的 `Host`（防 DNS rebinding）与 `Sec-Fetch-Site: cross-site`。
- 写路由校验 `Origin`：放行 loopback 域名与精确字符串 `'dsh-app://app'`，其余返回 `403`；缺省 `Origin` 放行（Desktop 主进程转发 `dsh-app://app` 请求时会剥掉 `Origin`/`Cookie` 并注入私有桌面 cookie；非浏览器本机客户端也不带 `Origin`）。
- 鉴权模型（0.4.0-rc.1 实测）：宿主 `dsh-host-webserver` 的 `auth` 默认 `'required'`（需启动 URL 的 token 换签名 cookie，否则 401/503）；本插件全部路由注册为 `auth: 'anonymous'`，并 `{ prepend: true }` 注册 `webserver/authorize` 钩子，**仅对 `policy === 'anonymous'` 且路径属于 `/api/dsh-notify/*` 的 HTTP 请求返回 `{ kind: 'allow' }`**；其余路径与非 anonymous 策略一律不干预，交由宿主自身裁决。授权完全由上述 loopback/代理头/Host/Origin 守卫承担。
- 每个 exact path 只注册一个 handler（宿主对重复 exact path 直接抛错）：`/settings` 的 `GET` 与 `POST` 在同一个 handler 内按方法分派，`Allow` 为 `GET, POST`；其余路径单方法。
- 非声明 HTTP 方法统一返回 `405`（带 `Allow` 头与失败信封 `{ ok: false, error: { code, message } }`）。
- `POST /api/dsh-notify/focus`：Phase 1 已在所有平台返回 `501 E_NOT_IMPLEMENTED`（`lib/focus.js` 属 Phase 4 交付物，Windows 真抬窗待 Phase 4 实现）。

| 路由 | 方法 | 写路由 | 用途与响应 |
| --- | --- | --- | --- |
| `/api/dsh-notify/health` | `GET` | 否 | 返回 `{ ok, version, platform, desktop, bootId, seq, pendingCount, faults }` |
| `/api/dsh-notify/settings` | `GET` | 否 | 返回当前完整 `settings` 对象 |
| `/api/dsh-notify/settings` | `POST` | 是 | 局部或全量校验并原子落盘，广播配置变更事件，返回更新后 `settings` |
| `/api/dsh-notify/events` | `GET` | 否 | Long-Poll（`?after=&boot=&timeout=25`）返回 `{ bootId, seq, pendingCount, events }`（`show` / `withdraw` / `settings`） |
| `/api/dsh-notify/presence` | `POST` | 是 | 上报 `{ windowId, focused, activeSessionId }`，用于判断「当前正在查看」与触发返回撤回 |
| `/api/dsh-notify/focus` | `POST` | 是 | Windows 最小化/隐藏时的轻量抬窗辅助（非 Windows 或非桌面壳返回 `501`） |
| `/api/dsh-notify/test` | `POST` | 是 | 触发一条测试事件（`{ kind: 'approval' | 'completed' | 'failed', withdrawAfterMs? }`），供设置页测试按钮与自动验真脚本使用 |

### 3.5 Client 投递与排版契约

- **严格无 `icon` 参数**：
  ```ts
  const n = new Notification(formatted.title, {
    body: formatted.body,
    tag: `dsh-notify:${event.key}`,
    renotify: true,
    silent: settings.soundMode !== 'system',
  });
  ```
- **防 GC 丢失与防泄漏**：`activeMap.set(event.key, n)` 强引用实例；同时绑定 `n.onclose` 与 `n.onerror` 删除自身引用（仅当 `activeMap.get(key) === n` 时删），防止旧实例的延迟 `onclose` 误删新实例。
- **按需闲置判定（零后台定时器）**：监听 `pointerdown` / `keydown` / `wheel`（1s 节流写 `lastActiveAt = Date.now()`）；事件到达时即时计算 `const isAway = !document.hasFocus() || (idleMs > 0 && Date.now() - lastActiveAt >= idleMs)`，彻底不受 Electron 后台定时器节流影响。
- **当前查看会话（宿主 0.4.0-rc.1 实测）**：宿主没有 `activeSessionId`；当前会话取 `ctx.uiSession.adapter.current.getSnapshot().key`（`SessionId | undefined`，即 `StandardSourceBinding.key`），也可用 slot 标准 prop `sessionId`。`adapter.current` 是 `HostObservable<StandardSourceBinding>`（= `ObservableSnapshot<StandardSourceBinding>`），其 `subscribe(fn: () => void): () => void` 的 `fn` 是无参失效回调（回调内重新 `getSnapshot()`），返回退订函数（不是 disposer 对象）。切回当前会话的检测与 `N3` 自动撤回由 `ctx.uiSession.adapter.current.subscribe(...)` 订阅驱动，**不轮询**。
- **Markdown 清洗与 macOS 两行可读排版**：
  - `lib/snippet.js` 剥离 `# `、`**`、`` ` ``、Markdown 链接语法与多余空白，截断至 80 字符。
  - **需要你**：`title = "审批请求 · <会话名>"`（或 `"需要选择 · <会话名>"` / `"需要输入 · <会话名>"`），`body = privacyMode ? "" : "<工具名> · <理由/问题>"`。
  - **回复完成**：`title = "回复完成 · <会话名>"`，`body = privacyMode ? "" : "<清洗后的 80 字摘要>"`。
  - **任务失败**：`title = "任务中断 · <会话名>"`，`body = privacyMode ? "" : "<失败原因>"`。

---

## 4. 跨平台策略与原生 UI 挂载规范

### 4.1 跨平台投递矩阵

| 平台 | 通知投递通道 | 图标与系统归属 | 点击回跳会话 | 边界与诊断 |
| --- | --- | --- | --- | --- |
| **macOS Desktop** | 渲染层 `new Notification()`（无 `icon`） | `DeepSeek Harness.app` 原生图标与通知设置 | `n.onclick` → `window.focus()` + `uiWorkspace.openSession()` | 窗口点红叉隐藏后渲染层仍存活，通知照常；设置页展示权限状态 + 「镜像/共享屏幕时允许通知」排查提示 |
| **Windows Desktop** | 渲染层 `new Notification()`（无 `icon`） | DSH 自身 AUMID 图标 | `n.onclick` → `openSession()` + 若窗口最小化则 `POST /api/dsh-notify/focus` 抬窗 | 抬窗优先复用 Electron 单实例唤起（去掉 `ELECTRON_RUN_AS_NODE`）；仅当 Phase 0 实测便携版渲染层丢通知时，才在 Phase 4 评估可选的「DSH 原生 AUMID WinRT 纯通知」开关 |
| **Linux Desktop** | 渲染层 `new Notification()`（无 `icon`） | `libnotify` 读取 DSH `.desktop` 图标 | `n.onclick` → `window.focus()` + `uiWorkspace.openSession()` | 零 `@deltachat/dbus-next` 依赖 |

### 4.2 原生 UI 挂载点与视觉规范

- **插件详情页设置**：仅注册 `plugins.bundle.config`（`key: '@ztqing4agents/dsh-notify'`、`locale: 'pluginManager'`），组件适配 `PluginConfigViewProps`（`view: 'summary' | 'page'`），入口为「插件 → `@ztqing4agents/dsh-notify` → 设置」（Plugins → `@ztqing4agents/dsh-notify` → Settings）；已移除 `settings.section` / `settings.section.icon`，唯一状态源仍是 `$DSH_HOME/dsh-notify/settings.json` 与 `/api/dsh-notify/settings`。
- **设置页排版**：按插件详情页内嵌分组风格组织为「通知行为 / 事件类型 / 免打扰与静音 / 一键测试 / 运行诊断」，去大顶栏与厚重外层卡片边框，分组标题配细底线，控件行紧凑排布，文案全部收口到 `locale/{zh,en}.json`。
- **会话右键静音**：注册 `sidebar.workspaces.session.menu.item`（宿主 0.4.0-rc.1 将其标为 **Legacy** 外部行、无内置注册者；owner props `{ sessionId, displayTitle }`，hookContext `MenuOpenState`），调用 `POST /api/dsh-notify/settings` 切换当前会话 ID 的静音状态。
- **视觉体系**：完全沿用 `dsh-skill-panel` v2 的 `host-shell/primitives.ts` 与 `sync:host-tokens` 流水线：
  - 所有开关、分段选择、按钮、提示卡均来自 `@deepseek-ai/dsh-client-ui-primitives/client`。
  - 样式前缀统一 `ntf_`，覆盖原语类名经构建期双写为 `.ntf_x.ntf_x`。
  - **宿主主题 Token（0.4.0-rc.1 实测）**：前缀是 `--dsw-*`（**不是 `--dsh-*`**），来源 `dsh-client-ui-theme/src/styles/design-platform.css`：light 由 `body` 与 `html[data-platform='darwin'] body` 合并为 240 个变量，dark 由 `body[data-ds-dark-theme]` 与 darwin 覆盖合并为 238 个；宿主暗色选择器为 `body[data-ds-dark-theme]`。`sync-host-tokens.mjs` 与 Phase 3 的 `H11` 暗色断言均按此对齐。
  - `lib/**` 与 `src/client/**` 中禁止出现 CJK 硬编码，全部文案收口到 `locale/{zh,en}.json`。

---

## 5. 仓库结构与工程门禁（对齐 `dsh-skill-panel` v2）

```text
@ztqing4agents/dsh-notify/
├── index.js                      # Host 入口 (name, inject, apply, WeakSet<ctx> 防重入)
├── client.js                     # esbuild 单产物 (入库, check:client 字节比对)
├── cordis.patch.yml              # 单行 insert
├── package.json                  # engines.dsh: ">=0.4.0-0 <0.5.0-0"
├── AGENTS.md                     # 本地 Agent 执行纪律与阶段门禁
├── lib/                          # Pure ESM JS (tsconfig.lib.json 强检查, 0 @ts-nocheck)
│   ├── tracker.js                # 纯函数: 会话/审批/Goal/子代理/Computer Use 状态机
│   ├── notices.js                # 纯函数: 单会话去重、突发合并、自动撤回、环形缓冲
│   ├── snippet.js                # sessionQuery 摘要提取与 Markdown 清洗
│   ├── settings-store.js         # $DSH_HOME/dsh-notify/settings.json Schema 与原子读写
│   ├── focus.js                  # Windows 轻量抬窗
│   ├── loopback.js               # Loopback + dsh-app://app Origin 守卫
│   ├── http.js                   # JSON 读写、超时与错误信封
│   ├── routes.js                 # /api/dsh-notify/* 全量路由装配
│   └── shared/                   # write-lock.js, errors.js, constants.js
├── src/client/                   # Strict TypeScript (allowJs: false, 0 any)
│   ├── app/                      # 组合根、createAppRuntime()、dispose()
│   ├── host-shell/               # primitives.ts, tokens.css (sync:host-tokens 生成)
│   ├── domains/
│   │   ├── transport/            # Single-Leader (navigator.locks), BroadcastChannel, Long-Poll/SSE
│   │   ├── delivery/             # Notifier, AttentionGate, AppBadge, Audio, ClickHandler, Formatter
│   │   └── settings/             # 设置页、右键静音菜单项、状态诊断与快速测试卡
│   └── shared/                   # i18n.ts, api.ts, types.ts, storage.ts (try/catch 封装)
├── locale/
│   ├── zh.json
│   └── en.json
├── docs/
│   ├── contracts/                # architecture.md, backend-api.md, client.md, data-model.md, host-support.md
│   ├── reference/                # host-baseline.json
│   └── releases/                 # v0.1.0.md
├── scripts/
│   ├── hosts.mjs                 # 宿主区间与支持版本唯一真源
│   ├── asar-read.mjs             # 读取本机 app.asar
│   ├── sync-hosts.mjs            # 同步 package.json 与 README 兼容声明
│   ├── sync-host-tokens.mjs      # 生成 host-shell/tokens.css
│   ├── host-drift.mjs            # L1/L2/L3 宿主漂移检测
│   ├── build-client.mjs          # esbuild 构建 client.js
│   ├── cdp.mjs                   # 零依赖无头 Chrome CDP 工具
│   ├── test-compat.mjs           # 隔离 DSH_HOME 实机兼容套件 (H1-H12 + N1-N6)
│   └── check-*.mjs               # arch, client, i18n, syntax, docs-standards, version
└── test/
    ├── unit/                     # L1 纯函数 (tracker, notices, snippet, formatter, loopback)
    ├── routes/                   # L2 路由鉴权、Long-Poll 挂起与唤醒、settings 原子写
    ├── client/                   # L3 SSR 组件树 (renderToStaticMarkup)、Leader/Delivery 逻辑
    └── contracts/                # bundle 白名单、CSS 双写、hosts 声明、release 文档
```

---

## 6. 六步走实施路线图与本地 Agent 实机验证门禁

每一步结束后，本地 Agent **必须**执行对应门禁命令并核对退出码为 `0`；未全绿禁止推进到下一步。

### Phase 0：宿主基线采集与最小原生通知探针（排雷期）

- **目标**：在写正式代码前，用最小成本把两个最高风险假设实测钉死——(1) macOS/Windows DSH Desktop `0.4.x` 渲染层不传 `icon` 的 `new Notification()` 确实显示 DSH 原生图标并稳定弹出；(2) `dsh-app://app` 下 Long-Poll 与 SSE 的实时性与缓冲表现。
- **交付物**：
  - `docs/reference/host-baseline.json`（从本机 `0.4.0-rc.1` `app.asar` 提取的槽位、事件、Token 基线）。
  - 临时探针分支（<80 行 `index.js` + `client.js`，提供 `/api/dsh-notify/probe-lp`、`/api/dsh-notify/probe-sse` 与 `window.__dshNotifyProbe.fire()`）。
- **本地 Agent 实机验证（Exit Gate）**：
  1. 隔离 `DSH_HOME` 启动真实 `dsh web --no-open --port 0` + CDP：对比 Long-Poll 与 SSE 的事件延迟（要求均 `< 100ms`），确认最终通信协议选型。
  2. 真实 DSH Desktop 触发 `fire()`（不传 `icon`）：
     - **macOS 自动日志验真**：
       ```bash
       log show --last 30s --predicate '(process == "usernoted" OR subsystem == "com.apple.usernotifications") AND eventMessage CONTAINS[c] "deepseek"'
       ```
       断言日志中出现 `com.deepseek.dsh` 的投递记录且无授权拒绝；人工扫一眼确认横幅为 DeepSeek Harness 原生图标、关闭窗口隐藏后仍能弹出、点击可唤回窗口。
     - **Windows 自动历史验真**（若具备环境）：用 PowerShell 查询 `ToastNotificationManager.History.GetHistory('electron.app.DeepSeek Harness')`，并测试最小化时 `window.focus()` 是否需要 Host 侧抬窗。
- **决策出口**：确认 Long-Poll（或 SSE）为最终主链；若 Windows 便携版存在渲染层丢通知，记录为 Phase 4 可选兜底项。

### Phase 1：工程底座 + Host 权威状态机与安全路由（纯后端）

- **目标**：搭建仓库骨架与静态门禁，完成 Host 侧全量领域逻辑、配置存储与 `/api/dsh-notify/*` 路由。
- **交付物**：`package.json`、`cordis.patch.yml`、`scripts/{hosts,sync-hosts,check-syntax,check-arch}.mjs`、`index.js`、`lib/{tracker,notices,snippet,settings-store,loopback,http,routes}.js`、`lib/shared/*`、`test/unit/*`、`test/routes/*`。
- **本地 Agent 实机验证（Exit Gate）**：
  1. 静态与单测门禁：
     ```bash
     npm run check:syntax && npm run check:hosts && npm run check:arch && tsc -p tsconfig.lib.json && npm test
     ```
     必须覆盖：Goal `active` 静默、子代理不误报、Computer Use 旁路结算、突发合并、Markdown 清洗、`dsh-app://app` 放行、代理头 `403`、错误方法 `405`。
  2. 真实宿主脚本（`node scripts/verify-phase1.mjs`）：隔离 `DSH_HOME` 启动真实 `dsh web --no-open --port 0`，自动化断言：
     - `GET /api/dsh-notify/health` 返回 `200` 且字段完整；
     - `POST /api/dsh-notify/settings` 修改 `privacyMode: true` 后重启宿主进程，再 `GET` 断言持久化生效；
     - 并发挂起 `GET /api/dsh-notify/events?after=<seq>&timeout=25`，同时 `POST /api/dsh-notify/test`，断言挂起请求在 `300ms` 内返回测试事件且 `seq` 单调递增。

### Phase 2：Client 原生投递引擎与降噪闸门（无设置页，静默运行）

- **目标**：实现严格 TS 的前端传输层与投递引擎，打通「事件接收 → 单 Leader 去重 → 闲置/焦点判定 → 原生通知 / 角标 / 声音 → 自动撤回与点击回跳」。
- **交付物**：`scripts/{build-client,check-client}.mjs`、`src/client/{app,shared,domains/transport,domains/delivery}/**`、生成并入库 `client.js`、`test/client/*`。
- **本地 Agent 实机验证（Exit Gate）**：
  1. `npm run build && npm run check:client && tsc -p tsconfig.client.json && npm test` 全绿。
  2. 隔离 `DSH_HOME` + CDP 端到端脚本（`node scripts/verify-phase2.mjs`），在页面注入 `Notification` spy 并全部通过 **`N1–N6`**：
     - **`N1`（原生图标红线）**：触发测试通知，断言 `options.icon === undefined`；
     - **`N2`（提示音互斥）**：`soundMode='system'` 断言 `silent === false`；切 `'off'` / `'custom'` 断言 `silent === true`；
     - **`N3`（自动撤回）**：触发 `withdraw` 或切回该会话，断言对应通知实例的 `close()` 被调用；切回检测直接订阅 `ctx.uiSession.adapter.current.subscribe(fn: () => void): () => void`（`fn` 无参失效回调，回调内读 `getSnapshot().key`，返回退订函数），**不轮询**；
     - **`N4`（点击跳会话）**：触发 spied `n.onclick`，断言调用 `uiWorkspace.openSession(sessionId)`；
     - **`N5`（单 Leader 防重）**：同时打开 2 个 CDP 页面，触发 1 次测试事件，断言全局仅触发 **1** 次 `new Notification`，且 2 个页面均同步更新角标；
     - **`N6`（按需闲置判定）**：窗口在前台时将测试闲置阈值设为 `1s`，静置 `1.2s` 后触发 `completed` 事件，断言依然弹出通知；触发一次 `keydown` 后再发事件，断言被正确抑制。

### Phase 3：原生设置页、右键静音与诊断卡片（视觉与交互闭环）

- **目标**：完成宿主原生风格设置页与会话右键静音菜单，确保亮/暗色与窄屏下零视觉违和。
- **交付物**：`scripts/sync-host-tokens.mjs`（按 `--dsw-*` 前缀与 `body[data-ds-dark-theme]` 暗色规则对齐）、`src/client/host-shell/{primitives.ts,tokens.css}`、`src/client/domains/settings/**`、`locale/{zh,en}.json`、`scripts/check-i18n.mjs`、`scripts/test-compat.mjs`（正式版）。
- **本地 Agent 实机验证（Exit Gate）**：
  1. `npm run check && npm test` 全绿（含 `check:i18n`、CSS 原语双写契约、L3 SSR 组件与 ARIA 断言）。
  2. 完整实机兼容套件（`node scripts/test-compat.mjs --host 0.4.0-rc.1`）全部通过 **`H1–H12` + `N1–N6`**：
     - `H1–H8`：宿主版本一致、`health` 200、插件非 `disabled`、零控制台 error、零模块表错误、全路由守卫正确；
     - `H9–H10`：进入「插件 → `@ztqing4agents/dsh-notify` → 设置」渲染完整，且全局「设置」弹窗左侧栏不再出现 `dsh-notify` 分区；切换总开关与隐私模式并刷新页面后状态持久化；
     - `H11`：CDP 切 `prefers-color-scheme: dark`（宿主由 `body[data-ds-dark-theme]` 切换暗色 Token），断言面板有效背景与文字严格解析为宿主暗色 `--dsw-*` Token（light 240 / dark 238），无硬编码白底溢出；
     - `H12`：700px 窄视口下无横向溢出、无控件截断。
     - **会话右键静音（`sidebar.workspaces.session.menu.item`，宿主标为 Legacy 外部行、无内置注册者）**：`test-compat.mjs` 增加真实渲染断言——打开会话右键菜单，确认静音项真实渲染可见、可点击并切换该会话的静音状态，不只做静态存在性判断。

### Phase 4：跨平台鲁棒性与边界自愈（稳定性闭环）

- **目标**：补齐桌面端长驻运行时的所有边界恢复逻辑。
- **交付物**：
  - `lib/focus.js`（Windows 最小化/隐藏时轻量抬窗；如 Phase 0 发现便携版需要，同步补充默认关闭的 DSH-AUMID WinRT 纯通知开关）。
  - 断线指数退避重连、`online` / `focus` 快速校正、`bootId` 变化自动重置游标。
  - 轻量未知宿主自检（仅当宿主版本高于 `supportedHosts` 且连续多次事件结构异常时，在设置页诊断卡显示温和提示）。
- **本地 Agent 实机验证（Exit Gate）**：
  1. 故障注入自动化测试（`node scripts/verify-phase4.mjs`）：
     - 杀掉并重启隔离宿主，断言客户端检测到 `bootId` 变化后自动重连且不补弹历史通知；
     - 模拟 `Notification.permission === 'denied'`，断言插件零未捕获异常且诊断卡准确显示「未授权」；
     - 关闭 Leader 窗口，断言 Follower 窗口在 `1s` 内接管连接并成功弹出下一次通知。
  2. 真实 DSH Desktop 全链路实测：启动真实对话触发一次工具审批与一次后台完成，验证点击通知直接回到对应会话，核查 macOS `usernoted` 日志与宿主日志均无 error。

### Phase 5：契约文档、漂移检测与发布门禁（发版就绪）

- **目标**：收口文档、宿主漂移守卫与 OIDC 自动化发布链。
- **交付物**：
  - `docs/contracts/{architecture,backend-api,client,data-model,host-support}.md`、`scripts/check-docs-standards.mjs`。
  - `scripts/host-drift.mjs`（重点监控 `sidebar.workspaces.session.menu.item` 这一 Legacy 外部行槽位）、`scripts/check-version.mjs`、`scripts/release-body.mjs`。
  - `README.md`、`README.en.md`、`CHANGELOG.md`、`docs/releases/v0.1.0.md`、`.github/workflows/publish.yml`。
- **本地 Agent 实机验证（Exit Gate）**：
  1. `npm run prepublishOnly`（串联 `check` + `test` + `check-version`）退出码 `0`。
  2. `npm run check:host-drift` 退出码 `0`（重点覆盖 `sidebar.workspaces.session.menu.item` 的 Legacy 声明与渲染契约漂移）；`node scripts/test-compat.mjs --host 0.4.0-rc.1` 退出码 `0`。
  3. `npm pack --dry-run` 人工与脚本双审产物清单，确认无测试夹具、无临时文件、无外部二进制。
  4. 使用打包出的 `.tgz` 在真实 DSH Desktop 完成一次「冷装 → 重启 → 真实通知 → 点击跳转 → 卸载无残留」闭环验收。

---

## 7. 附录：可直接放入新仓库的 `AGENTS.md` 执行红线

```markdown
# AGENTS.md — @ztqing4agents/dsh-notify

## 不可违反的架构红线
1. 严禁在 `new Notification(title, options)` 中传入 `icon` 字段（由自动化断言 N1 守护）。
2. 严禁引入外部二进制助手（Swift `.app` / PowerShell COM 激活器 / 外来 AUMID / `dbus-next`）。
3. 严禁使用 `MutationObserver` 或 DOM 查询魔改宿主节点；UI 只允许挂载宿主标准槽位并复用 `@deepseek-ai/dsh-client-ui-primitives/client`。
4. 严禁在 `lib/**` 或 `src/client/**` 中硬编码 CJK 文案、硬编码颜色值、`any`、`eval`、`innerHTML` 或 `dangerouslySetInnerHTML`。
5. `localStorage` 与 `navigator.setAppBadge` 调用必须包裹在 `try/catch` 中，降级不得影响核心提醒。

## 阶段推进纪律
- 严格按 Phase 0 → Phase 5 顺序推进，禁止跳步。
- 每个 Phase 完成后，必须运行该阶段指定的 `npm run check` / `npm test` / `verify-phaseN` / `test-compat` 命令，并贴出真实退出码与关键断言行；任一失败必须就地修通，禁止绕过或弱化断言。
- 涉及真实宿主验证时，必须使用隔离临时 `DSH_HOME` 与 `--port 0`，严禁触碰用户真实 `~/.dsh`（Phase 5 最终冷装验收除外）。
```
