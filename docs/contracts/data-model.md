# 数据模型：设置、事件流与状态机

> 类型：契约
> 读者：改 Settings schema、事件流字段、NoticeQueue 规则、SessionTracker 状态机或补全 / 回填边界的人
> 真源：`lib/shared/constants.js`、`lib/settings-store.js`、`lib/notices.js`、`lib/tracker.js`、`lib/snippet.js`、`index.js`、`src/client/shared/{types,validate}.ts`
> 更新触发：增删设置字段、改事件形状 / 撤回原因 / 队列规则 / 状态机分支 / 补全与回填常量 / 版本比较规则时同步更新本文件
> 规模上限：300

## 范围

Host 与 Client 之间的全部数据形状：Settings（`schemaVersion: 1`）、StreamEvent（`show` / `withdraw` / `settings`）、NoticeQueue 调度规则、SessionTracker 状态与宿主事件形状、`question` 到 `choice + input` 的映射、补全与回填边界、Presence / Test / Health 契约、错误码与版本比较规则。接口见 [backend-api.md](backend-api.md)，客户端消费方式见 [client.md](client.md)。

## Settings（schemaVersion 1）

持久化路径 `$DSH_HOME/dsh-notify/settings.json`（`resolveDshHome` 依次取 `config.dshHome` → `$DSH_HOME` → `~/.dsh`）。读取时缺省文件视为首次运行；JSON 损坏、非对象或合并默认值后校验失败则回退全默认值，并把 `settings_corrupt_json` / `settings_invalid_schema` 记入 `/health` 的 `faults`；其它读取错误记 `settings_unreadable`。写入走 `dsh-notify:settings` 写锁 + 临时文件 + `rename` 原子替换。Host 与 Client 各有一份默认值（`DEFAULT_SETTINGS` 与 `defaultSettings()`），必须保持一致。

| 字段 | 类型 | 默认 | 边界 / 说明 |
| --- | --- | --- | --- |
| `schemaVersion` | `1` | `1` | 必须是数字 1；补丁中给出其它值回 422 |
| `enabled` | boolean | `true` | 总开关；关闭后 Host 过滤全部通知（`/test` 合成通知除外） |
| `events.approval` | boolean | `true` | 审批请求开关 |
| `events.choice` | boolean | `true` | 需要选择（带选项的提问）开关；UI「提问」开关双写 `choice` + `input` |
| `events.input` | boolean | `true` | 需要输入（自由输入的提问）开关 |
| `events.failed` | boolean | `true` | 任务中断 / 失败开关 |
| `events.completed` | boolean | `true` | 回复完成开关 |
| `events.burst` | boolean | `true` | 突发合并开关：`true` 时连续完成在 2s 窗口内折叠为摘要；`false` 时每条 `completed` 逐条发布，不开窗口、不产生摘要、不丢事件 |
| `completedPolicy` | enum | `'background'` | `'background' \| 'other-session' \| 'always' \| 'never'`；只约束 `completed` |
| `idleAwayMinutes` | integer | `3` | `0..60`；`0` 关闭前台闲置规则（失焦仍算 away） |
| `keepOnReturn` | boolean | `false` | `false` 时回到有活跃通知的会话会撤回它（Host `/presence` 与 Client 本地两条路径） |
| `privacyMode` | boolean | `false` | `true` 时通知正文为空串，诊断卡不显示会话标题 |
| `soundMode` | enum | `'system'` | `'system' \| 'off' \| 'custom'`；只有 `system` 让 `silent: false` |
| `badgeEnabled` | boolean | `true` | 是否把 `pendingCount` 写为应用角标 |
| `muteSubagents` | boolean | `true` | `true` 时 `subagent: true` 的通知在 Host 侧被过滤 |
| `mutedSessionIds` | string[] | `[]` | 最多 200 条；每条非空（`trim()` 后非空）、≤ 256 字符、不得重复；按 `sessionId` 或 `key` 匹配 |

