# Phase 0 决策记录：宿主基线、通信主链与原生通知探针

> 阶段：Phase 0（排雷期，已闭合） · 宿主：DeepSeek Harness Desktop `0.4.0-rc.1`（macOS arm64） · 日期：2026-12-28
> 证据文件：[host-baseline.json](./host-baseline.json)、`scripts/asar-read.mjs`（均在 `main`）。临时探针 `index.js` / `client.js` / `package.json` / `cordis.patch.yml`、压测脚本 `scripts/phase0-probe.mjs` 与 `scripts/phase0-desktop-link.mjs` 只存在于已删除的临时分支 `phase0-probe`（`51d0a06`，**从未合入 `main`**），其 `auth: 'anonymous'` 探针路由不进入主干。

## 1. 决策摘要

| 决策项 | 结论 | 依据 |
| --- | --- | --- |
| 主链协议 | **HTTP Long-Poll（`GET /api/dsh-notify/events`）** | 隔离真实宿主 + 无头 Chrome CDP 实测 LP 与 SSE 延迟均远低于 100ms，差异属回环噪声；LP 规避 `dsh-app://app` 自定义协议缓冲风险，且天然免疫休眠后半开连接（`AbortSignal.timeout`） |
| 备选协议 | SSE 保留为备选，不进入主链 | 实测 SSE 零缓冲、稳定，但未发现相对 LP 的收益；若未来启用必须带 `id:`、`Last-Event-ID` 补发、20s ping 与 45s Watchdog |
| 原生图标与系统归属 | **已确认**（真实 DSH Desktop 0.4.0-rc.1 + macOS `usernoted` 日志验真） | 自动侧：N1 断言 `new Notification` 的 options 键恰为 `["body","tag"]`、`icon === undefined`。实机侧：场景 1 后台触发与场景 2 红叉关窗后触发均由 `com.deepseek.dsh` 原生投递并呈现横幅，无授权拒绝；同 `tag` 覆盖替换旧通知已在 `usernoted` 实证（见第 6 节） |
| Windows 便携版 Phase 4 可选兜底 | **暂不启用，保留为 Phase 4 条件性评估项** | Phase 0 环境为 macOS，无 Windows 便携版可实测；仅当 Windows 便携版实测出现渲染层 `new Notification()` 丢通知时，才在 Phase 4 增加默认关闭的「DSH 原生 AUMID WinRT 纯通知」开关 |

## 2. 宿主基线要点（`docs/reference/host-baseline.json`）

- 宿主包：`@deepseek-ai/dsh@0.4.0-rc.1`（`versionMatchesExpected: true`，asar SHA-256 `a2afac6f…7b0b`）。
- 插件槽位 3/3 命中：
  - `settings.section`：list/root，注册项 `{ name, id, order, label, locale, inject }`，owner props 含 `close`。
  - `settings.section.icon`：id 必须与目标 section 的 id 一致；宿主无内置注册者。
  - `sidebar.workspaces.session.menu.item`：owner props `{ sessionId, displayTitle }`，hookContext `MenuOpenState`；catalog 标注为 Legacy 外部行，宿主无内置注册者。
- 宿主事件 4/4 命中：`agent/status`（`AgentStatus = 'idle' | 'running'`）、`agent/disposed`、`session/event`（`(session, event)`）、`user-questions/request`（waterfall，`ctx.on` 支持 `{ prepend: true }` 只读旁路）。
- `sessionQuery`：命中（`ctx.sessionQuery: SessionQueryEngine`，`static inject = ['sessions','sessionProjections']`）。
- 客户端上下文：`uiWorkspace.openSession(target: SessionTarget): void` 命中（usage `uiWorkspace.openSession(sessionId)`）；**`activeSessionId` 在 0.4.0-rc.1 不存在**（1577 个 `dsh-{client,api}-*/src` 文件中 0 命中）——正式 Client 取当前会话改用 `ctx.uiSession.adapter.current.getSnapshot().key`（`SessionId | undefined`）或 slot 标准 prop `sessionId`。`Presence` 的 `activeSessionId` 字段只是插件自定义字段名，不受影响。
- `uiSession.adapter.current` 是 `HostObservable<StandardSourceBinding>`，暴露 `subscribe(fn: () => void): () => void`（无参失效回调，返回退订函数，不是 disposer 对象）；Phase 2 的 N3 自动撤回与切回检测直接订阅它，不轮询。
- 主题 Tokens 前缀是 **`--dsw-*`**（不是 `--dsh-*`），来源 `dsh-client-ui-theme/src/styles/design-platform.css`：按规则合并 `body` + `html[data-platform='darwin'] body`（light）与 `body[data-ds-dark-theme]` + darwin 覆盖（dark），**light 240 / dark 238**（shared 238，lightOnly 2，darkOnly 0）。

