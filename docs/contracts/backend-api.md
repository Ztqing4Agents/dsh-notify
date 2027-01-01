# 后端接口：路由、守卫与错误码

> 类型：契约
> 读者：加改路由、参数校验、错误码、请求围栏、Long-Poll 语义或 settings 持久化的人
> 真源：`lib/routes.js`、`lib/loopback.js`、`lib/http.js`、`lib/shared/{errors,constants}.js`、`lib/settings-store.js`、`lib/focus.js`、`lib/notices.js`、`test/routes/**`
> 更新触发：改路由表、守卫顺序、状态码、请求 / 响应字段、Long-Poll 语义或错误码时同步更新本文件
> 规模上限：300

## 范围

Host 半部的 HTTP 接口：路由清单、鉴权模型、守卫顺序、`/health`、`/settings`、`/events`、`/test`、`/presence`、`/focus`、错误信封与错误码。字段类型与语义见 [data-model.md](data-model.md)，客户端调用方式见 [client.md](client.md)。

## 路由清单

全部路由挂在 `/api/dsh-notify` 前缀下，`kind: 'exact'`，`auth: 'anonymous'`，每个精确路径只注册一个 handler；同一路径的 GET 与 POST 在 handler 内按 `request.method` 分派，未声明方法回 `405` 并带 `Allow` 头。

路径真源是 `lib/shared/constants.js` 的 `ROUTES`（`health`、`settings`、`events`、`presence`、`focus`、`test`）；`lib/routes.js` 重新导出同一对象，客户端 `src/client/shared/api.ts` 的 `API_BASE` 与各方法路径与之逐字一致。形状以 `src/client/shared/types.ts` 的 `HealthResponse`、`StreamPayload`、`PresenceResponse`、`TestResponse` 为准。

## 鉴权模型与守卫

Host `0.4.1-alpha.2` 的路由默认 `auth: 'required'`：无 live Peer 签名 cookie 时宿主回 401/503；`auth: 'anonymous'` 只跳过 Peer 检查，宿主 `dsh-client-connection` 的同源围栏仍然生效。
本插件全部路由使用 `auth: 'anonymous'`，并在 `ctx.effect` 内用 `{ prepend: true }` 注册 `webserver/authorize` 监听：仅当策略 `anonymous`、传输 http、路径为 `/api/dsh-notify` 或 `/api/dsh-notify/*` 时返回 `{ kind: 'allow' }`，其余交还宿主默认处理，使 `dsh-app://app` 渲染层写请求不先被同源围栏拒掉。

真正授权由每个 handler 第一句执行的 `checkRequest(request, { mutating })` 完成，顺序固定：

1. **回环 socket**：`request.socket.remoteAddress` 必须是 `127.0.0.0/8`、`::1` 或 `::ffff:127.x`，否则 `403 E_FORBIDDEN`（`loopback access only`）。
2. **代理头**：带 `X-Forwarded-For` 或 `CF-Connecting-IP` 一律 `403 E_FORBIDDEN`（`proxied requests are refused`）。
3. **Host 头**：`Host` 缺省放行（Desktop forwarder 会剥掉）；存在时须解析为回环主机名（`localhost`、`[::1]`、`127/8`），否则 `403`。
4. **跨站标记**：`Sec-Fetch-Site: cross-site` 拒绝，`403`。
5. **写路由 Origin**：仅对 `POST` / `PUT` / `PATCH` / `DELETE` 检查。`Origin` 缺省放行（Desktop forwarder 会剥离，非浏览器客户端也不带）；存在时须为精确的 `dsh-app://app`，或 `http:` 且主机为回环（`127.0.0.1[:port]`、`localhost[:port]`、`[::1][:port]`，无路径 / 查询 / 片段）；`null`、`https://` 回环、其它主机一律 `403`（`cross-site write refused`）。
6. **方法判定**：路径匹配但方法未声明时回 `405`，`Allow` 头列出该路径声明的方法，错误码 `E_METHOD_NOT_ALLOWED`。
7. **业务 handler**：`RouteError` 按 `ERROR_STATUS` 映射状态码；未知异常记一条警告日志并回 `500 E_INTERNAL`。

`GET` 不检查 `Origin`：跨站页面读回环接口拿不到有用的东西（响应不开放 CORS），写操作才是副作用入口。

