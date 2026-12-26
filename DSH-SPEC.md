# DeepSeek Harness (DSH) 插件开发规范核查记录

本插件依据 GitHub 官方仓库 `deepseek-ai/deepseek-harness`（`master` 分支，`v0.3.0-rc.4`）原文源码与中文文档编写，避免任何凭印象拼接的 API。

## 核实过的官方来源

| 文件（`deepseek-ai/deepseek-harness@master`） | 关键结论 |
|---|---|
| `docs/user/develop/basic/index.zh.md` | 基于 **Cordis**（`@deepseek-ai/cordis`）架构；插件导出 `name`、`apply(ctx, config)`、可选 `inject`；通过 `ctx.effect()` 注册卸载清理；`--patch` 中的本地插件路径必须是**绝对路径**。 |
| `docs/user/develop/basic/config.zh.md` | 导出 `Config` 必须使用 `@deepseek-ai/schemastery` 构造的 Standard Schema（**不能**导出普通 JS 对象）；凡不同部署可能变化的参数都应做成配置项而非硬编码。 |
| `docs/user/develop/basic/publish.zh.md` | 可安装组合包在 `package.json` 中声明 `"type": "module"` 与 `"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }`；用 `engines.dsh` 声明兼容版本；通过 `dsh plugin --profile <name> add ./pkg` 安装；共享宿主实例的 `@deepseek-ai/*` 放 `peerDependencies`；**直接分发纯 ESM `.js` 可免去 pnpm ≥ 10 的 `allowBuilds` 构建授权**；patch 覆盖按 `id` **整块替换** `config`（非深度合并）。 |
| `docs/user/develop/basic/tool.zh.md` & `docs/cookbook/adding-a-tool.md` | 模型工具使用 `defineTool`（`@deepseek-ai/dsh-tools`），经 `ctx.tools.register(...)` 注册（基于 effect 自动清理）；`execute(args, exec)` 须遵守 `exec.signal` 取消信号，并返回单一规范 JSON 值（供 Native 渲染器 `output.render` 与 PTC 模式复用）。 |
| `packages/host/webserver/src/index.ts` & `README.zh.md` | 路由注册方法是 **`ctx.webServer.register(route)`**（不是 `registerRoute`），返回原始 `disposer`，**必须**包在 `ctx.effect(() => ...)` 中以防热重载泄漏；`route` 为 `{ kind: 'exact' \| 'prefix', path, auth, handler }`（`path` 无末尾斜杠）；默认 `auth: 'required'`；SSE 不会被 gzip 压缩；`host` **拒绝 `0.0.0.0` 通配绑定**，局域网必须绑定具体 IPv4/IPv6 字面量；支持 `webserver/entry-url` 事件追加启动入口 URL。 |
| `packages/host/authentication-token/src/index.ts` | 可选宿主服务采用 `ctx.inject(['webServer'], (webCtx) => { ... })` 挂载，因此同一插件在 `headless`（无 `webServer`）和 `web`（有 `webServer`）profile 下都能干净加载。 |
| `packages/skill/skill/src/index.ts` & `packages/skill/skill-office/src/index.ts` | 技能注册通过 `ctx.skills.registerProvider(control => ({ name, list(options), get(candidate, options) }))`（同步注册，内部挂 effect 自动清理）；技能名须为 kebab-case；内置/打包技能 rank 为 `BUNDLED_SKILL_RANK = 600`；`list()` 返回 `{ candidates, complete }`，`get()` 返回剥离 `rank`/`locator` 后的 `{ ...summary, content }`，并可动态追加本地路径/环境说明。 |
| `packages/bundle/web-app/src/startup.ts` & `cordis.patch.yml` | `dsh --profile web` 支持 `--host`、`--port`（默认 `3080`）、`--trusted-host <authority...>`（放行跨源信任栅栏）、`--public-url`、`--tls-cert`/`--tls-key`、`--no-open`。 |
| `packages/bundle/headless/src/index.ts` | 进程内驱动 Agent 走 `ctx.get('agents')`、`ctx.get('agentDefaultModel')`、`ctx.get('sessions')`，用 `agents.create(...)` + `agent.followup(createUserMessage(...))` + 监听 `agent/assistant-stream` / `session/event` + `agent.whenIdle()`。 |
| `packages/document/tool-document/README.zh.md` | 若部署挂载了 `@deepseek-ai/dsh-office-kit` 与 `dsh-tool-document`，Agent 加载 `office` skill 后还可直接调用 `document_render` 把 PDF 页面渲染为图片。 |