校验规则：未知顶层键与未知 `events` 键一律 422；`events` 的六个键在完整文档中必须全部为布尔（补丁可只给子集，合并后校验）；`idleAwayMinutes` 必须是 `0..60` 的整数；`completedPolicy` / `soundMode` 必须在枚举内。`POST /settings` 的补丁合并语义见 [backend-api.md](backend-api.md)。

## StreamEvent 与事件流信封

`GET /events` 的响应信封：`{ bootId: string, seq: number, pendingCount: number, events: StreamEvent[] }`。`bootId` 是 Host 进程身份（每次 `apply` 一个 `randomUUID()`）；`seq` 在同一个 `bootId` 内严格递增（`show` / `withdraw` / `settings` 都占号），环形缓冲容量 100，超出淘汰最旧事件；`pendingCount` 是当前活跃的阻塞类通知（`approval` / `choice` / `input`）数量。

**ShowEvent**（`kind: 'show'`）：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `seq` / `time` | number | 递增序号 / 发布时间戳（ms） |
| `kind` | `'show'` | 事件类型 |
| `key` | string | 通知键：会话通知等于 `sessionId`；突发摘要固定为 `'summary'` |
| `sessionId` | string | 会话 id；摘要事件取被折叠会话中的第一个 |
| `notice` | enum | 五类：`approval`、`choice`、`input`、`completed`、`failed` |
| `tag` | string | `dsh-notify:<key>`（单会话单通知的 OS tag） |
| `detail` | string | 已清洗的单行纯文本（工具名 · 原因、问题文本、错误消息等），空串表示无 |
| `sessionTitle` | string | 会话标题（`completed` 补全时写入，≤ 120 字符）；空串表示无 |
| `subagent` | boolean? | 仅子代理会话出现，值为 `true` |
| `parentSession` | string? | 子代理的父会话 id |
| `source` | string? | 产生来源：`approval`、`tool-call`、`user-questions`、`turn-end`、`goal`、`burst`、`test` |
| `meta` | `Record<string, string \| number>` | 结构化附加字段，见下表 |

`meta` 常见键：`approvalId`、`toolName`、`reason`、`callId`、`questionId`、`header`、`goalPhase`（`complete` / `blocked`）、`reasonKind`、`errorCode`、`source: 'user-questions'`、`test: 'true'`、`summaryCount`（摘要折叠的完成条数，字符串形式；首个完成已单独发布，不计入其中）。

**WithdrawEvent**（`kind: 'withdraw'`）：`{ seq, time, kind: 'withdraw', key, sessionId, tag, reason }`。`reason` 的取值：`decided`（审批已决定）、`settled`（缺省）、`aborted`（提问被中止 / 请求 Promise 拒绝）、`answered`（提问已回答）、`disposed`（会话 agent 被销毁）、`turn-end`（回合结束清算待处理通知）、`replaced`（保留）、`return`（用户回到该会话且 `keepOnReturn === false`）、`test-timeout`（`/test` 的 `withdrawAfterMs` 到期）。`withdraw` 只对当前有活跃通知的 key 生效，否则不发布事件。

**SettingsEvent**（`kind: 'settings'`）：`{ seq, time, kind: 'settings', settings: Settings }`。由 `POST /settings` 成功后广播，所有窗口收到后应用并同步到各自界面。

## NoticeQueue 规则

