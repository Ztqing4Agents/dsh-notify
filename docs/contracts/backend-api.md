# 后端接口：路由、守卫与错误码

> 类型：契约
> 读者：加改路由、参数校验、错误码、请求围栏、Long-Poll 语义或 settings 持久化的人
> 真源：`lib/routes.js`、`lib/loopback.js`、`lib/http.js`、`lib/shared/{errors,constants}.js`、`lib/settings-store.js`、`lib/focus.js`、`lib/notices.js`、`test/routes/**`
> 更新触发：改路由表、守卫顺序、状态码、请求 / 响应字段、Long-Poll 语义或错误码时同步更新本文件
> 规模上限：300

## 范围

Host 半部的 HTTP 接口：路由、鉴权模型、守卫顺序、六个端点、错误信封与错误码；字段见 [data-model.md](data-model.md)，客户端见 [client.md](client.md)。

## 路由清单

全部路由挂在 `/api/dsh-notify` 前缀下，`kind: 'exact'`、`auth: 'anonymous'`，每个精确路径只注册一个 handler；同一路径的 GET 与 POST 在 handler 内按 `request.method` 分派，未声明方法回 `405` 带 `Allow`。

路径真源是 `lib/shared/constants.js` 的 `ROUTES`（六条路径）；`lib/routes.js` 重新导出，客户端 `api.ts` 的 `API_BASE` 与各方法路径与之逐字一致；响应形状见 `src/client/shared/types.ts`（指针见 [data-model.md](data-model.md)）。

## 鉴权模型与守卫

宿主路由默认 `auth: 'required'`（无 live Peer 签名 cookie 回 401/503）；`auth: 'anonymous'` 只跳过 Peer 检查，宿主 `dsh-client-connection` 的同源围栏仍生效。
本插件全部路由用 `auth: 'anonymous'`，并在 `ctx.effect` 内以 `{ prepend: true }` 注册 `webserver/authorize` 监听：仅当策略 `anonymous`、传输 http、路径为 `/api/dsh-notify` 或 `/api/dsh-notify/*` 时返回 `{ kind: 'allow' }`（`dsh-app://app` 写请求不先被同源围栏拒掉）。

真正授权由每个 handler 第一句执行的 `checkRequest(request, { mutating })` 完成，顺序固定：

1. **回环 socket**：`remoteAddress` 必须是 `127.0.0.0/8`、`::1` 或 `::ffff:127.x`，否则 `403 E_FORBIDDEN`。
2. **代理头**：带 `X-Forwarded-For` 或 `CF-Connecting-IP` 一律 `403 E_FORBIDDEN`。
3. **Host 头**：`Host` 缺省放行；存在时须解析为回环主机名（`localhost`、`[::1]`、`127/8`），否则 `403`。
4. **跨站标记**：`Sec-Fetch-Site: cross-site` 拒绝，`403`。
5. **写路由 Origin**：仅对写方法检查。`Origin` 缺省放行（Desktop forwarder 会剥离）；存在时须为 `dsh-app://app`，或 `http:` 且主机为回环（`127.0.0.1` / `localhost` / `[::1]`，可带端口，无路径 / 查询 / 片段）；`null`、`https://` 回环、其它主机一律 `403`。
6. **方法判定**：路径匹配但方法未声明时回 `405`，`Allow` 头列出声明的方法，错误码 `E_METHOD_NOT_ALLOWED`。
7. **业务 handler**：`RouteError` 按 `ERROR_STATUS` 映射状态码；未知异常记警告并回 `500 E_INTERNAL`。

## 通用约定与错误信封

请求体是 JSON，上限 `MAX_BODY_BYTES`、读取超时 `BODY_READ_TIMEOUT_MS`；非 JSON、超限或超时分别映射 `E_BAD_REQUEST`、`E_PAYLOAD_TOO_LARGE`、`E_REQUEST_TIMEOUT`。写路由要求请求体是普通对象；成功响应是裸 JSON 对象（部分带 `ok: true`）；失败响应统一为 `{ "ok": false, "error": { "code": "E_…", "message": "英文开发说明" } }`。
错误码与 HTTP 状态的映射以 `lib/shared/errors.js` 的 `ERROR_STATUS` 为真源，不在此抄全表；`message` 是给日志与测试的英文说明，用户文案只在 `locale/{zh,en}.json`。

## GET /health

返回运行时只读快照（客户端冷启动基线与未知宿主自检数据源）。字段以 `HealthResponse` 为准：`ok` 恒 `true`，`version` 取 `package.json`，`platform` 为 `process.platform`，`desktop` 表示 DSH Desktop 外壳，`bootId` 每次 `apply` 生成 `randomUUID()`，`seq` 为事件流最高序号，`pendingCount` 为活跃阻塞通知数，`faults` 为非致命故障码去重列表。

`hostVersion` 取自 `ctx.get('profileContext')?.runtimeVersion`，异常时 `null`（客户端此时不做未知宿主判断）；`supportedHosts` 来自 `lib/shared/constants.js` 的 `SUPPORTED_HOSTS`（`scripts/hosts.mjs` 再导出）。

