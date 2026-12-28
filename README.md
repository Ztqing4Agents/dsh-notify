# dsh-notify

为 DeepSeek Harness（DSH）提供原生桌面通知的插件：当对话需要审批工具调用、回答问题，或后台回合结束时，通过操作系统通知提醒，并在点击后回到对应会话。

[English](README.en.md) · [更新日志](CHANGELOG.md)

## 核心特性

- **五类提醒**：审批请求、需要选择、需要输入、回复完成、任务中断，覆盖工具审批、`ask_user_question`、回合结束与 Goal 阻塞等场景。
- **原生通知，不替换图标**：通知由宿主 Electron 渲染层构造，选项固定为 `{ body, tag, renotify: true, silent }`，不传 `icon`；通知归属与图标由 DeepSeek Harness 应用本身提供，同 `tag` 的新通知替换旧通知。
- **多窗口只提醒一次**：多个 DSH 窗口通过 Web Locks 选出一个 Leader 窗口负责接收事件与弹通知，其余窗口镜像角标与设置；Leader 关闭后由下一个窗口接管。
- **降噪**：单会话单通知、连续完成的 2 秒突发合并摘要、按事件类型开关、会话静音、子代理静音、前台闲置判定、完成通知策略。
- **插件详情页设置**：插件 → `@ztqing4agents/dsh-notify` → 设置，包含通知行为、事件类型、免打扰与静音、一键测试与运行诊断五个内嵌分组。
- **会话右键静音**：会话行的右键菜单里直接静音或取消静音该会话，选择持久化在 Host。
- **自愈与诊断**：断线指数退避与 `online` / `focus` 快速校正、宿主重启后按 `bootId` 重置游标不补弹历史、权限被拒时降级显示「未授权」、宿主版本高于已验证版本且连续出现结构异常时在诊断卡给出温和提示。
- **跨平台**：macOS Desktop 已实机验真；Windows / Linux 走渲染层通知；Windows Desktop 点击通知时额外请求 Host 通过 Electron 单实例把主窗口抬到前台。

## 兼容性

| 项目 | 说明 |
| --- | --- |
| 宿主区间 | `>=0.4.0-0 <0.5.0-0`（`engines.dsh`） |
| 已验证宿主 | DeepSeek Harness Desktop `0.4.0-rc.1`（macOS arm64） |
| 平台 | macOS Desktop 已实机验真；Windows / Linux 走渲染层 `new Notification` 路线，Windows Desktop 的 `/focus` 通过 Electron 单实例抬窗 |
| 运行时依赖 | 无第三方运行时 npm 依赖；不引入外部二进制助手，不引入 WinRT 兜底 |

## 安装

### 从 npm 安装（DSH Desktop）

1. 打开 DSH Desktop → **插件** → **添加插件**，输入 `@ztqing4agents/dsh-notify` 并按提示完成安装。
2. 完全退出并重新打开 DSH Desktop，让插件随 profile 一起加载。
3. 打开 **插件 → `@ztqing4agents/dsh-notify` → 设置**，确认总开关已开启，并在「一键测试」区发送一条测试通知，按系统提示允许 DeepSeek Harness 的通知权限。

DSH Desktop 的桌面 profile 由 Electron 客户端独占，不要用命令行工具（如 `dsh web`）去操作 desktop profile；自动化验证请使用隔离的临时 `DSH_HOME`。

### 本地目录或打包文件安装

```bash
npm install
npm run build
npm pack                      # 生成 ztqing4agents-dsh-notify-0.1.0.tgz
```

在 DSH Desktop 的「添加插件」里选择本仓库目录或生成的 `.tgz` 文件，安装后重启 DSH 生效。修改 `src/client/**` 后需要重新 `npm run build` 并重启。

## 使用说明

### 通知类型

| 类型 | 触发场景 | 通知内容 |
| --- | --- | --- |
| 审批请求 `approval` | 工具调用等待批准（`approval/asked`），或未与工具调用合并的提问请求 | 工具名与原因（清洗后的单行文本） |
| 需要选择 `choice` | `ask_user_question` 带选项，或请求提及 `plan-review` | 第一个问题的文本 |
| 需要输入 `input` | `ask_user_question` 需要自由输入 | 第一个问题的文本 |
| 回复完成 `completed` | 回合以 `completed` 结束，或 Goal 由 `active` 转为 `complete` | 会话标题与最后一条回复的摘要（80ms 内可取得时） |
| 任务中断 `failed` | 回合以 `error` / `max-tokens` / `blocked` 结束，或 Goal 转为 `blocked` | 错误信息或阻塞原因 |

连续完成的折叠：`completed` 的第一条立即弹出并开启 2 秒窗口，窗口内后续完成合并为一条「N 个会话已完成」摘要（`events.burst` 关闭时逐条弹出，不合并）。审批、选择、输入与失败通知从不延迟、从不合并。

### 插件 → `@ztqing4agents/dsh-notify` → 设置

配置界面仅挂载宿主 `plugins.bundle.config` 槽位（key `@ztqing4agents/dsh-notify`，`view: 'summary' | 'page'`），不再出现在全局「设置」弹窗左侧栏；已移除 `settings.section` 与 `settings.section.icon` 注册。唯一状态源仍是 `$DSH_HOME/dsh-notify/settings.json` 与 `/api/dsh-notify/settings`。