- **单会话单通知**：`key = sessionId`，`tag = dsh-notify:<sessionId>`；同一会话的新 `show` 覆盖旧活跃条目，Client 侧同 `key` 的新通知会关闭旧通知实例。
- **设置过滤**（Host 侧，合成通知除外）：`enabled === false`、`events[kind] === false`、`subagent === true && muteSubagents !== false`、`mutedSessionIds` 含 `sessionId` 任一成立即不发布（返回 `null`）。
- **高优先级不延迟、不合并**：`approval`、`choice`、`input`、`failed` 立即发布，不参与突发窗口；它们在突发窗口内到达也不会加入或重置窗口。
- **2 秒突发合并**（`BURST_WINDOW_MS = 2000`，仅 `completed` 且非合成通知且 `events.burst !== false`）：窗口关闭时第一条 `completed` 立即以自身 `key` 发布并开启窗口；窗口内后续到达的 `completed` 不立即发布，只把 `sessionId` 记入窗口集合；窗口到期时若集合非空，发布一条摘要 `show`：`key: 'summary'`、`tag: 'dsh-notify:summary'`、`notice: 'completed'`、`source: 'burst'`、`sessionId` 为集合中第一个会话、`meta.summaryCount = String(折叠条数)`、`detail` 与 `sessionTitle` 为空串。窗口内没有后续完成时窗口关闭不发布任何事件。窗口过期后新的 `completed` 重新开启一个窗口。
- **`events.burst = false`**：每条 `completed` 直接发布（各自 `key = sessionId`），不开启窗口、不产生摘要、不丢弃任何完成。
- **合成通知**（`/test`）：`input.test === true` 时绕过 Host 设置过滤与突发合并，`key = sessionId = 'dsh-notify-test'`，`meta.test = 'true'`，`source = 'test'`。
- **阻塞计数**：`pendingCount` 统计 `#active` 中 `notice` 属于 `approval` / `choice` / `input` 的条目数。
- **等待者**：`waitForEvents({ after, timeoutMs, signal })` 在环形缓冲已有 `seq > after` 时立即返回；否则挂起直到新事件发布、超时（空 `events`）或 signal 中止（返回 `null`，调用方清理）；`after > currentSeq` 时按 `currentSeq` 截断。

## SessionTracker 状态与宿主事件形状

每个会话的 `SessionState`：`id`、`status`（`'idle' | 'running' | undefined`）、`subagent`、`parentSession`、`goalPhase`（`'active' | 'paused' | 'blocked' | 'complete' | null`）、`goalFailureEmitted`、`suppressNextCompleted`、`pending`（`Map<token, NoticeKind>`，未结算的阻塞通知）、`pendingToolCallId`（待结算的 `ask_user_question` callId）。`TrackerEffect` 为 `{ type: 'show' | 'withdraw', sessionId, kind?, detail?, subagent?, parentSession?, source?, meta?, reason? }`，`detail` 经 `sanitizeDetail` 折叠空白并截断到 200 字符。

**子代理判定**：`SessionHeader.origin === 'subagent'` 或 `delegationDepth > 0`；`parentSession` 取自 header。`seed(agents)` 在启动时读取 `ctx.agents.list()` 注册会话并按状态更新运行中的子代理计数；`agent/created` 也调用 `seed([agent])`（只登记状态，不产生通知）。

**`agent/status`**（payload `{ agent, status }`）：更新会话状态；若为子代理，把该子代理加入 / 移出父会话的运行中子代理集合。不直接产生通知。

**`agent/disposed`**（payload `{ agent }`）：结算该会话全部待处理 token；若有待处理项则发 `withdraw(reason: 'disposed')`；移出运行中子代理计数并删除会话状态。

**`session/event`**（`(session, event)`，按 `event.type` 分派）：

| `event.type` | `data` 形状（宿主 0.4.0-rc.1） | 状态机行为 |
| --- | --- | --- |
| `approval/asked` | `{ id, toolName, callId?, reason? }` | 登记 token `approval:<id>`，发 `approval` 通知：`detail = toolName · reason`，`source: 'approval'`，`meta = { approvalId, toolName?, reason? }` |
| `approval/decided` | `{ id, outcome }`（`allowed-once` / `rejected` / `cancelled` / `unavailable`） | 结算 `approval:<id>`；该会话 `pending` 清空时发 `withdraw(reason: 'decided')` |
| `tool/call` | `{ turn, step, callId, name, arguments }` | 仅 `name === 'ask_user_question'` 处理：解析 `arguments` JSON 的 `questions[]`，任一问题带非空 `options`，或原始文本提及 `plan-review` / `planReview` → `choice`，否则 `input`；`detail` 取第一个问题的 `question`（否则 `header`）；token `tool:<callId>`；`source: 'tool-call'`；`meta = { toolName: 'ask_user_question', callId }` |
| `tool/result` | `{ turn, step, message: { toolCallId, … } }` | 结算 `tool:<callId>`；`pending` 清空时发 `withdraw(reason: 'answered')` |
| `goal/change` | `GoalChangeMeta`（见下） | 维护 `goalPhase` 与 Goal 相关通知（见下） |
| `turn/end` | `{ turn, reason: { kind, … } }` | 结算待处理通知并发 `withdraw(reason: 'turn-end')`；按 `reason.kind` 决定是否发 `completed` / `failed`（见下） |

