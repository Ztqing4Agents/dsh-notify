# dsh-notify

**简体中文** | [English](README.en.md) | [Changelog](CHANGELOG.md)

[![npm package](https://img.shields.io/npm/v/%40ztqing4agents%2Fdsh-notify?label=npm%20package)](https://www.npmjs.com/package/@ztqing4agents/dsh-notify) [![npm downloads](https://img.shields.io/npm/dt/%40ztqing4agents%2Fdsh-notify?label=npm%20downloads)](https://www.npmjs.com/package/@ztqing4agents/dsh-notify) [![DSH](https://img.shields.io/badge/DSH-0.4.x-4B6EF5)](#兼容性) ![Node](https://img.shields.io/badge/Node-%3E%3D20-339933) [![license](https://img.shields.io/github/license/Ztqing4Agents/dsh-notify)](LICENSE)

为 DeepSeek Harness（DSH）提供原生桌面通知的插件：当对话需要审批工具调用、回答问题，或后台回合结束时，通过操作系统通知提醒，并在点击后回到对应会话。

![macOS 通知横幅：带原生 DSH 图标的审批请求通知](https://raw.githubusercontent.com/Ztqing4Agents/dsh-notify/main/docs/assets/notification-banner.png)

## 核心特性

- **五类提醒**：审批请求、需要选择、需要输入、回复完成、任务中断，覆盖工具审批、提问、回合结束与 Goal 阻塞等场景。
- **原生通知，保留应用图标**：通知由 DeepSeek Harness 渲染层发出，不替换应用图标；同一会话的新通知替换旧通知。
- **多窗口只提醒一次**：多个 DSH 窗口共享一个提醒者，主窗口关闭后由下一个窗口接管。
- **降噪**：单会话单通知、连续完成的短暂合并摘要、按事件类型开关、会话静音、子代理静音、前台闲置判定。
- **macOS 菜单栏未读角标**：菜单栏常驻纯色 Template 鲸鱼图标（自适应浅/深色菜单栏）与未读会话数（按会话去重）；左键默认拉起 DeepSeek Harness（可改为展开菜单），右键展开未读列表，点击跳转会话或一键全部已读 / 暂停桌面弹窗。
- **插件详情页设置**：入口为「插件 → `@ztqing4agents/dsh-notify` → 设置」，单页四张卡片——桌面通知、菜单栏（仅 macOS 显示）、提醒规则、开发者模式——加底部「恢复默认」，一屏可见全部核心配置。
- **会话右键静音与自愈诊断**：会话行右键可直接静音或取消静音；断线自动退避重连，宿主重启后不补弹历史，权限被拒时降级显示。

## 兼容性

| 项目 | 说明 |
| --- | --- |
| 宿主区间 | `>=0.4.0-0 <0.5.0-0` |
| 已验证宿主 | DeepSeek Harness Desktop `0.4.0-rc.1` 与 `0.4.1-alpha.2`（macOS arm64） |
| 平台 | macOS Desktop 已实机验证；Windows / Linux 使用渲染层通知，Windows Desktop 支持点击抬窗 |
| 运行时依赖 | 无第三方运行时依赖 |

## 安装

### 从 npm 安装（DSH Desktop）

1. 打开 DSH Desktop → **插件** → **添加插件**，输入 `@ztqing4agents/dsh-notify` 并按提示完成安装。
2. 完全退出并重新打开 DSH Desktop，让插件随桌面配置一起加载。
3. 打开 **插件 → `@ztqing4agents/dsh-notify` → 设置**，确认「桌面通知」已开启，再展开「开发者模式」发送一条测试通知，按系统提示允许 DeepSeek Harness 的通知权限。

DSH Desktop 的桌面配置由 Electron 客户端管理，不要用命令行工具操作它。

### 从本地目录或打包文件安装

在仓库根执行 `npm install`、`npm run build`、`npm pack`，然后在 DSH Desktop 的「添加插件」里选择本仓库目录或生成的 `.tgz` 文件，安装后重启 DSH 生效。修改源码后需要重新构建并重启。

## 使用说明

### 通知类型

| 类型 | 触发场景 | 通知内容 |
| --- | --- | --- |
| 审批请求 | 工具调用等待批准，或未与工具调用合并的提问请求 | 工具名与原因（清洗后的单行文本） |
| 需要选择 | 带选项的提问，或请求提及 `plan-review` | 第一个问题的文本 |
| 需要输入 | 需要自由输入的提问 | 第一个问题的文本 |
| 回复完成 | 回合以完成结束，或 Goal 转为完成 | 会话标题与最后一条回复的摘要（可用时） |
| 任务中断 | 回合以错误、超长或阻塞结束，或 Goal 转为阻塞 | 错误信息或阻塞原因 |

连续完成的折叠：回复完成的第一条立即弹出并开启 2 秒窗口，窗口内后续完成合并为一条「N 个会话已完成」摘要。审批、选择、输入与失败通知从不延迟、从不合并。

### 插件 → `@ztqing4agents/dsh-notify` → 设置

配置界面位于插件详情页的「设置」标签，由桌面通知、菜单栏（仅 macOS 显示）、提醒规则、开发者模式四张卡片与底部「恢复默认」组成，一屏可见全部核心配置：

![插件详情页「设置」标签：桌面通知、菜单栏、提醒规则、开发者模式四张卡片与恢复默认页脚](https://raw.githubusercontent.com/Ztqing4Agents/dsh-notify/main/docs/assets/settings-page.png)

- **桌面通知**（开启后展开子项的折叠卡片）：总开关（关闭后不弹系统通知，不影响菜单栏）；展开后为前台闲置后提醒（关闭 / 1 / 3 / 5 分钟，窗口失焦始终视为离开）。
- **菜单栏**（仅 macOS 显示，开启后展开子项的折叠卡片）：总开关（常驻图标，可查看未读会话并唤起应用）；展开后为左键点击（唤起应用 / 展开菜单，右键始终展开菜单）与显示未读数。
- **提醒规则**：审批请求、需要回复或选择、回复完成、任务中断四类触发事件（「需要回复或选择」同时控制需要选择与需要输入）；隐私模式（通知正文置空，只保留通知类型与会话标题；诊断不显示会话标题）；忽略子代理提醒；已静音会话列表（显示会话标题，可逐条取消或全部取消静音）。
- **开发者模式**（开启后展开子项的折叠卡片）：默认关闭，展开后提供一键测试（审批 / 回复完成 / 任务中断三种合成通知，菜单栏开启时同时写入菜单栏未读，状态行显示最近一次结果）与运行诊断（通知权限、连接状态、窗口身份、最近一次投递或被抑制的类型与原因、菜单栏状态；打开设置页、保存设置或触发测试后自动刷新，展开期间切回窗口也会刷新；宿主版本高于已验证版本且事件持续异常时显示兼容性提示）。
- **恢复默认**：卡片下方页脚中的按钮，需行内二次确认，只重置偏好开关、保留已静音会话。

完成通知默认只在窗口失焦或闲置时提醒。完成通知策略与回到会话自动撤回保存在设置中，当前设置页未提供控件。

### 其他行为

- **会话静音**：在侧栏会话行的右键菜单中点击「静音此会话」或「取消静音」，状态由插件保存并在多个窗口共享；被静音的会话不再弹出任何通知。
- **点击通知**：聚焦窗口并打开对应会话；Windows Desktop 上主窗口最小化或隐藏时还会请求宿主抬到前台，macOS 与 Linux 由页面直接聚焦。
- **菜单栏角标（macOS）**：左键默认拉起主窗口（含红叉隐藏的窗口），可在设置中改为展开未读列表；右键打开未读会话列表并点击跳转，或全部标记已读 / 暂停桌面弹窗；未读按会话去重、最多显示「99+」，隐私模式下列表不显示会话标题；关闭「显示未读数」后只保留图标。
- **权限未授权**：插件不抛错也不重试，诊断卡的通知权限显示「未授权」，最近一次投递行显示抑制原因，其余功能照常工作；重新允许通知后下一条事件正常投递。

## 隐私与权限

- 插件只在本机保存设置数据，不发送遥测，不访问外网。
- 通知正文来自会话标题与最后一条助手回复的纯文本摘要（清洗 Markdown 并截断）；开启隐私模式后正文为空。诊断卡不显示通知正文。
- 通知由 DeepSeek Harness 渲染层发出，不替换应用图标；通知权限由操作系统管理。
- 全部网络请求只接受本机回环连接，并拒绝跨站或经代理转发的请求。

## 本地开发

本地开发执行 `npm install`、`npm run build`、`npm test`；完整命令与门禁见 [AGENTS.md](AGENTS.md)，契约文档见 [architecture.md](docs/contracts/architecture.md)，宿主实测依据见 [host-baseline-notes.md](docs/reference/host-baseline-notes.md)。

## 相关推荐

同作者维护的 DeepSeek Harness 生态插件与工程技能：

- **[dsh-skill-panel](https://github.com/Ztqing4Agents/dsh-skill-panel)**（`@ztqing4agents/dsh-skill-panel`）—— 与原生「插件」面板体验一致的 DSH 技能管理插件，统一管理内置、本地与 SkillHub 市场技能。
- **[dev-docs-standards](https://skillhub.cn/skills/indiv-ztqing/dev-docs-standards)**（[GitHub 源码](https://github.com/Ztqing4Agents/Skills/tree/skill/dev-docs-standards)）—— 面向开发文档的标准化编写与门禁规范技能，本项目自身的文档体系即基于该规范构建；安装 `dsh-skill-panel` 后可在「发现」中直接检索安装。

## 致谢

感谢 [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)、[chromoany/dsh-notify-me](https://github.com/chromoany/dsh-notify-me) 与 [ROYLeXJ/dsh-notify-tray](https://github.com/ROYLeXJ/dsh-notify-tray) 在宿主框架、插件扩展机制与桌面通知实践上提供的参考与启发。

## 开源协议

本项目基于 [MIT](LICENSE) 协议开源。
