# 数据模型：设置、事件流与状态机

> 类型：契约
> 读者：改 Settings schema、事件流、NoticeQueue、SessionTracker 或补全 / 回填边界的人
> 真源：`lib/shared/constants.js`、`lib/settings-store.js`、`lib/notices.js`、`lib/tracker.js`、`lib/snippet.js`、`index.js`、`src/client/shared/{types,validate}.ts`
> 更新触发：增删设置字段、改事件形状 / 撤回原因 / 队列规则 / 状态机分支 / 补全与回填常量时同步更新本文件
> 规模上限：300

## 范围

Host 与 Client 的数据形状：Settings、StreamEvent、NoticeQueue、SessionTracker、`question` 映射、补全与回填边界、Presence / Test / Health 契约。接口见 [backend-api.md](backend-api.md)，客户端见 [client.md](client.md)。

## Settings（指针 + 不变量）

字段、默认值与校验以 `lib/settings-store.js` 的 `DEFAULT_SETTINGS` 与 schema 为真源，客户端镜像在 `src/client/shared/types.ts` 的 `Settings` 与 `defaultSettings()`；两端默认值必须一致。

- 持久化路径 `$DSH_HOME/dsh-notify/settings.json`。
- `schemaVersion` 恒为 `1`；未知顶层键、未知 `events` 键、类型不符、枚举越界一律 422。
- `events` 恒有六个布尔键：`approval`、`choice`、`input`、`failed`、`completed`、`burst`；补丁可只给子集，合并后校验。
- `idleAwayMinutes` 为 `0..60` 整数，`0` 关闭前台闲置；`mutedSessionIds` 上限与单条长度见 `MAX_MUTED_SESSION_IDS` / `MAX_SESSION_ID_LENGTH`，去重、`trim()` 后非空，按 `sessionId` 或 `key` 匹配。
- `completedPolicy` 只约束 `completed`；`keepOnReturn === false` 时回到有活跃通知的会话会撤回它；`privacyMode` 置空正文；`soundMode` 只有 `system` 让 `silent: false`；`badgeEnabled` 控制角标；`muteSubagents` 过滤子代理；`events.burst` 控制折叠；`menubarEnabled`（默认 `true`，向后兼容新增，不升 `schemaVersion`）控制 macOS 菜单栏助手是否拉起，老 `settings.json` 缺省时由 `mergeDefaults` 自动补默认值。
- 缺省文件视为首次运行；JSON 损坏、非对象或校验失败回退默认值，并记 `settings_corrupt_json` / `settings_invalid_schema` 到 `/health` 的 `faults`；其它读取错误记 `settings_unreadable`。
- 写入走 `dsh-notify:settings` 写锁 + 同目录临时文件 + `rename` 原子替换；失败回 500 且内存不变。`POST /settings` 的合并语义见 [backend-api.md](backend-api.md)。

## StreamEvent（指针 + 语义）

事件形状以 `src/client/shared/types.ts` 的 `StreamEvent` 系列类型为真源；常量见 `lib/shared/constants.js` 的 `STREAM_KINDS`、`RING_CAPACITY`、`TAG_PREFIX`、`SUMMARY_KEY`。

- 只有四种 `kind`：`show`、`withdraw`、`settings`、`focus`。
- `focus`：`{ seq, time, kind: 'focus', sessionId }`；由菜单栏 `open:<sessionId>` 动作经 `queue.focusSession(sessionId)` 发布，客户端收到后切到该会话，不构造通知。
- `bootId` 是 Host 进程身份（每次 `apply` 一个 `randomUUID()`）；`seq` 在同一 `bootId` 内严格递增，`show` / `withdraw` / `settings` 都占号；环形缓冲容量 `RING_CAPACITY`，溢出淘汰最旧事件。`pendingCount` 是当前活跃的阻塞类通知数。
- `show`：`key` 等于 `sessionId`，摘要固定 `key: 'summary'`；`tag` 为 `dsh-notify:<key>`；`notice` 是五类之一；`detail` 为清洗后的单行纯文本。
- 摘要 `show`：`key: 'summary'`、`tag: 'dsh-notify:summary'`、`notice: 'completed'`、`source: 'burst'`、`sessionId` 取集合中第一个会话、`meta.summaryCount` 为折叠条数（字符串）、`detail` 与 `sessionTitle` 为空串。
- `withdraw` 只对当前有活跃通知的 key 生效，否则不发布。原因：`decided` 审批已决定；`settled` 缺省结算；`aborted` 提问中止或 Promise 拒绝；`answered` 提问已回答；`disposed` 会话 agent 被销毁；`turn-end` 回合结束清算；`replaced` 保留；`return` 用户回到该会话且 `keepOnReturn === false`；`test-timeout` `/test` 的 `withdrawAfterMs` 到期。
- `settings`：`POST /settings` 成功后广播完整 `Settings`，各窗口应用。

