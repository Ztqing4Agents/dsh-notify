# dsh-notify · AGENTS.md

## 项目概览

为 DeepSeek Harness（DSH）提供原生桌面通知的插件。Host 半部 `index.js` 与 `lib/**` 是纯 Node ESM、零运行时依赖；Client 半部 `src/client/**` 是严格 TypeScript，由 esbuild 打成 `client.js`。包名 `@ztqing4agents/dsh-notify`。

## 构建与测试命令

```bash
npm install                                      # 安装开发依赖
npm run build                                    # esbuild 生成 client.js（确定性双构建）
npm run check                                    # 静态门禁链，顺序见 package.json
npm test                                         # 全部单测与契约测试
node scripts/check-docs.mjs --root .             # 官方文档门禁（G1–G14）
npm run verify:phase4                            # 隔离宿主 + CDP 实机验收
node scripts/test-compat.mjs --host 0.4.1-alpha.2 # 真实宿主兼容套件
npm run check:host-drift                         # 本机 app.asar 与宿主基线对比
npm run prepublishOnly                           # build + check + test + check-version
```

## 代码风格

- Host 只 import `node:*` 与包内相对路径，保持零运行时依赖。
- Client 严格 TypeScript，不出现 `any`。
- 代码内不硬编码 CJK，用户可见文案只进 `locale/{zh,en}.json`。
- UI 只走宿主标准槽位与宿主原语，不查询或改写宿主 DOM。

## 测试说明

`npm test` 由 `scripts/run-tests.mjs` 收集 `test/**/*.test.js` 与 `test/**/*.test.mjs` 交给 `node --test`；单跑一个文件用 `node --test test/unit/tracker.test.js`。绿的标准是 `npm run prepublishOnly` exit 0。需要真实宿主的 `verify-phase*`、`test:compat`、`check:host-drift` 不串入 `npm run check`。

## 文档地图

| 需求场景 | 对应文档 | 注意事项 |
| --- | --- | --- |
| 架构、接线与测试分层 | `docs/contracts/architecture.md` | 改模块 / 构建 / 槽位时同步 |
| HTTP 路由、守卫与错误 | `docs/contracts/backend-api.md` | 改接口语义时同步 |
| 客户端传输、投递与设置页 | `docs/contracts/client.md` | 改 `src/client/**` 时同步 |
| 设置、事件流与状态机 | `docs/contracts/data-model.md` | 改 schema / 队列 / tracker 时同步 |
| 宿主支持与发布门禁 | `docs/contracts/host-support.md` | 升级宿主或改发布流程时同步 |
| 宿主实测与选型依据 | `docs/reference/host-baseline-notes.md` | 有采集日期，过期重采 |
| 本版发布说明 | `docs/releases/v0.2.2.md` | 当前最新；发版时新增对应版本 |
| 版本演进 | `CHANGELOG.md` | 完整变更档案 |
| 过去是什么 | `git log` | 没有 archive 目录 |

## 硬约束（不可协商）

1. **不传 `icon`** —— `new Notification` 的 options 只有 `{ body, tag, renotify: true, silent }`；`check:client` C6、bundle 黑名单与 N1 守护。
2. **不引入外部二进制助手** —— 不用 Swift `.app`、PowerShell COM、外来 AUMID、`dbus-next`、`terminal-notifier`；`check:arch` R11 守护。
3. **不碰宿主 DOM** —— 不用 `MutationObserver`，不查询或改写宿主节点，只挂宿主标准槽位与宿主原语；`check:arch` R7、`check:client` C4 / C8 守护。
4. **源码无硬编码** —— `lib/**` 与 `src/client/**` 不出现 CJK 文案、硬编码颜色、`any`、`eval`、`innerHTML`、`dangerouslySetInnerHTML`；`check:arch` R1–R5、`check:client` C1–C5、`check:i18n` 守护。
5. **本地存储必须容错** —— `localStorage` / `sessionStorage` 调用必须包在 `try/catch` 中，存储不可用时降级运行、不阻塞核心提醒；`check:client` C9 守护。
6. **设置单一真源** —— 只认 `$DSH_HOME/dsh-notify/settings.json` 与 `/api/dsh-notify/settings`；不迁移 Cordis `Config` Schema，不动右键静音 `mutedSessionIds`。
7. **设置只挂插件详情页** —— 只注册 `plugins.bundle.config`（key `@ztqing4agents/dsh-notify`、`view: 'page' | 'summary'`），全局设置侧栏不注册分区。
8. **自动化不碰真实 `~/.dsh`** —— 只用隔离临时 `DSH_HOME` 与 `--port 0`。
9. **改客户端必须重建** —— 改 `src/client/**` 或 `locale/*.json` 后 `npm run build`，`client.js` 入库并由 `check:client` 逐字节比对。
10. **门禁失败就地修通** —— 不弱化断言、不绕过。
