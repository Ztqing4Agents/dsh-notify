# 架构与接线

> 类型：契约
> 读者：判断「为什么这样接」、增删模块、改构建/接线/依赖，或从源码反推数据流的人
> 真源：`package.json`、`cordis.patch.yml`、`index.js`、`lib/**`、`src/client/**`、`scripts/**`、`test/**`
> 更新触发：增删模块、改构建/接线/依赖方向/数据流/测试分层时同步更新
> 规模上限：300

## 范围

两半拆分与包形态、模块边界、构建流水线、数据流、宿主槽位与样式注入、测试分层与架构红线；字段见 [data-model.md](data-model.md)，接口见 [backend-api.md](backend-api.md)，前端见 [client.md](client.md)，宿主见 [host-support.md](host-support.md)。

## 两半拆分与包形态

一个包、两半、五个导出点。Host 半部是纯数据面：Node ESM，`index.js` 与 `lib/**` 零运行时依赖，只 import `node:*` 与相对路径（R12）。
Client 半部是纯展示面：严格 TypeScript（无 `any`），由 esbuild 打成单文件 `client.js`。两半无共享模块，只经 `/api/dsh-notify/*` JSON 契约耦合；Host 不构造 `Notification`（R8），投递只在渲染层。

导出点、`dsh.bundle.patch`、`dsh.client` 与 `inject` 包名均以 `package.json` 为真源。`cordis.patch.yml` 只有一条 `insert`：`id: dsh-notify`（内部短名，也是路由前缀与 `$DSH_HOME` 状态目录名）、`name: '@ztqing4agents/dsh-notify'`。

Host 入口导出 `name`、`inject = ['webServer', 'agents', 'sessions']`、`apply(ctx, config, options)` 与默认导出。`WeakSet<ctx>` 防重入；`options` 是测试缝（以 `index.js` 的 `apply` JSDoc 为准），宿主只传 `(ctx, config)`。
订阅、路由与定时器挂在一次 `ctx.effect` 内，释放时逐一撤销并调 `menubar.dispose()` / `runtime.dispose()` / `queue.dispose()` / `unreadLedger.dispose()`。

## 模块边界与依赖方向

| 模块 | 职责 | 依赖方向 |
| --- | --- | --- |
| `index.js` | 组合根：订阅宿主事件、装配 `SessionTracker`/`NoticeQueue`、`completed` 有界补全、Goal 重启回填、注入路由 | 只依赖 `lib/**` 与 `node:*` |
| `lib/**` | `tracker`、`notices`、`unread`、`menubar`、`snippet`、`settings-store`、`focus`、`loopback`/`http`、`routes`、`shared/*` | 只依赖 `node:*` 与彼此 |
| `assets/menubar-darwin.js` | macOS 菜单栏 JXA 助手（`osascript -l JavaScript` 解释执行）；文案来自 Host 写入的 `menubar-view.json` | 只经 `lib/menubar.js` 拉起 |
| `src/client/app/**` | 组合根 `apply`、`createAppRuntime()`、`dispose()`、槽位注册、诊断全局 | 依赖 `domains/**`、`shared/**`、`host-shell/**` |
| `src/client/domains/{transport,delivery,settings}/**` | 传输（leader、bus、long-poll）、投递（notifier、gate、click、formatter、watcher）、设置页与右键静音 | 组间不互 import |
| `src/client/shared/**` | `api`、`validate`、`types`、`i18n`、`timeout`、`storage` | 无 domain 依赖 |
| `src/client/host-shell/**` | `primitives.ts` 宿主原语唯一出口；`styles.ts` 样式唯一注入器；`tokens.css` 静态参考 | 只有 `primitives.ts` import 宿主原语包 |
| `locale/{zh,en}.json` | 文案唯一真源，扁平点号键 + 顶层 `meta` 对象 | 构建期内联进 `client.js` |

`host-shell/primitives.ts` 白名单只导出 `Button`、`SegmentedControl`、`Switch`（C11）。`host-shell/styles.ts` 是唯一允许创建与挂载 `<style>` 的模块（C8 白名单）。
`tokens.css` 不被 import，只是 `.ntf_tokens` 作用域下的静态参考表（C14 校验）。

## 构建流水线

`npm run build` 调 `scripts/build-client.mjs`：入口 `src/client/app/index.tsx`，`bundle`、`format: 'cjs'`、`platform: 'browser'`、`target: 'es2022'`、`jsx: 'automatic'`。
`external` 恰为 `react`、`react/jsx-runtime`、`@deepseek-ai/dsh-client-ui-primitives/client`；`.json`/`.css` 当文本内联；`minifyWhitespace`/`minifySyntax` 开但标识符不重命名。
输出套 `window.__ModuleLoader__.load({ id, factory })` 外壳，不内嵌 React。

