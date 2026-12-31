# 架构与接线

> 类型：契约
> 读者：判断「为什么这样接」、增删模块、改构建 / 接线 / 依赖，或从源码反推数据流的人
> 真源：`package.json`、`cordis.patch.yml`、`index.js`、`lib/**`、`src/client/**`、`scripts/build-client.mjs`、`scripts/check-*.mjs`、`test/**`
> 更新触发：增删模块、更换构建方式、改依赖方向或宿主槽位接线、改数据流或测试分层时同步更新本文件
> 规模上限：300

## 范围

两半拆分与包形态、模块边界、构建流水线、数据流、宿主槽位接线与样式注入、测试分层与架构红线。类型与字段见 [data-model.md](data-model.md)，接口与守卫见 [backend-api.md](backend-api.md)，前端行为见 [client.md](client.md)，宿主版本与发布门禁见 [host-support.md](host-support.md)。

## 两半拆分与包形态

一个包、两半、五个导出点。Host 半部是纯数据面：Node ESM（`"type": "module"`），`index.js` 与 `lib/**` 零运行时依赖，只允许 import `node:*` 与包内相对路径（`check:arch` R12）。Client 半部是纯展示面：严格 TypeScript（`src/client/**`，`allowJs: false`、无 `any`），由 esbuild 打成单文件 `client.js` 并入库。两半没有共享模块，只通过 `/api/dsh-notify/*` 的 JSON 契约耦合；Host 从不构造 `Notification`（R8），投递只发生在渲染层。

导出点、`dsh.bundle.patch`、`dsh.client` 的 `platform: 'web'`、`immediately: true` 与四个宿主客户端 `inject` 包名都以 `package.json` 为真源。`cordis.patch.yml` 只有一条 `insert`：`id: dsh-notify`（内部短名，同时是路由前缀与 `$DSH_HOME` 下的状态目录名）、`name: '@ztqing4agents/dsh-notify'`。

Host 入口导出 `name = 'dsh-notify'`、`inject = ['webServer', 'agents', 'sessions']`、`apply(ctx, config, options)` 与默认导出。`WeakSet<ctx>` 防止同一上下文重入；`options` 是测试缝（`enrichTimeoutMs`、`goalBackfillLimit`、`goalBackfillTimeoutMs`、`bodyTimeoutMs`、`focus`、`platform`、`menubar`），宿主只传 `(ctx, config)`。
订阅、路由与定时器挂在一次 `ctx.effect` 内，释放时逐一撤销并调用 `menubar.dispose()`、`runtime.dispose()`、`queue.dispose()` 与 `unreadLedger.dispose()`。

## 模块边界与依赖方向

| 模块 | 职责 | 依赖方向 |
| --- | --- | --- |
| `index.js` | 组合根：订阅宿主事件、装配 `SessionTracker` 与 `NoticeQueue`、`completed` 有界补全、Goal 重启回填、注入路由 | 只依赖 `lib/**` 与 `node:*` |
| `lib/**` | `tracker` 状态机、`notices` 队列与环形缓冲、`unread` 未读会话账本、`menubar` macOS 菜单栏控制器、`snippet` 摘要清洗、`settings-store` 校验与原子写、`focus` 抬窗、`loopback` / `http` 请求围栏、`routes` 装配、`shared/*` 常量与写锁 | 只依赖 `node:*` 与彼此 |
| `assets/menubar-darwin.js` | macOS 菜单栏 JXA 助手（`osascript -l JavaScript` 解释执行，非 ES module，无编译产物）；文案全部来自 Host 写入的 `menubar-view.json` | 只经 `lib/menubar.js` 拉起 |
| `src/client/app/**` | 组合根 `apply`、`createAppRuntime()`、`dispose()`、槽位注册、诊断全局 | 依赖 `domains/**`、`shared/**`、`host-shell/**` |
| `src/client/domains/{transport,delivery,settings}/**` | 传输（leader、bus、long-poll）、投递（notifier、gate、audio、badge、click、formatter、watcher）、设置页与右键静音 | 三组领域互不 import 内部模块 |
| `src/client/shared/**` | `api`、`validate`、`types`、`i18n`、`timeout`、`storage` | 无 domain 依赖 |
| `src/client/host-shell/**` | `primitives.ts` 宿主原语唯一出口；`styles.ts` 样式唯一注入器；`tokens.css` 静态参考表 | 只有 `primitives.ts` import 宿主原语包 |
| `locale/{zh,en}.json` | 文案唯一真源，单层扁平点号键 | 构建期内联进 `client.js` |