## 通用约定与错误信封

请求体是 JSON，上限 `MAX_BODY_BYTES`、读取超时 `BODY_READ_TIMEOUT_MS`；非 JSON、超限或超时分别映射 `E_BAD_REQUEST`、`E_PAYLOAD_TOO_LARGE`、`E_REQUEST_TIMEOUT`。写路由要求请求体是普通对象，否则 `400 E_BAD_REQUEST`（`body must be a JSON object`）。成功响应是裸 JSON 对象（部分带 `ok: true`）；失败响应统一为：

```json
{ "ok": false, "error": { "code": "E_…", "message": "英文开发说明" } }
```

错误码与 HTTP 状态的映射以 `lib/shared/errors.js` 的 `ERROR_STATUS` 为真源，不在此抄全表；`message` 是给日志与测试用的英文说明，用户文案只在 `locale/{zh,en}.json`。

## GET /health

返回运行时的只读快照，也是客户端冷启动基线与未知宿主自检的数据源。字段以 `HealthResponse` 为准：`ok` 恒为 `true`，`version` 取 `package.json`，`platform` 为 `process.platform`，`desktop` 表示是否在 DSH Desktop 外壳下，`bootId` 每次 `apply` 生成 `randomUUID()`，`seq` 为事件流最高序号，`pendingCount` 为活跃阻塞通知数，`faults` 为非致命故障码去重列表。

`hostVersion` 取自 `ctx.get('profileContext')?.runtimeVersion`，异常时 `null`，客户端此时不做未知宿主判断；`supportedHosts` 来自 `lib/shared/constants.js` 的 `SUPPORTED_HOSTS`，`scripts/hosts.mjs` 再导出同一数组。

`menubar` 是 macOS 菜单栏角标状态对象 `{ supported, enabled, active, unreadCount }`：`supported` 恒为 `platform === 'darwin'`，`enabled` 取 `settings.menubarEnabled`，`active` 表示助手子进程正在运行，`unreadCount` 为未读会话数。未注入 `menubar` getter 时回退为 `{ supported: platform==='darwin', enabled: false, active: false, unreadCount: 账本计数 }`。

`mutedSessionTitles` 是可选只读字段 `Record<string, string>`：`index.js` 注入 `resolveSessionTitles` 回调，借现有 tracker 与 `sessionQuery` 尽力反查 `mutedSessionIds` 对应会话标题，查不到的 ID 直接省略，`GET /settings` 结构保持纯净（`mutedSessionIds` 仍只存 ID 数组）。客户端拿不到标题时降级显示截断 ID 并以 `title` 悬浮完整 ID。本字段不新增路由、不改 schema。

## GET / POST /settings

`GET` 返回内存中的当前设置克隆（每次新对象，调用方改不到内部状态）。`POST` 接受 Settings 的任意子集作为补丁：顶层键逐个替换，`events` 只做键级合并；空对象是合法 no-op，返回当前设置。未知顶层键、未知 `events` 键、类型不符、枚举越界、数值或列表越界都回 `422 E_INVALID_SETTINGS`，`message` 形如 `events.burst: must be a boolean`；校验边界以 `lib/settings-store.js` 的 schema 为准，字段含义见 [data-model.md](data-model.md)。
`DEPRECATED_KEYS`（`soundMode`、`badgeEnabled`）在补丁与旧盘 `settings.json` 进入校验前静默剥离，故旧客户端提交这两个键回 `200`、回包不含它们，其余未知键仍 `422`。

持久化、写锁与原子写语义见 [data-model.md](data-model.md) 的 Settings 节；写失败回 `500 E_SETTINGS_IO` 且内存状态不变。写成功后返回更新后的设置，并调用 `queue.broadcastSettings(updated)` 追加一条 `settings` 流事件（唤醒挂起的 Long-Poll）。
写成功还会先调用注入的 `onSettingsUpdated(updated)` 钩子：清空 `mutedSessionIds` 对应未读，并在 `menubarEnabled === false` 时清空全部未读（`clearWhenDisabled`），再把 `menubarEnabled` / `privacyMode` / `enabled` 与菜单栏两项配置同步到菜单栏控制器（含 start/stop）；`enabled` 只影响弹窗与菜单栏暂停项，不清空未读账本。

