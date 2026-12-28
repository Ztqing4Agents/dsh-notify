# 架构与接线

> 类型：契约
> 读者：判断「为什么这样接」、增删模块、改构建 / 接线 / 依赖，或从源码反推数据流的人
> 真源：`package.json`、`cordis.patch.yml`、`index.js`、`lib/**`、`src/client/**`、`scripts/build-client.mjs`、`scripts/check-*.mjs`、`test/**`
> 更新触发：增删模块、更换构建方式、改依赖方向或宿主槽位接线、改数据流或测试分层时同步更新本文件
> 规模上限：300

## 范围

两半拆分与包形态、模块边界与依赖方向、构建流水线、数据流、宿主槽位接线与样式注入白名单、测试分层与架构红线。类型与字段见 [data-model.md](data-model.md)，接口与守卫见 [backend-api.md](backend-api.md)，前端行为见 [client.md](client.md)，宿主版本与发布门禁见 [host-support.md](host-support.md)。

## 两半拆分与包形态

一个包、两半、五个导出点。Host 半部是纯数据面：Node ESM（`"type": "module"`），`index.js` 加 `lib/**`，零运行时 npm 依赖，只允许 import `node:*` 与包内相对路径（`check:arch` R12）。Client 半部是纯展示面：严格 TypeScript（`src/client/**`，`allowJs: false`、0 个 `any`），由 esbuild 打成单文件 `client.js` 并入库。两半之间没有共享模块，只通过 `/api/dsh-notify/*` 的 JSON 契约耦合；Host 从不构造 `Notification`（R8），投递只发生在渲染层。

| 导出点 | 值 |
| --- | --- |
| `exports["."]` | `./index.js` |
| `exports["./client"]` | `./client.js`（宿主 `clientExportOf()` 硬契约，字符串形式） |
| `exports["./package.json"]` | `./package.json` |
| `exports["./locale/*.json"]` | `./locale/*.json` |
| `dsh.bundle.patch` | `./cordis.patch.yml` |

`cordis.patch.yml` 只有一条 `insert`：`id: dsh-notify`（内部短名，同时是路由前缀与 `$DSH_HOME` 下的状态目录名）、`name: '@ztqing4agents/dsh-notify'`（模块说明符，scoped 包名）。`dsh.client` 声明 `platform: 'web'`、`immediately: true`、`inject` 四个宿主客户端包（`dsh-client-ui-session`、`dsh-client-ui-workspace`、`dsh-client-locale`、`dsh-client-ui-renderer`），它们保证 `uiSession`、`uiWorkspace`、`locale`、`slots` 在 `apply` 前就绪。

Host 入口导出 `name = 'dsh-notify'`、`inject = ['webServer', 'agents', 'sessions']`、`apply(ctx, config, options)` 与默认导出。`WeakSet<ctx>` 防止同一上下文重入；`apply` 第三参 `options` 是测试缝（`enrichTimeoutMs`、`goalBackfillLimit`、`goalBackfillTimeoutMs`、`bodyTimeoutMs`、`focus`），宿主只传 `(ctx, config)`。全部订阅、路由与定时器挂在一次 `ctx.effect` 内，释放时逐一撤销并调用 `runtime.dispose()` 与 `queue.dispose()`。

## 模块边界与依赖方向

