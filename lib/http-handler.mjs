/**
 * 素笺学习 ↔ DSH HTTP/SSE 连接通道 + 可选静态前端托管处理器
 * 严格遵循 `schemas/protocol.md` 契约，可挂载到 `ctx.webServer.register(...)` 或 `node:http`。
 */

import fs from 'node:fs';
import path from 'node:path';
import { ensurePdfPageImagesAsync, extractPdfPagesAsync, parsePageRange, probePdfCapabilities } from './pdf.mjs';
import { detectFileKind, extractOfficeDocumentAsync, ingestImagesAsync, probeOfficeCapabilities } from './office-media.mjs';
import { buildChatPrompt, buildIngestPrompt, buildRevisePrompt, buildSolvePrompt, extractJsonObject } from './prompts.mjs';
import { SKILL_NAMES } from './skill-provider.mjs';
import { stripChoicePrefix, validateRawQuestion, validateStudyPayload } from './validator.mjs';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
};

const INGEST_BATCH_PAGES = 4;
const INGEST_AUTO_MAX_PAGES = 24;

function isLoopback(addr = '') {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(data));
}

function startSse(req, res) {
  // 禁用长连接 SSE 超时，避免多题批量制题或慢速解析被 Node 默认超时断开
  req?.setTimeout?.(0);
  res?.setTimeout?.(0);
  req?.socket?.setTimeout?.(0);

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  const timer = setInterval(() => {
    if (res.writableEnded || res.destroyed) {
      clearInterval(timer);
      return;
    }
    res.write(': keepalive\n\n');
  }, 15000);
  timer.unref?.();
  const stop = () => clearInterval(timer);
  res.once('close', stop);
  res.once('finish', stop);
  return (event, data) => {
    if (res.writableEnded || res.destroyed) return;
    res.write(`event: ${event}\n`);
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  };
}

function readRawBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error(`请求体超过上限 ${(maxBytes / 1024 / 1024).toFixed(0)} MB`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  const buf = await readRawBody(req, maxBytes);
  const text = buf.toString('utf8').trim();
  if (!text) return {};
  return JSON.parse(text);
}

/**
 * 将模型偶发输出的 `\(...\)` 与 `\[...\]` 统一转为 `$...$` 与 `$$...$$`
 */
function normalizeMathDelimiters(text) {
  if (typeof text !== 'string') return text;
  if (!/\\[()[\]]/.test(text)) return text;
  return text
    .replace(/\\\[([\s\S]*?)\\\]/g, (_, inner) => `$$${inner}$$`)
    .replace(/\\\(([\s\S]*?)\\\)/g, (_, inner) => `$${inner}$`);
}

function normalizeDifficulty(val, fallback = 2) {
  const n = typeof val === 'number' ? Math.round(val) : parseInt(String(val ?? ''), 10);
  if (Number.isInteger(n) && n >= 1 && n <= 5) return n;
  return fallback;
}

function normalizeRawQuestion(item, seqIndex, manifest, defaultPage = 1) {
  const src = isPlainObject(item) ? item : {};
  const idRaw = typeof src.id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(src.id.trim())
    ? src.id.trim()
    : `q-${String(seqIndex + 1).padStart(3, '0')}`;
  const sourceNumberRaw =
    src.sourceNumber !== undefined && src.sourceNumber !== null && String(src.sourceNumber).trim()
      ? String(src.sourceNumber).trim().slice(0, 24)
      : String(seqIndex + 1);
  const pageNum = Math.max(1, parseInt(String(src.page ?? defaultPage), 10) || defaultPage);

  const metaIn = isPlainObject(src.meta) ? src.meta : {};
  const meta = {
    ...metaIn,
    subject:
      typeof metaIn.subject === 'string' && metaIn.subject.trim()
        ? metaIn.subject.trim().slice(0, 32)
        : manifest.subject || '数学',
    difficulty: normalizeDifficulty(metaIn.difficulty, 2),
    source:
      typeof metaIn.source === 'string' && metaIn.source.trim()
        ? metaIn.source.trim().slice(0, 120)
        : manifest.title || manifest.filename || '导入试卷',
  };

  const out = {
    id: idRaw,
    sourceNumber: sourceNumberRaw,
    page: pageNum,
    stem: normalizeMathDelimiters(typeof src.stem === 'string' ? src.stem.trim() : ''),
    hasFigure: Boolean(src.hasFigure),
    meta,
  };

  if (Array.isArray(src.pages)) {
    const cleanPages = src.pages
      .map((p) => parseInt(String(p), 10))
      .filter((p) => Number.isInteger(p) && p >= 1);
    if (cleanPages.length > 0) out.pages = cleanPages;
  }
  if (typeof src.section === 'string' && src.section.trim()) {
    out.section = src.section.trim().slice(0, 60);
  }
  if (Array.isArray(src.choices)) {
    const cleaned = src.choices
      .map((c) => normalizeMathDelimiters(stripChoicePrefix(c)))
      .filter((c) => c.length > 0);
    if (cleaned.length >= 2) out.choices = cleaned.slice(0, 8);
  }
  if (Number.isInteger(src.figurePage) && src.figurePage >= 1) {
    out.figurePage = src.figurePage;
  }
  if (Array.isArray(src.figureBox) && src.figureBox.length === 4 && src.figureBox.every((n) => typeof n === 'number' && Number.isFinite(n))) {
    out.figureBox = src.figureBox;
  }
  if (typeof src.figureDescription === 'string' && src.figureDescription.trim()) {
    out.figureDescription = src.figureDescription.trim().slice(0, 800);
  }
  if (typeof src.rawAnswer === 'string' && src.rawAnswer.trim()) {
    out.rawAnswer = normalizeMathDelimiters(src.rawAnswer.trim()).slice(0, 1000);
  }
  if (typeof src.rawSolution === 'string' && src.rawSolution.trim()) {
    out.rawSolution = normalizeMathDelimiters(src.rawSolution.trim()).slice(0, 4000);
  }
  if (typeof src.confidence === 'number' && Number.isFinite(src.confidence)) {
    out.confidence = Math.max(0, Math.min(1, src.confidence));
  }
  if (typeof src.notes === 'string' && src.notes.trim()) {
    out.notes = src.notes.trim().slice(0, 400);
  }
  return out;
}