`menubar` 是菜单栏状态 `{ supported, enabled, active, unreadCount }`：`supported` 恒为 `platform === 'darwin'`，`enabled` 取 `settings.menubarEnabled`，`active` 表示助手子进程在运行，`unreadCount` 为未读会话数；未注入 getter 时回退为 `{ supported: platform === 'darwin', enabled: false, active: false, unreadCount: 账本计数 }`。

`mutedSessionTitles` 是可选只读字段 `Record<string, string>`：`index.js` 注入 `resolveSessionTitles`，借 `createSessionTitleResolver`（正向缓存 + 单飞）与 `sessionQuery` 反查 `mutedSessionIds` 的标题，500 ms/条、并发 4、最多 32 个；查不到省略，`GET /settings` 仍只存 ID 数组。

`mutedSessionWorkspaces` 同为可选只读字段 `Record<string, string>`：`index.js` 注入同步 `resolveSessionWorkspaces`，经宿主 `ctx.workspaceRegistry.resolveBySession` 取工作区 `title`（空则取 `environments.mainDirectory(defaultEnvironmentId)` 的 basename），无该服务或查不到静默跳过；`settings.muteEnabled === false` 时标题与工作区两个反查都跳过，`mutedSessionIds` 原样保留。

## GET / POST /settings

`GET` 返回当前设置克隆；`POST` 接受 Settings 任意子集补丁：顶层键逐个替换，`events` 只做键级合并，空对象是合法 no-op。未知顶层键 / 未知 `events` 键 / 类型不符 / 枚举越界 / 数值或列表越界都回 `422 E_INVALID_SETTINGS`，`message` 指明违规键；校验边界以 `lib/settings-store.js` 的 schema 为准。
`DEPRECATED_KEYS` 的剥离规则见 [data-model.md](data-model.md) 的 Settings 节；旧客户端提交 `soundMode` / `badgeEnabled` 回 `200` 且回包不含它们，其余未知键仍 `422`。

持久化、写锁与原子写语义见 [data-model.md](data-model.md) 的 Settings 节；写失败回 `500 E_SETTINGS_IO` 且内存不变。写成功后返回更新后的设置，并 `queue.broadcastSettings(updated)` 追加一条 `settings` 流事件（唤醒挂起的 Long-Poll）。
写成功还会先调用注入的 `onSettingsUpdated(updated)`：`muteEnabled !== false` 时清空 `mutedSessionIds` 对应未读（关闭时不清），`menubarEnabled === false` 时清空全部未读（`clearWhenDisabled`），并把 `menubarEnabled` / `privacyMode` / `enabled` 与菜单栏两项同步到控制器（含 start/stop）；`enabled` 只影响弹窗与菜单栏暂停项，不清空未读账本。

## GET /events（Long-Poll 主链）

- `after`：已见过的最后一个 `seq`，缺省 0，须匹配 `^\d{1,15}$`，否则 `400 E_BAD_QUERY`。
- `timeout`：最长挂起秒数，缺省 `LONG_POLL_DEFAULT_SECONDS`，须匹配 `^\d{1,6}$`，超过 `LONG_POLL_MAX_SECONDS` 截断。
- `boot`：游标所属的 `bootId`；给出且与当前不同时立即回 `200 { bootId, seq, pendingCount, events: [] }`（冷启动基线，旧进程历史绝不补发），缺省视为同一启动、只认 `after`。

挂起与唤醒：已有 `seq > after` 时立即返回；否则挂起到新事件发布（返回全部 `seq > after` 的事件，升序）、`timeout` 到期（空 `events`）、客户端断开或 `dispose()`；`after` 大于当前 `seq` 时按 `seq` 截断。
每次响应都带 `{ bootId, seq, pendingCount, events }`：`seq` 是当前最高序号，`pendingCount` 含本条事件已登记的阻塞通知；事件结构与环形缓冲见 [data-model.md](data-model.md) 的 StreamEvent 节，`dispose()` 后挂起请求以当前基线空事件结束。

## POST /test

合成通知的 key/sessionId/tag/source/meta 与绕过 Host 过滤、突发合并的规则见 [data-model.md](data-model.md) 的 NoticeQueue 节；客户端仍按自身设置做投递前判定。

- `kind` 必填，取值 `approval` / `completed` / `failed`，否则 `400 E_BAD_REQUEST`；响应字段以 `TestResponse` 为准。
- `withdrawAfterMs` 可选，整数 `0..TEST_WITHDRAW_MAX_MS`；给出时到期以 `test-timeout` 撤回该通知，未给出时响应该字段为 `null`。
- 响应的 `seq` / `key` / `notice` / `tag` 取自刚发布的 `show` 事件。
- 本地化测试标题在发布前解析：`testTitle` 回调（`index.js` 注入 `menubar.testTitle`）非空时作为 `sessionTitle` 传给 `queue.show`，桌面通知与诊断「最近一次投递」因此显示「<类型> · 测试通知」。
- 真实写入菜单栏账本：`unreadLedger` 已注入且 `settings.menubarEnabled !== false` 时，`/test` 同步 `unreadLedger.markUnread({ sessionId: TEST_SESSION_ID, kind, title })`（`title` 即上述标题），`withdrawAfterMs` 到期撤通知时同步 `clearOnFocus(TEST_SESSION_ID)`；菜单栏 `open:<sessionId>` 对测试会话只清账本并唤起 DSH、不广播 `focus` 流事件，`show-app` 也清该条目。

