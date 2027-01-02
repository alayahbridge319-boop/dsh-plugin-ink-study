# dsh-plugin-ink-study · 素笺学习（InkStudy）

**素笺学习（InkStudy）** 是一款专为 **DeepSeek Harness (DSH)** 打造的白纸手写刷题、PPT 式自定义题库与 AI 制题免费开源插件（官方 Cordis 组合包规范），开箱即得 **内置 `/study/` 全屏前端 + 左侧栏「素笺学习」入口 + 4 个内置 Skill（含自定义题库直连规范）+ 9 个原生 `study_*` 工具 + HTTP/SSE 连接通道**，全功能免费开放，无需令牌与手动复制 Skill，直接跟 DSH 里的 AI 对话即可创建或修改自定义题库。

零构建纯 ESM，安装即用，不会触发 pnpm ≥ 10 的 `allowBuilds` 构建拦截。

> **QQ 交流群：`242471242`**（欢迎进群交流使用技巧、获取本地部署教程、反馈新组件与功能建议）

---

## 界面预览（真实截图）

### 1. 白纸点阵画布 + 悬浮题目卡 + DSH 风格 AI 伴读
支持全屏白纸自由书写、拖动与缩放题目/解析悬浮板；选中任意题干或解析文字即可高亮标记或唤起悬浮 AI 助教（完整 Markdown / LaTeX 排版，每题对话独立持久保存）。

![白纸刷题与 AI 伴读](./docs/screenshots/study-ai-light.png)

### 2. 夜墨深色护眼模式
一键切换白纸 / 夜墨主题，夜间刷题与 AI 对话同样清晰柔和。

![夜墨深色模式](./docs/screenshots/study-ai-dark.png)

### 3. PDF 导入前自定义页码与解析要求
上传 PDF 时可先指定页码范围，并填写对拆题与解析的独特要求（支持“步骤写细不跳步”“给两种解法”“选择题逐项排除”“标出易错点”“跳过答案页”等快捷标签一键填入）。

![导入 PDF 与解析要求](./docs/screenshots/studio-import.png)

### 4. 制题工坊：逐题预览、严格校验与即时返工
AI 拆题并逐题生成解析后，可在工坊内逐题审核；不满意可直接输入修改意见定向修订单题（自动保留历史版本），审核通过即可一键发布到刷题题库。

![制题工坊预览与单题修订](./docs/screenshots/studio-workspace.png)

### 5. 星标收藏：错题本与自定义草稿纸
每道题均可点击星标一键收藏至「错题本」「草稿纸」或任意新建的自定义页面，自动记忆上次刷题位置。

![星标收藏到错题本与草稿纸](./docs/screenshots/star-collections.png)

---

## 一键安装到 DSH

### 方式 1：通过 GitHub Release 压缩包安装（推荐，无需配置 Git）

```bash
# 安装到 DSH 桌面客户端（desktop profile）
dsh plugin --profile desktop add https://github.com/alayahbridge319-boop/dsh-plugin-ink-study/releases/download/v0.4.0/dsh-plugin-ink-study-0.4.0.tgz

# 若使用纯 Web 服务模式（web profile）：
dsh plugin --profile web add https://github.com/alayahbridge319-boop/dsh-plugin-ink-study/releases/download/v0.4.0/dsh-plugin-ink-study-0.4.0.tgz
```

### 方式 2：通过 GitHub 仓库直接安装

```bash
dsh plugin --profile desktop add github:alayahbridge319-boop/dsh-plugin-ink-study
```

> **Windows 提示**：如果系统尚未将 `dsh` 加入环境变量 `PATH`，可直接调用桌面端自带 CLI，例如：
> `"<DSH安装目录>\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop add https://github.com/alayahbridge319-boop/dsh-plugin-ink-study/releases/download/v0.4.0/dsh-plugin-ink-study-0.4.0.tgz`

安装完成后**重启 DeepSeek Harness**，左侧导航栏即可出现「**素笺学习**」入口按钮。

### 卸载插件

```bash
dsh plugin --profile desktop remove dsh-plugin-ink-study
```

---

## 核心特性

- **PPT 式自定义题库全屏工作台**：右下角 `+` 进入独立全屏页面，左侧一题一页真实缩略预览 + 末页加号一键加题；支持多小画板自定义初始尺寸（保存即生效）、液态玻璃 / 全透明材质与外面大白板共享背景、文字/图片/手绘完整图层排序（上移/下移/置顶/置底/放文字下）、炫彩背景柔白蒙版、6 种笔刷 + Safari/Apple Pencil 自动优化，以及设置里开启不操作自动隐藏顶部边框与笔刷。
- **直接对话 AI 创作与修改自定义题库（免费零令牌）**：内置第 4 个 Skill `ink-study-custom-bank` 与 `study_list_banks` / `study_get_bank` / `study_upsert_custom_bank` / `study_delete_bank` 四个原生工具，直接在 DSH 聊天窗口让 AI 按自定义规范生成或修改题库，切回「素笺学习」面板自动同步呈现。
- **双画板自由书写**：题目与解析独立悬浮、可拖动位置与四角调节大小，支持无极粗细笔刷/橡皮、电脑端笔尖/划词模式一键切换。
- **划词高亮与悬浮 AI 助教**：长按或拖选题目/解析文字可荧光高亮或向 AI 提问，支持在设置中开启“向 AI 提问时自动荧光标记”。
- **结构化制题流水线**：内置 `ink-study-pdf-ingest` / `ink-study-solve` / `ink-study-revise` / `ink-study-custom-bank` 四个 Skill 与 9 个 `study_*` 校验落盘工具，自动校验 Schema、LaTeX 与 SVG 完整性。
- **PDF 预处理开箱即用**：自动探测系统 Python 及 DSH 桌面端内置 Python（已含 `pypdf` 可直接提取文字层）；如需对扫描版/含图 PDF 渲染高清 PNG 供多模态模型读图，建议安装 `pymupdf`（`pip install pymupdf`）或 `poppler`（`pdftoppm`）。

---

## 进阶文档

- 插件开发规范与兼容记录：[`DSH-SPEC.md`](./DSH-SPEC.md)
- HTTP / SSE / Tool 完整输入输出协议：[`schemas/protocol.md`](./schemas/protocol.md)
- 覆盖配置参考：[`cordis.local.example.yml`](./cordis.local.example.yml)

### 本地独立运行与测试

```bash
# 无 DSH 宿主时独立启动连接通道（默认监听 http://127.0.0.1:3081）
node standalone.mjs

# 语法检查与单测
npm run check:all
npm test
```

## 交流与反馈

- **QQ 交流群**：`242471242`（问题求助、本地部署教程、功能/小组件建议反馈）
- **GitHub Issues**：https://github.com/alayahbridge319-boop/dsh-plugin-ink-study/issues

## License

MIT
