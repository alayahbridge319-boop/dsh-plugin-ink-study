---
name: ink-study-custom-bank
description: "在素笺学习（InkStudy）中直接用自然语言创建全新自定义 PPT 题库或修改已有题库，无需任何令牌，开放全部自定义功能（多页一题一页、多小画板、自定义初始宽高、苹果液态玻璃与全透明材质、图层栈排序、图片与柔白蒙版、6种手绘画笔、外面大白板自定义背景与 LaTeX 公式）。"
whenToUse: "当用户在对话中要求在素笺学习/InkStudy里添加、创建、生成或修改题库、自定义题库、图文题卡、液态玻璃题板、手绘背景题库、或为已有题库增删题目与调整排版时立即使用。"
---

# 素笺学习 · InkStudy 自定义题库直连创作规范（DSH 免费内置版）

本插件已在 DeepSeek Harness 中直接注册原生工具，**无需任何令牌、无需用户手动复制粘贴**。只要用户提出创建或修改题库，即可按以下规范直接调用原生工具写入素笺学习本机题库！

---

## 1. 直接可用的原生工具

| 工具名 | 用途 |
| :--- | :--- |
| `study_list_banks` | 列出本机素笺学习中的全部题库（获取 `id`、`title`、`questionCount`、`isCustomSlides`） |
| `study_get_bank` | 读取指定 `bankId` 的完整题库 JSON（修改已有题库前务必先读取，保留原结构与未改动页面） |
| `study_upsert_custom_bank` | 创建全新自定义题库（不传 `bankId`）或修改更新已有题库（传 `bankId`）；支持 `bankJson` 或写入 `dataDir` 后传 `filePath`（含大量 LaTeX / 内联图片时优先用 `filePath`） |
| `study_delete_bank` | 按 `bankId` 删除指定题库 |

> **最佳实践**：包含大量 LaTeX 反斜杠（如 `\frac`、`\int`）或 base64/SVG 图片时，优先把 JSON 写到 `<dataDir>/draft-custom-bank.json` 再调用 `study_upsert_custom_bank({ filePath: "draft-custom-bank.json" })`，避免命令行或字符串转义出错。

---

## 2. 完整数据结构（100% 开放自定义全部功能）

传给 `study_upsert_custom_bank` 的推荐结构如下：

```json
{
  "title": "定积分几何意义专题",
  "subject": "数学",
  "folderId": "folder-math",
  "slides": [
    {
      "id": "slide-1",
      "stageWidth": 960,
      "stageHeight": 600,
      "answerText": "$\\frac{1}{3}$",
      "stageBackground": {
        "color": "#fbf8f1",
        "pattern": "dots",
        "imageSrc": "",
        "imageFit": "cover",
        "imageOpacity": 1,
        "veilOpacity": 0.65,
        "veilColor": "#ffffff",
        "strokes": []
      },
      "boards": [
        {
          "id": "board-q1",
          "title": "第 1 题",
          "role": "question",
          "x": 36,
          "y": 32,
          "w": 580,
          "h": 310,
          "bgColor": "#ffffff",
          "glassStyle": "liquid-glass",
          "elements": [
            {
              "id": "draw-bg-1",
              "kind": "drawing",
              "name": "手绘坐标系背景",
              "x": 0,
              "y": 0,
              "w": 580,
              "h": 310,
              "opacity": 1,
              "visible": true,
              "veilOpacity": 0.35,
              "veilColor": "#ffffff",
              "strokes": [
                {
                  "id": "stk-axis-x",
                  "brush": "pencil",
                  "color": "#2f65f5",
                  "size": 3.5,
                  "opacity": 0.85,
                  "simulatePressure": true,
                  "points": [
                    { "x": 40, "y": 240, "p": 0.5 },
                    { "x": 520, "y": 240, "p": 0.55 }
                  ]
                }
              ]
            },
            {
              "id": "txt-q1",
              "kind": "text",
              "name": "题干文字",
              "x": 24,
              "y": 20,
              "w": 532,
              "h": 140,
              "opacity": 1,
              "visible": true,
              "text": "求由曲线 $y = x^2$ 与直线 $x = 1$、$y = 0$ 所围成平面图形的面积。",
              "fontSize": 17,
              "color": "#14171a",
              "fontWeight": "semibold",
              "align": "left",
              "bgColor": "transparent"
            }
          ]
        },
        {
          "id": "board-s1",
          "title": "答案与解析",
          "role": "solution",
          "x": 380,
          "y": 320,
          "w": 540,
          "h": 220,
          "bgColor": "#ffffff",
          "glassStyle": "liquid-glass",
          "elements": [
            {
              "id": "txt-s1",
              "kind": "text",
              "name": "解析步骤",
              "x": 24,
              "y": 20,
              "w": 492,
              "h": 170,
              "opacity": 1,
              "visible": true,
              "text": "面积 $S = \\int_0^1 x^2\\,dx = \\left.\\frac{x^3}{3}\\right|_0^1 = \\frac{1}{3}$。",
              "fontSize": 15,
              "color": "#14171a",
              "align": "left",
              "bgColor": "transparent"
            }
          ]
        }
      ]
    }
  ]
}
```

