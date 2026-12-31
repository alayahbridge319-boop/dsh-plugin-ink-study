/**
 * 三阶段提示词组装与高鲁棒性 JSON 块提取（支持 LaTeX 反斜杠自愈 + 用户自定义要求注入）
 */

import fs from 'node:fs';
import path from 'node:path';

export function readSkillBody(skillRoot, skillName) {
  const file = path.join(skillRoot, skillName, 'SKILL.md');
  if (!fs.existsSync(file)) return '';
  const raw = fs.readFileSync(file, 'utf8');
  return raw.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/u, '').trim();
}

const LATEX_BSLASH_CMD_RE =
  /^(?:frac|forall|flat|frown|text(?:rm|bf|it|tt|sf)?|times|tanh?|theta|tau|to|tilde|triangle(?:down|left|right)?|top|tfrac|tbinom|therefore|right(?:arrow|harpoonup|harpoondown|leftarrows)?|rho|rangle|rceil|rfloor|Re|begin|beta|bar|binom|big[lrm]?|Big[lrm]?|bigg[lrm]?|Bigg[lrm]?|bmod|bot|bullet|boldsymbol|bf|bowtie|because|nabla|neq|ne|ni|nu|notin|not|natural|nless|ngtr|nleq|ngeq|nsubseteq|nwarrow|nearrow)(?![A-Za-z])/;

/**
 * 修复模型输出 JSON 字符串中的两类常见 LaTeX 转义问题：
 * 1. 单反斜杠非法 JSON 转义（如 `\alpha`、`\sqrt`、`\int`、`\left`、`\,`、`\{`）
 * 2. 撞上合法 JSON 控制字符的 LaTeX 命令（如 `\frac`、`\text`、`\times`、`\to`、`\right`、`\begin`、`\beta`、`\nabla`、`\neq`）
 * 3. JSON 字符串内部未转义的裸换行符
 */
export function repairJsonLatexEscapes(input) {
  const s = String(input || '');
  let out = '';
  let inStr = false;
  let i = 0;

  while (i < s.length) {
    const ch = s[i];
    if (!inStr) {
      if (ch === '"') inStr = true;
      out += ch;
      i++;
      continue;
    }

    if (ch === '"') {
      inStr = false;
      out += ch;
      i++;
      continue;
    }
    if (ch === '\n') {
      out += '\\n';
      i++;
      continue;
    }
    if (ch === '\r') {
      i++;
      continue;
    }
    if (ch === '\\') {
      if (i + 1 >= s.length) {
        out += '\\\\';
        i++;
        continue;
      }
      const next = s[i + 1];
      if (next === '\\' || next === '"' || next === '/') {
        out += '\\' + next;
        i += 2;
        continue;
      }
      if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(s.slice(i + 2, i + 6))) {
        out += s.slice(i, i + 6);
        i += 6;
        continue;
      }
      if (next === 'b' || next === 'f' || next === 'n' || next === 'r' || next === 't') {
        if (LATEX_BSLASH_CMD_RE.test(s.slice(i + 1))) {
          out += '\\\\' + next;
          i += 2;
          continue;
        }
        out += '\\' + next;
        i += 2;
        continue;
      }
      // 其余单反斜杠在 JSON 中均为非法转义（如 \alpha, \sqrt, \left, \,）→ 自动补双反斜杠
      out += '\\\\' + next;
      i += 2;
      continue;
    }

    out += ch;
    i++;
  }
  return out;
}

function tryParseJsonCandidate(str) {
  const trimmed = String(str || '').trim();
  if (!trimmed) return { ok: false, error: new Error('空 JSON 文本') };
  // 先做 LaTeX 转义保护修复，避免 `\frac` 被静默解析成 FormFeed `\x0c`
  const repaired = repairJsonLatexEscapes(trimmed);
  try {
    return { ok: true, value: JSON.parse(repaired) };
  } catch (err1) {
    try {
      return { ok: true, value: JSON.parse(trimmed) };
    } catch {
      return { ok: false, error: err1 };
    }
  }
}

/**
 * 扫描文本中所有顶层平衡 `{ ... }` 或 `[ ... ]` 片段（避开引号内的花括号与散文里的 LaTeX `{}`）
 */
