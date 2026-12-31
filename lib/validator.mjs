/**
 * 素笺学习（InkStudy）题目 / 原始拆题 / 题库校验器（纯 ESM）
 *
 * 优先加载宿主/仓库中的 `katex` 与 `@xmldom/xmldom` 执行完整编译与 XML 校验；
 * 若在精简环境中未安装，自动降级到内置零依赖语法与安全检查，并在返回中标明 `engines`。
 */

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CHOICE_PREFIX_RE = /^\s*(?:[A-Ha-h][.、:：)\]]|（[A-Ha-h]）|\([A-Ha-h]\))\s*/;
const FORBIDDEN_TAGS = new Set([
  'script',
  'foreignobject',
  'image',
  'iframe',
  'object',
  'embed',
  'audio',
  'video',
  'style',
  'a',
]);
const ALLOWED_TAGS = new Set([
  'svg',
  'g',
  'path',
  'circle',
  'ellipse',
  'rect',
  'line',
  'polyline',
  'polygon',
  'text',
  'tspan',
  'defs',
  'marker',
  'clippath',
  'lineargradient',
  'radialgradient',
  'stop',
  'title',
  'desc',
  'use',
]);
const MIN_FONT_SIZE = 9;
const MAX_VIEWBOX_DIM = 1200;

let katexModPromise = null;
let xmldomPromise = null;

async function getKatex() {
  if (!katexModPromise) {
    katexModPromise = import('katex')
      .then((m) => m.default ?? m)
      .catch(() => null);
  }
  return katexModPromise;
}

async function getXmlDomParser() {
  if (!xmldomPromise) {
    xmldomPromise = import('@xmldom/xmldom')
      .then((m) => m.DOMParser ?? null)
      .catch(() => null);
  }
  return xmldomPromise;
}

function isRecord(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function extractMathSegments(text) {
  const out = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] === '\\' && text[i + 1] === '$') {
      i += 2;
      continue;
    }
    if (text[i] === '$') {
      const isDisplay = text[i + 1] === '$';
      const len = isDisplay ? 2 : 1;
      let j = i + len;
      let found = false;
      while (j < text.length) {
        if (text[j] === '\\') {
          j += 2;
          continue;
        }
        if ((isDisplay && text[j] === '$' && text[j + 1] === '$') || (!isDisplay && text[j] === '$')) {
          found = true;
          break;
        }
        j++;
      }
      if (!found) {
        out.push({ expr: text.slice(i + len), displayMode: isDisplay, unclosed: true });
        break;
      }
      out.push({ expr: text.slice(i + len, j), displayMode: isDisplay, unclosed: false });
      i = j + len;
      continue;
    }
    i++;
  }
  return out;
}