function normalizeCandidateQuestion(parsed, fallbackId, fallbackMeta) {
  const raw = isPlainObject(parsed?.question) ? parsed.question : isPlainObject(parsed) ? parsed : {};
  const fbMeta = isPlainObject(fallbackMeta) ? fallbackMeta : {};
  const metaIn = isPlainObject(raw.meta) ? raw.meta : {};

  const out = {
    id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : fallbackId,
    stem: typeof raw.stem === 'string' ? normalizeMathDelimiters(raw.stem.trim()) : raw.stem,
    answer:
      typeof raw.answer === 'string'
        ? normalizeMathDelimiters(raw.answer.trim())
        : raw.answer !== undefined && raw.answer !== null
          ? normalizeMathDelimiters(String(raw.answer).trim())
          : raw.answer,
    meta: {
      ...fbMeta,
      ...metaIn,
      subject:
        typeof metaIn.subject === 'string' && metaIn.subject.trim()
          ? metaIn.subject.trim()
          : typeof fbMeta.subject === 'string' && fbMeta.subject.trim()
            ? fbMeta.subject.trim()
            : '数学',
      difficulty: normalizeDifficulty(metaIn.difficulty, normalizeDifficulty(fbMeta.difficulty, 2)),
      source:
        typeof metaIn.source === 'string' && metaIn.source.trim()
          ? metaIn.source.trim()
          : typeof fbMeta.source === 'string' && fbMeta.source.trim()
            ? fbMeta.source.trim()
            : '导入题库',
    },
  };

  if (typeof raw.figure === 'string' && raw.figure.trim()) {
    out.figure = raw.figure.trim();
  }

  if (Array.isArray(raw.choices)) {
    const cleaned = raw.choices
      .map((c) => normalizeMathDelimiters(stripChoicePrefix(c)))
      .filter((c) => c.length > 0);
    if (cleaned.length > 0) {
      out.choices = cleaned;
    }
  }

  if (isPlainObject(raw.solution)) {
    const sol = {
      summary:
        typeof raw.solution.summary === 'string'
          ? normalizeMathDelimiters(raw.solution.summary.trim())
          : raw.solution.summary,
      steps: Array.isArray(raw.solution.steps)
        ? raw.solution.steps.map((st) => {
            if (!isPlainObject(st)) return st;
            const sOut = {
              title: typeof st.title === 'string' ? normalizeMathDelimiters(st.title.trim()) : st.title,
              body: typeof st.body === 'string' ? normalizeMathDelimiters(st.body.trim()) : st.body,
            };
            if (typeof st.figure === 'string' && st.figure.trim()) {
              sOut.figure = st.figure.trim();
            }
            return sOut;
          })
        : raw.solution.steps,
    };

    if (isPlainObject(raw.solution.figures) && Object.keys(raw.solution.figures).length > 0) {
      const figs = {};
      for (const [k, v] of Object.entries(raw.solution.figures)) {
        if (!isPlainObject(v)) continue;
        figs[k] = {
          ...v,
          ...(typeof v.caption === 'string' ? { caption: normalizeMathDelimiters(v.caption) } : {}),
        };
      }
      if (Object.keys(figs).length > 0) sol.figures = figs;
    }
    out.solution = sol;
  } else if (raw.solution !== undefined) {
    out.solution = raw.solution;
  }

  // 若 figure 指向不存在的 figures 且完全没有 figures，清理悬空 null/无效空串（保留非空字符串让校验器报真错）
  return out;
}

/**
 * 根据用户填写的 pageRange 或 customRequirements 中的页码/年份提示，智能选择待拆页码列表
 */
function selectTargetPagesForIngest(store, jobId, manifest, pageRange, customRequirements) {
  const total = manifest.pageCount || (manifest.pages?.length ?? 0);
  if (total === 0) return { pages: [], note: null };

  // 1. 显式页码范围
  const explicit = parsePageRange(pageRange, total);
  if (explicit.explicit) {
    if (explicit.pages.length === 0) {
      return {
        pages: [],
        error: `页码范围「${pageRange}」无效或超出本 PDF 页数（共 ${total} 页）`,
      };
    }
    return {
      pages: explicit.pages,
      note:
        explicit.invalid.length > 0
          ? `已按页码范围选择 ${explicit.pages.length} 页（忽略无效片段：${explicit.invalid.join(', ')}）`
          : `已按指定页码范围拆题：第 ${explicit.pages.join(', ')} 页`,
    };
  }

  const req = String(customRequirements || '').trim();

  // 2. 需求文本里显式写了页码范围（如「只拆第 1-3 页」「前 5 页」「第10页到第12页」）
  if (req) {
    const rangeHint =
      req.match(/(?:第\s*)?(\d+\s*[-–—~～至到]\s*\d+)\s*页/) ||
      req.match(/((?:前|后)\s*\d+\s*页)/) ||
      req.match(/第\s*(\d+(?:\s*[,，、]\s*\d+)*)\s*页/);
    if (rangeHint) {
      const inferred = parsePageRange(rangeHint[1], total);
      if (inferred.pages.length > 0) {
        return {
          pages: inferred.pages,
          note: `已根据你的要求自动锁定第 ${inferred.pages.join(', ')} 页`,
        };
      }
    }
  }

  // 3. 大 PDF（> 12 页）且用户在要求里指定了具体年份（如「只拆 2026 年真题」「只要 25 年」），用已提取文本层定位页码
  if (total > 12 && req) {
    const yearMatch = req.match(/\b((?:19|20)\d{2})\b/) || req.match(/(?:^|[^\d])([12]\d)\s*年/);
    if (yearMatch) {
      const yearStr = yearMatch[1].length === 2 ? `20${yearMatch[1]}` : yearMatch[1];
      const headingPages = [];
      const anyPages = [];
      const yearHeadingRe = new RegExp(`(?:^|\\n)[^\\n]{0,16}${yearStr}\\s*年`);
      const nextYearHeadingRe = /(?:^|\n)[^\n]{0,16}(?:19|20)\d{2}\s*年/;

      for (let p = 1; p <= total; p++) {
        const txt = store.getPageText(jobId, p);
        if (!txt) continue;
        // 跳过目录页（含「目录」或单页列出 >= 4 个不同年份）
        const distinctYears = new Set(txt.match(/\b(?:19|20)\d{2}\b/g) || []);
        if (/目\s*录/.test(txt.slice(0, 200)) || distinctYears.size >= 4) continue;
        if (yearHeadingRe.test(txt)) headingPages.push(p);
        else if (txt.includes(yearStr)) anyPages.push(p);
      }

      if (headingPages.length > 0) {
        const picked = new Set();
        for (const startP of headingPages) {
          picked.add(startP);
          // 向后延续同一套试卷，直到碰到下一个不同年份的标题页或最多延续 8 页
          for (let q = startP + 1; q <= Math.min(total, startP + 8); q++) {
            const qTxt = store.getPageText(jobId, q);
            if (!qTxt) {
              picked.add(q);
              continue;
            }
            const otherYear = qTxt.match(nextYearHeadingRe);
            if (otherYear && !otherYear[0].includes(yearStr)) break;
            picked.add(q);
          }
        }
        const sorted = Array.from(picked).sort((a, b) => a - b);
        return {
          pages: sorted,
          note: `已根据你的要求在 ${total} 页 PDF 中定位到含「${yearStr}年」的第 ${sorted[0]}–${sorted[sorted.length - 1]} 页（共 ${sorted.length} 页）`,
        };
      }

      if (anyPages.length > 0 && anyPages.length <= INGEST_AUTO_MAX_PAGES) {
        return {
          pages: anyPages,
          note: `已根据你的要求定位到包含「${yearStr}」的 ${anyPages.length} 页（第 ${anyPages.join(', ')} 页）`,
        };
      }
    }
  }

  // 4. 全部页（若 PDF 极大且未填写页码范围，自动先拆前 24 页并提醒用户可用页码范围拆其余页）
  const all = Array.from({ length: total }, (_, i) => i + 1);
  if (all.length > INGEST_AUTO_MAX_PAGES) {
    return {
      pages: all.slice(0, INGEST_AUTO_MAX_PAGES),
      note: `本 PDF 共 ${total} 页且未指定页码范围，本次先拆前 ${INGEST_AUTO_MAX_PAGES} 页；如需提取后面页面，请在「页码范围」填写如 25-40 或在要求中指定年份`,
    };
  }
  return { pages: all, note: null };
}