## GET /events（Long-Poll 主链）

- `after`：已见过的最后一个 `seq`，缺省 0，须匹配 `^\d{1,15}$`，否则 `400 E_BAD_QUERY`。
- `timeout`：最长挂起秒数，缺省 `LONG_POLL_DEFAULT_SECONDS`，须匹配 `^\d{1,6}$`，大于 `LONG_POLL_MAX_SECONDS` 时截断到该上限。
- `boot`：游标所属的 `bootId`。给出且与当前不同时立即回 `200 { bootId, seq, pendingCount, events: [] }`——冷启动基线，旧进程历史绝不补发；缺省视为同一启动、只认 `after`。

挂起与唤醒：缓冲里已有 `seq > after` 的事件时立即返回；否则挂起，直到新事件发布（返回全部 `seq > after` 的事件，升序）、`timeout` 到期（空 `events`）、客户端断开或路由 `dispose()`。`after` 大于当前 `seq` 时按 `seq` 截断。
每次响应都带 `{ bootId, seq, pendingCount, events }`：`seq` 是当前最高序号，`pendingCount` 含本条事件已登记的阻塞通知。事件结构与环形缓冲见 [data-model.md](data-model.md) 的 StreamEvent 节；`dispose()` 后挂起请求以当前基线空事件结束。

## POST /test

合成通知的 key/sessionId/tag/source/meta 及绕过 Host 过滤与突发合并的规则见 [data-model.md](data-model.md) 的 NoticeQueue 规则；客户端仍按自身设置做投递前判定，测试也覆盖抑制路径。

- `kind` 必填，取值 `approval` / `completed` / `failed`，否则 `400 E_BAD_REQUEST`；响应字段以 `TestResponse` 为准。
- `withdrawAfterMs` 可选，整数 `0..TEST_WITHDRAW_MAX_MS`；给出时到期后以 `test-timeout` 原因撤回该通知，未给出时响应中的该字段为 `null`。
- 响应的 `seq` / `key` / `notice` / `tag` 取自刚发布的 `show` 事件。
- 本地化测试标题在发布前解析：`testTitle` 回调的文案（`index.js` 注入 `locale/*.json` 的 `menubar.testTitle`）非空时作为 `sessionTitle` 传给 `queue.show`，桌面通知与诊断「最近一次投递」因此显示「<类型> · 测试通知」。
- 真实写入菜单栏账本（方案 B）：`unreadLedger` 已注入且 `settings.menubarEnabled !== false` 时，`/test` 同步 `unreadLedger.markUnread({ sessionId: TEST_SESSION_ID, kind, title })`，
  `title` 即上述本地化测试标题，避免菜单栏显示未命名会话；`withdrawAfterMs` 到期撤通知时同步 `clearOnFocus(TEST_SESSION_ID)`。
  菜单栏 `open:<sessionId>` 对合成测试会话只清账本、`onCleared` 并唤起 DSH，不广播 `focus` 流事件；`show-app` 若账本含该测试会话同样清除并 `onCleared`。

## POST /presence

窗口上报自身焦点与当前会话，用于「回到会话自动撤回通知」。`windowId` 缺省 `'default'`（非空字符串，≤ 128 字符）；`focused` 缺省 `false`（布尔）；`activeSessionId` 缺省 `null`（`string | null`，≤ 256 字符）；任一非法回 `400 E_BAD_REQUEST`。服务端最多保留 `MAX_PRESENCE_WINDOWS` 个窗口，超出淘汰最早插入的窗口。

可选 `locale` 只接受 `'zh'` / `'en'`，缺省或其它值静默忽略、不回 400（向后兼容）；有效值与本 route 上次记录不同时（首次有效值也算）调用注入的 `onLocaleChange(locale)`，`index.js` 借此热同步菜单栏文案。

`focused === true`、`activeSessionId !== null` 且 `keepOnReturn === false` 时，对 `activeSessionId` 执行 `queue.withdraw(activeSessionId, 'return')`，有活跃通知被撤下时 `withdrawn: true`，否则 `false`；响应以 `PresenceResponse` 为准。`presence` 表只用于诊断、淘汰与「是否正在查看该会话」判断；`dispose()` 清空。

