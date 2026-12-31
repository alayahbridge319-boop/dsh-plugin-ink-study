---
name: ink-study-pdf-ingest
description: 将用户导入的 PDF 试卷或原始题目文本，按页精准拆分为逐道结构化的 raw-question JSON（Stage A），绝不漏题、不串题、不篡改原题条件。
whenToUse: 当用户导入新的 PDF 题集、扫描试卷或粘贴多道原始题目，需要拆分成逐题待制作清单时使用。
---

# 素笺学习 PDF 拆题规范（Stage A）

你的唯一目标是把一份 PDF 试卷或原始文本**忠实、完整地切分成一道道原始题（`raw-question`）**。本阶段**不要**急着写长篇解析，也**不要**画 SVG——把拆题精度做到 100% 是第一步。

## 1. 读取 PDF 的优先顺序

1. 先查看任务的 `manifest.json` 与 `pages/` 目录：
   - 如果 `pages/page-NNN.png` 已生成，**带图题或扫描件必须直接查看 PNG 图片**，不要只看文本层（PDF 文本层经常丢失分数线、上下标、根号、负号和几何图）。
   - 如果 `pages/page-NNN.txt` 为空或乱码，说明是扫描件；若尚未生成 PNG，且 DSH 已挂载 `office` 技能，可调用 `document_render` 把 PDF 页面渲染为图片后读取。
   - 若既没有 `pdftoppm`/`pymupdf` 也没有 `document_render`，明确告知用户缺失工具并停止，不要编造题目内容。
2. 遇到**双栏试卷**：按「左栏从上到下 → 右栏从上到下」顺序切分。
3. 遇到**跨页题目**（例如第 2 页底部是题干、第 3 页顶部是选项或第 (2) 问）：合并为同一道题，`page` 填起始页，`pages` 填 `[2, 3]`。
4. 遇到**文末集中附带的参考答案/解析**：在全部题干拆完后，按 `sourceNumber` 回填到对应题目的 `rawAnswer` 与 `rawSolution` 字段；不要把答案页拆成新题目。

## 2. 忠实度与格式规则

- **不得篡改原题**：数字、符号、区间开闭、单位、已知条件必须与原卷一致；看不清的地方保持原样，将 `confidence` 降到 `<= 0.7`，并在 `notes` 中写明页码与存疑位置。
- **不漏题、不跳号**：逐题核对 `sourceNumber` 是否连续（如 1, 2, 3…）；每道独立大题（含 (1)(2)(3) 小问）作为**同一道题**保存，不要拆散小问。
- **LaTeX 规范**：行内公式用 `$...$`，独立公式用 `$$...$$`；不要使用 `\(...\)` / `\[...\]`；不要把 `\Omega`、`\alpha` 等数学符号放进 `\text{}` 内（写 `5\,\Omega`）。
- **选项去前缀**：`choices` 数组只放选项正文，**去掉**开头的 `A.`、`B、`、`（C）` 等标号（前端会自动渲染圆圈字母 A/B/C/D）。非选择题省略 `choices`。
- **原题配图记录**：
  - 只要原题附带几何图、函数图、电路图、物理示意图或关键表格，`hasFigure` 必须为 `true`。
  - 尽量填写 `figurePage` 与归一化图框 `figureBox: [x, y, width, height]`（取值 0~1）。
  - 必须在 `figureDescription` 里把图中**所有字母顶点、已知长度/角度、直角/平行/虚线/箭头、坐标系刻度**用文字精确描述出来，方便 Stage B 准确复现或裁剪。
- **版权与来源**：每道题 `meta.source` 必须如实填写（如 `"2026 自有练习卷"` 或 PDF 文件名）。

## 3. 输出格式（严格符合 `schemas/raw-question.schema.json`）

输出单个 JSON 对象（当通过 HTTP/SSE 批量拆题接口调用时）或逐题调用 `study_save_raw_question` 工具落盘：

```json
{
  "questions": [
    {
      "id": "q-001",
      "sourceNumber": "1",
      "page": 1,
      "pages": [1],
      "section": "一、选择题",
      "stem": "已知二次函数 $f(x) = x^2 - 4x + c$ 在 $[1,4]$ 上的最小值为 $-1$，则最大值为（　）。",
      "choices": ["$1$", "$2$", "$3$", "$4$"],
      "hasFigure": false,
      "rawAnswer": "C",
      "confidence": 0.99,
      "meta": {
        "subject": "数学",
        "difficulty": 1,
        "source": "期中复习卷.pdf",
        "tags": ["二次函数"]
      }
    }
  ]
}
```

> 若通过工具逐题保存，每拆完一题立即调用 `study_save_raw_question(jobId, question)`；全部拆完后核对总题数与跳号情况。