function findBalancedJsonCandidates(text) {
  const candidates = [];
  const s = String(text || '');
  for (let start = 0; start < s.length; start++) {
    const opener = s[start];
    if (opener !== '{' && opener !== '[') continue;
    const closer = opener === '{' ? '}' : ']';
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let j = start; j < s.length; j++) {
      const c = s[j];
      if (inStr) {
        if (esc) {
          esc = false;
        } else if (c === '\\') {
          esc = true;
        } else if (c === '"') {
          inStr = false;
        }
        continue;
      }
      if (c === '"') {
        inStr = true;
      } else if (c === opener) {
        depth++;
      } else if (c === closer) {
        depth--;
        if (depth === 0) {
          candidates.push(s.slice(start, j + 1));
          start = j;
          break;
        }
      }
    }
  }
  return candidates;
}

export function extractJsonObject(text) {
  const raw = String(text || '').trim();
  if (!raw) throw new Error('模型输出为空');

  // 1. 优先尝试全文直接解析
  const direct = tryParseJsonCandidate(raw);
  if (direct.ok && direct.value && typeof direct.value === 'object') {
    return direct.value;
  }

  // 2. 收集所有代码块（优先 ```json 且从后往前，防止前面的示例块抢占最终 JSON）
  const fences = [];
  const fenceRe = /```([a-zA-Z0-9_-]*)\s*([\s\S]*?)```/g;
  let m;
  while ((m = fenceRe.exec(raw)) !== null) {
    fences.push({ lang: (m[1] || '').toLowerCase(), body: (m[2] || '').trim() });
  }
  const orderedFences = [
    ...fences.filter((f) => f.lang === 'json').reverse(),
    ...fences.filter((f) => f.lang !== 'json').reverse(),
  ];
  for (const f of orderedFences) {
    const r = tryParseJsonCandidate(f.body);
    if (r.ok && r.value && typeof r.value === 'object') return r.value;
    for (const seg of findBalancedJsonCandidates(f.body).reverse()) {
      const rs = tryParseJsonCandidate(seg);
      if (rs.ok && rs.value && typeof rs.value === 'object') return rs.value;
    }
  }

  // 3. 扫描全文中的平衡 JSON 对象/数组（从最长/最后往前试）
  const balanced = findBalancedJsonCandidates(raw).sort((a, b) => b.length - a.length);
  for (const seg of balanced) {
    const rs = tryParseJsonCandidate(seg);
    if (rs.ok && rs.value && typeof rs.value === 'object') return rs.value;
  }

  // 4. 最后回退首尾大括号截取
  const first = raw.indexOf('{');
  const last = raw.lastIndexOf('}');
  if (first >= 0 && last > first) {
    const r = tryParseJsonCandidate(raw.slice(first, last + 1));
    if (r.ok && r.value && typeof r.value === 'object') return r.value;
    throw r.error;
  }
  throw direct.error || new Error('未找到合法 JSON 对象');
}