## POST /presence

窗口上报焦点与当前会话，用于「回到会话自动撤回通知」。`windowId` 缺省 `'default'`（非空串，≤ 128 字符），`focused` 缺省 `false`（布尔），`activeSessionId` 缺省 `null`（`string | null`，≤ 256 字符），任一非法回 `400 E_BAD_REQUEST`；服务端最多保留 `MAX_PRESENCE_WINDOWS` 个窗口，超出淘汰最早插入者。

可选 `locale` 只接受 `'zh'` / `'en'`，缺省或其它值静默忽略、不回 400（向后兼容）；有效值与本 route 上次记录不同时（首次也算）调用注入的 `onLocaleChange(locale)`，`index.js` 借此热同步菜单栏文案。

`focused === true`、`activeSessionId !== null` 且 `keepOnReturn === false` 时，对 `activeSessionId` 执行 `queue.withdraw(activeSessionId, 'return')`，有活跃通知被撤下时 `withdrawn: true`，否则 `false`；响应以 `PresenceResponse` 为准。`presence` 表只用于诊断、淘汰与「是否正在查看该会话」判断；`dispose()` 清空。

未读账本清零：`focused === true` 且 `activeSessionId !== null` 时（注入 `unreadLedger` 才执行）按 [data-model.md](data-model.md) 未读会话账本的 `clearOnFocus` / `clearFinished` 分支处理，未聚焦上报不清零。`isViewingSession(sessionId)` 由同一 `presence` 表得出：存在 `focused === true && activeSessionId === sessionId` 的窗口。

## POST /focus

跨平台幂等的抬窗辅助。handler 调用注入的焦点服务 `raise()`；无服务或抛错时降级为 `{ ok: true, platform, desktop, raised: false, method: 'none', reason: 'unavailable' }`，任何平台都回 `200`。

| 平台 / 环境 | `raised` | `method` | `reason` | 行为 |
| --- | --- | --- | --- | --- |
| Windows + Desktop | `true` | `second-instance` | 无 | detached 启动宿主自身可执行文件命中单实例锁抬窗 |
| Windows + Desktop，spawn 失败 | `false` | `second-instance` | `spawn-failed` | 记警告，仍回 `200` |
| Windows 非 Desktop | `false` | `none` | `not-desktop` | 不 spawn |
| macOS（任意） | `true` | `dsh-url` | 无 | detached spawn `/usr/bin/open dsh://open`：`dsh` scheme 的 `open-url` 处理器对主窗口 `show()+focus()`，红叉隐藏窗口也能拉起 |
| macOS，spawn 失败 | `false` | `dsh-url` | `spawn-failed` | 记警告，仍回 `200` |
| Linux 等其它平台 | `false` | `renderer` | `renderer-only` | 不 spawn；渲染层 `window.focus()` |
| 未注入焦点服务或服务抛错 | `false` | `none` | `unavailable` | 安全降级 |

Windows 只启动宿主自身可执行文件，macOS 只调 `/usr/bin/open`，不 spawn 外部助手；`raised: false` 时响应带 `reason`。守卫先于业务：代理头或非法写 Origin 在进入 handler 前回 `403`。

## 生命周期与释放

`createRoutes(deps)` 返回 `{ routes, authorizeHook, isViewingSession, dispose }`。`dispose()` 置位 `disposed`、中止全部挂起的 Long-Poll（`AbortController.abort()`）、清除 `/test` 的 `withdrawAfterMs` 定时器、清空 `presence`；此后的 `/events` 以基线空事件返回。
`RouteDeps` 可选注入项：`unreadLedger`、`menubar`（状态 getter）、`onSettingsUpdated`、`resolveSessionTitles`、`testTitle`（`/test` 未读标题）、`onLocaleChange`（`/presence` 有效 `locale` 变化回调）。
`index.js` 侧的订阅、路由与定时器释放（`runtime.dispose()` / `queue.dispose()`、`appliedContexts` 清理与中途失败逆序撤销）见 [architecture.md](architecture.md)。

## 验收

- `npm test` 退出 0；`node scripts/verify-phase1.mjs` 退出 0。
- `node scripts/test-compat.mjs --host 0.4.1-alpha.2` 退出 0。
- 带 `X-Forwarded-For` 的请求返回 `403 E_FORBIDDEN`；`DELETE /api/dsh-notify/events` 返回 `405` 且带 `Allow`。
- `POST /api/dsh-notify/settings` 提交未知键返回 `422 E_INVALID_SETTINGS`，提交 `soundMode` 返回 `200` 且回包无该键；空对象返回当前设置；`GET /api/dsh-notify/events?boot=stale&after=0` 立即返回空 `events` 与新 `bootId`。
