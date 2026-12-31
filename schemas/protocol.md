# 素笺学习 ↔ DSH 连接通道与输入输出协议（v1）

所有 HTTP 路由默认挂载在 `apiPrefix = /api/ink-study` 下（通过 `ctx.webServer.register({ kind: 'prefix', path: '/api/ink-study', ... })`）。

## 1. 鉴权规则

- `authMode: 'required'`（推荐，配合 `frontendDist` 在 `http://<dsh-host>:3080/study/` 同源访问）：直接复用 DSH 宿主认证。
- `authMode: 'anonymous'`（独立前端跨域或 `standalone.mjs`）：
  - 若配置了 `apiToken`（或环境变量 `INK_STUDY_TOKEN`），所有非 `OPTIONS` 请求必须携带 `Authorization: Bearer <token>`；
  - 若未配置 `apiToken`，仅放行本机回环地址（`127.0.0.1` / `::1`）。

## 2. 端点一览

| 方法 | 路径 | 说明 | 响应 |
|---|---|---|---|
| `GET` | `/health` | 健康检查、DSH 模式（`dsh-inprocess` / `dsh-headless` / `standalone`）、已注册 Skill、PDF 工具探测（`pdftoppm` / `pdftotext` / `python`） | JSON |
| `GET` | `/skills` | 列出 3 个内置 Skill 元数据 | JSON |
| `POST` | `/validate` | 校验单题或题库 JSON（Schema + KaTeX + SVG + 选择题规范） | JSON |
| `GET` | `/banks` | 列出已发布的正式题库（含完整题目，供平板一键同步） | JSON |
| `GET` | `/banks/:bankId` | 读取指定正式题库 | JSON |
| `GET` | `/jobs` | 列出所有制题任务（PDF/文本导入）及进度汇总 | JSON |
| `GET` | `/jobs/:jobId` | 获取任务详情（manifest、页面列表、每道题的 `status` / `raw` / `question` / `feedback`） | JSON |
| `GET` | `/jobs/:jobId/pages/:file` | 读取已渲染的 PDF 页面 PNG（用于核对原题与原图） | `image/png` |
| `POST` | `/jobs/pdf` | 上传 PDF 创建制题任务（`Content-Type: application/pdf` 或 `application/json` `{ filename, title, subject, customRequirements?, pageRange?, base64 }`），异步提取全量文本层并预渲染页图 | JSON |
| `POST` | `/jobs/text` | 直接提交原始题目文本或 `rawQuestions` 数组创建任务（支持 `customRequirements`） | JSON |
| `PUT` | `/jobs/:jobId/config` | 保存任务级配置（body: `{ customRequirements?, pageRange?, title?, subject? }`，别名 `/jobs/:jobId/requirements`） | JSON |
| `POST` | `/jobs/:jobId/ingest` | 触发 Stage A（支持 `{ customRequirements?, pageRange?, replaceExisting? }`，自动按页码/年份锁定页面、按需补渲染并分批拆题） | **SSE** |
| `POST` | `/jobs/:jobId/questions/:qid/solve` | 触发 Stage B（支持 `{ customRequirements? }`，调用 DSH 精制单题，自动校验重试 ≤ `maxRetries`） | **SSE** |
| `POST` | `/jobs/:jobId/solve-all` | 按序逐题制作任务中所有 `raw` / `failed` 题目（支持 `{ customRequirements?, includeAll? }`） | **SSE** |
| `POST` | `/jobs/:jobId/questions/:qid/revise` | 触发 Stage D（body: `{ feedback: "...", customRequirements? }`，按用户意见精准修订该题并备份旧版，自动校验重试） | **SSE** |
| `POST` | `/jobs/:jobId/questions/:qid/approve` | 将单题标记为 `approved`（body 可选 `{ approved: true \| false }`） | JSON |
| `PUT` | `/jobs/:jobId/questions/:qid` | 手动保存编辑后的成品题 JSON（仍强制过校验） | JSON |
| `POST` | `/jobs/:jobId/publish` | 将任务中已通过（或全部已过校验）的题目发布为正式题库 `banks/<bankId>.json`（body: `{ onlyApproved?: boolean, title?: string }`） | JSON |
| `POST` | `/solve` | 兼容单题即时刷新解析（SSE，支持 `customRequirements`，前端 `dshClient.ts` 直接调用） | **SSE** |

## 3. SSE 事件格式

```
event: status
data: {"message":"正在第 1/3 次生成 q-002…","qid":"q-002"}

event: delta
data: {"delta":"{...","qid":"q-002"}

event: question
data: {"qid":"q-002","status":"needs_review","question":{...}}

event: progress
data: {"done":2,"total":10,"failed":0}

event: done
data: {"ok":true,...}

event: error
data: {"error":"校验失败：...","qid":"q-002"}
```

## 4. 面向 DSH Agent 的工具（`ctx.tools`）

| 工具名 | 作用 |
|---|---|
| `study_list_jobs` | 列出当前制题任务与各题状态 |
| `study_get_job` | 读取指定任务的页面列表、原始题与成品题状态 |
| `study_save_raw_question` | 保存 Stage A 拆出的一道 `raw-question`（落盘到 `raw/<id>.raw.json`） |
| `study_validate_question` | 校验单题或题库 JSON（Schema + KaTeX + SVG + 选择题规范） |
| `study_save_question` | 强制过校验后保存 Stage B/D 成品题（自动备份旧版到 `revisions/`） |