## 本插件据此做的关键架构决策

1. **零构建纯 ESM 交付**：避免用户安装时触发 pnpm `allowBuilds` 弹窗；`index.js` 是标准 Cordis 插件入口，`lib/*` 与 DSH 宿主解耦，可同时被 `standalone.mjs` 独立运行与 `node --test` 单测。
2. **可选服务分层挂载**：在 `apply()` 中分别 `ctx.inject(['skills'], ...)`、`ctx.inject(['tools'], ...)`、`ctx.inject(['webServer'], ...)`，因此 `dsh --profile web` 和 `dsh --profile headless` 均可复用同一个插件。
3. **推荐同源托管 `/study/`**：配置 `frontendDist` 指向 `ink-study/dist` 后，平板直接访问 `http://<dsh-host>:3080/study/` 即可自动复用 DSH 登录态，无 CORS/Origin 烦恼；也保留 `authMode: 'anonymous'` + `apiToken` 模式支持独立前端端口联调。
4. **双模式执行器**：优先复用 DSH 进程内 `ctx.agents` 流式执行（低延迟、免冷启动），若宿主未启用或处于 `standalone.mjs` 独立模式，则自动回退到 `dsh --profile headless` 子进程（并支持 `mock` 模式用于离线单测）。

## 本机 DSH `0.2.2-rc.3` 实测兼容记录

在本机 `DeepSeek Harness 0.2.2-rc.3`（`H:\dsh\resources\runtime\cli\bin\dsh.cmd`）实测时发现的 `0.2.x` 与 `0.3.0-rc.4` 差异及对应适配：

1. **版本范围**：`engines.dsh` 与内部 `@deepseek-ai/*` `peerDependencies` 分别放宽至 `>=0.2.0-rc.0 <0.4.0` 与 `>=0.1.0-rc.0 <0.4.0`。
2. **模块拦截层**：`dsh-app-boot` 仅为通过 `dsh plugin --profile <name> add` 安装进 profile 的包启用 `@deepseek-ai/*` ESM 拦截路由；松散 `--patch` 绝对路径文件无法直接解析 `@deepseek-ai/schemastery`，故推荐用 `dsh plugin add "link:..."`（或 `file:...`）安装后在 profile 的 `cordis.patch.yml` 中覆写 `id: ink-study` 配置。
3. **路由鉴权门禁**：`0.2.2-rc.3` 的 `dsh-host-webserver` 不会自动校验 `route.auth`；当 `peer` 未传入且 `authMode: 'required'` 时，自动调用 `ctx.get('connection').requestRejection(req)` 复用 DSH 会话 Cookie 与 Origin/`--trusted-host` 栅栏（未登录返回 `401`，跨源未信任 Origin 返回 `403`）。
4. **进程内 Agent 组合**：在 `web` profile 下 `agentPresets` 处于启用状态，`agents.create` 的 `setup` 回调中同时执行 `installModelSelection(agentCtx)` 与 `presets.mount(agentCtx, resolvedPresetId)`，并设置 `approvalPolicy: 'never'` 避免后台临时会话等待交互式审批弹窗；同时内联文本提取以摆脱对 `@deepseek-ai/dsh-llm/message` 中 `extractTextContent` 导出的依赖。
5. **SSE 与防重保存**：Node 24 下 POST 请求体读完即触发 `req` 的 `close`，已改为监听 `res.on('close')`（且仅在 `!res.writableEnded` 时 `abort`）；`StudyStore.saveQuestion` 使用键排序后的稳定 JSON 对比，避免 Agent 先调 `study_save_question` 后 HTTP 通道回写相同内容导致 `revision` 跳号与重复备份。
