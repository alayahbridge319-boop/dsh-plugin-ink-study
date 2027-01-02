/**
 * 素笺学习 DSH 插件持久化存储（纯 Node.js fs，无外部依赖）
 *
 * 目录结构：
 *   <dataDir>/
 *     banks/<bankId>.json
 *     jobs/<jobId>/
 *       manifest.json
 *       source.pdf
 *       source.txt
 *       pages/page-001.png, page-001.txt
 *       raw/<qid>.raw.json
 *       questions/<qid>.json
 *       revisions/<qid>/v001.json
 *       feedback/<qid>.jsonl
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export function safeId(raw, fallback = 'item') {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  if (!cleaned || cleaned === '.' || cleaned === '..' || !/^[A-Za-z0-9]/.test(cleaned)) {
    return `${fallback}-${randomBytes(3).toString('hex')}`;
  }
  return cleaned;
}

export function createJobId(prefix = 'job') {
  const ts = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
  return `${safeId(prefix, 'job')}-${ts}-${randomBytes(2).toString('hex')}`;
}

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function stableStringify(val) {
  if (val === null || typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map(stableStringify).join(',')}]`;
  const keys = Object.keys(val)
    .filter((k) => val[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(val[k])}`).join(',')}}`;
}

export class StudyStore {
  constructor(dataDir) {
    this.root = path.resolve(dataDir);
    this.jobsDir = path.join(this.root, 'jobs');
    this.banksDir = path.join(this.root, 'banks');
    fs.mkdirSync(this.jobsDir, { recursive: true });
    fs.mkdirSync(this.banksDir, { recursive: true });
  }

  jobDir(jobId) {
    const id = safeId(jobId, 'job');
    return path.join(this.jobsDir, id);
  }

  jobManifestPath(jobId) {
    return path.join(this.jobDir(jobId), 'manifest.json');
  }

  createJob({
    title,
    sourceType,
    filename,
    subject = '数学',
    pages = [],
    rawText = '',
    warnings = [],
    customRequirements = '',
    pageRange = '',
    ownerId = '',
  }) {
    const prefixMap = { pdf: 'pdf', word: 'doc', ppt: 'ppt', image: 'img', text: 'txt' };
    const id = createJobId(prefixMap[sourceType] || 'job');
    const dir = this.jobDir(id);
    fs.mkdirSync(path.join(dir, 'pages'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'raw'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'questions'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'revisions'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'feedback'), { recursive: true });

    if (rawText) {
      fs.writeFileSync(path.join(dir, 'source.txt'), rawText, 'utf8');
    }

    const now = new Date().toISOString();
    const cleanOwner = String(ownerId || '').trim().slice(0, 128);
    const manifest = {
      id,
      ...(cleanOwner ? { ownerId: cleanOwner } : {}),
      title: String(title || filename || id).trim(),
      sourceType, // 'pdf' | 'text'
      filename: filename || `${id}.txt`,
      subject,
      customRequirements: String(customRequirements || '').trim().slice(0, 4000),
      pageRange: String(pageRange || '').trim().slice(0, 120),
      createdAt: now,
      updatedAt: now,
      pageCount: pages.length,
      pages,
      warnings,
      publishedBankId: null,
      items: {}, // qid -> { id, sourceNumber, page, hasFigure, status, revision, lastError, updatedAt }
      order: [], // ordered qids
    };
    writeJsonAtomic(this.jobManifestPath(id), manifest);
    return manifest;
  }

  checkJobAccess(jobId, ownerId = '') {
    const manifest = this.getManifest(jobId);
    if (!manifest) return { ok: false, status: 404, error: '任务不存在' };
    const cleanOwner = String(ownerId || '').trim();
    if (cleanOwner && String(manifest.ownerId || '') !== cleanOwner) {
      return { ok: false, status: 403, error: '无权访问其他账号的制题任务' };
    }
    return { ok: true, manifest };
  }

  updateJobConfig(jobId, { customRequirements, pageRange, title, subject } = {}) {
    const manifest = this.getManifest(jobId);
    if (!manifest) throw new Error(`任务不存在: ${jobId}`);
    if (typeof customRequirements === 'string') {
      manifest.customRequirements = customRequirements.trim().slice(0, 4000);
    }
    if (typeof pageRange === 'string') {
      manifest.pageRange = pageRange.trim().slice(0, 120);
    }
    if (typeof title === 'string' && title.trim()) {
      manifest.title = title.trim().slice(0, 120);
    }
    if (typeof subject === 'string' && subject.trim()) {
      manifest.subject = subject.trim().slice(0, 32);
    }
    return this.saveManifest(manifest);
  }

  clearRawQuestions(jobId) {
    const manifest = this.getManifest(jobId);
    if (!manifest) return;
    const rawDir = path.join(this.jobDir(jobId), 'raw');
    if (fs.existsSync(rawDir)) {
      for (const f of fs.readdirSync(rawDir)) {
        if (f.endsWith('.raw.json')) fs.rmSync(path.join(rawDir, f), { force: true });
      }
    }
    const qDir = path.join(this.jobDir(jobId), 'questions');
    if (fs.existsSync(qDir)) {
      for (const f of fs.readdirSync(qDir)) {
        if (f.endsWith('.json')) fs.rmSync(path.join(qDir, f), { force: true });
      }
    }
    manifest.items = {};
    manifest.order = [];
    this.saveManifest(manifest);
  }

  getManifest(jobId) {
    return readJson(this.jobManifestPath(jobId), null);
  }

  saveManifest(manifest) {
    manifest.updatedAt = new Date().toISOString();
    writeJsonAtomic(this.jobManifestPath(manifest.id), manifest);
    return manifest;
  }

  listJobs(ownerId = '') {
    if (!fs.existsSync(this.jobsDir)) return [];
    const cleanOwner = String(ownerId || '').trim();
    const dirs = fs.readdirSync(this.jobsDir, { withFileTypes: true }).filter((d) => d.isDirectory());
    const jobs = [];
    for (const d of dirs) {
      const m = this.getManifest(d.name);
      if (!m) continue;
      if (cleanOwner && String(m.ownerId || '') !== cleanOwner) continue;
      const items = Object.values(m.items || {});
      jobs.push({
        id: m.id,
        title: m.title,
        sourceType: m.sourceType,
        filename: m.filename,
        subject: m.subject,
        customRequirements: m.customRequirements || '',
        pageRange: m.pageRange || '',
        pageCount: m.pageCount,
        createdAt: m.createdAt,
        updatedAt: m.updatedAt,
        publishedBankId: m.publishedBankId,
        counts: {
          total: items.length,
          raw: items.filter((i) => i.status === 'raw').length,
          generating: items.filter((i) => i.status === 'generating').length,
          needs_review: items.filter((i) => i.status === 'needs_review').length,
          approved: items.filter((i) => i.status === 'approved').length,
          failed: items.filter((i) => i.status === 'failed').length,
        },
      });
    }
    return jobs.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
  }

  getSourceText(jobId) {
    const file = path.join(this.jobDir(jobId), 'source.txt');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  }

  getPageText(jobId, pageNum) {
    const file = path.join(this.jobDir(jobId), 'pages', `page-${String(pageNum).padStart(3, '0')}.txt`);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  }

  getPageFile(jobId, filename) {
    const base = path.basename(filename);
    if (!/^[A-Za-z0-9._-]+$/.test(base)) return null;
    const file = path.join(this.jobDir(jobId), 'pages', base);
    return fs.existsSync(file) ? file : null;
  }

  saveRawQuestion(jobId, raw) {
    const manifest = this.getManifest(jobId);
    if (!manifest) throw new Error(`任务不存在: ${jobId}`);
    const qid = safeId(raw.id, 'q');
    const record = { ...raw, id: qid };
    writeJsonAtomic(path.join(this.jobDir(jobId), 'raw', `${qid}.raw.json`), record);

    const existing = manifest.items[qid];
    if (!manifest.order.includes(qid)) manifest.order.push(qid);
    manifest.items[qid] = {
      id: qid,
      sourceNumber: String(record.sourceNumber ?? qid),
      page: Number(record.page ?? 1),
      hasFigure: Boolean(record.hasFigure),
      status: existing?.status === 'approved' || existing?.status === 'needs_review' ? existing.status : 'raw',
      revision: existing?.revision ?? 0,
      lastError: null,
      updatedAt: new Date().toISOString(),
    };
    this.saveManifest(manifest);
    return record;
  }

  getRawQuestion(jobId, qid) {
    return readJson(path.join(this.jobDir(jobId), 'raw', `${safeId(qid, 'q')}.raw.json`), null);
  }

  setItemStatus(jobId, qid, status, lastError = null) {
    const manifest = this.getManifest(jobId);
    if (!manifest) return;
    const id = safeId(qid, 'q');
    const cur = manifest.items[id];
    if (!cur) return;
    cur.status = status;
    cur.lastError = lastError;
    cur.updatedAt = new Date().toISOString();
    this.saveManifest(manifest);
  }

  saveQuestion(jobId, question, { status = 'needs_review', note = '' } = {}) {
    const manifest = this.getManifest(jobId);
    if (!manifest) throw new Error(`任务不存在: ${jobId}`);
    const qid = safeId(question.id, 'q');
    const qFile = path.join(this.jobDir(jobId), 'questions', `${qid}.json`);
    const record = { ...question, id: qid };
    const prev = readJson(qFile, null);
    const curMeta = manifest.items[qid];

    // 若内容与当前最新版本完全一致（例如 Agent 先调了 study_save_question，HTTP 通道又回写了一次相同 JSON），
    // 不重复写入 revisions 备份，也不递增 revision 版本号。
    if (prev && curMeta && stableStringify(prev) === stableStringify(record)) {
      let changed = false;
      if (status && curMeta.status !== status) {
        curMeta.status = status;
        changed = true;
      }
      if (note && note !== curMeta.lastNote) {
        curMeta.lastNote = note;
        changed = true;
      }
      if (curMeta.lastError !== null) {
        curMeta.lastError = null;
        changed = true;
      }
      if (changed) {
        curMeta.updatedAt = new Date().toISOString();
        this.saveManifest(manifest);
      }
      return { question: prev, meta: curMeta, unchanged: true };
    }

    // 备份旧版到 revisions/<qid>/vNNN.json
    let nextRev = (curMeta?.revision ?? 0) + 1;
    if (prev) {
      const revDir = path.join(this.jobDir(jobId), 'revisions', qid);
      fs.mkdirSync(revDir, { recursive: true });
      const prevRev = String(curMeta?.revision || 1).padStart(3, '0');
      writeJsonAtomic(path.join(revDir, `v${prevRev}.json`), prev);
    } else {
      nextRev = 1;
    }

    writeJsonAtomic(qFile, record);

    if (!manifest.order.includes(qid)) manifest.order.push(qid);
    manifest.items[qid] = {
      id: qid,
      sourceNumber: curMeta?.sourceNumber ?? qid,
      page: curMeta?.page ?? 1,
      hasFigure: Boolean(curMeta?.hasFigure || record.figure),
      status,
      revision: nextRev,
      lastNote: note || curMeta?.lastNote || '',
      lastError: null,
      updatedAt: new Date().toISOString(),
    };
    this.saveManifest(manifest);
    return { question: record, meta: manifest.items[qid] };
  }

  getQuestion(jobId, qid) {
    return readJson(path.join(this.jobDir(jobId), 'questions', `${safeId(qid, 'q')}.json`), null);
  }

  appendFeedback(jobId, qid, text, author = 'user') {
    const id = safeId(qid, 'q');
    const file = path.join(this.jobDir(jobId), 'feedback', `${id}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const entry = {
      at: new Date().toISOString(),
      author,
      text: String(text || '').trim(),
    };
    fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8');
    return entry;
  }

  getFeedback(jobId, qid) {
    const file = path.join(this.jobDir(jobId), 'feedback', `${safeId(qid, 'q')}.jsonl`);
    if (!fs.existsSync(file)) return [];
    return fs
      .readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  }

  setApproved(jobId, qid, approved = true) {
    const manifest = this.getManifest(jobId);
    if (!manifest) throw new Error(`任务不存在: ${jobId}`);
    const id = safeId(qid, 'q');
    const item = manifest.items[id];
    if (!item) throw new Error(`题目不存在: ${qid}`);
    const q = this.getQuestion(jobId, id);
    if (approved && !q) throw new Error(`题目 ${qid} 尚未生成成品，无法通过`);
    item.status = approved ? 'approved' : q ? 'needs_review' : 'raw';
    item.updatedAt = new Date().toISOString();
    this.saveManifest(manifest);
    return item;
  }

  deleteQuestion(jobId, qid) {
    const manifest = this.getManifest(jobId);
    if (!manifest) throw new Error(`任务不存在: ${jobId}`);
    const id = safeId(qid, 'q');
    const existed = Boolean(manifest.items[id]) || manifest.order.includes(id);
    if (!existed) throw new Error(`题目不存在: ${qid}`);
    delete manifest.items[id];
    manifest.order = manifest.order.filter((x) => x !== id);
    const dir = this.jobDir(jobId);
    for (const p of [
      path.join(dir, 'raw', `${id}.raw.json`),
      path.join(dir, 'questions', `${id}.json`),
      path.join(dir, 'feedback', `${id}.jsonl`),
      path.join(dir, 'revisions', id),
    ]) {
      fs.rmSync(p, { recursive: true, force: true });
    }
    this.saveManifest(manifest);
    return this.getJobDetail(jobId);
  }

  getJobDetail(jobId) {
    const manifest = this.getManifest(jobId);
    if (!manifest) return null;
    const questions = manifest.order.map((qid) => ({
      ...manifest.items[qid],
      raw: this.getRawQuestion(jobId, qid),
      question: this.getQuestion(jobId, qid),
      feedback: this.getFeedback(jobId, qid),
    }));
    return {
      ...manifest,
      customRequirements: manifest.customRequirements || '',
      pageRange: manifest.pageRange || '',
      hasSourceText: fs.existsSync(path.join(this.jobDir(jobId), 'source.txt')),
      questions,
    };
  }

  publishBank(jobId, { onlyApproved = false, title } = {}) {
    const manifest = this.getManifest(jobId);
    if (!manifest) throw new Error(`任务不存在: ${jobId}`);
    const selected = [];
    for (const qid of manifest.order) {
      const meta = manifest.items[qid];
      if (!meta) continue;
      if (onlyApproved && meta.status !== 'approved') continue;
      const q = this.getQuestion(jobId, qid);
      if (q) selected.push(q);
    }
    if (selected.length === 0) {
      throw new Error(onlyApproved ? '没有已审核通过（approved）的题目可发布' : '没有已生成通过校验的题目可发布');
    }
    const bankId = safeId(manifest.publishedBankId || manifest.id, 'bank');
    const cleanOwner = String(manifest.ownerId || '').trim();
    const bank = {
      id: bankId,
      title: String(title || manifest.title).trim(),
      description: `由 DSH 制题工坊生成（来源：${manifest.filename}，共 ${selected.length} 题）`,
      version: new Date().toISOString().slice(0, 10),
      questions: selected,
    };
    writeJsonAtomic(
      path.join(this.banksDir, `${bankId}.json`),
      cleanOwner ? { ...bank, _ownerId: cleanOwner } : bank,
    );
    manifest.publishedBankId = bankId;
    this.saveManifest(manifest);
    return bank;
  }

  checkBankAccess(bankId, ownerId = '') {
    const raw = readJson(path.join(this.banksDir, `${safeId(bankId, 'bank')}.json`), null);
    if (!raw) return { ok: false, status: 404, error: '题库不存在' };
    const cleanOwner = String(ownerId || '').trim();
    if (cleanOwner && String(raw._ownerId || '') !== cleanOwner) {
      return { ok: false, status: 403, error: '无权访问其他账号的题库' };
    }
    const { _ownerId, ...clean } = raw;
    return { ok: true, bank: clean };
  }

  listBanks(ownerId = '') {
    if (!fs.existsSync(this.banksDir)) return [];
    const cleanOwner = String(ownerId || '').trim();
    return fs
      .readdirSync(this.banksDir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => readJson(path.join(this.banksDir, f), null))
      .filter(Boolean)
      .filter((b) => !cleanOwner || String(b._ownerId || '') === cleanOwner)
      .map(({ _ownerId, ...clean }) => clean);
  }

  getBank(bankId, ownerId = '') {
    const access = this.checkBankAccess(bankId, ownerId);
    return access.ok ? access.bank : null;
  }

  saveBank(rawBank, forcedId = '', ownerId = '') {
    const bank = normalizeCustomBankPayload(rawBank, forcedId);
    if (bank.error) throw new Error(bank.error);
    const id = safeId(bank.bank.id, 'custom');
    const cleanOwner = String(ownerId || '').trim().slice(0, 128);
    if (cleanOwner) {
      const existing = readJson(path.join(this.banksDir, `${id}.json`), null);
      if (existing && String(existing._ownerId || '') !== cleanOwner) {
        const err = new Error('无权修改其他账号的题库');
        err.statusCode = 403;
        throw err;
      }
    }
    const finalBank = { ...bank.bank, id };
    writeJsonAtomic(
      path.join(this.banksDir, `${id}.json`),
      cleanOwner ? { ...finalBank, _ownerId: cleanOwner } : finalBank,
    );
    return finalBank;
  }

  deleteBank(bankId, ownerId = '') {
    const id = safeId(bankId, 'bank');
    const file = path.join(this.banksDir, `${id}.json`);
    if (!fs.existsSync(file)) return false;
    const cleanOwner = String(ownerId || '').trim();
    if (cleanOwner) {
      const existing = readJson(file, null);
      if (existing && String(existing._ownerId || '') !== cleanOwner) {
        const err = new Error('无权删除其他账号的题库');
        err.statusCode = 403;
        throw err;
      }
    }
    fs.rmSync(file, { force: true });
    return true;
  }
}

export function normalizeCustomBankPayload(body, forcedId = '') {
  const src = body?.bank && typeof body.bank === 'object' ? body.bank : body;
  if (!src || typeof src !== 'object') return { error: '题库数据不能为空' };
  const id = safeId(forcedId || src.id || `custom-${Date.now().toString(36)}`, 'custom');
  const title = String(src.title || 'AI 自定义题库').trim().slice(0, 128) || 'AI 自定义题库';
  const subject = String(src.subject || '数学').trim().slice(0, 32) || '数学';
  const folderId = typeof src.folderId === 'string' && src.folderId.trim() ? src.folderId.trim().slice(0, 128) : undefined;

  if (Array.isArray(src.slides) && src.slides.length > 0) {
    const questions = src.slides.slice(0, 200).map((rawSlide, idx) => {
      const slide = rawSlide && typeof rawSlide === 'object' ? rawSlide : {};
      const rawBoards = Array.isArray(slide.boards) ? slide.boards : [];
      const boards = rawBoards.map((rb, bIdx) => {
        const b = rb && typeof rb === 'object' ? rb : {};
        const role = b.role === 'solution' || b.role === 'canvas' ? b.role : 'question';
        const w = Math.max(220, Math.min(920, Number(b.w) || 560));
        const h = Math.max(120, Math.min(540, Number(b.h) || 300));
        return {
          id: String(b.id || `board-${idx + 1}-${bIdx + 1}`).slice(0, 64),
          title: String(b.title || (role === 'solution' ? '答案与解析' : `第 ${idx + 1} 题`)).slice(0, 64),
          role,
          x: Math.max(0, Math.min(860, Number(b.x) || 36)),
          y: Math.max(0, Math.min(520, Number(b.y) || 32)),
          w,
          h,
          bgColor: typeof b.bgColor === 'string' ? b.bgColor.slice(0, 40) : '#ffffff',
          glassStyle: b.glassStyle === 'liquid-glass' || b.glassStyle === 'clear' ? b.glassStyle : 'solid',
          elements: Array.isArray(b.elements) ? b.elements : [],
        };
      });
      const collectText = (list) =>
        list
          .flatMap((b) => (Array.isArray(b.elements) ? b.elements : []))
          .filter((el) => el && el.kind === 'text' && el.visible !== false && typeof el.text === 'string' && el.text.trim())
          .map((el) => el.text.trim())
          .join('\n\n');
      const qText = collectText(boards.filter((b) => b.role !== 'solution')) || `第 ${idx + 1} 题（自定义图文题）`;
      const sText = collectText(boards.filter((b) => b.role === 'solution'));
      const answer = String(slide.answerText || '').trim() || (sText ? '见自定义解析画板' : '自定义题');
      const slideObj = {
        id: safeId(slide.id || `${id}-q${idx + 1}`, `q${idx + 1}`),
        stageWidth: 960,
        stageHeight: 600,
        boards,
        answerText: answer,
        ...(slide.stageBackground && typeof slide.stageBackground === 'object' ? { stageBackground: slide.stageBackground } : {}),
      };
      return {
        id: slideObj.id,
        stem: qText,
        answer,
        solution: {
          summary: sText || '暂无解析',
          steps: sText ? [{ title: '自定义解析', body: sText }] : [],
        },
        meta: {
          subject,
          difficulty: 3,
          source: title,
          tags: ['自定义题库', 'DSH AI'],
        },
        customSlide: slideObj,
      };
    });
    return {
      bank: {
        id,
        title,
        description: String(src.description || `自定义图文手绘题库（共 ${questions.length} 题）`).slice(0, 500),
        version: '1.0',
        isCustomSlides: true,
        ...(folderId !== undefined ? { folderId } : {}),
        questions,
      },
    };
  }

  if (Array.isArray(src.questions) && src.questions.length > 0) {
    return {
      bank: {
        ...src,
        id,
        title,
        ...(folderId !== undefined ? { folderId } : {}),
      },
    };
  }

  return { error: '请提供非空的 slides 或 questions 数组' };
}
