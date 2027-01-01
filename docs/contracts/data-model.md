# 数据模型：设置、事件流与状态机

> 类型：契约
> 读者：改 Settings schema、事件流、NoticeQueue、SessionTracker 或补全 / 回填边界的人
> 真源：`lib/shared/constants.js`、`lib/settings-store.js`、`lib/notices.js`、`lib/tracker.js`、`lib/unread.js`、`lib/menubar.js`、`index.js`、`src/client/shared/{types,validate}.ts`
> 更新触发：增删设置字段、改事件形状 / 撤回原因 / 队列规则 / 状态机分支 / 补全与回填常量时同步更新
> 规模上限：300

## 范围

Host 与 Client 的数据形状：Settings、StreamEvent、NoticeQueue、SessionTracker、`question` 映射、补全与回填边界、Presence / Test / Health 契约；接口见 [backend-api.md](backend-api.md)，客户端见 [client.md](client.md)。

## Settings（指针 + 不变量）

字段、默认值与校验以 `lib/settings-store.js` 的 `DEFAULT_SETTINGS` 与 schema 为真源，客户端镜像在 `src/client/shared/types.ts`；两端默认值一致。

- 持久化路径 `$DSH_HOME/dsh-notify/settings.json`。
- `schemaVersion` 恒为 `1`；新增字段不升版本，旧 `settings.json` 缺省时由 `mergeDefaults` 补默认值。
- 废弃字段白名单 `DEPRECATED_KEYS`（`soundMode`、`badgeEnabled`）在读取旧盘 `settings.json` 与处理 `POST /settings` 补丁时静默剥离后再校验落盘，其余未知键仍拒绝；v0.1.0 旧配置升级零报错。
- `events` 恒有 `EventSwitches` 全部布尔键；补丁可只给子集，合并后校验。
- `idleAwayMinutes` 为 `0..60` 整数，`0` 关闭前台闲置；`mutedSessionIds` 上限与长度见 `MAX_MUTED_SESSION_IDS` / `MAX_SESSION_ID_LENGTH`，去重、`trim()` 后非空，按 `sessionId` 或 `key` 匹配。
- `completedPolicy` 只约束 `completed`；`keepOnReturn === false` 时回到有活跃通知的会话会撤回它；`privacyMode` 置空正文；其余开关语义以 `lib/settings-store.js` 为准。
- 双开关解耦：`enabled`（默认 `true`）只控制桌面弹窗通知，且仍是 `isNoticeAllowed` 的总开关（守护弹窗队列与队列投递）；`menubarEnabled`（默认 `true`）独立控制 macOS 菜单栏助手与未读账本。
- 菜单栏两项：`menubarLeftClick` 取 `open-app` / `open-menu`（默认 `open-app`）；`menubarShowCount` 默认为 `true`，`false` 时菜单栏只显示纯色鲸鱼模板图标、不显示数字角标。
- 缺省文件视为首次运行；JSON 损坏或校验失败回退默认值并记 `settings_corrupt_json` / `settings_invalid_schema` 到 `/health` 的 `faults`；其它读错记 `settings_unreadable`。
- 写入走 `dsh-notify:settings` 写锁 + 临时文件 + `rename` 原子替换，失败回 500 且内存不变；合并语义见 [backend-api.md](backend-api.md)。

## StreamEvent（指针 + 语义）

事件形状以 `src/client/shared/types.ts` 的 `StreamEvent` 为真源；常量见 `lib/shared/constants.js`。