## 未读会话账本（`lib/unread.js`）

`Map<sessionId, UnreadEntry>`，`UnreadEntry = { sessionId, title, kind, updatedAt, hasPending, finished, attached? }`。入账条件（`index.js` deliver 在协议层先判定、再经 `unreadLedger.markUnread` 写入）：
`approval` / `choice` / `input` / `completed` / `failed`，未被总开关 / 类型开关 / 会话静音 / 子代理静音拦截（与 `isNoticeAllowed` 同规则），且用户当前未聚焦查看该 `sessionId`（`isViewingSession` 读 presence 表），且不是合成测试会话。
同会话只占一条；高优先级（`approval > choice > input > failed > completed`）不被低优先级覆盖，`kind` 只在更高优先级或待处理项被新待处理项取代时变化；`completed` / `failed` 在待处理项未结时只作为 `attached` 结果附着，待处理项结清后成为该结果的 `kind`。

清零规则：`clearPending`（待处理结算 / 回合结束 / 会话销毁，`withdraw` 路径触发）若该会话未附带 `completed`/`failed` 结果则直接删除条目，仅在已有附带结果时保留并降级为该结果；`clearOnFocus`（`POST /presence` 聚焦且 `activeSessionId === sessionId`）整条清除；`clearFinished`（`keepOnReturn === true` 且仍有待处理项时）只清已完成/失败部分；`clearByMuted`（`mutedSessionIds` 命中）、`clearWhenDisabled`（总开关关闭）、`clearSession`（菜单栏 `open:<id>`）与 `clearAll`（菜单栏「全部标记已读」）分别清除对应条目。

`updateTitle(sessionId, title)` 仅在会话仍在账本且非空标题变化时补上标题并触发 `onChange`（高优先级通知标题异步补齐用）。`getSnapshot(privacyMode)` 返回 `{ count, items }`：`count` 为未读会话总数，`items` 按 `updatedAt` 倒序最多 8 条，`privacyMode` 为真时 `title` 置空只留 `kind`。`onChange(listener)` 在账本实际变化时回调，传出的快照不带标题（隐私安全）；返回退订函数。

## NoticeQueue 规则

- **单会话单通知**：`key = sessionId`，`tag = dsh-notify:<sessionId>`；同会话新 `show` 覆盖旧活跃条目，Client 同 `key` 先关旧实例。
- **Host 设置过滤**（合成通知除外）：`enabled === false`、`events[kind] === false`、`subagent === true && muteSubagents !== false`、`mutedSessionIds` 含 `sessionId` 任一成立即不发布。
- **高优先级不延迟、不合并**：`HIGH_PRIORITY_KINDS` 立即发布，不参与也不重置突发窗口。
- **突发合并**（`BURST_WINDOW_MS`，仅 `completed`、非合成且 `events.burst !== false`）：第一条 `completed` 立即以自身 key 发布并开窗；窗口内后续 `completed` 只记入集合；到期时集合非空则发布摘要 `show`，否则关闭；过期后重新开窗。
- **`events.burst = false`**：每条 `completed` 直接发布，不开窗、不产生摘要、不丢事件。
- **合成通知**（`/test`）：`input.test === true` 时绕过 Host 过滤与突发合并，`key = sessionId = 'dsh-notify-test'`、`tag = 'dsh-notify:dsh-notify-test'`、`source = 'test'`、`meta = { test: 'true' }`；`withdrawAfterMs` 到期调用 `withdraw('dsh-notify-test', 'test-timeout')`。
- **等待者**：`waitForEvents({ after, timeoutMs, signal })` 在已有 `seq > after` 时立即返回；否则挂起到新事件、超时（空 `events`）或 signal 中止（返回 `null`）；`after > currentSeq` 时截断到 `currentSeq`。