**`goal/change` 规则**：`operation` 为 `create` / `edit` / `resume` 时只更新 `goalPhase` 并清除 `goalFailureEmitted` 与 `suppressNextCompleted`，不发布通知。`active` 期间保持静默（中间回合的 `turn/end (completed)` 不发通知）。从 `active` 离开：到 `complete` → 发一条 `completed`（`source: 'goal'`，`detail` 为 goal 的 `objective` 或 `goal`，`meta.goalPhase: 'complete'`）并置 `suppressNextCompleted = true`，吞掉紧随其后的同会话 `turn/end (completed)`；到 `blocked` → 若本 goal 尚未发过失败通知（`goalFailureEmitted` 为假）则发一条 `failed`（`detail` 为 `blockedReason.message` 或 `goal blocked`，`meta.goalPhase: 'blocked'`）；`paused` 与 `clear`（tombstone）静默。

**`turn/end` 规则**：`reason.kind` 取自 `TurnEndReasonMap`：`completed`、`aborted`、`blocked`、`error`、`max-tokens`、`interrupted`、`forked`。`completed` 在以下任一条件成立时静默：`goalPhase === 'active'`；`suppressNextCompleted` 为真（消费并清零）；会话是子代理；存在运行中的直接子代理（`runningChildCount > 0`）。否则发 `completed`（`source: 'turn-end'`，`detail: ''`）。`error` / `max-tokens` / `blocked` 发 `failed`（子代理也发；`detail` 取 `reason.error.message` 或 kind 本身；`meta = { reasonKind, errorCode? }`）；`goalPhase === 'active'` 时同时置 `goalFailureEmitted = true`，避免同一失败再被 Goal 的 `blocked` 重复通知。`aborted` / `interrupted` / `forked` / 未知 kind 静默。

**`user-questions/request` 只读旁路**：`index.js` 以 `{ prepend: true, global: true }` 订阅 `(request, next) => Promise<answer>`，监听器始终调用 `next()` 并原样返回它的结算结果（值或拒绝），绝不拦截回答链。若该请求属于已挂起的 `ask_user_question`（`pendingToolCallId` 对应的 token 仍在 `pending` 中），则沿用该 token，不重复弹第二条通知；否则以 `approval` 类型发一条通知（`source: 'user-questions'`，`detail` 为第一个问题的 `question`，`meta = { source: 'user-questions', questionId?, header? }`，token `question:<wait.callId | timeout.id | 首个问题 id | request-<时间戳>>`）。返回的 Promise 结算时以 `answered` 结算 token；`signal` 中止或 `next()` 拒绝时以 `aborted` 结算；会话 `pending` 清空才发 `withdraw`。

**`question` 映射**：Host 侧 `events` 只有 `choice` 与 `input` 两个独立键（分别对应带选项与自由输入的提问）；设置页（插件 → `@ztqing4agents/dsh-notify` → 设置）把它们合并为一个可见的 `question` 开关，读时两者都为真才算开，写时两个键同时置为同一值。

## 子代理、Goal 与重启回填边界