`host-shell/primitives.ts` 白名单只导出 `Button`、`Input`、`SegmentedControl`、`Switch`，业务文件一律从它 import（`check:client` C11）。`host-shell/styles.ts` 是唯一允许创建与挂载 `<style>` 的模块（C8 白名单），其余模块不得查询或改写宿主 DOM。`tokens.css` 不被 import，只是 `.ntf_tokens` 作用域下的静态参考表（C14 校验其与 `scripts/sync-host-tokens.mjs` 输出一致）。

## 构建流水线

`npm run build` 调用 `scripts/build-client.mjs`：入口 `src/client/app/index.tsx`，`bundle`、`format: 'cjs'`、`platform: 'browser'`、`target: 'es2022'`、`jsx: 'automatic'`；`external` 恰为 `react`、`react/jsx-runtime`、`@deepseek-ai/dsh-client-ui-primitives/client`；`.json` 与 `.css` 当文本内联；`minifyWhitespace` 与 `minifySyntax` 打开但标识符不重命名。
输出套 `window.__ModuleLoader__.load({ id: 包名, factory })` 外壳，`require` 只出现三个 external，不内嵌 React。

脚本连续构建两次并逐字节比对；`check-client.mjs` 再把入库 `client.js` 与重建结果逐字节比对，并守卫 esbuild 输入集合（只允许 `src/client/**` 与 `locale/*.json`）。bundle 文本另有黑名单：`node:` 内建、`eval`、`new Function`、`innerHTML`、`dangerouslySetInnerHTML`、`MutationObserver`、`setInterval`、DOM 查询、直接 `new Notification`、`icon:` 键。改 `src/client/**` 或 `locale/*.json` 后必须重跑 `npm run build`。

`npm run check` 的串联顺序以 `package.json` 的 `scripts.check` 为准（`check:syntax` → `check:hosts` → `check:arch` → `check:client` → `check:i18n` → `check:docs:standards` → `check:tokens` → `check:types`）；`check:syntax` 跑 `node --check`，`check:hosts` 校验 `engines.dsh` 与 `scripts/hosts.mjs` 的 `peerRange` / `supportedHosts` 一致，`check:tokens` 校验 `tokens.css` 与基线一致，`check:types` 跑两份 tsconfig。

## 数据流

```text
ctx.agents.list() / agent/created / agent/status / agent/disposed
session/event（approval/asked|decided、tool/call|result、goal/change、turn/end）
user-questions/request（prepend + global 只读旁路）
        │
        ▼
SessionTracker（纯状态机）──► TrackerEffect { type: 'show' | 'withdraw', … }
        │
        ▼
index.js deliver()：completed 先做有界补全（ENRICH_TIMEOUT_MS）；高优同步发布
        │
        ▼
NoticeQueue：设置过滤 → 单会话 tag dsh-notify:<sessionId> → 突发合并 → 环形缓冲 → seq 递增
        │
        ▼
GET /api/dsh-notify/events（Long-Poll）或 GET /health（基线 bootId + seq）
        │
        ▼
Client longpoll.ts（仅 Leader）──► runtime.ts handleEvent()
        ├─ AttentionGate / Formatter / Notifier / Audio / AppBadge
        ▼
BroadcastChannel('dsh-notify-bus')：state / notification-shown / notification-withdrawn / settings 扇出
```

