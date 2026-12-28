# 后端接口：路由、守卫与错误码

> 类型：契约
> 读者：加改路由、参数校验、错误码、请求围栏、Long-Poll 语义或 settings 持久化的人
> 真源：`lib/routes.js`、`lib/loopback.js`、`lib/http.js`、`lib/shared/{errors,constants}.js`、`lib/settings-store.js`、`lib/focus.js`、`lib/notices.js`、`test/routes/**`
> 更新触发：改路由表、守卫顺序、状态码、请求 / 响应字段、Long-Poll 语义或错误码时同步更新本文件
> 规模上限：300

## 范围

Host 半部的 HTTP 接口：路由清单、鉴权模型、守卫顺序、`/health`、`/settings`、`/events`、`/test`、`/presence`、`/focus`、错误信封与错误码。字段类型与语义见 [data-model.md](data-model.md)，客户端调用方式见 [client.md](client.md)。

## 路由清单

全部路由挂在 `/api/dsh-notify` 前缀下，`kind: 'exact'`，`auth: 'anonymous'`，每个精确路径只向宿主注册一个 handler（宿主 `webServer.register` 对重复精确路径直接抛错）。同一路径上的不同方法（`/settings` 的 GET 与 POST）在 handler 内部按 `request.method` 分派；未声明的方法回 `405` 并带 `Allow` 头。

| 方法 + 路径 | 入参 | 成功响应 |
| --- | --- | --- |
| `GET /api/dsh-notify/health` | 无 | `200 { ok: true, version, platform, desktop, bootId, seq, pendingCount, faults, hostVersion, supportedHosts }` |
| `GET /api/dsh-notify/settings` | 无 | `200` 完整 Settings 文档（`schemaVersion: 1`） |
| `POST /api/dsh-notify/settings` | JSON 对象，Settings 的任意子集 | `200` 更新后的完整 Settings；同时向所有 Long-Poll 广播 `settings` 事件 |
| `GET /api/dsh-notify/events?after=<seq>&boot=<bootId>&timeout=<秒>` | `after` 非负整数；`boot` 可选；`timeout` 秒，默认 25、上限 25 | `200 { bootId, seq, pendingCount, events: StreamEvent[] }` |
| `POST /api/dsh-notify/presence` | `{ windowId?, focused?, activeSessionId? }` | `200 { ok: true, windowId, focused, activeSessionId, withdrawn }` |
| `POST /api/dsh-notify/focus` | 无（请求体被读完并丢弃） | `200 { ok: true, platform, desktop, raised, method, reason? }`（不再返回 501） |
| `POST /api/dsh-notify/test` | `{ kind: 'approval' \| 'completed' \| 'failed', withdrawAfterMs? }` | `200 { ok: true, seq, key, notice, tag, withdrawAfterMs }` |

路径真源是 `lib/shared/constants.js` 的 `ROUTES`；`lib/routes.js` 重新导出同一对象，客户端 `src/client/shared/api.ts` 的 `API_BASE` 与各方法路径与之逐字一致。

## 鉴权模型与守卫

Host `0.4.0-rc.1` 的路由默认 `auth: 'required'`：没有由启动 token 换来的签名 cookie（live Peer）时宿主回 401/503；`auth: 'anonymous'` 只跳过 Peer 检查，宿主 `dsh-client-connection` 的同源围栏仍然生效。本插件全部路由使用 `auth: 'anonymous'`，并在 `ctx.effect` 内用 `{ prepend: true }` 注册 `webserver/authorize` 监听：仅当请求策略是 `anonymous`、传输是 http、路径是 `/api/dsh-notify` 或 `/api/dsh-notify/*` 时返回 `{ kind: 'allow' }`，其余一律交还宿主默认处理。这样 `dsh-app://app` 渲染层写请求不会在到达插件守卫之前被宿主的同源围栏拒掉，而其它路径的授权策略完全不变。

真正授权由每个 handler 第一句执行的 `checkRequest(request, { mutating })` 完成，顺序固定：