| 模块 | 职责 | 依赖方向 |
| --- | --- | --- |
| `index.js` | 组合根：订阅宿主事件、装配 `SessionTracker` 与 `NoticeQueue`、`completed` 有界补全、Goal 重启回填、注入路由 | 只依赖 `lib/**` 与 `node:*` |
| `lib/tracker.js` | 纯状态机：把宿主事件折算为 `show` / `withdraw` 效果，不触 I/O | 无外部依赖 |
| `lib/notices.js` | `NoticeQueue`：设置过滤、单会话单通知、2 秒突发合并、环形缓冲 100、`seq` / `bootId` | 依赖 `shared/constants.js` |
| `lib/snippet.js` | 会话标题与回复摘要提取、Markdown 清洗（默认 80 字符） | 依赖 `shared/constants.js` |
| `lib/settings-store.js` | `$DSH_HOME/dsh-notify/settings.json` 的 schema 校验、默认值合并、原子写 | 依赖 `shared/{constants,errors,write-lock}.js` |
| `lib/focus.js` | `/focus` 的跨平台抬窗服务（Windows Desktop 走 Electron 单实例） | 仅 `node:child_process` |
| `lib/loopback.js`、`lib/http.js` | 回环 / 代理头 / Host / Origin 围栏；有界 JSON 读写与错误响应 | 仅 `node:*` |
| `lib/routes.js` | `/api/dsh-notify/*` 路由装配、方法分派、`webserver/authorize` 钩子 | 依赖上述 lib 模块 |
| `lib/shared/*` | `constants.js`（唯一常量源）、`errors.js`（错误码）、`write-lock.js`（进程内写锁 + 原子写） | 只依赖 `node:*` 与彼此 |
| `src/client/app/{index.tsx,runtime.ts}` | 组合根、`createAppRuntime()`、`dispose()`、槽位注册、诊断全局 | 依赖 `domains/**`、`shared/**`、`host-shell/**` |
| `src/client/domains/transport/**` | Single-Leader（`leader.ts`）、BroadcastChannel 总线（`bus.ts`）、Long-Poll（`longpoll.ts`） | 不互相引用别的 domain |
| `src/client/domains/delivery/**` | `notifier`、`attention-gate`、`audio`、`app-badge`、`click-handler`、`formatter`、`session-watcher` | 同上 |
| `src/client/domains/settings/**` | `plugins.bundle.config` 配置页与摘要、会话右键静音项、纯视图模型、`settings.css` | 同上 |
| `src/client/shared/**` | `api.ts`、`validate.ts`、`types.ts`、`i18n.ts`、`timeout.ts`、`storage.ts` | 无 domain 依赖 |
| `src/client/host-shell/{primitives.ts,styles.ts,tokens.css}` | 宿主原语唯一出口、样式唯一注入器、token 静态参考表 | `primitives.ts` 是唯一 import 宿主原语包的模块 |
| `locale/{zh,en}.json` | 文案唯一真源，单层扁平点号键，95 个键 | 构建期内联进 `client.js` |

`src/client/host-shell/primitives.ts` 白名单只导出 `Button`、`Input`、`SegmentedControl`、`Switch` 四个宿主原语；业务文件一律从它 import（`check:client` C11）。`host-shell/styles.ts` 是唯一允许调用 `document.createElement('style')`、`setAttribute`、`head.appendChild` 的模块（C8 白名单），其余模块不得查询或改写宿主 DOM。`tokens.css` 不被任何模块 import，只是 `.ntf_tokens` 作用域下的静态参考表（`check:client` C14 校验其与 `scripts/sync-host-tokens.mjs` 的输出一致）。

## 构建流水线

`npm run build` 调用 `scripts/build-client.mjs`：入口 `src/client/app/index.tsx`，`bundle`、`format: 'cjs'`、`platform: 'browser'`、`target: 'es2022'`、`jsx: 'automatic'`；`external` 恰为 `react`、`react/jsx-runtime`、`@deepseek-ai/dsh-client-ui-primitives/client`；`loader` 把 `.json` 与 `.css` 当文本内联；`minifyWhitespace` 与 `minifySyntax` 打开，但标识符不重命名（栈追踪可读）；输出套上 `window.__ModuleLoader__.load({ id: 包名, factory: (require) => … })` 外壳。当前产物 `client.js` 为 78,498 字节，`require` 只出现上述三个 external，绝不内嵌 React 实现。