## SessionTracker

`SessionState` 与 `TrackerEffect` 字段以 `lib/tracker.js` 为准；`detail` 经 `sanitizeDetail` 折叠空白并截断到 200 字符。子代理判定：`SessionHeader.origin === 'subagent'` 或 `delegationDepth > 0`，`parentSession` 取自 header；`seed(agents)` 与 `agent/created` 只登记状态与运行中子代理计数，不产生通知。

- `agent/status` 更新会话状态与父会话运行中子代理集合，不产生通知；`agent/disposed` 结算该会话全部待处理 token，有待处理项则发 `withdraw('disposed')`，移出子代理计数并删除状态。
- `session/event`（`(session, event)`）按 `event.type` 分派：

| `event.type` | 状态机行为 |
| --- | --- |
| `approval/asked` | 登记 token `approval:<id>`，发 `approval` 通知（`detail = toolName · reason`，`source: 'approval'`） |
| `approval/decided` | 结算 `approval:<id>`；`pending` 清空时发 `withdraw('decided')` |
| `tool/call` | 仅 `name === 'ask_user_question'`：任一问题带非空 `options` 或原文提及 `plan-review` / `planReview` → `choice`，否则 `input`；`detail` 取第一个问题文本或 `header`；token `tool:<callId>` |
| `tool/result` | 结算 `tool:<callId>`；`pending` 清空时发 `withdraw('answered')` |
| `goal/change` | 维护 `goalPhase` 与 Goal 通知（见下） |
| `turn/end` | 结算待处理通知并发 `withdraw('turn-end')`；按 `reason.kind` 决定是否发 `completed` / `failed`（见下） |

**`goal/change`**：`create` / `edit` / `resume` 只更新 `goalPhase` 并清除两个标志，不发布；`active` 期间静默。
到 `complete` 发 `completed`（`source: 'goal'`，`detail` 为 `objective` 或 `goal`，`meta.goalPhase: 'complete'`）并置 `suppressNextCompleted = true` 吞掉紧随的 `turn/end (completed)`；
到 `blocked` 且 `goalFailureEmitted` 为假发 `failed`（`detail` 为 `blockedReason.message` 或 `goal blocked`，`meta.goalPhase: 'blocked'`）；`paused` 与 `clear` 静默。

**`turn/end`**：`reason.kind` 取自 `TurnEndReasonMap`。`completed` 在 `goalPhase === 'active'`、`suppressNextCompleted`（消费并清零）、子代理、或 `runningChildCount > 0` 任一成立时静默，否则发 `completed`（`source: 'turn-end'`，`detail: ''`）。
`error` / `max-tokens` / `blocked` 发 `failed`（子代理也发；`detail` 取 `reason.error.message` 或 kind 本身；`meta = { reasonKind, errorCode? }`），`goalPhase === 'active'` 时置 `goalFailureEmitted = true`；`aborted` / `interrupted` / `forked` / 未知 kind 静默。

**`user-questions/request` 只读旁路**：`index.js` 以 `{ prepend: true, global: true }` 订阅 `(request, next) => Promise<answer>`，始终调用 `next()` 并原样返回结果，不拦截回答链。
若请求属于已挂起的 `ask_user_question`（`pendingToolCallId` 的 token 仍在 `pending`），沿用该 token，不重复弹第二条通知；否则以 `approval` 类型发通知（`source: 'user-questions'`，`detail` 为首个问题的 `question`，`meta` 记 `questionId?` / `header?`，token 前缀 `question:`）。
Promise 结算时以 `answered` 结算 token，`signal` 中止或 `next()` 拒绝时以 `aborted` 结算；会话 `pending` 清空才发 `withdraw`。