反向链路有两条：`POST /presence`（窗口焦点或当前会话变化时上报；`focused && activeSessionId && keepOnReturn === false` 时 Host 对对应会话执行 `withdraw('return')`，并同步触发未读账本的聚焦清零）与 `POST /settings`（校验通过后写盘并 `broadcastSettings`，Long-Poll 立即把 `settings` 事件推给所有窗口；同时同步未读账本与菜单栏）。Client 侧切回会话时还会先在本地 `notifier.close(key)`，Host 的 `withdraw` 到达后再关一次，幂等。

## macOS 菜单栏助手生命周期

`index.js` 在 `createRoutes` 之后创建 `lib/menubar.js` 的控制器：仅 `platform === 'darwin'` 且 `settings.menubarEnabled === true` 时拉起子进程，其余情况完全不 spawn。子进程命令为 `/usr/bin/osascript -l JavaScript <assets/menubar-darwin.js> <view.json> <hostPid>`（`stdio: ['ignore','pipe','pipe']`），view 文件在 `$DSH_HOME/dsh-notify/menubar-view.json`。

- Host → 助手：`view.json` 以 `writeFileAtomic` 原子替换（临时文件 + `rename`），写入按 200 ms 节流合并，只落最新快照；失败记 warn 等下次刷新。全部文案（状态行、菜单项、类型标签）由 `lib/menubar.js` 从 `locale/{zh,en}.json` 生成并随 `privacyMode` 置空标题。
- 助手 → Host：助手每完成一个点击/菜单动作就向 stdout 写一行 JSON（`{"action":"<key>"}` 后跟换行）；Host 用 readline 逐行解析并分发四个动作：`show-app`（`/usr/bin/open dsh://open`）、`open:<sessionId>`（`dsh://open` + `queue.focusSession()` 下发 `focus` 事件 + 清除该会话未读）、`mark-all-read`（清空账本）、`toggle-enabled`（经 settings store 翻转 `settings.enabled` 并广播 `settings` 事件）。stderr 按块截断记入 warn，不静默吞掉 JXA 报错。
- 交互：状态栏按钮不常驻菜单——左键直接 `show-app`，右键（或 Control + 左键）用 `popUpStatusItemMenu` 弹菜单；菜单项通过 `representedObject` 携带动作键；状态项使用内联的官方鲸鱼轮廓（CoreGraphics：`CGPath` + `CGBitmapContext` 渲染 1x/2x template `NSImage`），浅/深色菜单栏自动反色。
- 防孤儿：助手用 `app.run()` 原生事件循环，NSTimer 每 500 ms 用 `$.kill(hostPid, 0)` 检查宿主存活，宿主消失即 `terminate`；`stop()` / `dispose()` 直接 `kill('SIGTERM')`。
- 异常退出：线性退避重启，最多 5 次后熔断降级（记录 `menubar_crashed` 故障意图），此后不再 spawn；`code 0` 的正常退出不算崩溃。

## 宿主槽位接线与样式注入

Client 的 `apply(ctx)` 创建运行时、注入样式，再通过 `ctx.slots.inject(name, () => ctx.slots.register(...))` 注册两个槽位：`plugins.bundle.config` 用于设置页、Legacy `sidebar.workspaces.session.menu.item` 用于会话右键静音；每个注册都包在 `try/catch` 中，宿主未声明槽位时该座位缺席，不影响其余功能。运行时 Cordis 注入声明为 `inject = ['uiSession', 'uiWorkspace', 'locale', 'slots']`。两个槽位的宿主声明、注册键与约束见 [host-support.md](host-support.md)。

样式只有一条注入路径：`settings.css` 在构建期以文本内联，`host-shell/styles.ts` 用 `document.createElement('style')` 创建 `<style data-plugin-css="dsh-notify/client.css">` 并 `head.appendChild`，模块级标志保证幂等，不调用 `querySelector` 去重，也不触碰任何宿主节点。所有类名以 `ntf_` 开头，颜色只引用宿主 token、暗色由宿主切换，不写颜色字面量、不用 `!important`、不定义同名 token；`tokens.css` 只作静态参考，不参与样式级联，token 前缀与暗色选择器见 [host-support.md](host-support.md)。

