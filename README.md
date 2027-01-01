# dsh-notify

**简体中文** | [English](README.en.md) | [Changelog](CHANGELOG.md)

[![npm package](https://img.shields.io/npm/v/%40ztqing4agents%2Fdsh-notify?label=npm%20package)](https://www.npmjs.com/package/@ztqing4agents/dsh-notify) [![npm downloads](https://img.shields.io/npm/dt/%40ztqing4agents%2Fdsh-notify?label=npm%20downloads)](https://www.npmjs.com/package/@ztqing4agents/dsh-notify) [![DSH](https://img.shields.io/badge/DSH-0.4.x-4B6EF5)](#兼容性与隐私) ![Node](https://img.shields.io/badge/Node-%3E%3D20-339933) [![license](https://img.shields.io/github/license/Ztqing4Agents/dsh-notify)](LICENSE)

DeepSeek Harness（DSH）的「原生通知」插件：提供原生桌面通知与 macOS 菜单栏未读提醒，点击直达对应会话。

![macOS 通知横幅：带原生 DSH 图标的审批请求通知](https://raw.githubusercontent.com/Ztqing4Agents/dsh-notify/main/docs/assets/notification-banner.png)

## 核心特性

- **原生体验，保留应用图标**：通过系统原生通知提醒，点击直接回到对应会话并拉起窗口。
- **macOS 菜单栏未读角标**：常驻自适应浅/深色外观的鲸鱼图标与未读会话数，随时查看并跳转未读会话。
- **多窗口去重与精准降噪**：多个窗口只提醒一次；支持按事件开关、前台闲置判定、连续完成合并、会话静音与子代理静音。
- **即装即配，稳定自愈**：设置收口在插件详情页，支持一键测试与状态诊断；断线自动重连、重启不补弹历史。
- **本地运行，隐私可控**：零第三方运行时依赖、不发送遥测；开启隐私模式即可隐藏通知正文与菜单栏标题。

## 安装

1. 打开 DSH Desktop → **插件** → **添加插件**，输入 `@ztqing4agents/dsh-notify` 完成安装。
2. 完全退出并重新打开 DSH Desktop，使插件生效；DSH Desktop 的配置由桌面客户端管理，请勿用命令行工具修改。
3. 打开 **插件 → 原生通知 → 设置**（插件列表中的包名为 `@ztqing4agents/dsh-notify`），确认「桌面通知」已开启，展开「开发者模式」发送一条测试通知，按系统提示允许 DeepSeek Harness 的通知权限。

## 使用说明

### 提醒场景

| 提醒 | 触发场景 | 通知内容 |
| --- | --- | --- |
| 审批请求 | 工具调用等待批准，或未与工具调用合并的提问 | 工具名与原因（单行文本） |
| 需要选择 | 带选项的提问，或请求方案评审 | 第一个问题的文本 |
| 需要输入 | 需要自由输入的提问 | 第一个问题的文本 |
| 回复完成 | 回合正常结束，或长任务完成 | 会话标题与最后一条回复的摘要（可用时） |
| 任务中断 | 回合出错、超长或阻塞，或长任务阻塞 | 错误信息或阻塞原因 |

2 秒窗口内连续完成合并为一条「N 个后台任务已完成」摘要；审批、选择、输入与任务中断通知从不延迟、从不合并。

### 设置与静音

入口为 **插件 → 原生通知 → 设置**：
![插件详情页「设置」标签](https://raw.githubusercontent.com/Ztqing4Agents/dsh-notify/main/docs/assets/settings-page.png)

- **桌面通知**：总开关（关闭后停用弹窗，不影响菜单栏）与前台闲置提醒（关闭 / 1 / 3 / 5 分钟，失焦始终视为离开）。
- **菜单栏（仅 macOS）**：总开关、左键动作（唤起应用或展开菜单）与是否显示未读数。
- **提醒规则**：四类触发开关（「需要回复或选择」同时控制需要选择与需要输入）、隐私模式、忽略子代理提醒与已静音会话管理；回复完成默认只在失焦或闲置时提醒。
- **开发者模式与恢复默认**：默认收起，展开后提供审批 / 回复完成 / 任务中断一键测试与运行诊断；「恢复默认」需二次确认，只重置偏好开关、保留已静音会话。
- **会话右键静音**：在侧栏会话行右键菜单中可直接静音或取消静音，状态在多窗口间共享。

### macOS 菜单栏

状态栏常驻自适应浅/深色外观的鲸鱼图标与未读会话数，未读按会话去重、最多显示 `99+`，关闭「显示未读数」后只保留图标。
左键默认拉起主窗口（含红叉隐藏的窗口，可在设置中改为展开菜单），右键始终展开未读列表，可点击跳转、全部标记已读或暂停桌面弹窗；隐私模式下列表隐藏会话标题。

## 兼容性与隐私

| 项目 | 说明 |
| --- | --- |
| 宿主区间 | `>=0.4.0-0 <0.5.0-0` |
| 已验证宿主 | `0.4.0-rc.1` 与 `0.4.1-alpha.2`（macOS arm64） |
| 平台 | macOS Desktop 已实机验证（含菜单栏未读与点击抬窗）；Windows / Linux 支持系统通知（Windows Desktop 支持点击抬窗） |
| 运行时依赖 | 无第三方运行时依赖 |

- 插件只在本机保存设置数据，不发送遥测、不访问外网；网络请求只接受本机回环连接，并拒绝跨站或经代理转发的请求。
- 通知正文取自会话标题与最后一条回复的纯文本摘要，隐私模式下为空；通知权限由操作系统管理。

<details><summary>更多行为与边界说明</summary>

- **点击通知**：聚焦窗口并打开对应会话；主窗口最小化或隐藏时，macOS 与 Windows Desktop 可将其重新拉起，Linux 由窗口直接聚焦。
- **权限未授权**：插件不抛错也不重试，诊断显示「未授权」并给出抑制原因，其余功能照常；重新允许通知后自动恢复。
</details>

## 本地开发

在仓库根执行 `npm install`、`npm run build`、`npm test` 与 `npm pack`，在 DSH Desktop 的「添加插件」中选择本仓库目录或生成的 `.tgz`，重启后生效；修改源码后重新构建并重启。完整命令与门禁见 [AGENTS.md](AGENTS.md)，契约文档见 [architecture.md](docs/contracts/architecture.md)，宿主实测依据见 [host-baseline-notes.md](docs/reference/host-baseline-notes.md)。

## 相关推荐

- **[dsh-skill-panel](https://github.com/Ztqing4Agents/dsh-skill-panel)**（`@ztqing4agents/dsh-skill-panel`）—— 与原生「插件」面板体验一致的 DSH 技能管理插件，统一管理内置、本地与 SkillHub 市场技能。
- **[dev-docs-standards](https://skillhub.cn/skills/indiv-ztqing/dev-docs-standards)**（[GitHub 源码](https://github.com/Ztqing4Agents/Skills/tree/skill/dev-docs-standards)）—— 面向开发文档的标准化编写与门禁规范技能，本项目自身的文档体系即基于该规范构建；安装 `dsh-skill-panel` 后可在「发现」中直接检索安装。

## 致谢

感谢 [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)、[chromoany/dsh-notify-me](https://github.com/chromoany/dsh-notify-me) 与 [ROYLeXJ/dsh-notify-tray](https://github.com/ROYLeXJ/dsh-notify-tray) 在宿主框架、插件扩展机制与桌面通知实践上提供的参考与启发。

## 开源协议

本项目基于 [MIT](LICENSE) 协议开源。