## 3. 探针与隔离压测结果

探针（临时分支 `phase0-probe`，已删除）：`index.js` 42 行 + `client.js` 37 行 = **79 行（<80）**。Host 侧注册 `GET /api/dsh-notify/probe-lp`、`GET /api/dsh-notify/probe-sse`、`POST /api/dsh-notify/probe-fire`（均为 `auth: 'anonymous'`，仅内存广播）；Client 侧挂载 `window.__dshNotifyProbe.fire()`，构造参数只有 `body`、`tag`，**无 `icon`**；在 `dsh-app:` 渲染层加载时自动 Long-Poll，收到事件即调用 `window.__dshNotifyProbe.fire()`。

压测命令：`node scripts/phase0-probe.mjs`（隔离 `mkdtemp` `DSH_HOME` + 真实 `dsh web --no-open --port 0` + 无头 Chrome CDP，每种通道 12 样本，端到端 = 页面发起 `POST probe-fire` 到页面记录事件到达）。

最近一次（`phase0-probe` @ `0fcd37c`，退出码 0，`RESULT PASS`）：

| 通道 | 样本 | min | median | p95 | max | 全部 <100ms | 稳定性 | 判定 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Long-Poll | 12 | 0.70ms | 2.10ms | 4.20ms | 4.20ms | 是 | 800ms 超时窗口 timeouts=1、errors=0，自动重发后收到（2.30ms） | **PASS** |
| SSE | 12 | 0.30ms | 0.60ms | 1.90ms | 1.90ms | 是 | 2.5s 静默窗口 errors=0、reconnects=0，之后仍收到（3.10ms） | **PASS** |

多轮复跑均全绿：LP max 1.90 / 2.80 / 6.30 / 4.20 / 6.80 / 9.80 / 2.30 / 12.50ms，SSE max 16.60 / 3.00 / 2.30 / 1.90 / 2.90 / 0.90 / 2.50 / 2.10ms（均为回环噪声级的单次抖动，全部远低于 100ms）。N1 spy 断言 options 键 `["body","tag"]` 通过；匿名 LP 超时检查通过；临时 `DSH_HOME`、Chrome profile 与进程均已清理，全程未读写 `~/.dsh`。

**主链选型理由**：两条通道都在 100ms 门槛内且差距为回环噪声级，此时按蓝图默认选 Long-Poll——它不是流式响应，不受 `dsh-app://app` 代理缓冲影响；每次请求可独立超时并自动重发，宿主重启/休眠唤醒后不会留下半开流；Node 路由测试与 CDP 测试也更简单。SSE 实测零缓冲，保留为备选，但一旦启用须补齐可恢复语义。

## 4. 已知边界与后续注意

1. 探针没有 Single-Leader：真实 Desktop 同时打开多个 `dsh-app://app` 窗口时每个窗口都会 LP 并各自弹通知；Leader 选举在 Phase 2 正式实现。
2. 探针的 `after=0` 语义会在「仅刷新渲染层、宿主未重启」时补发最近一条事件并再弹一次；正式版按蓝图以当前 `seq` 为基线，不补弹历史。
3. `settings.section.icon` 与 `sidebar.workspaces.session.menu.item` 在宿主无内置注册者，Phase 3 需按契约自行注册。
4. 本机 Desktop profile 为 `~/.dsh/profiles/desktop`（`DSH_PROFILE=desktop`），不是 `web`。
5. 真实 Desktop 验真完成后已执行 `unlink --apply` 并重启 DeepSeek Harness，真实环境已回滚；`phase0-probe` 分支已删除且从未合入 `main`。

