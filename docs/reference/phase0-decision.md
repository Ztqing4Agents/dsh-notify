# Phase 0 决策记录：宿主基线、通信主链与原生通知探针

> 阶段：Phase 0（排雷期） · 宿主：DeepSeek Harness Desktop `0.4.0-rc.1`（macOS arm64） · 日期：2026-12-28
> 证据文件：[host-baseline.json](./host-baseline.json)、`scripts/asar-read.mjs`、`scripts/phase0-probe.mjs`、`scripts/phase0-desktop-link.mjs`（探针与压测脚本在 `phase0-probe` 分支）。

## 1. 决策摘要

| 决策项 | 结论 | 依据 |
| --- | --- | --- |
| 主链协议 | **HTTP Long-Poll（`GET /api/dsh-notify/events`）** | 隔离真实宿主 + 无头 Chrome CDP 实测 LP 与 SSE 延迟均远低于 100ms，差异属回环噪声；LP 规避 `dsh-app://app` 自定义协议缓冲风险，且天然免疫休眠后半开连接（`AbortSignal.timeout`） |
| 备选协议 | SSE 保留为备选，不进入主链 | 实测 SSE 零缓冲、稳定，但未发现相对 LP 的收益；若未来启用必须带 `id:`、`Last-Event-ID` 补发、20s ping 与 45s Watchdog |
| 原生图标是否已确认 | **尚未在真实 Desktop 确认**（自动侧仅确认不传 `icon`） | N1 断言已通过：`new Notification` 的 options 键恰为 `["body","tag"]`、`icon === undefined`；真实横幅/通知中心是否显示 DeepSeek Harness 原生图标与 `com.deepseek.dsh` 投递记录，需用户按第 5 节在真实 Desktop 上人工 + 日志验真 |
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
- 主题 Tokens 前缀是 **`--dsw-*`**（不是 `--dsh-*`），来源 `dsh-client-ui-theme/src/styles/design-platform.css`：按规则合并 `body` + `html[data-platform='darwin'] body`（light）与 `body[data-ds-dark-theme]` + darwin 覆盖（dark），**light 240 / dark 238**（shared 238，lightOnly 2，darkOnly 0）。

## 3. 探针与隔离压测结果

探针（`phase0-probe` 分支）：`index.js` 42 行 + `client.js` 37 行 = **79 行（<80）**。Host 侧注册 `GET /api/dsh-notify/probe-lp`、`GET /api/dsh-notify/probe-sse`、`POST /api/dsh-notify/probe-fire`（均为 `auth: 'anonymous'`，仅内存广播）；Client 侧挂载 `window.__dshNotifyProbe.fire()`，构造参数只有 `body`、`tag`，**无 `icon`**；在 `dsh-app:` 渲染层加载时自动 Long-Poll，收到事件即调用 `window.__dshNotifyProbe.fire()`。

压测命令：`node scripts/phase0-probe.mjs`（隔离 `mkdtemp` `DSH_HOME` + 真实 `dsh web --no-open --port 0` + 无头 Chrome CDP，每种通道 12 样本，端到端 = 页面发起 `POST probe-fire` 到页面记录事件到达）。

最近一次（`phase0-probe` @ `0fcd37c`，退出码 0，`RESULT PASS`）：

| 通道 | 样本 | min | median | p95 | max | 全部 <100ms | 稳定性 | 判定 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Long-Poll | 12 | 0.70ms | 2.10ms | 4.20ms | 4.20ms | 是 | 800ms 超时窗口 timeouts=1、errors=0，自动重发后收到（2.30ms） | **PASS** |
| SSE | 12 | 0.30ms | 0.60ms | 1.90ms | 1.90ms | 是 | 2.5s 静默窗口 errors=0、reconnects=0，之后仍收到（3.10ms） | **PASS** |

此前三轮同样全绿：LP max 分别为 1.90 / 2.80 / 6.30 / 4.20ms，SSE max 分别为 16.60 / 3.00 / 2.30 / 1.90ms（SSE 偶发单次 ~16ms 抖动）。N1 spy 断言 options 键 `["body","tag"]` 通过；匿名 LP 超时检查通过；临时 `DSH_HOME`、Chrome profile 与进程均已清理，全程未读写 `~/.dsh`。

**主链选型理由**：两条通道都在 100ms 门槛内且差距为回环噪声级，此时按蓝图默认选 Long-Poll——它不是流式响应，不受 `dsh-app://app` 代理缓冲影响；每次请求可独立超时并自动重发，宿主重启/休眠唤醒后不会留下半开流；Node 路由测试与 CDP 测试也更简单。SSE 实测零缓冲，保留为备选，但一旦启用须补齐可恢复语义。

## 4. 已知边界与后续注意

1. 探针没有 Single-Leader：真实 Desktop 若同时打开多个 `dsh-app://app` 窗口，每个窗口都会 LP 并各自弹通知；Leader 选举在 Phase 2 正式实现。
2. 探针的 `after=0` 语义会在「仅刷新渲染层、宿主未重启」时补发最近一条事件并再弹一次；完全重启宿主后 `seq` 归零不会发生。正式版按蓝图以当前 `seq` 为基线，不补弹历史。
3. `settings.section.icon` 与 `sidebar.workspaces.session.menu.item` 在宿主无内置注册者，Phase 3 需按契约自行注册。
4. 本机 Desktop profile 为 `~/.dsh/profiles/desktop`（`DSH_PROFILE=desktop`），不是 `web`；一键脚本默认按 `$DSH_PROFILE_DIR` → `~/.dsh/profiles/desktop` 解析。

## 5. 真实 DSH Desktop 验真（需用户执行）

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

人工确认清单：
- `log show` 输出中出现 `com.deepseek.dsh` 的投递记录，且无授权拒绝；
- 横幅/通知中心显示 DeepSeek Harness 原生图标与应用名，而非脚本或浏览器图标；
- 窗口点红叉隐藏后仍能弹出通知；点击通知能唤回窗口（探针未绑定点击跳转，跳转在 Phase 2 实现）；
- 若 `fire` 报 404/连接失败，确认已重启 Desktop 且 `window.__dshNotifyProbe` 存在（DevTools Console 查看）。

> 注：官方替代接入路径是 Desktop 的 Plugins → Add plugin → 选择本地目录 `/Users/zhutongqing/Documents/Agents/Plugins/dsh-notify`（同样需在 `phase0-probe` 分支），可不改 profile 文件完成安装。

## 6. 复现命令

```bash
node scripts/asar-read.mjs --check      # 校验宿主基线可重复生成（exit 0）
node scripts/phase0-probe.mjs           # 隔离宿主 + CDP 压测，RESULT PASS（exit 0）
wc -l index.js client.js                # 79（<80）
```