function hasBalancedBraces(expr) {
  let depth = 0;
  for (let i = 0; i < expr.length; i++) {
    if (expr[i] === '\\') {
      i++;
      continue;
    }
    if (expr[i] === '{') depth++;
    else if (expr[i] === '}') {
      depth--;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

function checkLatex(text, loc, katex, errors, warnings) {
  if (typeof text !== 'string') return;
  if (/\\\(|\\\)|\\\[|\\\]/.test(text)) {
    warnings.push(`${loc}: 检测到 \\(...\\) 或 \\[...\\]，请统一改为 $...$ / $$...$$`);
  }
  for (const seg of extractMathSegments(text)) {
    if (seg.unclosed) {
      errors.push(`${loc}: 未闭合的 LaTeX 分隔符 (${seg.displayMode ? '$$' : '$'})`);
      continue;
    }
    if (!seg.expr.trim()) continue;
    if (!hasBalancedBraces(seg.expr)) {
      errors.push(`${loc}: LaTeX 花括号未配对 [${seg.expr.slice(0, 80)}]`);
      continue;
    }
    if (katex) {
      try {
        katex.renderToString(seg.expr, {
          displayMode: seg.displayMode,
          throwOnError: true,
          strict: 'ignore',
          trust: false,
        });
      } catch (err) {
        errors.push(`${loc}: KaTeX 编译失败 [${seg.expr.slice(0, 80)}] -> ${err.message}`);
      }
    }
  }
}

export function parseViewBox(vb) {
  const parts = String(vb)
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null;
  if (parts[2] <= 0 || parts[3] <= 0) return null;
  return { x: parts[0], y: parts[1], w: parts[2], h: parts[3] };
}

function checkSvgFallbackRegex(svg, loc, errors) {
  if (!/^\s*<svg[\s>]/i.test(svg) || !/<\/svg>\s*$/i.test(svg)) {
    errors.push(`${loc}: 根节点必须是 <svg>...</svg>`);
    return;
  }
  for (const tag of FORBIDDEN_TAGS) {
    if (new RegExp(`<\\s*${tag}\\b`, 'i').test(svg)) {
      errors.push(`${loc}: 禁止使用 <${tag}> 标签`);
    }
  }
  if (/\bon[a-z]+\s*=/i.test(svg)) {
    errors.push(`${loc}: 禁止内联 on* 事件属性`);
  }
  if (/\b(?:xlink:)?(?:href|src)\s*=\s*['"]\s*(?!#)/i.test(svg)) {
    errors.push(`${loc}: 禁止外链 href/src（仅允许同文档 #id）`);
  }
  if (/url\s*\(\s*['"]?\s*(?!#)/i.test(svg)) {
    errors.push(`${loc}: 禁止外部 url() 引用`);
  }
  if (/@import|javascript:|data:/i.test(svg)) {
    errors.push(`${loc}: 检测到不安全协议或 @import`);
  }
  const vbMatch = svg.match(/<svg\b[^>]*\bviewBox\s*=\s*['"]([^'"]+)['"]/i);
  return vbMatch ? vbMatch[1] : null;
}

function checkSvg(figId, fig, loc, XmlDOMParser, errors, warnings) {
  const vb = parseViewBox(fig.viewBox);
  if (!vb) {
    errors.push(`${loc}: viewBox 无效或宽高非正 (${fig.viewBox})`);
  } else if (vb.w > MAX_VIEWBOX_DIM || vb.h > MAX_VIEWBOX_DIM) {
    errors.push(`${loc}: viewBox 超过上限 ${MAX_VIEWBOX_DIM} (${vb.w}x${vb.h})`);
  }

  if (!XmlDOMParser) {
    const rootVbStr = checkSvgFallbackRegex(fig.svg, loc, errors);
    if (!rootVbStr) {
      errors.push(`${loc}: <svg> 缺少 viewBox 属性`);
    } else if (vb) {
      const r = parseViewBox(rootVbStr);
      if (!r || r.x !== vb.x || r.y !== vb.y || r.w !== vb.w || r.h !== vb.h) {
        errors.push(`${loc}: <svg viewBox="${rootVbStr}"> 与外层 viewBox="${fig.viewBox}" 不一致`);
      }
    }
    return;
  }

  const parseErrors = [];
  const parser = new XmlDOMParser({
    onError: (level, msg) => {
      if (level === 'error' || level === 'fatalError') parseErrors.push(String(msg).trim());
    },
  });

  let doc;
  try {
    doc = parser.parseFromString(fig.svg, 'image/svg+xml');
  } catch (err) {
    errors.push(`${loc}: SVG 解析异常 -> ${err.message}`);
    return;
  }
  if (parseErrors.length > 0) {
    errors.push(`${loc}: SVG XML 语法错误 -> ${parseErrors[0]}`);
    return;
  }

  const root = doc.documentElement;
  if (!root || String(root.tagName).toLowerCase() !== 'svg') {
    errors.push(`${loc}: 根节点必须是 <svg>`);
    return;
  }

  const rootVbStr = root.getAttribute('viewBox');
  if (!rootVbStr) {
    errors.push(`${loc}: <svg> 缺少 viewBox 属性`);
  } else if (vb) {
    const r = parseViewBox(rootVbStr);
    if (!r || r.x !== vb.x || r.y !== vb.y || r.w !== vb.w || r.h !== vb.h) {
      errors.push(`${loc}: <svg viewBox="${rootVbStr}"> 与外层 viewBox="${fig.viewBox}" 不一致`);
    }
  }

  const walk = (node) => {
    if (!node || node.nodeType !== 1) return;
    const tag = String(node.tagName || '').toLowerCase().replace(/^svg:/, '');
    if (FORBIDDEN_TAGS.has(tag)) {
      errors.push(`${loc}: 禁止使用 <${tag}> 标签`);
      return;
    }
    if (!ALLOWED_TAGS.has(tag)) {
      errors.push(`${loc}: 不支持的 SVG 标签 <${tag}>`);
      return;
    }

    const attrs = node.attributes || [];
    for (let i = 0; i < attrs.length; i++) {
      const name = String(attrs[i].name || '').toLowerCase();
      const val = String(attrs[i].value || '').trim();
      if (name.startsWith('on')) errors.push(`${loc}: 禁止内联事件属性 ${attrs[i].name}`);
      if ((name === 'href' || name === 'xlink:href' || name === 'src') && !val.startsWith('#')) {
        errors.push(`${loc}: 禁止外链属性 ${attrs[i].name}="${val}"（仅允许 #id）`);
      }
      if (/url\s*\(\s*['"]?\s*(?!#)/i.test(val)) {
        errors.push(`${loc}: 禁止外部 url() 引用 ${attrs[i].name}`);
      }
      if (/@import|javascript:|data:|expression\s*\(/i.test(val)) {
        errors.push(`${loc}: 检测到不安全样式值 ${attrs[i].name}`);
      }
      if (name === 'font-size') {
        const n = parseFloat(val);
        if (Number.isFinite(n) && n < MIN_FONT_SIZE) {
          errors.push(`${loc}: font-size="${val}" 低于最小可读字号 ${MIN_FONT_SIZE}`);
        } else if (Number.isFinite(n) && n < 11) {
          warnings.push(`${loc} (${figId}): <text> 字号 ${n} 偏小，建议 >= 12`);
        }
      }
      if (name === 'font-family' && /http|url\(/i.test(val)) {
        errors.push(`${loc}: 禁止引用外链字体`);
      }
    }
    for (let child = node.firstChild; child; child = child.nextSibling) walk(child);
  };
  walk(root);
}

function validateQuestionSync(q, label, katex, XmlDOMParser, errors, warnings) {
  if (!isRecord(q)) {
    errors.push(`${label}: 必须是 JSON 对象`);
    return;
  }
  const allowedTop = new Set(['id', 'stem', 'figure', 'choices', 'answer', 'solution', 'meta']);
  for (const k of Object.keys(q)) {
    if (!allowedTop.has(k)) errors.push(`${label}: 存在未定义字段 "${k}"`);
  }
  if (typeof q.id !== 'string' || !ID_RE.test(q.id)) {
    errors.push(`${label}.id: 必须是 1-64 位字母数字/._-`);
  }
  const loc = typeof q.id === 'string' && q.id ? `题目[${q.id}]` : label;

  if (typeof q.stem !== 'string' || q.stem.trim().length < 2 || q.stem.length > 4000) {
    errors.push(`${loc}.stem: 必须是 2-4000 字字符串`);
  } else {
    checkLatex(q.stem, `${loc}.stem`, katex, errors, warnings);
  }

  if (typeof q.answer !== 'string' || q.answer.trim().length < 1 || q.answer.length > 500) {
    errors.push(`${loc}.answer: 必须是 1-500 字字符串`);
  } else {
    checkLatex(q.answer, `${loc}.answer`, katex, errors, warnings);
  }

  if (q.choices !== undefined) {
    if (!Array.isArray(q.choices) || q.choices.length < 2 || q.choices.length > 8) {
      errors.push(`${loc}.choices: 必须是 2-8 项字符串数组`);
    } else {
      q.choices.forEach((c, idx) => {
        if (typeof c !== 'string' || c.trim().length < 1 || c.length > 400) {
          errors.push(`${loc}.choices[${idx}]: 必须是 1-400 字字符串`);
        } else {
          if (CHOICE_PREFIX_RE.test(c)) {
            warnings.push(`${loc}.choices[${idx}]: 包含 "A."/"B." 等前缀，建议去掉（前端会自动渲染字母圈）`);
          }
          checkLatex(c, `${loc}.choices[${idx}]`, katex, errors, warnings);
        }
      });
      // 检查选择题答案字母是否在范围内
      if (typeof q.answer === 'string' && /^[A-Za-z]+$/.test(q.answer.trim())) {
        const letters = q.answer.trim().toUpperCase();
        const maxCode = 65 + q.choices.length - 1;
        for (const ch of letters) {
          if (ch.charCodeAt(0) > maxCode) {
            errors.push(`${loc}.answer: 选项字母 "${ch}" 超出 choices 长度 (${q.choices.length})`);
          }
        }
      }
    }
  }

  if (!isRecord(q.meta)) {
    errors.push(`${loc}.meta: 必填且为对象`);
  } else {
    if (typeof q.meta.subject !== 'string' || !q.meta.subject.trim()) errors.push(`${loc}.meta.subject: 必填`);
    if (typeof q.meta.difficulty !== 'number' || !Number.isInteger(q.meta.difficulty) || q.meta.difficulty < 1 || q.meta.difficulty > 5) {
      errors.push(`${loc}.meta.difficulty: 必须是 1-5 的整数`);
    }
    if (typeof q.meta.source !== 'string' || !q.meta.source.trim()) errors.push(`${loc}.meta.source: 必填来源`);
  }

  if (!isRecord(q.solution)) {
    errors.push(`${loc}.solution: 必填且为对象`);
    return;
  }

  const allowedSol = new Set(['summary', 'steps', 'figures']);
  for (const k of Object.keys(q.solution)) {
    if (!allowedSol.has(k)) errors.push(`${loc}.solution: 存在未定义字段 "${k}"`);
  }

  if (typeof q.solution.summary !== 'string' || !q.solution.summary.trim() || q.solution.summary.length > 600) {
    errors.push(`${loc}.solution.summary: 必须是 1-600 字结论概述`);
  } else {
    checkLatex(q.solution.summary, `${loc}.solution.summary`, katex, errors, warnings);
  }

  const figures = isRecord(q.solution.figures) ? q.solution.figures : {};
  if (q.solution.figures !== undefined && !isRecord(q.solution.figures)) {
    errors.push(`${loc}.solution.figures: 必须是对象`);
  } else {
    for (const [figId, fig] of Object.entries(figures)) {
      if (!isRecord(fig)) {
        errors.push(`${loc}.figures.${figId}: 必须是对象`);
        continue;
      }
      if (fig.type !== 'svg') errors.push(`${loc}.figures.${figId}.type: 仅支持 "svg"`);
      if (typeof fig.viewBox !== 'string') errors.push(`${loc}.figures.${figId}.viewBox: 必填`);
      if (typeof fig.svg !== 'string' || fig.svg.length < 10 || fig.svg.length > 65536) {
        errors.push(`${loc}.figures.${figId}.svg: 必填且 10B–64KB`);
      } else {
        checkSvg(figId, fig, `${loc}.figures.${figId}`, XmlDOMParser, errors, warnings);
      }
    }
  }

  if (q.figure !== undefined) {
    if (typeof q.figure !== 'string' || !(q.figure in figures)) {
      errors.push(`${loc}.figure: 引用的图 "${String(q.figure)}" 不存在于 solution.figures`);
    }
  }

  if (!Array.isArray(q.solution.steps) || q.solution.steps.length < 1 || q.solution.steps.length > 24) {
    errors.push(`${loc}.solution.steps: 必须是 1-24 步数组`);
  } else {
    q.solution.steps.forEach((step, idx) => {
      if (!isRecord(step)) {
        errors.push(`${loc}.steps[${idx}]: 必须是对象`);
        return;
      }
      if (typeof step.title !== 'string' || !step.title.trim() || step.title.length > 100) {
        errors.push(`${loc}.steps[${idx}].title: 必填（≤ 100 字）`);
      } else {
        checkLatex(step.title, `${loc}.steps[${idx}].title`, katex, errors, warnings);
      }
      if (typeof step.body !== 'string' || !step.body.trim() || step.body.length > 4000) {
        errors.push(`${loc}.steps[${idx}].body: 必填（≤ 4000 字）`);
      } else {
        checkLatex(step.body, `${loc}.steps[${idx}].body`, katex, errors, warnings);
      }
      if (step.figure !== undefined && (typeof step.figure !== 'string' || !(step.figure in figures))) {
        errors.push(`${loc}.steps[${idx}].figure: 引用的图 "${String(step.figure)}" 不存在`);
      }
    });
  }
}

export async function validateStudyPayload(payload) {
  const [katex, XmlDOMParser] = await Promise.all([getKatex(), getXmlDomParser()]);
  const errors = [];
  const warnings = [];
  const engines = {
    katex: Boolean(katex),
    xml: Boolean(XmlDOMParser),
  };

  if (!isRecord(payload)) {
    return { valid: false, errors: ['根节点必须是 JSON 对象'], warnings, questionCount: 0, engines };
  }

  if (Array.isArray(payload.questions)) {
    if (typeof payload.id !== 'string' || !ID_RE.test(payload.id)) {
      errors.push('题库 id 必须是 1-64 位字母数字/._-');
    }
    if (typeof payload.title !== 'string' || !payload.title.trim()) {
      errors.push('题库 title 必填');
    }
    if (payload.questions.length === 0) errors.push('题库 questions 不能为空');
    const seen = new Set();
    payload.questions.forEach((q, idx) => {
      if (isRecord(q) && typeof q.id === 'string') {
        if (seen.has(q.id)) errors.push(`题目 ID 重复: ${q.id}`);
        seen.add(q.id);
      }
      validateQuestionSync(q, `questions[${idx}]`, katex, XmlDOMParser, errors, warnings);
    });
    return { valid: errors.length === 0, errors, warnings, questionCount: payload.questions.length, engines };
  }

  validateQuestionSync(payload, 'root', katex, XmlDOMParser, errors, warnings);
  return { valid: errors.length === 0, errors, warnings, questionCount: 1, engines };
}

export function validateRawQuestion(raw) {
  const errors = [];
  if (!isRecord(raw)) return { valid: false, errors: ['raw-question 必须是 JSON 对象'] };
  if (typeof raw.id !== 'string' || !ID_RE.test(raw.id)) errors.push('id 必须是 1-64 位字母数字/._-');
  if (typeof raw.sourceNumber !== 'string' || !raw.sourceNumber.trim()) errors.push('sourceNumber 必填');
  if (typeof raw.page !== 'number' || !Number.isInteger(raw.page) || raw.page < 1) errors.push('page 必须是 >= 1 的整数');
  if (typeof raw.stem !== 'string' || raw.stem.trim().length < 2) errors.push('stem 必填');
  if (typeof raw.hasFigure !== 'boolean') errors.push('hasFigure 必须是布尔值');
  if (raw.choices !== undefined && (!Array.isArray(raw.choices) || raw.choices.length < 2)) {
    errors.push('choices 若提供则至少 2 项');
  }
  if (!isRecord(raw.meta) || typeof raw.meta.subject !== 'string' || typeof raw.meta.source !== 'string') {
    errors.push('meta.subject 与 meta.source 必填');
  }
  return { valid: errors.length === 0, errors };
}

export function stripChoicePrefix(choice) {
  return String(choice).replace(CHOICE_PREFIX_RE, '').trim();
}