export function createApiHandler({
  store,
  runner,
  skillRoot,
  apiPrefix = '/api/ink-study',
  authMode = 'required',
  apiToken = '',
  corsOrigin = '*',
  maxRetries = 3,
  maxPdfMb = 50,
  standalone = false,
  admitRequest = null,
  getDiagnostics = null,
  listModels = null,
}) {
  const normPrefix = apiPrefix.replace(/\/+$/, '');
  const maxPdfBytes = Math.max(1, maxPdfMb) * 1024 * 1024;

  function applyCors(res) {
    if (!corsOrigin) return;
    res.setHeader('Access-Control-Allow-Origin', corsOrigin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  }

  function checkAuth(req, peer) {
    if (peer) return { ok: true }; // 已通过 DSH 0.3+ 宿主 Peer 认证
    if (apiToken) {
      const auth = String(req.headers.authorization || '');
      if (auth === `Bearer ${apiToken}`) return { ok: true };
      return { ok: false, status: 401, error: 'Unauthorized: 缺少或错误的 Bearer Token' };
    }
    if (!standalone && authMode === 'required' && typeof admitRequest === 'function') {
      // DSH 0.2.x webServer 不自动拦截 route.auth，复用 ctx.connection.requestRejection
      const rejection = admitRequest(req);
      if (typeof rejection === 'number') {
        return {
          ok: false,
          status: rejection,
          error:
            rejection === 403
              ? 'Forbidden: Host/Origin 不在 DSH 信任列表，请用同源地址或添加 --trusted-host'
              : 'Unauthorized: 请先访问 DSH 启动链接完成登录，或配置 apiToken',
        };
      }
      if (rejection === undefined) return { ok: true };
    }
    if (isLoopback(req.socket?.remoteAddress)) return { ok: true };
    return { ok: false, status: 403, error: '未配置 apiToken / INK_STUDY_TOKEN，仅允许本机回环访问' };
  }

  async function runValidatedSingleSolve({ jobId, rawQuestion, customRequirements = '', emit, signal }) {
    const jobDir = store.jobDir(jobId);
    const manifest = store.getManifest(jobId);
    const effectiveReq = String(customRequirements || manifest?.customRequirements || '').trim();
    const feedback = store.getFeedback(jobId, rawQuestion.id);
    const beforeRev = manifest?.items?.[rawQuestion.id]?.revision ?? 0;

    // 若本题含原题图且对应页面 PNG 尚未渲染，先按需补渲染
    if (rawQuestion.hasFigure) {
      const figPage = rawQuestion.figurePage || rawQuestion.page || 1;
      await ensurePdfPageImagesAsync(path.join(jobDir, 'source.pdf'), path.join(jobDir, 'pages'), [figPage]);
    }

    store.setItemStatus(jobId, rawQuestion.id, 'generating', null);
    let lastErrors = [];

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      emit('status', {
        qid: rawQuestion.id,
        attempt,
        message:
          attempt === 1
            ? `正在制作 ${rawQuestion.id}（原第 ${rawQuestion.sourceNumber} 题）…`
            : `第 ${attempt}/${maxRetries} 次重试修复 ${rawQuestion.id}…`,
      });
      const prompt = buildSolvePrompt({
        skillRoot,
        jobDir,
        rawQuestion,
        customRequirements: effectiveReq,
        previousErrors: lastErrors,
        feedback,
      });
      try {
        const rawOut = await runner.run(prompt, {
          workDir: jobDir,
          signal,
          onDelta: (delta) => emit('delta', { qid: rawQuestion.id, delta }),
        });
        let extracted;
        try {
          extracted = extractJsonObject(rawOut);
        } catch (parseErr) {
          const curMeta = store.getManifest(jobId)?.items?.[rawQuestion.id];
          const toolSaved = curMeta && curMeta.revision > beforeRev ? store.getQuestion(jobId, rawQuestion.id) : null;
          if (!toolSaved) throw parseErr;
          extracted = toolSaved;
        }
        const parsed = normalizeCandidateQuestion(extracted, rawQuestion.id, rawQuestion.meta);
        const check = await validateStudyPayload(parsed);
        if (check.valid) {
          const saved = store.saveQuestion(jobId, parsed, { status: 'needs_review', note: `第 ${attempt} 次生成通过校验` });
          emit('question', {
            qid: saved.question.id,
            status: saved.meta.status,
            revision: saved.meta.revision,
            warnings: check.warnings,
            question: saved.question,
          });
          return { ok: true, question: saved.question };
        }
        lastErrors = check.errors;
        emit('status', { qid: rawQuestion.id, message: `校验未通过（${check.errors.length} 处），准备自动修复…`, errors: check.errors });
      } catch (err) {
        if (signal.aborted) throw err;
        lastErrors = [err instanceof Error ? err.message : String(err)];
        emit('status', { qid: rawQuestion.id, message: `生成异常：${lastErrors[0]}` });
      }
    }

    const errSummary = lastErrors.join('；') || '未知错误';
    store.setItemStatus(jobId, rawQuestion.id, 'failed', errSummary);
    emit('error', { qid: rawQuestion.id, error: `${rawQuestion.id} 失败：${errSummary}` });
    return { ok: false, error: errSummary };
  }

  return async function handleApi(req, res, peer) {
    applyCors(res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const auth = checkAuth(req, peer);
    if (!auth.ok) {
      sendJson(res, auth.status, { error: auth.error });
      return;
    }

    const url = new URL(req.url || '/', 'http://dsh.local');
    let sub = url.pathname;
    if (normPrefix && sub.startsWith(normPrefix)) {
      sub = sub.slice(normPrefix.length) || '/';
    }
    const method = req.method || 'GET';
    // 商业网关透传的已鉴权用户 ID；单机免费 DSH 模式为空字符串，行为与单用户一致
    const requestOwnerId = String(req.headers['x-ink-study-user'] || '').trim().slice(0, 128);

    // GET /health
    if (method === 'GET' && sub === '/health') {
      sendJson(res, 200, {
        ok: true,
        plugin: 'dsh-plugin-ink-study',
        version: '0.2.0',
        runnerMode: runner.getMode(),
        standalone,
        skills: SKILL_NAMES,
        pdf: probePdfCapabilities(),
        office: probeOfficeCapabilities(),
        dataDir: store.root,
        ...(typeof getDiagnostics === 'function' ? getDiagnostics() : {}),
      });
      return;
    }

    // GET /models
    if (method === 'GET' && sub === '/models') {
      try {
        const provider = url.searchParams.get('provider') || '';
        const models = typeof listModels === 'function' ? await listModels(provider) : [];
        const diag = typeof getDiagnostics === 'function' ? getDiagnostics() : {};
        sendJson(res, 200, { defaultModel: diag.defaultModel ?? null, models });
      } catch (err) {
        sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    // GET /skills
    if (method === 'GET' && sub === '/skills') {
      sendJson(res, 200, { skills: SKILL_NAMES });
      return;
    }

    // POST /validate
    if (method === 'POST' && sub === '/validate') {
      try {
        const body = await readJsonBody(req);
        const result = await validateStudyPayload(body);
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, 400, { valid: false, errors: [`无效 JSON: ${err.message}`] });
      }
      return;
    }

    // GET /banks
    if (method === 'GET' && sub === '/banks') {
      sendJson(res, 200, { banks: store.listBanks(requestOwnerId) });
      return;
    }

    // POST /banks（创建全新自定义题库或标准题库）
    if (method === 'POST' && sub === '/banks') {
      try {
        const body = await readJsonBody(req, 16 * 1024 * 1024);
        const saved = store.saveBank(body, '', requestOwnerId);
        sendJson(res, 201, { ok: true, bank: saved });
      } catch (err) {
        const code = err && typeof err === 'object' && err.statusCode ? err.statusCode : 400;
        sendJson(res, code, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    // GET / PUT / DELETE /banks/:bankId
    const bankMatch = sub.match(/^\/banks\/([^/]+)$/);
    if (bankMatch) {
      const targetId = decodeURIComponent(bankMatch[1]);
      if (method === 'GET') {
        const access = store.checkBankAccess(targetId, requestOwnerId);
        if (!access.ok) return sendJson(res, access.status, { error: access.error });
        sendJson(res, 200, access.bank);
        return;
      }
      if (method === 'PUT' || method === 'PATCH') {
        try {
          const body = await readJsonBody(req, 16 * 1024 * 1024);
          const saved = store.saveBank(body, targetId, requestOwnerId);
          sendJson(res, 200, { ok: true, bank: saved });
        } catch (err) {
          const code = err && typeof err === 'object' && err.statusCode ? err.statusCode : 400;
          sendJson(res, code, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }
      if (method === 'DELETE') {
        try {
          const deleted = store.deleteBank(targetId, requestOwnerId);
          sendJson(res, 200, { ok: true, deleted, id: targetId });
        } catch (err) {
          const code = err && typeof err === 'object' && err.statusCode ? err.statusCode : 400;
          sendJson(res, code, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }
    }

    // GET /jobs
    if (method === 'GET' && sub === '/jobs') {
      sendJson(res, 200, { jobs: store.listJobs(requestOwnerId) });
      return;
    }

    // 统一门禁：所有针对具体任务 /jobs/:jobId/* 的读写/生成/修订/删题/发布操作，严格校验归属用户
    const anyJobRoute = sub.match(/^\/jobs\/([^/]+)(?:\/|$)/);
    if (anyJobRoute && !['upload', 'pdf', 'text'].includes(anyJobRoute[1])) {
      const targetJobId = decodeURIComponent(anyJobRoute[1]);
      const access = store.checkJobAccess(targetJobId, requestOwnerId);
      if (!access.ok) {
        return sendJson(res, access.status, { error: access.error });
      }
    }

    // POST /jobs/upload（统一多格式入口：PDF / Word .docx/.doc / PPT .pptx/.ppt / 单张或多张图片）
    if (method === 'POST' && sub === '/jobs/upload') {
      try {
        req?.setTimeout?.(0);
        res?.setTimeout?.(0);
        const ct = String(req.headers['content-type'] || '');
        let items = [];
        let title = url.searchParams.get('title') || '';
        let subject = url.searchParams.get('subject') || '数学';
        let customRequirements = url.searchParams.get('requirements') || url.searchParams.get('customRequirements') || '';
        let pageRange = url.searchParams.get('pageRange') || '';

        if (ct.includes('application/json')) {
          const body = await readJsonBody(req, Math.ceil(maxPdfBytes * 1.45));
          title = body.title || title;
          subject = body.subject || subject;
          customRequirements = body.customRequirements ?? body.requirements ?? customRequirements;
          pageRange = body.pageRange ?? pageRange;

          if (Array.isArray(body.files) && body.files.length > 0) {
            for (const f of body.files.slice(0, 30)) {
              if (!f || !f.base64) continue;
              const clean = String(f.base64).replace(/^data:[^;]+;base64,/, '');
              items.push({
                filename: path.basename(String(f.filename || 'upload.bin')),
                mimeType: String(f.mimeType || ''),
                buffer: Buffer.from(clean, 'base64'),
              });
            }
          } else if (body.base64) {
            const clean = String(body.base64).replace(/^data:[^;]+;base64,/, '');
            items.push({
              filename: path.basename(String(body.filename || 'upload.bin')),
              mimeType: String(body.mimeType || ''),
              buffer: Buffer.from(clean, 'base64'),
            });
          }
        } else {
          const buf = await readRawBody(req, maxPdfBytes);
          items.push({
            filename: path.basename(String(url.searchParams.get('filename') || 'upload.bin')),
            mimeType: ct,
            buffer: buf,
          });
        }

        if (items.length === 0 || items.every((x) => !x.buffer || x.buffer.length === 0)) {
          return sendJson(res, 400, { error: '请上传至少一个有效的 PDF、Word、PPT 或图片文件' });
        }

        const kinds = items.map((it) => detectFileKind(it.filename, it.mimeType, it.buffer));
        if (kinds.includes('unknown')) {
          const bad = items[kinds.indexOf('unknown')].filename;
          return sendJson(res, 400, {
            error: `暂不支持的文件格式「${bad}」，请上传 PDF、Word (.docx/.doc)、PPT (.pptx/.ppt) 或图片 (.png/.jpg/.webp)`,
          });
        }

        const primaryKind = kinds.every((k) => k === 'image') ? 'image' : kinds[0];
        const primary = items[0];
        const defaultTitle =
          primaryKind === 'image' && items.length > 1
            ? `${primary.filename.replace(/\.[^.]+$/, '')} 等 ${items.length} 张图片`
            : primary.filename.replace(/\.[^.]+$/, '');

        const manifest = store.createJob({
          title: String(title || defaultTitle).trim(),
          sourceType: primaryKind,
          filename: primaryKind === 'image' && items.length > 1 ? `${primary.filename} (+${items.length - 1})` : primary.filename,
          subject,
          customRequirements,
          pageRange,
          ownerId: requestOwnerId,
        });

        const jobDir = store.jobDir(manifest.id);
        const pagesDir = path.join(jobDir, 'pages');
        let extracted;

        if (primaryKind === 'pdf') {
          const pdfPath = path.join(jobDir, 'source.pdf');
          fs.writeFileSync(pdfPath, primary.buffer);
          extracted = await extractPdfPagesAsync(pdfPath, pagesDir, { pageRange });
        } else if (primaryKind === 'word' || primaryKind === 'ppt') {
          const ext = path.extname(primary.filename).toLowerCase() || (primaryKind === 'word' ? '.docx' : '.pptx');
          const srcPath = path.join(jobDir, `source${ext}`);
          fs.writeFileSync(srcPath, primary.buffer);
          extracted = await extractOfficeDocumentAsync(srcPath, primaryKind, jobDir, pagesDir, { pageRange });
        } else {
          extracted = await ingestImagesAsync(items, pagesDir);
        }

        manifest.pages = extracted.pages;
        manifest.pageCount = extracted.pages.length;
        manifest.warnings = extracted.warnings;
        manifest.pdfEngine = extracted.engine;
        store.saveManifest(manifest);

        sendJson(res, 201, { job: store.getJobDetail(manifest.id) });
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    // POST /jobs/pdf
    if (method === 'POST' && sub === '/jobs/pdf') {
      try {
        req?.setTimeout?.(0);
        res?.setTimeout?.(0);
        const ct = String(req.headers['content-type'] || '');
        let pdfBuf;
        let filename = url.searchParams.get('filename') || 'upload.pdf';
        let title = url.searchParams.get('title') || '';
        let subject = url.searchParams.get('subject') || '数学';
        let customRequirements = url.searchParams.get('requirements') || url.searchParams.get('customRequirements') || '';
        let pageRange = url.searchParams.get('pageRange') || '';

        if (ct.includes('application/json')) {
          const body = await readJsonBody(req, Math.ceil(maxPdfBytes * 1.4));
          if (!body.base64) return sendJson(res, 400, { error: '缺少 base64 字段' });
          const clean = String(body.base64).replace(/^data:[^;]+;base64,/, '');
          pdfBuf = Buffer.from(clean, 'base64');
          filename = body.filename || filename;
          title = body.title || title;
          subject = body.subject || subject;
          customRequirements = body.customRequirements ?? body.requirements ?? customRequirements;
          pageRange = body.pageRange ?? pageRange;
        } else {
          pdfBuf = await readRawBody(req, maxPdfBytes);
        }

        if (pdfBuf.length < 4 || pdfBuf.subarray(0, 4).toString('latin1') !== '%PDF') {
          return sendJson(res, 400, { error: '上传内容不是有效的 PDF 文件（缺少 %PDF 文件头）' });
        }

        const safeName = path.basename(filename);
        const manifest = store.createJob({
          title: title || safeName.replace(/\.pdf$/i, ''),
          sourceType: 'pdf',
          filename: safeName,
          subject,
          customRequirements,
          pageRange,
          ownerId: requestOwnerId,
        });
        const pdfPath = path.join(store.jobDir(manifest.id), 'source.pdf');
        fs.writeFileSync(pdfPath, pdfBuf);

        const extracted = await extractPdfPagesAsync(pdfPath, path.join(store.jobDir(manifest.id), 'pages'), {
          pageRange,
        });
        manifest.pages = extracted.pages;
        manifest.pageCount = extracted.pages.length;
        manifest.warnings = extracted.warnings;
        manifest.pdfEngine = extracted.engine;
        store.saveManifest(manifest);

        sendJson(res, 201, { job: store.getJobDetail(manifest.id) });
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    // POST /jobs/text（直接粘贴文本或提交 rawQuestions，便于快速调试与审阅）
    if (method === 'POST' && sub === '/jobs/text') {
      try {
        const body = await readJsonBody(req, 4 * 1024 * 1024);
        const text = typeof body.text === 'string' ? body.text.trim() : '';
        const rawQuestions = Array.isArray(body.rawQuestions) ? body.rawQuestions : [];
        if (!text && rawQuestions.length === 0) {
          return sendJson(res, 400, { error: '请提供 text 或 rawQuestions 数组' });
        }
        const manifest = store.createJob({
          title: body.title || '文本导入题集',
          sourceType: 'text',
          filename: body.filename || 'paste.txt',
          subject: body.subject || '数学',
          rawText: text,
          customRequirements: body.customRequirements ?? body.requirements ?? '',
          ownerId: requestOwnerId,
        });
        for (let i = 0; i < rawQuestions.length; i++) {
          const rq = normalizeRawQuestion(rawQuestions[i], i, manifest, 1);
          store.saveRawQuestion(manifest.id, rq);
        }
        sendJson(res, 201, { job: store.getJobDetail(manifest.id) });
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    // GET /jobs/:jobId
    const jobMatch = method === 'GET' ? sub.match(/^\/jobs\/([^/]+)$/) : null;
    if (jobMatch) {
      const detail = store.getJobDetail(decodeURIComponent(jobMatch[1]));
      if (!detail) return sendJson(res, 404, { error: '任务不存在' });
      sendJson(res, 200, { job: detail });
      return;
    }

    // PUT /jobs/:jobId/config 或 /jobs/:jobId/requirements（保存自定义拆题/解析要求与页码范围）
    const cfgMatch = method === 'PUT' ? sub.match(/^\/jobs\/([^/]+)\/(?:config|requirements)$/) : null;
    if (cfgMatch) {
      try {
        const jobId = decodeURIComponent(cfgMatch[1]);
        const body = await readJsonBody(req);
        store.updateJobConfig(jobId, {
          customRequirements:
            typeof body.customRequirements === 'string'
              ? body.customRequirements
              : typeof body.requirements === 'string'
                ? body.requirements
                : undefined,
          pageRange: typeof body.pageRange === 'string' ? body.pageRange : undefined,
          title: typeof body.title === 'string' ? body.title : undefined,
          subject: typeof body.subject === 'string' ? body.subject : undefined,
        });
        sendJson(res, 200, { ok: true, job: store.getJobDetail(jobId) });
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    // GET /jobs/:jobId/pages/:file
    const pageMatch = method === 'GET' ? sub.match(/^\/jobs\/([^/]+)\/pages\/([^/]+)$/) : null;
    if (pageMatch) {
      const file = store.getPageFile(decodeURIComponent(pageMatch[1]), decodeURIComponent(pageMatch[2]));
      if (!file) return sendJson(res, 404, { error: '页面文件不存在' });
      const ext = path.extname(file).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'private, max-age=3600' });
      fs.createReadStream(file).pipe(res);
      return;
    }

    // POST /jobs/:jobId/ingest (SSE)
    const ingestMatch = method === 'POST' ? sub.match(/^\/jobs\/([^/]+)\/ingest$/) : null;
    if (ingestMatch) {
      const jobId = decodeURIComponent(ingestMatch[1]);
      let manifest = store.getManifest(jobId);
      if (!manifest) return sendJson(res, 404, { error: '任务不存在' });

      let body = {};
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, 400, { error: `无效 JSON: ${err.message}` });
      }

      const incomingReq =
        typeof body.customRequirements === 'string'
          ? body.customRequirements
          : typeof body.requirements === 'string'
            ? body.requirements
            : undefined;
      const incomingPageRange = typeof body.pageRange === 'string' ? body.pageRange : undefined;

      if (incomingReq !== undefined || incomingPageRange !== undefined) {
        manifest = store.updateJobConfig(jobId, {
          customRequirements: incomingReq,
          pageRange: incomingPageRange,
        });
      }
      const effectiveReq = String(manifest.customRequirements || '').trim();
      const effectivePageRange = String(manifest.pageRange || '').trim();

      const emit = startSse(req, res);
      const ctrl = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) ctrl.abort();
      });

      const sourceText = store.getSourceText(jobId);
      const jobDir = store.jobDir(jobId);
      const pagesDir = path.join(jobDir, 'pages');
      const pdfPath = path.join(jobDir, 'source.pdf');

      try {
        if (body.replaceExisting) {
          store.clearRawQuestions(jobId);
          manifest = store.getManifest(jobId);
        }

        // 文本任务（无 PDF 页面）：单批拆题
        if (manifest.sourceType === 'text' || (manifest.pages?.length ?? 0) === 0) {
          const beforeRawCount = store.getManifest(jobId)?.order?.length ?? 0;
          let lastErrors = [];
          for (let attempt = 1; attempt <= maxRetries; attempt++) {
            emit('status', { message: `Stage A：正在第 ${attempt}/${maxRetries} 次拆题…` });
            const prompt = buildIngestPrompt({
              skillRoot,
              jobDir,
              manifest,
              sourceText,
              customRequirements: effectiveReq,
              previousErrors: lastErrors,
            });
            const rawOut = await runner.run(prompt, {
              workDir: jobDir,
              signal: ctrl.signal,
              onDelta: (delta) => emit('delta', { delta }),
            });
            let parsed;
            try {
              parsed = extractJsonObject(rawOut);
            } catch (err) {
              const curOrder = store.getManifest(jobId)?.order || [];
              const toolSaved =
                curOrder.length > beforeRawCount
                  ? curOrder.map((id) => store.getRawQuestion(jobId, id)).filter(Boolean)
                  : [];
              if (toolSaved.length > 0) {
                emit('done', { ok: true, count: toolSaved.length, job: store.getJobDetail(jobId) });
                res.end();
                return;
              }
              lastErrors = [`输出不是合法 JSON: ${err.message}`];
              continue;
            }
            const list = Array.isArray(parsed.questions) ? parsed.questions : Array.isArray(parsed) ? parsed : [];
            if (list.length === 0) {
              lastErrors = ['未提取到任何题目（questions 数组为空）'];
              continue;
            }
            const errs = [];
            const normalized = list.map((item, idx) => {
              const rq = normalizeRawQuestion(item, idx, manifest, 1);
              const c = validateRawQuestion(rq);
              if (!c.valid) errs.push(`第 ${idx + 1} 题: ${c.errors.join('；')}`);
              return rq;
            });
            if (errs.length > 0) {
              lastErrors = errs;
              continue;
            }
            for (const rq of normalized) store.saveRawQuestion(jobId, rq);
            emit('done', { ok: true, count: normalized.length, job: store.getJobDetail(jobId) });
            res.end();
            return;
          }
          emit('error', { error: `拆题未通过校验：${lastErrors.join('；')}` });
          res.end();
          return;
        }

        // PDF 任务：智能锁定目标页 + 按需补渲染 PNG + 每 4 页分批拆题（内联页面文本，防止大 PDF 超长截断）
        const selection = selectTargetPagesForIngest(store, jobId, manifest, effectivePageRange, effectiveReq);
        if (selection.error) {
          emit('error', { error: selection.error });
          res.end();
          return;
        }
        if (selection.note) {
          emit('status', { message: selection.note });
        }

        const selectedPageNums = selection.pages;
        const batches = [];
        for (let i = 0; i < selectedPageNums.length; i += INGEST_BATCH_PAGES) {
          batches.push(selectedPageNums.slice(i, i + INGEST_BATCH_PAGES));
        }

        const collected = [];
        const batchErrors = [];

        for (let bIdx = 0; bIdx < batches.length; bIdx++) {
          if (ctrl.signal.aborted) break;
          const batchPages = batches[bIdx];
          const rangeLabel =
            batchPages.length === 1 ? `第 ${batchPages[0]} 页` : `第 ${batchPages[0]}–${batchPages[batchPages.length - 1]} 页`;

          // 按需补渲染本批次尚未生成 PNG 的页面
          const renderedInfo = await ensurePdfPageImagesAsync(pdfPath, pagesDir, batchPages);
          if (renderedInfo.rendered.length > 0) {
            let changed = false;
            for (const p of manifest.pages) {
              if (renderedInfo.rendered.includes(p.page) && !p.image) {
                p.image = `page-${String(p.page).padStart(3, '0')}.png`;
                changed = true;
              }
            }
            if (changed) store.saveManifest(manifest);
          }

          const batchPageMeta = manifest.pages.filter((p) => batchPages.includes(p.page));
          const batchPageTexts = batchPages.map((pNum) => ({
            page: pNum,
            text: store.getPageText(jobId, pNum).trim(),
          }));

          let batchOk = false;
          let lastErrors = [];
          const beforeBatchCount = store.getManifest(jobId)?.order?.length ?? 0;

          for (let attempt = 1; attempt <= maxRetries; attempt++) {
            if (ctrl.signal.aborted) break;
            emit('status', {
              message:
                batches.length > 1
                  ? `Stage A（${bIdx + 1}/${batches.length} 批 · ${rangeLabel}）：正在第 ${attempt}/${maxRetries} 次拆题…`
                  : `Stage A（${rangeLabel}）：正在第 ${attempt}/${maxRetries} 次拆题…`,
            });
            const prompt = buildIngestPrompt({
              skillRoot,
              jobDir,
              manifest,
              targetPages: batchPageMeta,
              pageTexts: batchPageTexts,
              customRequirements: effectiveReq,
              batchInfo: { batchIndex: bIdx + 1, batchTotal: batches.length, pageList: batchPages },
              previousErrors: lastErrors,
            });
            const rawOut = await runner.run(prompt, {
              workDir: jobDir,
              signal: ctrl.signal,
              onDelta: (delta) => emit('delta', { delta }),
            });
            let parsed;
            try {
              parsed = extractJsonObject(rawOut);
            } catch (err) {
              const curOrder = store.getManifest(jobId)?.order || [];
              if (curOrder.length > beforeBatchCount) {
                batchOk = true;
                break;
              }
              lastErrors = [`输出不是合法 JSON: ${err.message}`];
              continue;
            }
            const list = Array.isArray(parsed.questions) ? parsed.questions : Array.isArray(parsed) ? parsed : [];
            if (list.length === 0) {
              // 若用户写了筛选要求且是多批次，该批可能确实无符合条件的题目
              if (effectiveReq && batches.length > 1) {
                batchOk = true;
                break;
              }
              lastErrors = ['未提取到任何题目（questions 数组为空）'];
              continue;
            }
            const errs = [];
            const normalized = list.map((item, idx) => {
              const seqIdx = collected.length + idx;
              const rq = normalizeRawQuestion(
                { ...item, id: `q-${String(seqIdx + 1).padStart(3, '0')}` },
                seqIdx,
                manifest,
                batchPages[0] || 1,
              );
              const c = validateRawQuestion(rq);
              if (!c.valid) errs.push(`第 ${idx + 1} 题: ${c.errors.join('；')}`);
              return rq;
            });
            if (errs.length > 0) {
              lastErrors = errs;
              continue;
            }
            for (const rq of normalized) {
              store.saveRawQuestion(jobId, rq);
              collected.push(rq);
            }
            batchOk = true;
            emit('progress', { done: bIdx + 1, total: batches.length, failed: batchErrors.length });
            break;
          }

          if (!batchOk) {
            batchErrors.push(`${rangeLabel}：${lastErrors.join('；')}`);
          }
        }

        const finalDetail = store.getJobDetail(jobId);
        const totalExtracted = finalDetail?.questions?.length ?? 0;
        if (totalExtracted === 0) {
          emit('error', {
            error:
              batchErrors.length > 0
                ? `拆题未通过校验：${batchErrors.join('；')}`
                : '未能从所选页面中提取到题目，请检查页码范围或筛选要求',
          });
        } else {
          if (batchErrors.length > 0) {
            emit('status', { message: `已完成拆题（共 ${totalExtracted} 题；部分批次异常：${batchErrors.join('；')}）` });
          }
          emit('done', { ok: batchErrors.length === 0, count: totalExtracted, job: finalDetail });
        }
      } catch (err) {
        if (!ctrl.signal.aborted) emit('error', { error: err instanceof Error ? err.message : String(err) });
      } finally {
        res.end();
      }
      return;
    }

    // POST /jobs/:jobId/solve-all (SSE)
    const solveAllMatch = method === 'POST' ? sub.match(/^\/jobs\/([^/]+)\/solve-all$/) : null;
    if (solveAllMatch) {
      const jobId = decodeURIComponent(solveAllMatch[1]);
      let manifest = store.getManifest(jobId);
      if (!manifest) return sendJson(res, 404, { error: '任务不存在' });

      let body = {};
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, 400, { error: `无效 JSON: ${err.message}` });
      }
      const incomingReq =
        typeof body.customRequirements === 'string'
          ? body.customRequirements
          : typeof body.requirements === 'string'
            ? body.requirements
            : undefined;
      if (incomingReq !== undefined) {
        manifest = store.updateJobConfig(jobId, { customRequirements: incomingReq });
      }
      const effectiveReq = String(manifest.customRequirements || '').trim();

      const emit = startSse(req, res);
      const ctrl = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) ctrl.abort();
      });
      const includeAll = Boolean(body.includeAll);
      const concurrency = Math.max(1, Math.min(3, Number(body.concurrency) || 2));
      const targets = manifest.order.filter((qid) => {
        const st = manifest.items[qid]?.status;
        return includeAll ? st !== 'approved' : st === 'raw' || st === 'failed';
      });
      let done = 0;
      let failed = 0;
      let cursor = 0;
      emit('progress', { done, total: targets.length, failed });
      try {
        const workerCount = Math.min(concurrency, targets.length);
        const runWorker = async () => {
          while (!ctrl.signal.aborted) {
            const idx = cursor++;
            if (idx >= targets.length) break;
            const qid = targets[idx];
            const rawQ = store.getRawQuestion(jobId, qid);
            if (!rawQ) continue;
            const r = await runValidatedSingleSolve({
              jobId,
              rawQuestion: rawQ,
              customRequirements: effectiveReq,
              emit,
              signal: ctrl.signal,
            });
            if (r.ok) done++;
            else failed++;
            emit('progress', { done, total: targets.length, failed });
          }
        };
        await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
        emit('done', { ok: failed === 0, done, failed, total: targets.length, job: store.getJobDetail(jobId) });
      } catch (err) {
        if (!ctrl.signal.aborted) emit('error', { error: err instanceof Error ? err.message : String(err) });
      } finally {
        res.end();
      }
      return;
    }

    // POST /jobs/:jobId/questions/:qid/solve (SSE)
    const solveOneMatch = method === 'POST' ? sub.match(/^\/jobs\/([^/]+)\/questions\/([^/]+)\/solve$/) : null;
    if (solveOneMatch) {
      const jobId = decodeURIComponent(solveOneMatch[1]);
      const qid = decodeURIComponent(solveOneMatch[2]);
      const rawQ = store.getRawQuestion(jobId, qid);
      if (!rawQ) return sendJson(res, 404, { error: `原始题不存在: ${qid}` });

      let body = {};
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, 400, { error: `无效 JSON: ${err.message}` });
      }
      const incomingReq =
        typeof body.customRequirements === 'string'
          ? body.customRequirements
          : typeof body.requirements === 'string'
            ? body.requirements
            : undefined;
      if (incomingReq !== undefined) {
        store.updateJobConfig(jobId, { customRequirements: incomingReq });
      }
      const effectiveReq = String(
        incomingReq !== undefined ? incomingReq : store.getManifest(jobId)?.customRequirements || '',
      ).trim();

      const emit = startSse(req, res);
      const ctrl = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) ctrl.abort();
      });
      try {
        const r = await runValidatedSingleSolve({
          jobId,
          rawQuestion: rawQ,
          customRequirements: effectiveReq,
          emit,
          signal: ctrl.signal,
        });
        emit('done', { ok: r.ok, job: store.getJobDetail(jobId) });
      } catch (err) {
        if (!ctrl.signal.aborted) emit('error', { error: err instanceof Error ? err.message : String(err) });
      } finally {
        res.end();
      }
      return;
    }

    // POST /jobs/:jobId/questions/:qid/revise (SSE)
    const reviseMatch = method === 'POST' ? sub.match(/^\/jobs\/([^/]+)\/questions\/([^/]+)\/revise$/) : null;
    if (reviseMatch) {
      const jobId = decodeURIComponent(reviseMatch[1]);
      const qid = decodeURIComponent(reviseMatch[2]);
      const current = store.getQuestion(jobId, qid);
      if (!current) return sendJson(res, 404, { error: `成品题不存在: ${qid}，请先执行制作` });
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, 400, { error: `无效 JSON: ${err.message}` });
      }
      const feedbackText = String(body.feedback || '').trim();
      if (!feedbackText) return sendJson(res, 400, { error: '请填写具体的修改意见 feedback' });

      store.appendFeedback(jobId, qid, feedbackText, 'user');
      const history = store.getFeedback(jobId, qid);
      const rawQ = store.getRawQuestion(jobId, qid);
      const jobDir = store.jobDir(jobId);
      const manifest = store.getManifest(jobId);
      const standingReq = String(body.customRequirements ?? manifest?.customRequirements ?? '').trim();

      const emit = startSse(req, res);
      const ctrl = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) ctrl.abort();
      });
      const beforeRev = manifest?.items?.[qid]?.revision ?? 0;
      store.setItemStatus(jobId, qid, 'generating', null);

      try {
        let lastErrors = [];
        for (let attempt = 1; attempt <= maxRetries; attempt++) {
          emit('status', { qid, attempt, message: `正在按你的意见第 ${attempt}/${maxRetries} 次修订 ${qid}…` });
          const prompt = buildRevisePrompt({
            skillRoot,
            jobDir,
            rawQuestion: rawQ,
            currentQuestion: current,
            feedbackText,
            customRequirements: standingReq,
            history,
            previousErrors: lastErrors,
          });
          const rawOut = await runner.run(prompt, {
            workDir: jobDir,
            signal: ctrl.signal,
            onDelta: (delta) => emit('delta', { qid, delta }),
          });
          let parsed;
          try {
            let extracted;
            try {
              extracted = extractJsonObject(rawOut);
            } catch (parseErr) {
              const curMeta = store.getManifest(jobId)?.items?.[qid];
              const toolSaved = curMeta && curMeta.revision > beforeRev ? store.getQuestion(jobId, qid) : null;
              if (!toolSaved) throw parseErr;
              extracted = toolSaved;
            }
            parsed = normalizeCandidateQuestion(extracted, qid, current.meta);
            parsed.id = qid; // 强制保持 id 不变，保护平板已有笔记
          } catch (err) {
            lastErrors = [`输出不是合法 JSON: ${err.message}`];
            continue;
          }
          const check = await validateStudyPayload(parsed);
          if (check.valid) {
            const saved = store.saveQuestion(jobId, parsed, { status: 'needs_review', note: feedbackText.slice(0, 120) });
            emit('question', { qid, status: saved.meta.status, revision: saved.meta.revision, question: saved.question });
            emit('done', { ok: true, job: store.getJobDetail(jobId) });
            res.end();
            return;
          }
          lastErrors = check.errors;
        }
        const errMsg = lastErrors.join('；');
        store.setItemStatus(jobId, qid, 'needs_review', `修订未通过校验: ${errMsg}`);
        emit('error', { qid, error: `修订未通过校验：${errMsg}` });
      } catch (err) {
        store.setItemStatus(jobId, qid, 'needs_review', err instanceof Error ? err.message : String(err));
        if (!ctrl.signal.aborted) emit('error', { qid, error: err instanceof Error ? err.message : String(err) });
      } finally {
        res.end();
      }
      return;
    }

    // POST /jobs/:jobId/questions/:qid/approve
    const approveMatch = method === 'POST' ? sub.match(/^\/jobs\/([^/]+)\/questions\/([^/]+)\/approve$/) : null;
    if (approveMatch) {
      try {
        const body = await readJsonBody(req);
        const item = store.setApproved(
          decodeURIComponent(approveMatch[1]),
          decodeURIComponent(approveMatch[2]),
          body.approved !== false,
        );
        sendJson(res, 200, { ok: true, item });
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    // PUT /jobs/:jobId/questions/:qid（手动编辑）
    const putQMatch = method === 'PUT' ? sub.match(/^\/jobs\/([^/]+)\/questions\/([^/]+)$/) : null;
    if (putQMatch) {
      try {
        const jobId = decodeURIComponent(putQMatch[1]);
        const qid = decodeURIComponent(putQMatch[2]);
        const body = await readJsonBody(req);
        const candidate = normalizeCandidateQuestion({ ...body, id: qid }, qid, body.meta);
        const check = await validateStudyPayload(candidate);
        if (!check.valid) return sendJson(res, 400, { error: '校验未通过', errors: check.errors });
        const saved = store.saveQuestion(jobId, candidate, { status: 'needs_review', note: '手动编辑' });
        sendJson(res, 200, { ok: true, ...saved, warnings: check.warnings });
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    // DELETE /jobs/:jobId/questions/:qid（删除指定题目）
    const delQMatch = method === 'DELETE' ? sub.match(/^\/jobs\/([^/]+)\/questions\/([^/]+)$/) : null;
    if (delQMatch) {
      try {
        const jobId = decodeURIComponent(delQMatch[1]);
        const qid = decodeURIComponent(delQMatch[2]);
        const job = store.deleteQuestion(jobId, qid);
        sendJson(res, 200, { ok: true, job });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        sendJson(res, msg.includes('不存在') ? 404 : 400, { error: msg });
      }
      return;
    }

    // POST /jobs/:jobId/publish
    const pubMatch = method === 'POST' ? sub.match(/^\/jobs\/([^/]+)\/publish$/) : null;
    if (pubMatch) {
      try {
        const body = await readJsonBody(req);
        const bank = store.publishBank(decodeURIComponent(pubMatch[1]), {
          onlyApproved: Boolean(body.onlyApproved),
          title: body.title,
        });
        sendJson(res, 200, { ok: true, bank });
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    // POST /chat（悬浮 AI 助教多轮流式答疑，输出 Markdown + LaTeX）
    if (method === 'POST' && sub === '/chat') {
      let body;
      try {
        body = await readJsonBody(req, 2 * 1024 * 1024);
      } catch (err) {
        return sendJson(res, 400, { error: `无效 JSON: ${err.message}` });
      }
      const rawMessages = Array.isArray(body.messages) ? body.messages : [];
      const messages = rawMessages
        .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
        .map((m) => ({ role: m.role, content: m.content.trim().slice(0, 12000) }))
        .filter((m) => m.content.length > 0)
        .slice(-24);

      if (messages.length === 0 || messages[messages.length - 1].role !== 'user') {
        return sendJson(res, 400, { error: 'messages 不能为空，且最后一条必须为 user 消息' });
      }

      const emit = startSse(req, res);
      const ctrl = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) ctrl.abort();
      });

      const prompt = buildChatPrompt({
        question: body.question && typeof body.question === 'object' ? body.question : null,
        quote:
          body.quote && typeof body.quote === 'object' && typeof body.quote.text === 'string'
            ? { text: body.quote.text.slice(0, 4000), source: body.quote.source === 'solution' ? 'solution' : 'question' }
            : null,
        messages,
        scratchpadMode: Boolean(body.scratchpadMode),
        includeSolution: body.includeSolution !== false,
      });

      try {
        emit('status', { message: 'AI 助教正在思考…' });
        let streamed = '';
        const reply = await runner.run(prompt, {
          signal: ctrl.signal,
          onDelta: (delta) => {
            if (!delta) return;
            streamed += delta;
            emit('delta', { delta });
          },
        });
        const finalReply = typeof reply === 'string' && reply.trim() ? reply.trim() : streamed.trim();
        emit('done', { ok: true, reply: finalReply });
      } catch (err) {
        if (!ctrl.signal.aborted) {
          emit('error', { error: err instanceof Error ? err.message : String(err) });
        }
      } finally {
        res.end();
      }
      return;
    }

    // POST /solve（兼容前端解析区“用 DSH 重新生成解析”即时接口，支持自定义解析要求）
    if (method === 'POST' && (sub === '/solve' || sub === '/v1/solve')) {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, 400, { error: `无效 JSON: ${err.message}` });
      }
      const emit = startSse(req, res);
      const ctrl = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) ctrl.abort();
      });
      const customRequirements = String(body.customRequirements ?? body.requirements ?? '').trim().slice(0, 4000);
      const rawQ = {
        id: body.id || 'q-adhoc',
        sourceNumber: body.id || '1',
        page: 1,
        stem: body.stem || '',
        choices: body.choices,
        hasFigure: Boolean(body.existingFigures && Object.keys(body.existingFigures).length > 0),
        meta: body.meta || { subject: '数学', difficulty: 2, source: '在线请求' },
      };
      try {
        let lastErrors = [];
        for (let attempt = 1; attempt <= maxRetries; attempt++) {
          emit('status', { message: `DSH 正在推导解析（第 ${attempt}/${maxRetries} 次）…` });
          const prompt = buildSolvePrompt({
            skillRoot,
            jobDir: null,
            rawQuestion: rawQ,
            customRequirements,
            previousErrors: lastErrors,
          });
          const rawOut = await runner.run(prompt, {
            signal: ctrl.signal,
            onDelta: (delta) => emit('delta', { delta }),
          });
          let parsed;
          try {
            parsed = normalizeCandidateQuestion(extractJsonObject(rawOut), rawQ.id, rawQ.meta);
          } catch (err) {
            lastErrors = [`输出不是合法 JSON: ${err.message}`];
            continue;
          }
          const check = await validateStudyPayload(parsed);
          if (check.valid) {
            emit('solution', { solution: parsed.solution, answer: parsed.answer });
            res.end();
            return;
          }
          lastErrors = check.errors;
        }
        emit('error', { error: `生成解析未通过校验：${lastErrors.join('；')}` });
      } catch (err) {
        if (!ctrl.signal.aborted) emit('error', { error: err instanceof Error ? err.message : String(err) });
      } finally {
        res.end();
      }
      return;
    }

    sendJson(res, 404, { error: `未知接口: ${method} ${sub}` });
  };
}

