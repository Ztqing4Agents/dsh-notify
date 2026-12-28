## 不可违反的架构红线
1. 严禁在 `new Notification(title, options)` 中传入 `icon` 字段（由自动化断言 N1 守护）。
2. 严禁引入外部二进制助手（Swift `.app` / PowerShell COM 激活器 / 外来 AUMID / `dbus-next`）。
3. 严禁使用 `MutationObserver` 或 DOM 查询魔改宿主节点；UI 只允许挂载宿主标准槽位并复用 `@deepseek-ai/dsh-client-ui-primitives/client`。
4. 严禁在 `lib/**` 或 `src/client/**` 中硬编码 CJK 文案、硬编码颜色值、`any`、`eval`、`innerHTML` 或 `dangerouslySetInnerHTML`。
5. `localStorage` 与 `navigator.setAppBadge` 调用必须包裹在 `try/catch` 中，降级不得影响核心提醒。

## 阶段推进纪律
- 严格按 Phase 0 → Phase 5 顺序推进，禁止跳步。
- 每个 Phase 完成后，必须运行该阶段指定的 `npm run check` / `npm test` / `verify-phaseN` / `test-compat` 命令，并贴出真实退出码与关键断言行；任一失败必须就地修通，禁止绕过或弱化断言。
- 涉及真实宿主验证时，必须使用隔离临时 `DSH_HOME` 与 `--port 0`，严禁触碰用户真实 `~/.dsh`（Phase 5 最终冷装验收除外）。