**`question` 映射**：Host 侧 `events` 只有 `choice` 与 `input` 两个独立键；设置页合并为一个可见的 `question` 开关，读时两者都为真才算开，写时两个键同时置为同一值。

## 子代理、Goal 重启回填、补全与摘要边界

- **子代理**：`subagent` 通知受 `muteSubagents` 过滤（默认 `true`）；父会话在直接子代理运行期间（`runningChildCount > 0`）的 `turn/end (completed)` 静默；子代理自身的 `failed` 不被静默。
- **Goal 重启回填**：`apply` 后的下一宏任务扫描顶层会话日志尾部的 `goal/change` 恢复 `goalPhase`。主路径为 live `Session.readEvents(max(0, seq - GOAL_BACKFILL_LIMIT), seq)`；无 live Session 或失败时回退 `sessionQuery.readEvent`，受宿主 `readWindowMax` 限制，窗口过小时按 `SESSION_QUERY_INVALID_WINDOW` 折半重试。
整趟回填有 `GOAL_BACKFILL_TIMEOUT_MS` 预算与并发 4；超时记 `goal_backfill_timeout`，读不到记 `goal_backfill_unreadable`，该会话在 `agent/created` 到达时重试；`liveGoalSessions` 以实时状态为准。
- **`completed` 补全**：非合成 `completed` 发布前用 `sessionQuery.readTitle` 与 `readSurface` 读取标题与最后一条助手文本，预算 `ENRICH_TIMEOUT_MS`；超时按已有 `detail` 发布（通常为空）。等待期间同会话有更新效果（代际号变化）则丢弃迟到的 `completed`；高优先级通知同样立即发布、不等待，但未被过滤的未读条目会异步补一次会话标题（`updateTitle`，受 `ENRICH_TIMEOUT_MS` 预算）。
- **摘要清洗**：`cleanMarkdown` 去掉标题 / 强调 / 行内代码 / 代码围栏 / 链接 / 引用与列表标记，折叠空白并截断到 `SNIPPET_MAX_CHARS`；会话标题再经 `cleanMarkdown(…, 120)`。

## 菜单栏视图（`$DSH_HOME/dsh-notify/`）

- `menubar-view.json`（Host 原子写）：`{ ts, count, statusKey: 'none'|'some'|'many', countText, items: [{ sessionId, title, kind }], paused, canMarkAll, i18n: { none, some, many, unknownSession, item, itemAria, markAll, openApp, pause, resume, quit, kinds: { approval, choice, input, completed, failed } } }`；`countText` 为 `''` / `' N'` / `' 99+'`；`privacyMode` 时 `items[].title` 为空串；写入节流 200 ms、原子替换。
- 助手 → Host 没有动作文件：点击与菜单动作以 stdout 单行 JSON 上报（`{"action":"<key>"}`，`action` 为 `show-app` / `open:<sessionId>` / `mark-all-read` / `toggle-enabled`），Host 按行解析、未知动作或畸形行忽略。

## Presence / Test / Health 契约

形状指针：`PresenceReport` / `PresenceResponse`、`TestTrigger` / `TestResponse`、`HealthResponse`（含可选 `menubar: { supported, enabled, active, unreadCount }` 与 `focus` 事件的 `FocusEvent`）均在 `src/client/shared/types.ts`；语义与校验见 [backend-api.md](backend-api.md)。
客户端校验 `HealthResponse` 时 `hostVersion` 与 `supportedHosts` 可缺省（`null` 与空数组），`menubar` 可缺省（缺省或畸形为 `undefined`）；`normalizeSettings` 对缺省的 `menubarEnabled` 取默认 `true`。版本比较与 `unknown-host` 自检规则见 [client.md](client.md) 的「权限降级与未知宿主自检」。

## 验收

- `npm test` 退出 0；`node scripts/verify-phase1.mjs` 与 `node scripts/test-compat.mjs --host 0.4.0-rc.1` 退出 0。
- `GET /api/dsh-notify/settings` 返回 `schemaVersion: 1` 且 `events` 含六个布尔键；提交未知键返回 422。