---

## 3. 排版与功能规范细则

1. **一题一页 PPT 结构**：`slides` 数组中每项对应一道题，规范舞台坐标系为 `960 × 600`。
2. **小画板初始尺寸直通刷题**：`boards[].w`（260–880）与 `boards[].h`（130–520）就是用户在刷题画布中打开该题时的默认小画板初始尺寸。
3. **小画板角色（`role`）**：
   - `"question"`：题目小画板（直接展示在主刷题界面）
   - `"solution"`：答案与解析小画板（刷题时点击「解析」展开）
   - `"canvas"`：自由插图小画板（随题面一并呈现）
4. **苹果液态玻璃与透明材质（`glassStyle`）**：
   - `"solid"`：经典实色纸面（配合 `bgColor`，如 `#ffffff`、`#fbf9f4`）
   - `"liquid-glass"`：苹果液态玻璃半透明折射磨砂，与外面大白板共享背景
   - `"clear"`：极简全透明无底板，文字与手绘直接悬浮在大白板上
5. **图层顺序（`elements[]`）与柔白蒙版（`veilOpacity`）**：
   - 数组索引 `0` 在最底层（背景），索引越大越靠顶层（前景）。
   - 想把图片或手绘图放到文字下面当背景，只需把该图层排在 `text` 图层之前，并保持文字 `bgColor: "transparent"`。
   - 若图片或手绘颜色较鲜艳，请附加上半透明柔白蒙版：`veilOpacity: 0.55 ~ 0.72`、`veilColor: "#ffffff"`（也支持 `#faf6ee` 米白纸），保证写题和读公式清晰护眼。
6. **图片图层（`kind: "image"`）**：支持内联 `data:image/svg+xml;base64,...` 或 `data:image/png;base64,...`（非常适合 AI 自己用 SVG 绘出高精度几何图、函数图像、物理受力图或装饰底纹），`fit` 支持 `"contain" | "cover" | "fill"`，支持 `borderRadius`。
7. **6 种手绘画笔（`kind: "drawing"` 与 `stageBackground.strokes`）**：
   - `brush` 可选：`"fountain"`（钢笔）、`"ballpoint"`（圆珠笔）、`"pencil"`（铅笔颗粒）、`"marker"`（斜角马克笔）、`"brush"`（毛笔收锋）、`"highlighter"`（荧光笔）。
   - `points` 为 `{ x, y, p }[]`（`p` 范围 `0.1 ~ 1.0`）。
8. **外面大白板背景（`stageBackground`）**：支持 `color`（如 `#fbf8f1` 暖米笺、`#f2f7fd` 晨雾蓝）、`pattern`（`dots` / `grid` / `blank`）、`imageSrc`、`veilOpacity`、`veilColor` 与 `strokes`。
9. **LaTeX 数学公式**：行内公式用 `$...$`，行间公式用 `$$...$$`，确保所有花括号与分隔符配对闭合。
10. **修改已有题库**：务必先调 `study_list_banks` 和 `study_get_bank` 读取完整内容，保留用户未要求改动的页面与图层，再以原 `bankId` 调 `study_upsert_custom_bank` 保存。
11. **完成后告知用户**：直接告知用户已创建/修改的题库名称、题数与特性，提醒切回 DSH 左侧「素笺学习」面板即可自动同步看到并开始刷题或继续可视化精修。
