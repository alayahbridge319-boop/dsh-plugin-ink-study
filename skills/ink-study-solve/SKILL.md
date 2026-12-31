---
name: ink-study-solve
description: 将单道原始题精制为符合素笺学习 solution.schema.json 的成品题目与图文解析（Stage B），含题图/解析图分离 SVG 绘制、答案二次验算与强校验通过。
whenToUse: 当需要逐题制作、生成或重算某一道题的标准题面、SVG 配图与分步解析时使用。
---

# 素笺学习逐题精制与出图规范（Stage B）

**铁律：每次只做一道题，绝不贪多跳步；没有通过校验器（`study_validate_question` / `validate.mjs`）就不算完成。**

## 1. 输入

- 该题的 `raw-question` JSON（含 `id`、`stem`、`choices`、`hasFigure`、`figureDescription`、`rawAnswer`、`rawSolution`、`meta`）。
- 若 `hasFigure: true` 或扫描件置信度较低，同时查看对应的原页截图 `pages/page-NNN.png`。

## 2. 题面与答案质量规范

1. **忠实原题**：保留原题条件与语义，只做必要的排版润色（如统一中文标点、补齐 `$...$` 公式分隔符、保留合理分段）。
2. **选择题规范**：
   - `choices` 不得带 `A.`/`B.` 前缀。
   - `answer` 必须是对应的**单个大写字母**（如 `"A"`、`"B"`；多选写 `"AC"`）。
   - 如果 `rawAnswer` 与你推导的答案不一致，**必须仔细复算**；若确认原卷答案无误请修正你的推导，若确认原卷印错请在解析最后一步明确注明。
3. **填空/解答题规范**：
   - `answer` 给出简洁准确的最终结论（多问按 `（1）…；（2）…` 排列）。
4. **二次验算（必做）**：
   - 输出 JSON 前，先在草稿中把最终答案代回原题方程/边界条件，或用第二种独立方法验证一遍，确保 `summary`、`answer` 与最后一步推导**三处完全一致**（例如绝不能步骤算得 $-\frac{4}{3}$ 却在 `answer` 写了 B）。

## 3. 解析结构规范

- `solution.summary`：1–2 句话（≤ 300 字），先点明核心思路/方法，再给出最终结果。
- `solution.steps`：通常 2–6 步（最多 16 步）：
  - `title`：简短步骤标题（≤ 20 字，概括这一步干什么）。
  - `body`：推导清晰完整，不跳关键代数变形；核心公式用独立块 `$$...$$`（避免超长单行公式，超过半屏宽度请拆行）。
  - `figure`（可选）：该步涉及新辅助线/受力分解/图像时，填写 `solution.figures` 中对应的 key。

## 4. 题图与解析图分离规范（SVG）

- **严格防剧透**：
  - 原题带图（`hasFigure: true`）→ 必须产出 `role: "stem"` 的图并赋给顶层 `question.figure`。**题图只能画已知条件，绝对不能提前画辅助线或标出待求结论！**
  - 解析需要辅助线、受力分析箭头、阴影面积或函数图像 → 另建 `role: "solution"` 的图并由对应 `step.figure` 引用。
- **SVG 安全与几何规范**：
  - 外层 `viewBox` 与 `<svg viewBox>` **完全一致**，宽高为正数且 `<= 1200`（推荐 `0 0 360 240`、`0 0 380 240`、`0 0 320 300`）。
  - **禁止** `<script>`、`<style>`、`<foreignObject>`、`<image>`、`<iframe>`、`<a>` 及任何 `on*` 事件属性。
  - **禁止**外部 `href` / `xlink:href` / `src` / `url(...)`（仅允许同文档 `#id` 引用）。
  - **禁止**外链字体；`<text>` 的 `font-size` 建议 `>= 12`（硬下限 `9`）。
  - **透明底板**：不要铺不透明白色背景矩形，使图自然叠在纯白/素宣/夜墨纸上。
  - **配色**：主线条 `#1f2328`（`fill="none"`），重点/辅助线仅用 `#1e4b8f`（蓝）、`#c0392b`（红，虚线 `stroke-dasharray="6 4"`）、`#216e4e`（绿）。
  - **坐标必须算术精确**：直角、垂足、中点、圆上点、二次贝塞尔抛物线控制点必须先算坐标再落笔（例如抛物线 $y=f(x)$ 在 $[a,b]$ 上的二次贝塞尔控制点横坐标为 $\frac{a+b}{2}$，纵坐标为两条切线交点）。

## 5. 输出格式与强制校验

只输出单个合法 JSON 对象（符合 `shared/solution.schema.json`），不要附加多余解释文字：

```json
{
  "id": "q-001",
  "stem": "……",
  "figure": "fig-stem",
  "choices": ["$1$", "$2$", "$3$", "$4$"],
  "answer": "C",
  "solution": {
    "summary": "……",
    "steps": [
      { "title": "步骤标题", "body": "推导与 $公式$", "figure": "fig-sol" }
    ],
    "figures": {
      "fig-stem": { "type": "svg", "role": "stem", "viewBox": "0 0 360 240", "caption": "题图", "svg": "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 360 240\">...</svg>" }
    }
  },
  "meta": { "subject": "数学", "difficulty": 2, "source": "自有题库" }
}
```

若处于 HTTP/SSE 自动制题流水线中：
- 直接在最终回复中输出单个合法的成品 Question JSON 对象即可，服务端会自动执行校验并落盘（避免既调用 `study_save_question` 又在最终回复里重复输出略有格式差异的 JSON，导致版本号从 `v1` 跳到 `v2`）。
- 如需借助工具预校验，优先将 JSON 写入任务目录下的草稿文件后传 `filePath` 参数（避免把 LaTeX 反斜杠二次转义进 JSON 字符串），结束后删除草稿。

若处于用户直接对话的 DSH Agent 交互环境中：
1. 先调用 `study_validate_question`（推荐传 `filePath`）；
2. 若 `valid: false`，逐条修复 `errors` 后重调（最多 3 次）；
3. 通过后调用 `study_save_question(jobId, filePath)`，状态标记为 `needs_review` 等待用户逐题审核，并用一句简短中文回复确认即可。