## 5. 真实 DSH Desktop 验真步骤（已执行完成，留档复现）

以下命令会显式修改真实 `~/.dsh/profiles/desktop`（脚本先备份 `package.json`），仅由用户手动执行；自动化测试与 QA 不得运行 `link --apply` / `fire`。

```bash
cd ~/Documents/Agents/Plugins/dsh-notify
git checkout phase0-probe

# 1) 预演 → 接入探针（备份 package.json、建软链、写入 dsh.profile.bundles）
node scripts/phase0-desktop-link.mjs link
node scripts/phase0-desktop-link.mjs link --apply

# 2) 完全退出 DeepSeek Harness（Cmd+Q）并重新打开

# 3) 一键触发：自动发现 Desktop 宿主端口并 POST /api/dsh-notify/probe-fire；
#    渲染层自动 Long-Poll 收到事件后调用 window.__dshNotifyProbe.fire() → new Notification(title, { body, tag })
node scripts/phase0-desktop-link.mjs fire

# 4) 30 秒内验真 macOS 通知投递日志
log show --last 30s --predicate '(process == "usernoted" OR subsystem == "com.apple.usernotifications") AND eventMessage CONTAINS[c] "deepseek"'

# 可选：也可在主窗口 DevTools Console 手动执行
#   window.__dshNotifyProbe.fire('DSH Notify Probe', 'Phase 0 real desktop check', 'phase0-real')

# 5) 验真后回滚
node scripts/phase0-desktop-link.mjs unlink --apply
# 完全退出并重启 DeepSeek Harness；需要完全还原 package.json 时按脚本打印的备份路径 cp 覆盖
```

> 注：官方替代接入路径是 Desktop 的 Plugins → Add plugin → 选择本地目录 `/Users/zhutongqing/Documents/Agents/Plugins/dsh-notify`（同样需在 `phase0-probe` 分支），可不改 profile 文件完成安装。

## 6. 真实 DSH Desktop 实机验真证据（已通过）

用户在真实 DSH Desktop `0.4.0-rc.1` 中加载探针并执行 `unlink --apply` + 重启完成回滚。实机 `usernoted` 日志关键证据（macOS 通知守护进程，应用归属 `com.deepseek.dsh`）：

- **场景 1（DSH 窗口在后台、焦点在终端时执行 `fire`）**
  - `Delivering <NotificationRecord app:"com.deepseek.dsh" req:"n#dsh-app://app#phase0-real" alertStyle:"banner"> ... effectiveStyle: banner, hasSound: true, shouldPresent: true`
  - `Presenting ... as banner (["badge", "sound", "alert"])`
  - 结论：渲染层 `new Notification(title, { body, tag })`（无 `icon`）由 `com.deepseek.dsh` 原生投递，横幅正常呈现且带声音，无授权拒绝。
- **场景 2（点击红叉关闭 DSH 主窗口、应用留在 Dock，等待 2 秒后执行 `fire`）**
  - 渲染层与 Long-Poll 连接仍存活；
  - `usernoted` 自动移除同 `tag` 旧通知（`uuid:"8B7E7A54"`），并成功呈现新横幅（`uuid:"1E8782A0"`），应用归属仍为 `com.deepseek.dsh`，原生图标与无拒绝确认通过。
  - 结论：红叉关窗（`preventDefault` + `window.hide()`）后通知链路不中断；同 `tag` 覆盖替换旧通知的能力已在 macOS `usernoted` 实证（Phase 1 `NoticeQueue` 的 `tag = dsh-notify:<sessionId>` 单会话单通知设计成立）。

自动侧补充：N1 spy 断言 `options.icon === undefined` 且 options 键恰为 `["body","tag"]`（隔离 `dsh web` + 无头 Chrome CDP，PASS）。

## 7. Phase 0 闭合状态

- `phase0-probe` 分支已删除，**从未合并到 `main`**；`main` 只保留基线脚本/JSON、决策记录与 `AGENTS.md`。
- 原生图标 / 系统归属 / 关窗后仍可弹出 / 同 `tag` 覆盖 全部已确认；Windows 便携版兜底作为 Phase 4 条件项保留。
- 进入 Phase 1：工程底座 + Host 权威状态机与安全路由（纯后端）。