1. **回环 socket**：`request.socket.remoteAddress` 必须是 `127.0.0.0/8`、`::1` 或 `::ffff:127.x`，否则 `403 E_FORBIDDEN`（`loopback access only`）。
2. **代理头**：请求带 `X-Forwarded-For` 或 `CF-Connecting-IP` 一律 `403 E_FORBIDDEN`（`proxied requests are refused`）。反向代理后面的 socket 地址描述的是代理，不能据此信任。
3. **Host 头**：`Host` 缺省放行（Desktop forwarder 会剥掉）；存在时必须解析为回环主机名（`localhost`、`[::1]`、`127/8`），否则 `403`。
4. **跨站标记**：`Sec-Fetch-Site: cross-site` 拒绝，`403`。
5. **写路由 Origin**：仅对 `POST` / `PUT` / `PATCH` / `DELETE` 检查。`Origin` 缺省放行（Desktop forwarder 会剥离，非浏览器本机客户端也不带）；存在时必须是精确的 `dsh-app://app`，或 `http:` 协议且主机名为回环（`http://127.0.0.1[:port]`、`http://localhost[:port]`、`http://[::1][:port]`，不得带路径 / 查询 / 片段）；`null`、`https://` 回环、其它主机一律 `403`（`cross-site write refused`）。
6. **方法判定**：路径匹配但方法未声明时回 `405`，`Allow` 头列出该路径声明的方法，错误码 `E_METHOD_NOT_ALLOWED`。
7. **业务 handler**：`RouteError` 按 `ERROR_STATUS` 映射状态码；未知异常记一条警告日志并回 `500 E_INTERNAL`。

`GET` 请求不检查 `Origin`：跨站页面读取回环接口拿不到任何有用的东西（响应不开放 CORS），而写操作才是副作用入口。`OPTIONS` 未声明，回 `405`。

## 通用约定与错误信封

请求体是 JSON，上限 `MAX_BODY_BYTES = 65536`（64 KiB），读取超时 `BODY_READ_TIMEOUT_MS = 10000`；非 JSON、超限或超时分别映射 `E_BAD_REQUEST`、`E_PAYLOAD_TOO_LARGE`、`E_REQUEST_TIMEOUT`。写路由要求请求体是普通对象（非 `null`、非数组），否则 `400 E_BAD_REQUEST`（`body must be a JSON object`）。成功响应是裸 JSON 对象（`/health` 与若干写路由带 `ok: true`）；失败响应统一为：

```json
{ "ok": false, "error": { "code": "E_…", "message": "英文开发说明" } }
```

| 错误码 | HTTP | 触发场景 |
| --- | --- | --- |
| `E_BAD_REQUEST` | 400 | 请求体不是对象；`/test` 的 `kind` 或 `withdrawAfterMs` 非法；`/presence` 字段类型或长度非法 |
| `E_BAD_QUERY` | 400 | `/events` 的 `after` 或 `timeout` 不是非负整数 |
| `E_FORBIDDEN` | 403 | 守卫拒绝：非回环、代理头、非回环 Host、跨站、非法写 Origin |
| `E_NOT_FOUND` | 404 | 错误码表保留项（当前路由不使用） |
| `E_METHOD_NOT_ALLOWED` | 405 | 路径存在但方法未声明；响应带 `Allow` |
| `E_REQUEST_TIMEOUT` | 408 | 读取请求体超时 |
| `E_PAYLOAD_TOO_LARGE` | 413 | 请求体超过 64 KiB |
| `E_INVALID_SETTINGS` | 422 | `POST /settings` 的合并结果未通过 schema 校验 |
| `E_SETTINGS_IO` | 500 | `settings.json` 原子写失败 |
| `E_INTERNAL` | 500 | handler 内未预期异常（记日志）；`/test` 未能发布通知 |
| `E_NOT_IMPLEMENTED` | 501 | 错误码表保留项；当前没有任何路由返回它 |

`message` 是给日志与测试用的英文说明，不是面向用户的文案；面向用户的文案只在 `locale/{zh,en}.json`。

## GET /health