- **通知行为**：总开关（关闭后不再弹出任何通知，测试按钮仍会发出事件但同样被抑制）；提示音三选（系统 / 静音 / 轻音）；前台闲置阈值 0–60 分钟（默认 3 分钟；填 0 关闭闲置判定，失焦仍视为离开）。
- **事件类型**：审批请求、提问、回复完成、任务中断、突发合并。其中「提问」同时控制需要选择与需要输入两类。
- **免打扰与静音**：隐私模式（通知正文置空，只保留通知类型与会话标题；诊断卡不显示会话标题）；静音会话列表（手动输入会话 id 添加、一键添加当前会话、逐条移除；最多 200 条）。
- **一键测试**：发送审批 / 完成 / 失败三种合成通知，状态行显示最近一次结果。
- **运行诊断**：通知权限、长轮询连接状态、窗口身份（Leader / Follower）以及最近一次投递或被抑制的类型与原因；当宿主版本高于已验证版本且连续出现事件结构异常时，额外显示一条兼容性提示。

完成通知默认只在窗口失焦或闲置时提醒（`completedPolicy: background`）。`completedPolicy`、`keepOnReturn`、`badgeEnabled`、`muteSubagents` 这几个字段保存在设置中，当前设置页未提供控件，可通过 `POST /api/dsh-notify/settings` 修改。

### 会话静音

在侧栏会话行的右键菜单中点击「静音此会话」或「取消静音」。状态写入 Host 的 `mutedSessionIds`，多个窗口共享；被静音的会话不再弹出任何通知。

### 点击通知

点击通知后，插件调用 `window.focus()` 并打开对应会话。在 Windows Desktop 上，渲染层的 `window.focus()` 无法唤回最小化或隐藏的 Electron 窗口，因此还会请求 Host 的 `POST /api/dsh-notify/focus`：Host 以脱离方式启动自身的可执行文件，让运行中的实例收到 Electron 单实例的 `second-instance` 事件并抬窗。macOS 与 Linux 上该接口为空操作，由渲染层处理。

### 权限未授权时

系统通知权限为 `denied` 时，插件不抛错也不重试：诊断卡的通知权限显示「未授权」（英文界面 "Not authorized"），最近一次投递行显示抑制原因，其余功能（设置、角标、连接）照常工作。在系统设置里重新允许通知后，下一条事件会正常投递。

## 隐私与权限

- 插件不发送遥测，不访问外网；唯一的网络交互是本机回环上的 `/api/dsh-notify/*` 请求。
- 持久化数据只有 `$DSH_HOME/dsh-notify/settings.json`（默认 `~/.dsh/dsh-notify/settings.json`）。
- 通知正文来自会话标题与最后一条助手回复的纯文本摘要（清洗 Markdown、截断到 80 字符）；开启隐私模式后正文为空。诊断卡不显示通知正文。
- 通知由宿主渲染层调用 `new Notification(title, { body, tag, renotify: true, silent })` 发出，不传 `icon`，不替换应用图标；通知权限由操作系统管理。
- 全部 HTTP 路由只接受回环连接，拒绝带代理转发头的请求、非回环 `Host`、跨站写请求与非法 `Origin`。

## 开发与门禁

```bash
npm install
npm run build                                  # esbuild 生成 client.js（确定性双构建）
npm run check                                  # syntax / hosts / arch / client / i18n / docs / tokens / types
npm test                                       # unit / routes / client SSR / contracts
npm run verify:phase1                          # 隔离 DSH_HOME + 真实宿主：路由、持久化、Long-Poll
npm run verify:phase2                          # 隔离宿主 + CDP：N1–N6 投递契约
npm run verify:phase4                          # 隔离宿主 + CDP：重启自愈、权限降级、Leader 接管、未知宿主
node scripts/test-compat.mjs --host 0.4.0-rc.1 # H1–H12 + N1–N6 实机兼容套件
npm run check:host-drift                       # 本机 app.asar 与 docs/reference/host-baseline.json 对比
npm run prepublishOnly                         # build + check + test + check-version
```

`verify-phase*`、`test:compat` 与 `check:host-drift` 需要本机安装 DSH Desktop 与 Chrome；`check:host-drift` 缺 `app.asar` 时打印 SKIP 并退出 3（不串入 `npm run check`）。契约文档位于 [docs/contracts](docs/contracts/architecture.md)，宿主基线与 Phase 0 决策见 [docs/reference](docs/reference/phase0-decision.md)。

## 已知边界

- Windows 便携版未实测；Phase 0 决定不引入默认关闭的 WinRT 兜底通知。
- Goal 阶段的重启回填优先读 live `Session.readEvents`（最多 50000 条）；没有 live Session 时回退 `sessionQuery.readEvent`，受宿主 `readWindowMax = 50` 限制，只覆盖日志尾部约 50 条，更早的 `goal/change` 可能读不到。
- `completed` 的标题与摘要补全有 80ms 预算；超时后通知仍会弹出，但正文可能为空（标题中的会话名可能退回占位）。
- `/focus` 在 macOS / Linux 上是幂等空操作（`raised: false, method: 'renderer', reason: 'renderer-only'`），窗口前置由渲染层 `window.focus()` 完成。
- 只有 `0.4.0-rc.1` 经过实机验证；`0.4.x` 其它版本与 `0.5.x` 不在支持区间内，宿主版本更高且连续出现结构异常时只给出诊断提示。

## License

MIT © Ztqing