- `kind` 取 `STREAM_KINDS` 的四种值；`FocusEvent` 为 `focus` 事件的形状。
- `focus`：`{ seq, time, kind: 'focus', sessionId }`；由菜单栏 `open:<sessionId>` 经 `queue.focusSession(sessionId)` 发布，客户端切到该会话，不构造通知。
- `bootId` 是 Host 进程身份（每次 `apply` 一个 `randomUUID()`）；`seq` 在同一 `bootId` 内严格递增，所有事件都占号；环形缓冲容量 `RING_CAPACITY`，溢出淘汰最旧事件；`pendingCount` 是当前活跃的阻塞类通知数。
- `show`：`key` 等于 `sessionId`（摘要固定 `SUMMARY_KEY`），`tag` 为 `TAG_PREFIX + key`，`detail` 为清洗后的单行纯文本。
- 摘要 `show`：`key: SUMMARY_KEY`、`tag: 'dsh-notify:' + SUMMARY_KEY`、`notice: 'completed'`、`source: 'burst'`、`sessionId` 取集合首个会话；`meta.summaryCount` 为折叠条数（字符串），`detail` 与 `sessionTitle` 为空串。
- `withdraw` 只对当前有活跃通知的 key 生效，否则不发布；原因取值：`decided` / `settled` / `aborted` / `answered` / `disposed` / `turn-end` / `replaced` / `return` / `test-timeout`。
- `settings`：`POST /settings` 成功后广播完整 `Settings`。

## 未读会话账本（`lib/unread.js`）

`Map<sessionId, UnreadEntry>`，字段以 `lib/unread.js` 为真源。入账条件（`index.js` deliver 先判定、再经 `unreadLedger.markUnread` 写入）：`settings.menubarEnabled !== false`，且未被 类型开关 / 会话静音 / 子代理静音 拦截（与 `isNoticeAllowed` 的 `events` / `mutedSessionIds` / `muteSubagents` 三条同规则，不再看 `enabled`），且用户未聚焦查看该 `sessionId`（`isViewingSession` 读 presence 表），且不是合成测试会话。
同会话只占一条；优先级见 `KIND_RANK`，低优先级不覆盖高，`kind` 仅在更高优先级或新待处理项取代时变化；`completed` / `failed` 在待处理项未结时只作为 `attached` 结果附着，结清后成为该结果的 `kind`。

清零：`clearPending`（结算 / 回合结束 / 会话销毁，`withdraw` 路径）无附带 `completed`/`failed` 则删除条目，有则保留并降级为该结果。
`clearOnFocus`（`/presence` 聚焦且 `activeSessionId === sessionId`）整条清；`clearFinished`（`keepOnReturn === true` 且仍有待处理项）只清已完成部分。
`clearByMuted` / `clearSession`（`open:<id>`）与 `clearAll`（全部已读）分别清对应条目；`clearWhenDisabled(menubarEnabled)` 只在 `menubarEnabled === false` 时清空整本账本，`syncMenubarFromSettings` 是它的唯一调用点。

`updateTitle(sessionId, title)` 仅在会话仍在账本且非空标题变化时更新并触发 `onChange`（高优先级标题异步补齐）。
`getSnapshot(privacyMode)` 返回 `{ count, items }`：`count` 为未读总数，`items` 按 `updatedAt` 倒序最多 8 条；`privacyMode` 时 `title` 置空只留 `kind`；`onChange(listener)` 在变化时回调（快照不带标题），返回退订函数。

## NoticeQueue 规则

- **单会话单通知**：`key = sessionId`，`tag = TAG_PREFIX + key`；同会话新 `show` 覆盖旧条目，Client 同 `key` 先关旧实例。
- **Host 设置过滤**（合成通知除外）：与 `isNoticeAllowed` 同规则，任一拦截成立即不发布。
- **高优先级不延迟、不合并**：`HIGH_PRIORITY_KINDS` 立即发布，不参与也不重置突发窗口。
- **突发合并**（`BURST_WINDOW_MS`，仅 `completed`、非合成且 `events.burst !== false`）：第一条 `completed` 立即以自身 key 发布并开窗；窗口内后续 `completed` 只记入集合；到期集合非空则发布摘要 `show`，否则关闭。`events.burst = false` 时每条直接发布，不开窗。
- **合成通知**（`/test`）：`input.test === true` 时绕过 Host 过滤与突发合并，`key = sessionId = 'dsh-notify-test'`、`tag = 'dsh-notify:dsh-notify-test'`、`source = 'test'`、`meta = { test: 'true' }`；`withdrawAfterMs` 到期调用 `withdraw('dsh-notify-test', 'test-timeout')`；
  当 `menubarEnabled !== false` 时，测试条目也以本地化标题写入未读账本，到期或点击测试项时清理（见 backend-api 的 POST /test 节）。