脚本连续构建两次并逐字节比对；`check-client.mjs` 再比入库 `client.js` 与重建结果，并守卫输入集合（只许 `src/client/**` 与 `locale/*.json`）。
bundle 另检黑名单：`node:` 内建、`eval`、`new Function`、`innerHTML`、`dangerouslySetInnerHTML`、`MutationObserver`、`setInterval`、DOM 查询、直接 `new Notification`、`icon:` 键。改 `src/client/**` 或 `locale/*.json` 后须重跑 `npm run build`。

`npm run check` 的串联顺序以 `package.json` 的 `scripts.check` 为准：`check:syntax`（`node --check`）、`check:hosts`（`engines.dsh` 与 `scripts/hosts.mjs` 一致）、`check:tokens`（`tokens.css`）、`check:types`（两份 tsconfig）等。

## 数据流

```text
agents.list / agent/created / agent/status / agent/disposed
session/event（approval、tool、goal、turn/end）
user-questions/request（prepend + global 只读旁路）
  ▼ SessionTracker（纯状态机）→ TrackerEffect { type: 'show' | 'withdraw', … }
  ▼ index.js deliver()：completed 先做有界补全（ENRICH_TIMEOUT_MS）；高优同步发布
  ▼ NoticeQueue：设置过滤 → 单会话 tag dsh-notify:<sessionId> → 突发合并 → 环形缓冲 → seq 递增
  ▼ GET /api/dsh-notify/events（Long-Poll）或 GET /health（基线 bootId + seq）
  ▼ Client longpoll.ts（仅 Leader）→ runtime.ts handleEvent() → AttentionGate / Formatter / Notifier
  ▼ BroadcastChannel('dsh-notify-bus')：state / notification-shown / notification-withdrawn / settings 扇出
```

反向链路两条：`POST /presence`（焦点 / 当前会话变化上报，触发 `withdraw('return')` 与未读聚焦清零；`locale` 变化经 `onLocaleChange` 热更新菜单栏文案）与 `POST /settings`（写盘并 `broadcastSettings`，Long-Poll 立即推 `settings` 给所有窗口，并同步未读账本与菜单栏）。
双开关在此解耦：`enabled` 只作用于弹窗，`menubarEnabled` 独立作用于菜单栏助手与未读账本（见 [data-model.md](data-model.md) Settings 节）；`syncMenubarFromSettings` 只在 `menubarEnabled === false` 时清空账本。
Client 切回会话时还先在本地 `notifier.close(key)`，Host 的 `withdraw` 到达后再关一次，幂等。

## macOS 菜单栏助手生命周期

`index.js` 在 `createRoutes` 后建 `lib/menubar.js` 控制器：仅 `platform === 'darwin'`、`settings.menubarEnabled === true` 且 `DSH_NOTIFY_NO_MENUBAR !== '1'` 时拉起子进程，否则不 spawn（隔离开关不改设置默认值）。
子进程命令为 `/usr/bin/osascript -l JavaScript <assets/menubar-darwin.js> <view.json> <hostPid> <instanceId>`（`stdio: ['ignore','pipe','pipe']`），view 文件在 `$DSH_HOME/dsh-notify/menubar-view.json`。

- **Host → 助手**：`view.json` 以 `writeFileAtomic` 原子替换（临时文件 + `rename`），200 ms 节流合并、只落最新快照，失败记 warn；文案由 `lib/menubar.js` 从 `locale/{zh,en}.json` 生成并随 `privacyMode` 置空标题；字段与交互语义见 [data-model.md](data-model.md) 的「菜单栏视图」节。
- **竞态隔离**：view 带 `instanceId`（每次启动新的 8 位随机串，同值作助手第三个参数）；启动先等在途 quit 视图与视图写落盘、写入非 quit 新视图后再 spawn；旧助手读到别的 `instanceId` 的视图即退场，quit 视图只对同名实例生效（消除停启竞态与双图标）。
- **助手 → Host**：每完成一个动作向 stdout 写一行 JSON `{"action":"<key>"}`，Host 用 readline 逐行解析并分发：`show-app`（`/usr/bin/open dsh://open`，并清测试会话未读）、`open:<sessionId>`（`dsh://open` + `queue.focusSession()` 下发 `focus` + 清该会话未读）、`mark-all-read`（清空账本）、`toggle-enabled`（翻转 `settings.enabled` 并广播 `settings`）；stderr 按块截断记 warn。
- **防孤儿**：助手用 `app.run()` 原生事件循环，NSTimer 每 500 ms 用 `$.kill(hostPid, 0)` 查宿主存活，宿主消失即 `terminate`；`stop()` / `setEnabled(false)` / `dispose()` 先写 `{ ...view, instanceId, quit: true }`，助手读到（身份匹配或无名）后 `removeStatusItem` 并 `app.terminate` 自行退出（启动时读到残留 quit 视图不退出），Host 等子进程 `exit` / `close`，超过 `quitGraceMs`（默认 800 ms）才兜底 `kill('SIGTERM')`；主动停止的退出不计崩溃、不重试。
- **异常退出**：线性退避重启，最多 5 次后熔断降级（记 `menubar_crashed` 故障），此后不再 spawn；`code 0` 不算崩溃，稳定运行后退出重置计数。