- **子代理**：`subagent` 通知在 Host 侧受 `muteSubagents` 过滤（默认 `true`）；父会话在直接子代理运行期间（`runningChildCount > 0`）的 `turn/end (completed)` 静默，避免把子代理的中间完成误报成主会话完成。子代理自身的 `failed` 不受此规则静默。
- **Goal 重启回填**：`apply` 之后的下一宏任务扫描每个顶层会话日志尾部的 `goal/change`，恢复 `goalPhase`，使上次进程退出时处于 `active` 的 Goal 在重启后继续对中间完成静默。主路径是 live `Session.readEvents(max(0, seq - 50000), seq)`，上限 `GOAL_BACKFILL_LIMIT = 50000` 条；没有可达 live Session 或 `readEvents` 失败时回退 `sessionQuery.listEvents` 定位尾部 seq，再用 `sessionQuery.readEvent({ sessionId, seq, before })`，`before = min(limit - 1, SESSION_QUERY_READ_MAX - 1)`，宿主默认 `readWindowMax = 50`，因此回退只覆盖尾部约 50 条事件，不是 50000；若宿主配置更小的窗口抛出 `SESSION_QUERY_INVALID_WINDOW`，把 `before` 折半重试到 0（只取目标事件）。整趟回填有 `GOAL_BACKFILL_TIMEOUT_MS = 1500` 总预算与并发 4；超时记 `goal_backfill_timeout`，读不到记 `goal_backfill_unreadable`，该会话不标记完成，之后 `agent/created` 到达时重试。已观测到实时 `goal/change` 的会话（`liveGoalSessions`）以实时状态为准，回填快照不覆盖它。
- **`completed` 补全**：`turn/end` 或 `goal` 产生的 `completed`（非合成通知）在发布前用 `sessionQuery.readTitle` 与 `readSurface` 读取会话标题与最后一条助手文本，整段预算 `ENRICH_TIMEOUT_MS = 80` 毫秒；超时则按已有 `detail` 发布（通常为空）。等待期间若同一会话有更新的 tracker 效果产生（代际号变化），这条迟到的 `completed` 被丢弃，不覆盖更新的状态。高优先级类型从不等待补全。
- **摘要清洗**：`cleanMarkdown` 去掉标题 / 强调 / 行内代码 / 代码围栏 / 链接语法 / 引用与列表标记，折叠空白并截断到 80 字符（`SNIPPET_MAX_CHARS`）；会话标题再经 `cleanMarkdown(…, 120)`。

## Presence、Test 与 Health 契约

- **PresenceReport**（`POST /presence`）：`{ windowId: string, focused: boolean, activeSessionId: string | null }`。响应 `PresenceResponse = { ok: true, windowId, focused, activeSessionId, withdrawn: boolean }`。
- **TestTrigger**：`{ kind: 'approval' | 'completed' | 'failed', withdrawAfterMs?: number }`（整数 `0..600000`）。**TestResponse**：`{ ok: true, seq, key, notice, tag, withdrawAfterMs: number | null }`。
- **HealthResponse**：`{ ok: boolean, version: string, platform: string, desktop: boolean, bootId: string, seq: number, pendingCount: number, faults: string[], hostVersion: string | null, supportedHosts: string[] }`。Client 校验时 `hostVersion` 与 `supportedHosts` 可缺省（旧 Host 或测试替身），缺省时分别为 `null` 与空数组，未知宿主自检保持静默。

## 错误码与版本比较

Host 错误信封 `{ ok: false, error: { code, message } }`，错误码与 HTTP 状态的映射见 [backend-api.md](backend-api.md)；Client 把任何非 2xx 响应转成 `ApiError { code, message, status }`（缺少信封时回退 `HTTP_<status>`），把传输失败归为 `network`，并把最近一次设置写失败记录在 `RuntimeState.settingsError`。

**版本比较规则**（`src/client/shared/validate.ts`）：版本形如 `major.minor.patch[-prerelease][+build]`，可带前导 `v`；先按核心三段数值比较，再按预发布标识比较——纯数字标识按数值比较，数字标识低于字母标识，字母标识按字典序比较，标识列表较短且为前缀时更小；正式版高于同一核心的任意预发布版。`isVersionAboveSupported(hostVersion, supportedHosts)` 仅当 `hostVersion` 可解析、`supportedHosts` 至少有一项可解析、且 `hostVersion` 严格大于其中最高版本时返回 `true`；相等（例如 `0.4.0-rc.1` 对 `['0.4.0-rc.1']`）、更低、缺失或不可解析都返回 `false`。`unknown-host` 提示需要「严格高于」与「连续 3 次结构异常」同时成立，阈值 `COMPAT_MALFORMED_THRESHOLD = 3`；结构合法的事件把连续计数清零，`compatHint` 一旦置位在本页生命周期内保持。