export function buildIngestPrompt({
  skillRoot,
  jobDir,
  manifest,
  sourceText = '',
  targetPages = null,
  pageTexts = [],
  customRequirements = '',
  batchInfo = null,
  previousErrors = [],
}) {
  const skill = readSkillBody(skillRoot, 'ink-study-pdf-ingest');
  const effectivePages = Array.isArray(targetPages) && targetPages.length > 0 ? targetPages : manifest.pages || [];
  const pageLines = effectivePages.map((p) => {
    const imgPath = p.image ? path.join(jobDir, 'pages', p.image) : '（未渲染）';
    const txtPath = p.textFile ? path.join(jobDir, 'pages', p.textFile) : '（无）';
    return `- 第 ${p.page} 页：图片=${imgPath}，文本=${txtPath}（${p.hasText ? `${p.textLength} 字，文本已内联下方` : '疑似扫描件，请直接 read_image 看原图'}）`;
  });

  const sections = [
    [
      '## 执行模式与效率约束（HTTP 自动拆题流水线，必须遵守）',
      '1. 本次拆题的全部规范、元信息与已提取页面文本均已**内联在下方**，**严禁**调用 `skill` 工具重复加载规范。',
      '2. **严禁**运行任何终端/Shell/Python 脚本（如 `pwsh`/`bash` 切图裁剪）、**严禁**搜索或读取插件源码（`validator.mjs`/`katex`/schema 等）。',
      '3. **严禁**在 Stage A 调用 `study_validate_question`（它只校验 Stage B 成品题，不校验 raw-question）或 `study_save_raw_question`——服务端拿到你最终回复的 JSON 后会自动校验并落盘。',
      '4. **看图策略**：如果内联的页面文本清楚完整且不含几何图/函数图，请 **0 次工具调用**直接整理输出 JSON；仅当某页为扫描件（无文本）、含插图、或文本层出现分数/根号/上下标错位时，才直接调用 `read_image` 读取对应 `pages/page-NNN.png` 原图**一次**核对，绝不做二次裁剪。',
      '5. **JSON 转义提醒**：所有 LaTeX 反斜杠在 JSON 字符串中必须双写（如 `"$\\frac{1}{2}$"`、`"\\sqrt[3]{1+x^2}"`），行内公式用 `$...$`、独立公式用 `$$...$$`，选择题 `choices` 去掉 `A.`/`B.` 前缀，非选择题省略 `choices` 字段（不要写 `choices: null` 或 `[]`）。',
    ].join('\n'),
    '---',
    skill,
    '---',
    '## 本次拆题任务',
    [
      `- jobId: \`${manifest.id}\``,
      `- 标题: ${manifest.title}`,
      `- 来源文件: ${manifest.filename}`,
      `- 默认学科: ${manifest.subject || '数学'}`,
      batchInfo
        ? `- 当前批次: 第 ${batchInfo.batchIndex}/${batchInfo.batchTotal} 批（处理第 ${batchInfo.pageList.join(', ')} 页，共 ${manifest.pageCount} 页）`
        : manifest.pageCount
          ? `- 总页数: ${manifest.pageCount}`
          : '',
    ]
      .filter(Boolean)
      .join('\n'),
  ];

  const reqText = String(customRequirements || manifest.customRequirements || '').trim();
  if (reqText) {
    sections.push(
      [
        '## 用户特别要求（最高优先级，必须严格落实）',
        reqText,
        '（注：若用户要求中指定了只提取特定题型/年份/题号/范围或特殊保留格式，请严格按此筛选与提取；如果当前批次页面中没有任何符合用户筛选条件的题目，请输出 `{"questions":[]}`。）',
      ].join('\n\n'),
    );
  }

  if (pageLines.length > 0) {
    sections.push('### 本批次目标页面清单\n' + pageLines.join('\n'));
  }

  if (Array.isArray(pageTexts) && pageTexts.length > 0) {
    const textBlocks = [];
    let budget = 28000;
    for (const pt of pageTexts) {
      if (!pt.text) continue;
      const chunk = pt.text.slice(0, budget);
      budget -= chunk.length;
      textBlocks.push(`=== 第 ${pt.page} 页提取文本 ===\n${chunk}`);
      if (budget <= 0) break;
    }
    if (textBlocks.length > 0) {
      sections.push(
        '### 已内联页面提取文本（如公式出现分数线/根号错位，请结合对应 PNG 原图核对）\n```text\n' +
          textBlocks.join('\n\n') +
          '\n```',
      );
    }
  } else if (sourceText) {
    sections.push('### 原始题目文本\n```text\n' + sourceText.slice(0, 30000) + '\n```');
  }

  if (manifest.warnings?.length) {
    sections.push('### 预处理提示\n' + manifest.warnings.map((w) => `- ${w}`).join('\n'));
  }
  if (previousErrors.length > 0) {
    sections.push('### 上次输出校验错误（请全部修复）\n' + previousErrors.map((e) => `- ${e}`).join('\n'));
  }

  sections.push(
    '请直接输出单个合法 JSON 对象 `{"questions":[...]}`（不要输出多余解释文字）。每道题必须包含 `id`、`sourceNumber`（字符串）、`page`（正整数）、`stem`、`hasFigure`（布尔值）、`meta`（含 `subject`/`difficulty`/`source`）。',
  );
  return sections.join('\n\n');
}