- **等待者**：`waitForEvents({ after, timeoutMs, signal })` 已有 `seq > after` 时立即返回；否则挂起到新事件、超时（空 `events`）或 signal 中止（`null`）；`after > currentSeq` 时截断到 `currentSeq`。

## SessionTracker

`SessionState` 与 `TrackerEffect` 字段以 `lib/tracker.js` 为准；`detail` 经 `sanitizeDetail` 折叠空白并截断到 200 字符；子代理判定与 `parentSession` 同见 `lib/tracker.js`。
`seed(agents)` 与 `agent/created` 只登记状态与运行中子代理计数，不产生通知。

- `agent/status` 更新会话状态与运行中子代理集合；`agent/disposed` 结算待处理 token，有待处理项发 `withdraw('disposed')`，移出计数并删状态。`session/event` 按 `event.type` 分派：

| `event.type` | 状态机行为 |
| --- | --- |
| `approval/asked` | 登记 token `approval:<id>`，发 `approval` 通知（`detail = toolName · reason`，`source: 'approval'`） |
| `approval/decided` | 结算 `approval:<id>`；`pending` 清空时发 `withdraw('decided')` |
| `tool/call` | 仅 `name === 'ask_user_question'`：任一问题带非空 `options` 或提及 `plan-review`/`planReview` → `choice`，否则 `input`；`detail` 取首问文本或 `header`；token `tool:<callId>` |
| `tool/result` | 结算 `tool:<callId>`；`pending` 清空时发 `withdraw('answered')` |
| `goal/change` | 维护 `goalPhase` 与 Goal 通知（见下） |
| `turn/end` | 结算待处理通知并发 `withdraw('turn-end')`；按 `reason.kind` 决定是否发 `completed` / `failed`（见下） |

**`goal/change`**：`create`/`edit`/`resume` 只更新 `goalPhase` 并清两个标志，不发布；`active` 静默。
`complete` 发 `completed`（`source: 'goal'`，`detail` 取 `objective` 或 `goal`，`meta.goalPhase: 'complete'`）并置 `suppressNextCompleted = true` 吞掉紧随的 `turn/end (completed)`；
`blocked` 且 `goalFailureEmitted` 为假发 `failed`（`detail` 取 `blockedReason.message` 或 `goal blocked`，`meta.goalPhase: 'blocked'`）；`paused` 与 `clear` 静默。

**`turn/end`**：`reason.kind` 取自 `TurnEndReasonMap`。
`completed` 在 `goalPhase === 'active'`、`suppressNextCompleted`（消费并清零）、子代理或 `runningChildCount > 0` 时静默，否则发 `completed`（`source: 'turn-end'`，`detail: ''`）。
`failed` 的触发 kind 与 `meta` 以 `lib/tracker.js` 为准（子代理也发；`detail` 取 `reason.error.message` 或 kind 本身），`goalPhase === 'active'` 时置 `goalFailureEmitted = true`；其余 kind 静默。

**`user-questions/request` 只读旁路**：`index.js` 以 `{ prepend: true, global: true }` 订阅 `(request, next) => Promise<answer>`，始终 `next()` 并原样返回，不拦截回答链。
若属于已挂起的 `ask_user_question`（`pendingToolCallId` 的 token 仍在 `pending`）则沿用该 token，不重复弹第二条；否则以 `approval` 发通知（`source: 'user-questions'`）。
Promise 结算以 `answered` 结算 token，`signal` 中止或 `next()` 拒绝以 `aborted`；会话 `pending` 清空才发 `withdraw`。

**`question` 映射**：Host 侧 `events` 只有 `choice` 与 `input` 两个键；设置页合并为一个 `question` 开关，读时两者都真才算开，写时同时置为同一值。

## 子代理、Goal 重启回填、补全与摘要边界

