> 类型：参考
> 读者：判断通信主链、原生通知归属与宿主基线依赖的维护者
> 真源：本机 DeepSeek Harness Desktop 0.4.1-alpha.2 的 `app.asar`，采集脚本 `scripts/asar-read.mjs`
> 更新触发：升级 DSH 宿主、重新采集 `docs/reference/host-baseline.json` 或更换通信主链时重采
> 规模上限：600
> 采集日期：2027-01-01
> 来源版本：@deepseek-ai/dsh@0.4.1-alpha.2

# 宿主基线与原生通知实测（采集于 2027-01）

Long-Poll / SSE 与 `usernoted` 两项实测采集于 0.4.0-rc.1（2026-12-28）；宿主基线（槽位、事件、主题 token）已于 2027-01-01 按 0.4.1-alpha.2 重采。

## Long-Poll 与 SSE 实测

隔离 `DSH_HOME` + 真实宿主 `dsh web` + 无头 Chrome CDP，端到端计时从页面发起测试事件到页面记录事件到达，每种通道取 12 个样本：

| 通道 | 样本 | min | median | p95 | max | 判定 |
| --- | --- | --- | --- | --- | --- | --- |
| Long-Poll | 12 | 0.70ms | 2.10ms | 4.20ms | 4.20ms | PASS |
| SSE | 12 | 0.30ms | 0.60ms | 1.90ms | 1.90ms | PASS |

多轮复跑两者的 max 均远低于 100ms，差异属回环噪声。主链选 Long-Poll（`GET /api/dsh-notify/events`）：它不是流式响应，不受 `dsh-app://app` 代理缓冲影响；每次请求可独立超时并自动重发，宿主重启或休眠唤醒后不会留下半开流；Node 路由测试与 CDP 测试也更简单。SSE 实测零缓冲、稳定，保留为备选；若启用必须带 `id:`、`Last-Event-ID` 补发、20s ping 与 45s Watchdog。

## macOS usernoted 实证

验证方式统一为在 30 秒窗口内读取 macOS 通知守护进程日志：

```bash
log show --last 30s --predicate '(process == "usernoted" OR subsystem == "com.apple.usernotifications") AND eventMessage CONTAINS[c] "deepseek"'
```

| 项 | 实测结论 | 验证方式 |
| --- | --- | --- |
| 原生归属 | 渲染层 `new Notification(title, { body, tag })`（无 `icon`）由 `com.deepseek.dsh` 原生投递并呈现横幅，无授权拒绝 | 上述 `log show` 命令 |
| 后台可弹 | DSH 窗口在后台、焦点在终端时仍呈现 banner，日志含 `effectiveStyle: banner`、`hasSound: true` | 上述 `log show` 命令 |
| 红叉关窗 | 点击红叉关闭主窗口（应用留在 Dock）后渲染层与 Long-Poll 仍存活，通知链路不中断 | 上述 `log show` 命令 |
| 同 tag 替换 | 同 `tag` 的新通知到达时 `usernoted` 移除旧记录并呈现新横幅（`uuid` 由旧变新） | 上述 `log show` 命令 |

## 宿主基线发现

| 项 | 实测结论 | 验证方式 |
| --- | --- | --- |
| 强监控槽位 | `plugins.bundle.config`（keyed / root，owner props `PluginConfigViewProps` 含 `view: 'summary' \| 'page'`）与 Legacy `sidebar.workspaces.session.menu.item`（list / root，owner props `{ sessionId, displayTitle }`）存在；`settings.section` / `settings.section.icon` 仅作非必选观察 | `node scripts/asar-read.mjs --stdout`、`node scripts/host-drift.mjs` |
| 打开会话 | `uiWorkspace.openSession(target: SessionTarget): void` 命中，用法 `openSession(sessionId)` | 同上 |
| 当前会话 | 宿主没有 `activeSessionId` 符号；当前会话改读 `ctx.uiSession.adapter.current.getSnapshot().key` | 同上 |
| 会话订阅 | `ctx.uiSession.adapter.current.subscribe(fn: () => void): () => void`：`fn` 是无参失效回调，返回退订函数（不是 disposer 对象） | 同上 |
| 宿主事件与服务 | `agent/status`、`agent/disposed`、`session/event`、`user-questions/request`（waterfall，`prepend` 可用）命中；`sessionQuery: SessionQueryEngine` 命中 | 同上 |
| 主题 token | 前缀 `--dsw-*`；暗色选择器 `body[data-ds-dark-theme]`；light 241 / dark 239 个变量 | 同上 |

## 结论与边界

- 主链固定为 Long-Poll；SSE 只作备选。
- Windows 便携版未实测，不引入 WinRT 兜底或外部二进制助手。
- 基线文件为 `docs/reference/host-baseline.json`；漂移分级与发布门禁见 [host-support.md](../contracts/host-support.md)。