export function buildSolvePrompt({
  skillRoot,
  jobDir,
  rawQuestion,
  customRequirements = '',
  previousErrors = [],
  feedback = [],
}) {
  const skill = readSkillBody(skillRoot, 'ink-study-solve');
  const pageNum = rawQuestion.figurePage || rawQuestion.page || 1;
  const pagePng = jobDir ? path.join(jobDir, 'pages', `page-${String(pageNum).padStart(3, '0')}.png`) : null;
  const hasPng = pagePng && fs.existsSync(pagePng);

  const sections = [
    [
      '## 执行模式与效率约束（HTTP 自动制题流水线，必须遵守）',
      '1. 本次精制的全部规范已内联在下方，**严禁**调用 `skill`、`glob`、`grep`、`pwsh`/`bash`、或读取任何 schema/源码文件。',
      '2. **无需**调用 `study_validate_question` 或 `study_save_question`（服务端会自动执行 Schema + KaTeX + SVG 强校验并落盘，不通过时会自动把具体错误发回重试）。',
      rawQuestion.hasFigure
        ? '3. 本题标记含原题配图（`hasFigure: true`），如提供了原页图片路径，可调用一次 `read_image` 核对原图后直接输出完整 JSON。'
        : '3. 本题不含原题配图，请 **0 次工具调用**直接完成推导、二次验算，并输出单个合法的成品 Question JSON 对象。',
      '4. JSON 字符串中所有 LaTeX 反斜杠必须双写（如 `"$\\frac{1}{2}$"`），非选择题请省略 `choices`，无图请省略 `figure` 与 `solution.figures`（不要填 `null` 或空数组）。',
    ].join('\n'),
    '---',
    skill,
    '---',
    '## 待制作原始题目（raw-question）\n```json\n' + JSON.stringify(rawQuestion, null, 2) + '\n```',
  ];

  const reqText = String(customRequirements || '').trim();
  if (reqText) {
    sections.push(
      [
        '## 用户独特解析要求（最高优先级，必须逐条满足）',
        reqText,
        '（注：请在严格满足用户上述风格/深度/多解/步骤/易错点等要求的同时，依然保持输出为合法的成品 Question JSON、标准 `$...$` / `$$...$$` KaTeX 语法与安全 SVG。）',
      ].join('\n\n'),
    );
  }

  if (hasPng && rawQuestion.hasFigure) {
    sections.push(`对应原页图片路径（仅本题含图需要核对时用 read_image 查看一次）：\`${pagePng}\``);
  }
  if (feedback.length > 0) {
    sections.push('## 用户历史修改意见\n' + feedback.map((f) => `- [${f.at}] ${f.text}`).join('\n'));
  }
  if (previousErrors.length > 0) {
    sections.push('## 上次输出未通过校验，请逐条修复\n' + previousErrors.map((e) => `- ${e}`).join('\n'));
  }
  sections.push(
    '请直接输出单个合法的成品 Question JSON 对象，不要包含任何多余解释文字。',
  );
  return sections.join('\n\n');
}

export function buildRevisePrompt({
  skillRoot,
  jobDir,
  rawQuestion,
  currentQuestion,
  feedbackText,
  customRequirements = '',
  history = [],
  previousErrors = [],
}) {
  const skill = readSkillBody(skillRoot, 'ink-study-revise');
  const pageNum = rawQuestion?.figurePage || rawQuestion?.page || 1;
  const pagePng = jobDir ? path.join(jobDir, 'pages', `page-${String(pageNum).padStart(3, '0')}.png`) : null;
  const hasPng = pagePng && fs.existsSync(pagePng);

  const sections = [
    [
      '## 执行模式与效率约束',
      '规范已全部内联，严禁调用 `skill`、`glob`、`grep`、`pwsh`/`bash` 或读取源码文件，也无需调用 `study_validate_question` / `study_save_question`；直接输出修订后的单个合法 Question JSON 对象。',
    ].join('\n'),
    '---',
    skill,
    '---',
    `## 本次用户修改意见（必须逐条落实）\n\n> ${feedbackText}`,
    '## 当前成品 Question JSON（在此基础上精准修改，保持 id 不变）\n```json\n' +
      JSON.stringify(currentQuestion, null, 2) +
      '\n```',
  ];
  const reqText = String(customRequirements || '').trim();
  if (reqText) {
    sections.push(`## 本套试卷的全局解析要求（修订时一并保持）\n\n${reqText}`);
  }
  if (rawQuestion) {
    sections.push('## 原始摘录（核对原题用）\n```json\n' + JSON.stringify(rawQuestion, null, 2) + '\n```');
  }
  if (hasPng && rawQuestion?.hasFigure) {
    sections.push(`对应原页图片路径：\`${pagePng}\``);
  }
  if (history.length > 1) {
    sections.push('## 更早的修订意见\n' + history.slice(0, -1).map((f) => `- [${f.at}] ${f.text}`).join('\n'));
  }
  if (previousErrors.length > 0) {
    sections.push('## 上次修订未通过校验，请逐条修复\n' + previousErrors.map((e) => `- ${e}`).join('\n'));
  }
  sections.push(
    '请直接输出修订后的完整单个 Question JSON 对象，不要包含额外解释文字。',
  );
  return sections.join('\n\n');
}