未读账本清零：`focused === true` 且 `activeSessionId !== null` 时（注入 `unreadLedger` 才执行）——`withdrawn` 或 `keepOnReturn !== true` 时整条清除（`clearOnFocus`）；`keepOnReturn === true` 且仍有待处理时只清已完成/失败部分（`clearFinished`），无待处理时同样整条清除。未聚焦上报不清零。
`isViewingSession(sessionId)` 由同一 `presence` 表得出：存在 `focused === true && activeSessionId === sessionId` 的窗口即为正在查看。

## POST /focus

跨平台幂等的抬窗辅助。handler 先读完并丢弃请求体，再调用注入的焦点服务 `raise()`；无服务或服务抛错时降级为 `{ ok: true, platform, desktop, raised: false, method: 'none', reason: 'unavailable' }`。任何平台都回 `200`。

| 平台 / 环境 | `raised` | `method` | `reason` | 行为 |
| --- | --- | --- | --- | --- |
| Windows + Desktop | `true` | `second-instance` | 无 | `lib/focus.js` 以 detached 方式启动宿主自身可执行文件（环境变量见源码），第二次启动命中 Electron 单实例锁触发 `second-instance` 抬窗 |
| Windows + Desktop，spawn 抛错或无句柄 | `false` | `second-instance` | `spawn-failed` | 记警告，仍回 `200` |
| Windows 非 Desktop | `false` | `none` | `not-desktop` | 不 spawn |
| macOS（任意） | `true` | `dsh-url` | 无 | `lib/focus.js` 以 detached 方式 spawn 系统 `/usr/bin/open dsh://open`：DSH Desktop 注册了 `dsh` URL scheme，`open-url` 处理器对主窗口 `show()+focus()`，红叉隐藏的窗口也能拉起 |
| macOS，spawn 抛错或无句柄 | `false` | `dsh-url` | `spawn-failed` | 记警告，仍回 `200` |
| Linux 等其它平台（任意） | `false` | `renderer` | `renderer-only` | 不 spawn；渲染层 `window.focus()` 处理 |
| 未注入焦点服务或服务抛错 | `false` | `none` | `unavailable` | 安全降级 |

响应固定包含 `ok: true`、`platform`、`desktop`、`raised`、`method`；`raised` 为 `false` 时带 `reason`。Windows 只启动宿主自身可执行文件，macOS 只调用系统 `/usr/bin/open`，不 spawn 外部助手二进制。守卫先于业务执行：代理头或非法写 Origin 的请求在进入 handler 前回 `403`。

## 生命周期与释放

`createRoutes(deps)` 返回 `{ routes, authorizeHook, isViewingSession, dispose }`。`dispose()` 置位 `disposed`、中止全部挂起的 Long-Poll（`AbortController.abort()`）、清除 `/test` 的 `withdrawAfterMs` 定时器、清空 `presence`；此后的 `/events` 请求立即以基线空事件返回。
`RouteDeps` 的可选注入项：`unreadLedger`、`menubar`（状态 getter）、`onSettingsUpdated`（写设置后的同步钩子）、`resolveSessionTitles`、`testTitle`（`/test` 未读条目的本地化标题）、`onLocaleChange`（`/presence` 有效 `locale` 变化时的回调）。

`index.js` 在 `ctx.effect` 的清理函数里撤销宿主订阅与路由注册、调用 `runtime.dispose()` 与 `queue.dispose()`（取消突发窗口定时器、以 `null` 结束 waiter），并从 `appliedContexts` 移除 `ctx`，使同一上下文可以重新 `apply`；`apply` 中途注册失败时按相反顺序撤销已注册项后重新抛出。

## 验收

- `npm test` 退出 0；`node scripts/verify-phase1.mjs` 退出 0。
- `node scripts/test-compat.mjs --host 0.4.1-alpha.2` 退出 0。
- 带 `X-Forwarded-For` 的请求返回 `403 E_FORBIDDEN`；`DELETE /api/dsh-notify/events` 返回 `405` 且带 `Allow`。
- `POST /api/dsh-notify/settings` 提交未知键返回 `422 E_INVALID_SETTINGS`，提交 `soundMode` 返回 `200` 且回包无该键；空对象返回当前设置；`GET /api/dsh-notify/events?boot=stale&after=0` 立即返回空 `events` 与新 `bootId`。