## 宿主槽位接线与样式注入

Client 的 `apply(ctx)` 建运行时、注入样式，再经 `ctx.slots.inject(name, () => ctx.slots.register(...))` 注册两个槽位：`plugins.bundle.config`（设置页）与 Legacy `sidebar.workspaces.session.menu.item`（会话右键静音）。
每个注册包在 `try/catch` 中，宿主未声明槽位时该座位缺席，不影响其余功能；Cordis 注入 `inject = ['uiSession', 'uiWorkspace', 'locale', 'slots']`；槽位的宿主声明与约束见 [host-support.md](host-support.md)。

样式只有一条注入路径：`settings.css` 构建期文本内联，`host-shell/styles.ts` 用 `document.createElement('style')` 建 `<style data-plugin-css="dsh-notify/client.css">` 并 `head.appendChild`，模块级标志保证幂等。
不调 `querySelector` 去重、不触碰宿主节点；类名以 `ntf_` 开头，颜色只引宿主 token、暗色由宿主切换，不写颜色字面量、不用 `!important`、不定义同名 token；`tokens.css` 只作静态参考，前缀与暗色选择器见 [host-support.md](host-support.md)。

## 测试分层与门禁

| 层 | 位置 | 说明 |
| --- | --- | --- |
| 纯函数 | `test/unit/*` | lib/** 各模块；时钟 / 定时器与 spawn / fs 注入 |
| 路由 | `test/routes/*` | 临时 `DSH_HOME` + 假请求：守卫、405、Long-Poll、settings 原子写、补全回填、菜单栏隔离 |
| 客户端 | `test/client/*` | `renderToStaticMarkup` SSR 组件树；runtime/transport/delivery 单测直接 import `.ts` |
| 契约 | `test/contracts/*` | bundle 与 CSS 契约、文档与发布门禁、`host-drift` 分级、`check-version`、`release-body` |
| 实机脚本 | `scripts/verify-phase1/2/4.mjs`、`test-compat.mjs` | 隔离 `DSH_HOME` + 真实宿主 + CDP |

`npm test` 由 `scripts/run-tests.mjs` 收集 `test/**/*.test.{js,mjs}` 后交给 `node --test`。真实宿主检查（`verify-phase*`、`test:compat`、`check:host-drift`）不进 `npm run check`：CI 无 `app.asar` 时 SKIP 并 exit 3。

## 架构红线与执行面

红线正文以 [AGENTS.md](../../AGENTS.md) 的「硬约束」为准，这里只列守护面：

- `AGENTS.md 硬约束 1`（不传 `icon`）：`check:client` C6 静态检查，bundle 黑名单扫 `icon:`，自动化 N1 实机核对 `options.icon === undefined`。
- `AGENTS.md 硬约束 2`（不引入外部二进制助手）：`check:arch` R11 拦截外部助手名（`swift`/`powershell`/`pwsh`/`osascript`/`dbus-next`/`terminal-notifier`）。
  唯一豁免是 `lib/menubar.js` 的 `osascript` 字面量（系统自带解释器跑随包 JXA 脚本），其余文件仍禁。`lib/focus.js` 在 Windows 只 spawn `process.execPath`，macOS 只 spawn `/usr/bin/open`。
- `AGENTS.md 硬约束 3`（不碰宿主 DOM）：`check:arch` R7、`check:client` C4/C8 拦截；UI 只走宿主标准槽位并复用宿主原语。
- `AGENTS.md 硬约束 4`（源码无硬编码）：`check:arch` R1–R5、`check:client` C1–C5、`check:i18n` 拦截。
- `AGENTS.md 硬约束 5`（本地存储容错）：`check:client` C9 查 `try { … }`，Promise 另有 `.catch`，降级不影响核心提醒。
- 不出现 `setInterval`（C7 与 bundle 黑名单）；闲置判定在事件到达时按需计算，无后台轮询；`lib/shared/*` 只依赖 `node:*` 与彼此；`src/client/**` 不出现 `react-dom`、不直接 import 宿主原语包。

## 验收

- `npm run build` 退出 0（两次构建逐字节一致）；`npm run check`、`npm test` 退出 0。
- `node scripts/test-compat.mjs --host 0.4.1-alpha.2` 与 `node scripts/verify-phase4.mjs` 退出 0。
- 构建后 `git diff --exit-code -- client.js` 为空，入库产物与源码一致。
- 打开插件详情页，单页四卡片（桌面通知 / 菜单栏 / 提醒规则 / 开发者模式）与恢复默认页脚渲染完整；全局设置弹窗侧栏无本插件分区。