/**
 * 悬浮 AI 助教多轮对话提示词（直接输出 Markdown + LaTeX，不要求 JSON）
 */
export function buildChatPrompt({ question = null, quote = null, messages = [], scratchpadMode = false, includeSolution = true } = {}) {
  const sections = [
    [
      '你是「素笺学习 InkStudy」平板学习软件里的悬浮 AI 学习助教。',
      '请遵循以下要求：',
      '1. 直接回答用户的疑问，语言清晰、严谨、简洁，优先讲清“为什么”和关键推导步骤。',
      '2. 使用标准 Markdown 排版（标题、列表、加粗、表格等），所有数学公式一律使用 LaTeX：行内用 `$...$`，独立公式块用 `$$...$$`。',
      '3. 这是纯答疑对话：不要调用文件读写、终端命令或 study_* 制题工具，不要输出多余的 JSON 外壳，直接输出最终给学生看的 Markdown 回复。',
      '4. 如果用户划选了题面或解析中的某一小段，请紧扣该片段结合上下文解答；若用户是在继续追问，请承接前文不要重复啰嗦。',
    ].join('\n'),
  ];

  if (scratchpadMode) {
    sections.push('## 当前页面\n用户正在「数学草稿纸」空白页面中进行自由演算。');
  } else if (question && typeof question === 'object') {
    const qLines = ['## 当前题目上下文'];
    if (question.meta?.subject || question.meta?.source) {
      qLines.push(`- 学科/来源：${[question.meta.subject, question.meta.source].filter(Boolean).join(' · ')}`);
    }
    if (question.stem) {
      qLines.push(`### 题干\n${String(question.stem)}`);
    }
    if (Array.isArray(question.choices) && question.choices.length > 0) {
      const letters = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];
      qLines.push(
        '### 选项\n' + question.choices.map((c, idx) => `- ${letters[idx] ?? idx + 1}. ${String(c)}`).join('\n'),
      );
    }
    if (includeSolution || quote?.source === 'solution') {
      if (question.answer) {
        qLines.push(`### 参考答案\n${String(question.answer)}`);
      }
      if (question.solution?.summary) {
        qLines.push(`### 解析思路\n${String(question.solution.summary)}`);
      }
      if (Array.isArray(question.solution?.steps) && question.solution.steps.length > 0) {
        const stepsText = question.solution.steps
          .map((s, idx) => `${idx + 1}. **${String(s.title || `步骤 ${idx + 1}`)}**：${String(s.body || '')}`)
          .join('\n');
        qLines.push(`### 解析步骤\n${stepsText}`);
      }
    } else {
      qLines.push('（提示：用户尚未展开本题答案与解析，如用户只问思路，请先做启发式引导；如用户明确要完整解答或答案，可直接给出。）');
    }
    sections.push(qLines.join('\n\n'));
  }

  if (quote && typeof quote.text === 'string' && quote.text.trim()) {
    const srcLabel = quote.source === 'solution' ? '答案与解析' : '题目';
    sections.push(`## 用户划选引用的片段（来自${srcLabel}）\n> ${quote.text.trim().replace(/\r?\n/g, '\n> ')}`);
  }

  const trimmed = Array.isArray(messages)
    ? messages
        .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
        .slice(-24)
    : [];

  if (trimmed.length > 0) {
    const historyLines = ['## 对话记录'];
    for (const m of trimmed) {
      const tag = m.role === 'user' ? '【学生】' : '【助教】';
      historyLines.push(`${tag}\n${m.content.trim()}`);
    }
    sections.push(historyLines.join('\n\n'));
  }

  sections.push('请针对对话记录中【学生】的最后一条消息，直接给出【助教】的 Markdown/LaTeX 回复：');
  return sections.join('\n\n---\n\n');
}