构建脚本连续构建两次并逐字节比对，不一致即退出 1（时钟、绝对路径等非确定性输入会在这里暴露）。`scripts/check-client.mjs` 再把已提交的 `client.js` 与重新构建的结果逐字节比对，并读取 esbuild metafile 守卫输入集合：只允许 `src/client/**` 与 `locale/*.json`，出现 `node_modules` 输入即失败。bundle 文本另有黑名单：`node:` 内建、`eval`、`new Function`、`innerHTML`、`dangerouslySetInnerHTML`、`MutationObserver`、`setInterval`、DOM 查询、直接 `new Notification`、`icon:` 键。改 `src/client/**` 或 `locale/*.json` 后必须重跑 `npm run build`。

`npm run check` 的串联顺序：`check:syntax` → `check:hosts` → `check:arch` → `check:client` → `check:i18n` → `check:docs:standards` → `check:tokens` → `check:types`。`check:syntax` 对 `index.js`、`lib/**`、`scripts/*.mjs`、`test/**` 跑 `node --check`；`check:hosts` 校验 `engines.dsh` 与 `scripts/hosts.mjs` 的 `peerRange` / `supportedHosts` 一致；`check:tokens` 校验 `tokens.css` 与基线一致；`check:types` 跑 `tsc -p tsconfig.lib.json` 与 `tsc -p tsconfig.client.json`。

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
index.js deliver()：completed 先做有界补全（ENRICH_TIMEOUT_MS = 80ms）；高优（approval / choice / input / failed）同步发布
        │
        ▼
NoticeQueue：设置过滤 → 单会话 tag `dsh-notify:<sessionId>` → 2s 突发合并 → 环形缓冲 100 → seq 单调递增
        │
        ▼
GET /api/dsh-notify/events（Long-Poll，最长 25s）或 GET /health（基线 bootId + seq）
        │
        ▼
Client longpoll.ts（仅 Leader 窗口）──► runtime.ts handleEvent()
        │                                   │
        │                                   ├─ AttentionGate：抑制判定（suppressionReason）
        │                                   ├─ Formatter：i18n 标题 + 正文（privacyMode 置空）
        │                                   ├─ Notifier：new Notification(title, { body, tag, renotify: true, silent })（无 icon）
        │                                   ├─ Audio：soundMode = custom 时合成一次轻音
        │                                   └─ AppBadge：pendingCount → navigator.setAppBadge（try/catch）
        ▼