/**
 * 可选：在 `/study` 路径下同源托管 `ink-study/dist`（免 CORS，复用 DSH 登录态）
 */
export function createStaticStudyHandler(distDir, studyPrefix = '/study') {
  const root = path.resolve(distDir);
  const normPrefix = studyPrefix.replace(/\/+$/, '');
  const indexHtml = path.join(root, 'index.html');

  return function handleStatic(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' });
      res.end();
      return;
    }
    const url = new URL(req.url || '/', 'http://dsh.local');
    if (url.pathname === normPrefix) {
      res.writeHead(302, { Location: `${normPrefix}/` });
      res.end();
      return;
    }
    let rel = url.pathname.startsWith(normPrefix) ? url.pathname.slice(normPrefix.length) : url.pathname;
    rel = decodeURIComponent(rel).replace(/^\/+/, '');
    const candidate = path.resolve(root, rel || 'index.html');
    let target = candidate;
    if (
      (candidate !== root && !candidate.startsWith(root + path.sep)) ||
      !fs.existsSync(candidate) ||
      fs.statSync(candidate).isDirectory()
    ) {
      target = indexHtml;
    }
    if (!fs.existsSync(target)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('frontendDist 中未找到 index.html，请先执行 pnpm run build');
      return;
    }
    const ext = path.extname(target).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' || target.endsWith('sw.js') ? 'no-cache' : 'public, max-age=31536000, immutable',
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    fs.createReadStream(target).pipe(res);
  };
}