返回运行时的只读快照，也是客户端冷启动基线与未知宿主自检的数据源。

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `ok` | `true` | 固定为 `true` |
| `version` | string | 插件 `package.json` 的 `version`（当前 `0.1.0`） |
| `platform` | string | `process.platform`（`darwin` / `win32` / `linux`） |
| `desktop` | boolean | 是否运行在 DSH Desktop 外壳下（环境变量 `DSH_CLIENT_VERSION` / `DSH_PRIMARY_RUNTIME` 或 `ctx.get('sharedTexture')` 命中） |
| `bootId` | string | 本 Host 进程的启动身份（`randomUUID()`，每次 `apply` 一个） |
| `seq` | number | 当前事件流最高序号（环形缓冲内的 `seq` 单调递增，重启归零但 `bootId` 变化） |
| `pendingCount` | number | 当前活跃的阻塞类通知数（`approval` / `choice` / `input`） |
| `faults` | string[] | 非致命故障码去重列表：`settings_corrupt_json`、`settings_invalid_schema`、`settings_unreadable`、`goal_backfill_timeout`、`goal_backfill_unreadable` |
| `hostVersion` | string \| null | 运行中的 DSH 宿主版本，取自 `ctx.get('profileContext')?.runtimeVersion`；任何异常路径回 `null` |
| `supportedHosts` | string[] | 本插件已验证的宿主版本（`SUPPORTED_HOSTS`，当前 `['0.4.0-rc.1']`） |

`hostVersion` 为 `null` 时客户端不做未知宿主判断（安全默认）；`supportedHosts` 来自 `lib/shared/constants.js` 的单一真源，`scripts/hosts.mjs` 再导出同一数组。

## GET / POST /settings

`GET` 返回内存中的当前设置克隆（每次都是新对象，调用方改不到内部状态）。`POST` 接受 Settings 的任意子集作为补丁：顶层键逐个替换，`events` 只做键级合并；空对象是合法 no-op，返回当前设置。未知顶层键、未知 `events` 键、类型不符、枚举越界、`idleAwayMinutes` 不在 `0..60`、`mutedSessionIds` 超过 200 条 / 含空串或重复 / 单条超过 256 字符，都回 `422 E_INVALID_SETTINGS`，`message` 形如 `events.burst: must be a boolean` 或 `mutedSessionIds[3]: duplicate session id`。

写入在进程内写锁 `dsh-notify:settings` 下串行执行：先把完整文档写到同目录临时文件，再 `rename` 覆盖 `$DSH_HOME/dsh-notify/settings.json`，失败回 `500 E_SETTINGS_IO` 且内存状态不变。写成功后返回更新后的设置，并调用 `queue.broadcastSettings(updated)` 追加一条 `settings` 流事件（唤醒挂起的 Long-Poll）。schema 全字段与默认值见 [data-model.md](data-model.md)。

## GET /events（Long-Poll 主链）

- `after`：客户端已见过的最后一个 `seq`；缺省为 0。必须匹配 `^\d{1,15}$`，否则 `400 E_BAD_QUERY`。
- `timeout`：服务端最长挂起秒数；缺省 `25`，必须匹配 `^\d{1,6}$`，大于 25 时截断到 `LONG_POLL_MAX_SECONDS = 25`。
- `boot`：客户端游标所属的 `bootId`。若给出且与当前 `bootId` 不同，立即回 `200 { bootId, seq, pendingCount, events: [] }`——这是冷启动基线，旧进程环形缓冲里的历史事件绝不补发。`boot` 缺省视为同一启动、只认 `after`。

挂起与唤醒：环形缓冲里已有 `seq > after` 的事件时立即返回；否则挂起，直到新事件发布（返回全部 `seq > after` 的事件，升序）、`timeout` 到期（返回空 `events`）、客户端断开（`response` 关闭触发 `AbortController`，服务端清理 waiter）或路由 `dispose()`。`after` 大于当前 `seq` 时按 `seq` 截断（不会永久挂起）。每次响应都带 `{ bootId, seq, pendingCount, events }`：`seq` 是当前最高序号，`pendingCount` 含本条事件已登记的阻塞通知。

流事件只有三种 `kind`：`show`、`withdraw`、`settings`（字段见 [data-model.md](data-model.md)）。`seq` 在同一个 `bootId` 内严格递增，环形缓冲容量 `RING_CAPACITY = 100`，溢出时淘汰最旧事件；`withdraw` / `settings` 也占 `seq`。`dispose()` 后挂起请求以当前基线空事件结束。

## POST /test

