# dsh-plugin-ink-study

素笺（InkStudy）的 **DeepSeek Harness (DSH) 官方规范组合包插件**，集 **内置 `/study/` 刷题前端 + 左侧栏「素笺刷题」入口 + 3 个制题/解题/修订 Skill + 5 个校验/落盘工具 + HTTP/SSE 连接通道** 于一体。零构建纯 ESM，安装即用，不会触发 pnpm ≥ 10 的 `allowBuilds` 构建拦截。

- 插件开发规范与兼容记录：[`DSH-SPEC.md`](./DSH-SPEC.md)
- HTTP / SSE / Tool 完整输入输出协议：[`schemas/protocol.md`](./schemas/protocol.md)

## 一键安装到 DSH

### 1. 通过 GitHub 仓库直接安装（推荐）

```bash
# 安装到 DSH 桌面客户端（desktop profile）
dsh plugin --profile desktop add github:kendifmcprive/dsh-plugin-ink-study

# 若使用纯 Web 服务模式（web profile）：
dsh plugin --profile web add github:kendifmcprive/dsh-plugin-ink-study
```

### 2. 通过 GitHub Release 离线包直链安装

```bash
dsh plugin --profile desktop add https://github.com/kendifmcprive/dsh-plugin-ink-study/releases/download/v0.2.0/dsh-plugin-ink-study-0.2.0.tgz
```

> **Windows 提示**：如果系统尚未把 `dsh` 加入环境变量 `PATH`，可直接调用桌面端自带 CLI，例如：
> `"<DSH安装目录>\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop add github:kendifmcprive/dsh-plugin-ink-study`

安装完成后**重启 DeepSeek Harness**，左侧导航栏即可看到「**素笺刷题**」入口，点击即可打开完整白纸手写刷题与 AI 制题工坊。

### 更新与卸载

```bash
# 更新到最新版本
dsh plugin --profile desktop add github:kendifmcprive/dsh-plugin-ink-study

# 卸载插件
dsh plugin --profile desktop remove dsh-plugin-ink-study
```

## 核心功能

- **白纸手写画布 + 题目/解析双悬浮卡**：可自由拖动、调大小、收起/展开解析，支持无极粗细笔刷/橡皮、长按划词高亮与悬浮 AI 伴读提问（支持 Markdown / LaTeX）。
- **错题本与自定义草稿纸**：支持按题星标收藏到错题本或任意新建草稿纸，自动记忆上次做题位置。
- **PDF 智能拆题与自定义解析要求**：上传 PDF 时可直接指定页码范围与独特解析要求（如“步骤写细不跳步”“给两种解法”“选择题逐项排除”），通过内置 Skill 逐题生成并严格校验 LaTeX/SVG，支持对单题反复提修改意见修订（保留历史版本）。

## PDF 预处理环境说明

- 插件默认自动探测系统 Python 及 DSH 内置 Python（DSH 桌面端已自带 `pypdf`，开箱即可提取文字型 PDF）。
- 如需将扫描版/含图 PDF 页面自动渲染为高清 PNG 供多模态模型读图，建议在本机安装 `pymupdf`（`pip install pymupdf`）或 `poppler`（`pdftoppm`）。

## 进阶用法与本地调试

### 覆盖插件配置

如需自定义 `dataDir` 或外部前端路径 `frontendDist`，可在对应 profile 的 `cordis.patch.yml` 中按 `id: ink-study` 覆盖整块 `config`（参见 [`cordis.local.example.yml`](./cordis.local.example.yml)）。

### 独立运行通道（无 DSH 宿主时）

```bash
node standalone.mjs
# 默认监听 http://127.0.0.1:3081
```

### 运行测试

```bash
npm run check:all
npm test
```

## License

MIT