- **子代理**：`subagent` 通知受 `muteSubagents`（默认 `true`）过滤；父会话在直接子代理运行期间（`runningChildCount > 0`）的 `turn/end (completed)` 静默；子代理自身的 `failed` 不静默。
- **Goal 重启回填**：`apply` 后的下一宏任务扫描顶层会话日志尾部 `goal/change` 恢复 `goalPhase`。
  主路径 live `Session.readEvents(max(0, seq - GOAL_BACKFILL_LIMIT), seq)`；无 live Session 或失败回退 `sessionQuery.readEvent`（受 `readWindowMax` 限制，过小按 `SESSION_QUERY_INVALID_WINDOW` 折半重试）。
  整趟有 `GOAL_BACKFILL_TIMEOUT_MS` 预算与并发 4；超时记 `goal_backfill_timeout`，读不到记 `goal_backfill_unreadable`，该会话在 `agent/created` 到达时重试；`liveGoalSessions` 以实时状态为准。
- **`completed` 补全**：非合成 `completed` 发布前用 `sessionQuery.readTitle` 与 `readSurface` 读标题与末条助手文本，预算 `ENRICH_TIMEOUT_MS`；超时按已有 `detail` 发布（通常为空）。
  等待期间同会话有更新效果（代际号变化）则丢弃迟到者。高优先级通知立即发布不等待，但未被过滤的未读条目异步补一次会话标题（`updateTitle`，受同一预算）。
- **摘要清洗**：`cleanMarkdown` 去掉标题 / 强调 / 行内代码 / 代码围栏 / 链接 / 引用与列表标记，折叠空白并截断到 `SNIPPET_MAX_CHARS`；会话标题再经 `cleanMarkdown(…, 120)`。

## 菜单栏视图（`$DSH_HOME/dsh-notify/`）

- `menubar-view.json`（Host 原子写）：形状以 `lib/menubar.js` 的 `buildMenubarView` 为真源；`countText` 为 `''` / `' N'` / `' 99+'`（`showCount === false` 时为 `''`，真实 `count` 仍保留供菜单头部与「全部已读」可用性判断）；`leftClick` 取 `menubarLeftClick`、`showCount` 取 `menubarShowCount`；`privacyMode` 时 `items[].title` 为空串；节流 200 ms、原子替换。
- 交互语义：左键按 `view.leftClick === 'open-menu'` 展开菜单，否则上报 `show-app`；右键与 Control + 左键始终展开菜单。`paused`（`settings.enabled === false`）时菜单顶部状态行追加「 · 弹窗已暂停」后缀，暂停/恢复项文案为「暂停桌面弹窗 / 恢复桌面弹窗」。
- 助手 → Host 无动作文件：动作以 stdout 单行 JSON 上报 `{"action":"<key>"}`（取值以 `normalizeAction` 为真源）；Host 按行解析，未知或畸形行忽略。

## Presence / Test / Health 契约

形状指针：`PresenceReport` / `PresenceResponse`、`TestTrigger` / `TestResponse`、`HealthResponse`（含可选 `menubar`、`mutedSessionTitles` 与 `FocusEvent`）均在 `src/client/shared/types.ts`；语义与校验见 [backend-api.md](backend-api.md)。
`HealthResponse` 的 `hostVersion`、`supportedHosts`、`menubar`、`mutedSessionTitles` 均可缺省；`normalizeSettings` 对缺省 `menubarEnabled` / `menubarLeftClick` / `menubarShowCount` 取默认值；`mutedSessionTitles` 是只读派生字段，`settings.mutedSessionIds` 仍只存 ID 数组；版本比较与 `unknown-host` 自检见 [client.md](client.md)。

## 验收

- `npm test` 退出 0；`node scripts/verify-phase1.mjs` 与 `node scripts/test-compat.mjs --host 0.4.1-alpha.2` 退出 0。
- `GET /api/dsh-notify/settings` 返回 `schemaVersion: 1` 且 `events` 含 `EventSwitches` 全部键；提交未知键返回 422，提交 `soundMode` / `badgeEnabled` 回 200 且回包不含该键。