## 测试分层与门禁

| 层 | 位置 | 说明 |
| --- | --- | --- |
| 纯函数 | `test/unit/*` | tracker、notices、unread、menubar、snippet、settings-store、focus、loopback、http；时钟 / 定时器与 spawn / fs 注入 |
| 路由 | `test/routes/*` | 临时 `DSH_HOME` + 假请求：守卫顺序、405、Long-Poll 挂起与唤醒、settings 原子写、补全与回填 |
| 客户端 | `test/client/*` | `renderToStaticMarkup` SSR 组件树；runtime / transport / delivery 单测直接 import `.ts` |
| 契约 | `test/contracts/*` | bundle 与 CSS 契约、文档与发布门禁、`host-drift` 分级、`check-version` 与 `release-body` |
| 实机脚本 | `scripts/verify-phase1.mjs`、`verify-phase2.mjs`、`verify-phase4.mjs`、`test-compat.mjs` | 隔离 `DSH_HOME` + 真实宿主 + CDP |

`npm test` 由 `scripts/run-tests.mjs` 收集 `test/**/*.test.js` 与 `test/**/*.test.mjs`，排序后交给 `node --test`。需要真实宿主的检查（`verify-phase*`、`test:compat`、`check:host-drift`）不串入 `npm run check`：CI 没有 `app.asar`，`check:host-drift` 缺 asar 时打印 SKIP 并 exit 3。

## 架构红线与执行面

红线正文以 [AGENTS.md](../../AGENTS.md) 的「硬约束」为准，这里只列守护面：

- `AGENTS.md 硬约束 1`（不传 `icon`）：`check:client` C6 静态检查源码，bundle 黑名单扫描 `icon:`，自动化断言 N1 在实机核对 `options.icon === undefined`。
- `AGENTS.md 硬约束 2`（不引入外部二进制助手）：`check:arch` R11 拦截外部助手名（`swift`、`powershell`、`pwsh`、`osascript`、`dbus-next`、`terminal-notifier`）；唯一豁免是 `lib/menubar.js` 对 `osascript` 字面量的使用（macOS 系统自带解释器运行随包的 JXA 脚本，无编译产物、无第三方二进制），其余文件仍严格禁用。`lib/focus.js` 在 Windows 只 spawn 宿主自身 `process.execPath`，在 macOS 只 spawn 系统 `/usr/bin/open`。
- `AGENTS.md 硬约束 3`（不碰宿主 DOM）：`check:arch` R7、`check:client` C4 / C8 拦截；UI 只走宿主标准槽位并复用宿主原语。
- `AGENTS.md 硬约束 4`（源码无硬编码）：`check:arch` R1–R5、`check:client` C1–C5、`check:i18n` 共同拦截。
- `AGENTS.md 硬约束 5`（存储与角标容错）：`check:client` C9 检查 `try { … }`，Promise 另有 `.catch`，降级不影响核心提醒。
- 不出现 `setInterval`（`check:client` C7 与 bundle 黑名单）；闲置判定在事件到达时按需计算，没有后台轮询定时器；`lib/shared/*` 只依赖 `node:*` 与彼此；`src/client/**` 不出现 `react-dom`、不直接 import 宿主原语包。

## 验收

- `npm run build` 退出 0，且连续两次构建逐字节一致。
- `npm run check` 退出 0（全部静态门禁通过）。
- `npm test` 退出 0。
- `node scripts/test-compat.mjs --host 0.4.0-rc.1` 退出 0；`node scripts/verify-phase4.mjs` 退出 0。
- 构建后 `git diff --exit-code -- client.js` 为空，说明入库产物与源码一致。
- 打开插件详情页，设置分组渲染完整；全局设置弹窗侧栏不出现本插件分区。