BroadcastChannel('dsh-notify-bus')：state / notification-shown / notification-withdrawn / settings 扇出到 Follower 窗口
```

反向链路有两条：`POST /presence`（窗口焦点或当前会话变化时上报；`focused && activeSessionId && keepOnReturn === false` 时 Host 对对应会话执行 `withdraw('return')`）与 `POST /settings`（校验通过后写盘并 `broadcastSettings`，Long-Poll 立即把 `settings` 事件推给所有窗口）。Client 侧切回会话时还会先在本地 `notifier.close(key)`，Host 的 `withdraw` 到达后再关一次，幂等。

## 宿主槽位接线与样式注入

Client 的 `apply(ctx)` 创建运行时、注入样式，再通过 `ctx.slots.inject(name, () => ctx.slots.register(...))` 注册两个原生槽位；每个注册都包在 `try/catch` 中，宿主没有声明某个槽位时该座位缺席，不影响其余功能。

| 槽位 | 注册键 / id | order | 组件 |
| --- | --- | --- | --- |
| `plugins.bundle.config` | `key: '@ztqing4agents/dsh-notify'`，`locale: 'pluginManager'` | — | `SettingsConfigView`（插件 → `@ztqing4agents/dsh-notify` → 设置；`view: 'summary' \| 'page'`） |
| `sidebar.workspaces.session.menu.item`（Legacy 外部行） | `dsh-notify:session-mute` | 500 | `SessionMenuMuteItem`（会话右键静音 / 取消静音） |

运行时 Cordis 注入声明为 `inject = ['uiSession', 'uiWorkspace', 'locale', 'slots']`。两个槽位在宿主 `0.4.0-rc.1` 的声明与约束见 [host-support.md](host-support.md)；Legacy 槽位在宿主侧没有内置注册者，occupants 为空。方案 A 已移除全局设置侧的 `settings.section` / `settings.section.icon` 注册，`settings.json` 与 `/api/dsh-notify/settings` 仍是唯一状态源。

样式只有一条注入路径：`settings.css` 在构建期以文本内联，`host-shell/styles.ts` 用 `document.createElement('style')` 创建 `<style data-plugin-css="dsh-notify/client.css">` 并 `head.appendChild`，模块级标志保证幂等，不调用 `querySelector` 去重，也不触碰任何宿主节点。所有类名以 `ntf_` 开头，颜色只引用宿主 `--dsw-*` token（light 240 / dark 238，暗色选择器 `body[data-ds-dark-theme]`），不写颜色字面量、不用 `!important`、不定义同名 token。`tokens.css` 只作静态参考，不参与样式级联。

## 测试分层与门禁

| 层 | 位置 | 说明 |
| --- | --- | --- |
| L1 纯函数 | `test/unit/*` | tracker、notices、snippet、settings-store、focus、loopback、http；不触 I/O 与时钟（时钟 / 定时器注入） |
| L2 路由 | `test/routes/*` | 临时 `DSH_HOME` + 假请求：守卫顺序、405、Long-Poll 挂起与唤醒、settings 原子写、补全与回填 |
| L3 客户端 | `test/client/*` | `renderToStaticMarkup` SSR 组件树；runtime / transport / delivery 单测直接 import `.ts`（Node 原生类型擦除） |
| 契约 | `test/contracts/*` | bundle 与 CSS 契约、文档与发布门禁、`host-drift` 分级、`check-version` 与 `release-body` |
| 实机脚本 | `scripts/verify-phase1.mjs`、`verify-phase2.mjs`、`verify-phase4.mjs`、`test-compat.mjs` | 隔离 `DSH_HOME` + 真实宿主 + CDP；`test-compat` 覆盖 H1–H12 与 N1–N6 |

`npm test` 由 `scripts/run-tests.mjs` 收集 `test/**/*.test.js` 与 `test/**/*.test.mjs`，排序后交给 `node --test`。需要真实宿主的检查（`verify-phase*`、`test:compat`、`check:host-drift`）不串入 `npm run check`：CI 没有 `app.asar`，`check:host-drift` 缺 asar 时打印 SKIP 并 exit 3。

## 架构红线与执行面

1. `new Notification(title, options)` 的 options 恰为 `{ body, tag, renotify: true, silent }`，绝不出现 `icon`：`check:client` C6 静态检查源码，bundle 黑名单扫描 `icon:`，自动化断言 N1 在实机核对 `options.icon === undefined`。
2. 不引入外部二进制助手（Swift `.app`、PowerShell COM 激活器、外来 AUMID、`dbus-next`、`terminal-notifier`）：`check:arch` R11 拦截；`lib/focus.js` 只 spawn 宿主自身 `process.execPath`。
3. 不使用 `MutationObserver`、不查询或改写宿主 DOM：`check:arch` R7、`check:client` C4 / C8 拦截；UI 只走宿主标准槽位并复用宿主原语。
4. `lib/**` 与 `src/client/**` 不出现硬编码 CJK 文案、硬编码颜色值、`any`、`eval`、`innerHTML`、`dangerouslySetInnerHTML`：`check:arch` R1–R5、`check:client` C1–C5、`check:i18n` 共同拦截。
5. `localStorage`、`sessionStorage` 与 `navigator.setAppBadge` / `clearAppBadge` 调用必须在 `try { … }` 内（`check:client` C9），返回的 Promise 另有 `.catch`，降级不影响核心提醒。
6. 不出现 `setInterval`（`check:client` C7 与 bundle 黑名单）；闲置判定在事件到达时按需计算，没有后台轮询定时器。
7. `lib/shared/*` 只依赖 `node:*` 与彼此；`src/client/**` 不出现 `react-dom`、不直接 import 宿主原语包；`locale/zh.json` 与 `locale/en.json` 键集与占位符一致。