发一条合成通知，`sessionId` 与 `key` 固定为 `dsh-notify-test`，`tag` 为 `dsh-notify:dsh-notify-test`，`source: 'test'`，`meta: { test: 'true' }`。合成通知绕过 Host 侧设置过滤与突发合并（`input.test === true`），这样插件详情页「插件 → `@ztqing4agents/dsh-notify` → 设置」的一键测试按钮总能看到一次真实投递路径；客户端仍会按自身设置（总开关、类型开关、完成策略、闲置判定）做投递前判定，所以测试也覆盖抑制路径。

- `kind` 必填，取值 `approval` / `completed` / `failed`，否则 `400 E_BAD_REQUEST`。
- `withdrawAfterMs` 可选，整数 `0..600000`；给出时在到期后调用 `queue.withdraw('dsh-notify-test', 'test-timeout')`。
- 响应 `200 { ok: true, seq, key, notice, tag, withdrawAfterMs }`；`withdrawAfterMs` 未给出时为 `null`。`seq` / `key` / `notice` / `tag` 取自刚发布的 `show` 事件。

## POST /presence

窗口上报自身焦点与当前会话，用于「回到会话自动撤回通知」。字段：`windowId` 缺省 `'default'`，非空字符串且 ≤ 128 字符；`focused` 缺省 `false`，必须是布尔；`activeSessionId` 缺省 `null`，`string | null`，≤ 256 字符。任一非法回 `400 E_BAD_REQUEST`。服务端最多保留 `MAX_PRESENCE_WINDOWS = 64` 个窗口，超出时淘汰最早插入的窗口。

当 `focused === true`、`activeSessionId !== null` 且当前设置 `keepOnReturn === false` 时，对 `activeSessionId` 执行 `queue.withdraw(activeSessionId, 'return')`；有活跃通知被撤下时 `withdrawn: true`，否则 `false`。响应 `200 { ok: true, windowId, focused, activeSessionId, withdrawn }`。`presence` 表只用于诊断与淘汰，不参与投递判定；`dispose()` 清空。

## POST /focus

跨平台幂等的抬窗辅助。handler 先读完并丢弃请求体（保持 keep-alive 连接可用），再调用注入的焦点服务 `raise()`；没有注入服务或服务抛错时降级为 `{ ok: true, platform, desktop, raised: false, method: 'none', reason: 'unavailable' }`。`/focus` 不再返回 501，任何平台都回 `200`。

| 平台 / 环境 | `raised` | `method` | `reason` | 行为 |
| --- | --- | --- | --- | --- |
| Windows + Desktop | `true` | `second-instance` | 无 | `spawn(process.execPath, [], { env, detached: true, stdio: 'ignore', windowsHide: true })` 后 `unref()`；子进程环境删掉 `ELECTRON_RUN_AS_NODE` 与 `ELECTRON_NO_ATTACH_CONSOLE`，让第二次启动命中 Electron 单实例锁并触发运行中实例的 `second-instance` 抬窗 |
| Windows + Desktop，spawn 抛错或无句柄 | `false` | `second-instance` | `spawn-failed` | 记一条警告，仍回 `200` |
| Windows 非 Desktop | `false` | `none` | `not-desktop` | 不 spawn |
| macOS / Linux（任意） | `false` | `renderer` | `renderer-only` | 不 spawn；由渲染层 `window.focus()` 处理 |
| 未注入焦点服务或服务抛错 | `false` | `none` | `unavailable` | 安全降级 |

响应固定包含 `ok: true`、`platform`、`desktop`、`raised`、`method`；`raised` 为 `false` 时带 `reason`。服务不 spawn 任何外部二进制，只启动宿主自身可执行文件。守卫仍先于业务执行：代理头或非法写 Origin 的请求在进入 handler 前就回 `403`。

## 生命周期与释放

`createRoutes(deps)` 返回 `{ routes, authorizeHook, dispose }`。`dispose()` 置位 `disposed`、中止全部挂起的 Long-Poll（`AbortController.abort()`）、清除 `/test` 的 `withdrawAfterMs` 定时器、清空 `presence`；此后的 `/events` 请求立即以基线空事件返回。`index.js` 在 `ctx.effect` 的清理函数里撤销全部宿主订阅与路由注册、调用 `runtime.dispose()` 与 `queue.dispose()`（取消突发窗口定时器、以 `null` 结束 waiter），并从 `appliedContexts` 移除 `ctx`，使同一上下文之后可以重新 `apply`。`apply` 中途注册失败时按相反顺序撤销已注册项后重新抛出。
