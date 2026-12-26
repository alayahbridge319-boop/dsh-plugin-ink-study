/**
 * PDF 预处理探针与按页提取（异步不阻塞事件循环：PNG 渲染 + 全量文本层 + 按需补渲染）
 * 自动检测 PyMuPDF / pdftoppm / pdftotext / pdfinfo / pypdf，缺失时优雅降级并给出提示。
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

let capsCache = null;
let capsCachedAt = 0;
const CAPS_TTL_MS = 60_000;

function hasCmd(cmd, args = ['--version']) {
  const res = spawnSync(cmd, args, { encoding: 'utf8', timeout: 4000 });
  return !res.error && res.status === 0;
}

function collectPythonCandidates() {
  const candidates = [];
  if (process.env.INK_STUDY_PYTHON) candidates.push(process.env.INK_STUDY_PYTHON);
  if (process.env.DSH_PYTHON) candidates.push(process.env.DSH_PYTHON);
  candidates.push('python3', 'python');
  try {
    const execDir = path.dirname(process.execPath);
    const bundled = [
      path.resolve(execDir, 'resources', 'runtime', 'primary-runtime', 'dependencies', 'python', 'python.exe'),
      path.resolve(execDir, 'resources', 'runtime', 'primary-runtime', 'dependencies', 'python', 'bin', 'python3'),
      path.resolve(execDir, '..', '..', 'python', 'python.exe'),
      path.resolve(execDir, '..', '..', 'python', 'bin', 'python3'),
    ];
    for (const p of bundled) {
      if (fs.existsSync(p)) candidates.push(p);
    }
  } catch {
    // ignore path probe errors
  }
  return [...new Set(candidates)];
}

function detectPythonPdf() {
  let best = { bin: null, fitz: false, pypdf: false };
  for (const py of collectPythonCandidates()) {
    const check = spawnSync(
      py,
      [
        '-c',
        'import importlib.util, json; print(json.dumps({"fitz": bool(importlib.util.find_spec("fitz")), "pypdf": bool(importlib.util.find_spec("pypdf"))}))',
      ],
      { encoding: 'utf8', timeout: 4000 },
    );
    if (!check.error && check.status === 0) {
      try {
        const parsed = JSON.parse(check.stdout.trim());
        const cand = { bin: py, fitz: Boolean(parsed.fitz), pypdf: Boolean(parsed.pypdf) };
        if (cand.fitz) return cand;
        if (cand.pypdf && !best.pypdf) best = cand;
        else if (!best.bin) best = cand;
      } catch {
        if (!best.bin) best = { bin: py, fitz: false, pypdf: false };
      }
    }
  }
  return best;
}

export function probePdfCapabilities(force = false) {
  const now = Date.now();
  if (!force && capsCache && now - capsCachedAt < CAPS_TTL_MS) {
    return { ...capsCache };
  }
  const pdftoppm = hasCmd('pdftoppm', ['-v']) || spawnSync('pdftoppm', ['-v']).stderr?.toString().includes('pdftoppm');
  const pdftotext = hasCmd('pdftotext', ['-v']) || spawnSync('pdftotext', ['-v']).stderr?.toString().includes('pdftotext');
  const pdfinfo = hasCmd('pdfinfo', ['-v']) || spawnSync('pdfinfo', ['-v']).stderr?.toString().includes('pdfinfo');
  const python = detectPythonPdf();
  capsCache = {
    pdftoppm: Boolean(pdftoppm),
    pdftotext: Boolean(pdftotext),
    pdfinfo: Boolean(pdfinfo),
    pythonBin: python.bin,
    pymupdf: Boolean(python.fitz),
    pypdf: Boolean(python.pypdf),
    canRenderImages: Boolean(pdftoppm || python.fitz),
    canExtractText: Boolean(pdftotext || python.fitz || python.pypdf),
  };
  capsCachedAt = now;
  return { ...capsCache };
}

function spawnAsync(cmd, args, { timeout = 120_000, maxBuffer = 32 * 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const outChunks = [];
    const errChunks = [];
    let outLen = 0;
    let errLen = 0;
    let settled = false;
    let timedOut = false;

    const timer =
      timeout > 0
        ? setTimeout(() => {
            timedOut = true;
            try {
              child.kill('SIGTERM');
            } catch {}
          }, timeout)
        : null;

    child.stdout.on('data', (buf) => {
      if (outLen < maxBuffer) {
        outChunks.push(buf);
        outLen += buf.length;
      }
    });
    child.stderr.on('data', (buf) => {
      if (errLen < 2 * 1024 * 1024) {
        errChunks.push(buf);
        errLen += buf.length;
      }
    });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ status: null, stdout: '', stderr: '', error });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({
        status: timedOut ? null : code,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
        error: timedOut ? new Error(`${cmd} 执行超时 (${timeout}ms)`) : null,
      });
    });
  });
}

function cleanExtractedPageText(text) {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, '').replace(/[ ]{6,}/g, '  '))
    .join('\n')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim();
}

/**
 * 解析页码范围字符串，如 "1-3"、"1, 3, 5-8"、"第1-3页"、"前5页"、"全部"
 * 返回去重排序后的 1-based 页码数组。
 */
export function parsePageRange(spec, totalPages) {
  const max = Math.max(0, Number(totalPages) || 0);
  if (max === 0) return { pages: [], invalid: [], explicit: false };
  const raw = String(spec || '').trim();
  if (!raw || /^(all|全部|整份|全卷|所有页?)$/i.test(raw)) {
    return {
      pages: Array.from({ length: max }, (_, i) => i + 1),
      invalid: [],
      explicit: false,
    };
  }

  const normalized = raw
    .replace(/[，、；;]+/g, ',')
    .replace(/[–—~～至到]+/g, '-')
    .replace(/第/g, '')
    .replace(/页/g, '')
    .trim();

  // 支持「前 N 页」
  const firstN = normalized.match(/^前\s*(\d+)$/);
  if (firstN) {
    const n = Math.min(max, Math.max(1, parseInt(firstN[1], 10)));
    return {
      pages: Array.from({ length: n }, (_, i) => i + 1),
      invalid: [],
      explicit: true,
    };
  }

  // 支持「后 N 页」
  const lastN = normalized.match(/^后\s*(\d+)$/);
  if (lastN) {
    const n = Math.min(max, Math.max(1, parseInt(lastN[1], 10)));
    const start = Math.max(1, max - n + 1);
    return {
      pages: Array.from({ length: max - start + 1 }, (_, i) => start + i),
      invalid: [],
      explicit: true,
    };
  }

  const picked = new Set();
  const invalid = [];
  for (const part of normalized.split(',')) {
    const seg = part.trim();
    if (!seg) continue;
    const rangeM = seg.match(/^(\d+)\s*-\s*(\d+)$/);
    if (rangeM) {
      let a = parseInt(rangeM[1], 10);
      let b = parseInt(rangeM[2], 10);
      if (a > b) [a, b] = [b, a];
      if (b < 1 || a > max) {
        invalid.push(seg);
        continue;
      }
      const lo = Math.max(1, a);
      const hi = Math.min(max, b);
      for (let p = lo; p <= hi; p++) picked.add(p);
      continue;
    }
    const singleM = seg.match(/^(\d+)$/);
    if (singleM) {
      const p = parseInt(singleM[1], 10);
      if (p >= 1 && p <= max) picked.add(p);
      else invalid.push(seg);
      continue;
    }
    invalid.push(seg);
  }

  return {
    pages: Array.from(picked).sort((a, b) => a - b),
    invalid,
    explicit: true,
  };
}

function groupContiguousPages(pageNumbers) {
  const sorted = Array.from(new Set(pageNumbers.filter((n) => Number.isInteger(n) && n >= 1))).sort((a, b) => a - b);
  const ranges = [];
  for (const p of sorted) {
    const last = ranges[ranges.length - 1];
    if (last && last.end + 1 === p) last.end = p;
    else ranges.push({ start: p, end: p });
  }
  return ranges;
}

function buildPagesMetadata(pagesDir, count) {
  const pages = [];
  for (let i = 1; i <= count; i++) {
    const png = `page-${String(i).padStart(3, '0')}.png`;
    const txt = `page-${String(i).padStart(3, '0')}.txt`;
    const hasPng = fs.existsSync(path.join(pagesDir, png));
    const hasTxtFile = fs.existsSync(path.join(pagesDir, txt));
    const text = hasTxtFile ? fs.readFileSync(path.join(pagesDir, txt), 'utf8').trim() : '';
    pages.push({
      page: i,
      image: hasPng ? png : null,
      textFile: hasTxtFile ? txt : null,
      textLength: text.length,
      hasText: text.length >= 15,
    });
  }
  return pages;
}

/**
 * 异步提取 PDF：
 * - 文本层提取覆盖最多 maxPages（默认 300 页，极快，便于整卷搜索与按页定位）
 * - PNG 渲染仅预渲染指定页或前 maxRenderPages（默认 20 页），防止大 PDF 阻塞上传；其余页在拆题时按需补渲染。
 */
export async function extractPdfPagesAsync(
  pdfPath,
  pagesDir,
  { dpi = 150, maxPages = 300, maxRenderPages = 20, pageRange = '' } = {},
) {
  fs.mkdirSync(pagesDir, { recursive: true });
  const caps = probePdfCapabilities();
  const warnings = [];

  if (caps.pymupdf && caps.pythonBin) {
    // 先探测总页数，以便按 pageRange 决定渲染哪些页
    const probeScript = 'import fitz, sys; doc = fitz.open(sys.argv[1]); print(len(doc))';
    const probeRes = await spawnAsync(caps.pythonBin, ['-c', probeScript, pdfPath], { timeout: 15_000 });
    const detectedTotal = !probeRes.error && probeRes.status === 0 ? parseInt(probeRes.stdout.trim(), 10) || 0 : 0;
    let renderTarget = [];
    if (detectedTotal > 0) {
      const parsedRange = parsePageRange(pageRange, Math.min(detectedTotal, maxPages));
      if (parsedRange.explicit && parsedRange.pages.length > 0) {
        renderTarget = parsedRange.pages.slice(0, maxRenderPages);
      } else {
        const cap = Math.min(detectedTotal, maxRenderPages);
        renderTarget = Array.from({ length: cap }, (_, i) => i + 1);
      }
    }

    const script = [
      'import fitz, sys, os, json',
      'doc = fitz.open(sys.argv[1])',
      'out_dir = sys.argv[2]',
      'dpi = int(sys.argv[3])',
      'max_p = int(sys.argv[4])',
      'render_set = set(json.loads(sys.argv[5]))',
      'total = len(doc)',
      'limit = min(total, max_p)',
      'pages = []',
      'for i in range(limit):',
      '    num = i + 1',
      '    page = doc[i]',
      '    png = f"page-{num:03d}.png"',
      '    txt = f"page-{num:03d}.txt"',
      '    has_png = False',
      '    if (not render_set and num <= 20) or (num in render_set):',
      '        pix = page.get_pixmap(dpi=dpi)',
      '        pix.save(os.path.join(out_dir, png))',
      '        has_png = True',
      '    text = page.get_text("text") or ""',
      '    with open(os.path.join(out_dir, txt), "w", encoding="utf-8") as f: f.write(text)',
      '    tlen = len(text.strip())',
      '    pages.append({"page": num, "image": png if has_png else None, "textFile": txt, "textLength": tlen, "hasText": tlen >= 15})',
      'print(json.dumps({"total": total, "pages": pages}))',
    ].join('\n');

    const res = await spawnAsync(
      caps.pythonBin,
      ['-c', script, pdfPath, pagesDir, String(dpi), String(maxPages), JSON.stringify(renderTarget)],
      { timeout: 120_000 },
    );
    if (!res.error && res.status === 0) {
      try {
        const parsed = JSON.parse(res.stdout.trim());
        if (parsed.total > maxPages) {
          warnings.push(`PDF 共 ${parsed.total} 页，当前预处理前 ${maxPages} 页文本`);
        } else if (parsed.total > maxRenderPages && !pageRange) {
          warnings.push(`PDF 共 ${parsed.total} 页：已提取全部文本层，先预渲染前 ${maxRenderPages} 页图片，其余页拆题时按需自动渲染（建议填写页码范围或要求定向提取）`);
        }
        return { pages: parsed.pages, totalPages: parsed.total, warnings, engine: 'pymupdf' };
      } catch {
        warnings.push('PyMuPDF 输出解析失败，尝试回退其他工具');
      }
    } else if (res.error || res.status !== 0) {
      warnings.push(`PyMuPDF 预处理异常：${(res.stderr || res.error?.message || '').slice(0, 140)}`);
    }
  }

  let totalPages = 0;
  if (caps.pdfinfo) {
    const info = await spawnAsync('pdfinfo', [pdfPath], { timeout: 15_000 });
    const m = (info.stdout || '').match(/Pages:\s+(\d+)/i);
    if (m) totalPages = parseInt(m[1], 10);
  }

  if (caps.pdftotext) {
    const res = await spawnAsync('pdftotext', ['-layout', pdfPath, '-'], {
      timeout: 45_000,
      maxBuffer: 40 * 1024 * 1024,
    });
    if (!res.error && res.status === 0) {
      const chunks = (res.stdout || '').split('\f');
      while (chunks.length > 0 && chunks[chunks.length - 1].trim() === '') chunks.pop();
      chunks.slice(0, maxPages).forEach((text, idx) => {
        const cleaned = cleanExtractedPageText(text);
        fs.writeFileSync(path.join(pagesDir, `page-${String(idx + 1).padStart(3, '0')}.txt`), cleaned, 'utf8');
      });
      if (chunks.length > totalPages) totalPages = chunks.length;
    } else {
      warnings.push(`pdftotext 文本提取失败：${(res.stderr || res.error?.message || '').slice(0, 140)}`);
    }
  } else if (caps.pypdf && caps.pythonBin) {
    const script = [
      'import pypdf, sys, os, json',
      'r = pypdf.PdfReader(sys.argv[1])',
      'out = sys.argv[2]',
      'max_p = int(sys.argv[3])',
      'n = min(len(r.pages), max_p)',
      'for i in range(n):',
      '    t = r.pages[i].extract_text() or ""',
      '    with open(os.path.join(out, f"page-{i+1:03d}.txt"), "w", encoding="utf-8") as f: f.write(t)',
      'print(json.dumps({"total": len(r.pages), "extracted": n}))',
    ].join('\n');
    const res = await spawnAsync(caps.pythonBin, ['-c', script, pdfPath, pagesDir, String(maxPages)], {
      timeout: 45_000,
    });
    if (!res.error && res.status === 0) {
      try {
        const parsed = JSON.parse(res.stdout.trim());
        if (parsed.total > totalPages) totalPages = parsed.total;
      } catch {}
    }
  }

  const effectiveCount = Math.min(totalPages || maxRenderPages, maxPages);
  if (caps.pdftoppm && effectiveCount > 0) {
    const parsedRange = parsePageRange(pageRange, effectiveCount);
    const toRender =
      parsedRange.explicit && parsedRange.pages.length > 0
        ? parsedRange.pages.slice(0, maxRenderPages)
        : Array.from({ length: Math.min(effectiveCount, maxRenderPages) }, (_, i) => i + 1);
    const renderWarn = await renderPdfImagesPoppler(pdfPath, pagesDir, toRender, dpi);
    if (renderWarn.length > 0) warnings.push(...renderWarn);
    if (totalPages === 0) {
      const rendered = fs.readdirSync(pagesDir).filter((f) => /^page-\d+\.png$/.test(f)).length;
      totalPages = rendered;
    }
  }

  if (totalPages === 0) {
    warnings.push(
      '本机未检测到 pdftoppm / pdftotext / PyMuPDF / pypdf。已保留原始 source.pdf；若在 DSH 中挂载了 office-kit，Agent 仍可加载 office 技能调用 document_render 逐页读取，或安装 PyMuPDF（pip install pymupdf）/ poppler-utils。',
    );
    return { pages: [], totalPages: 0, warnings, engine: 'none' };
  }

  const count = Math.min(totalPages, maxPages);
  const pages = buildPagesMetadata(pagesDir, count);
  if (totalPages > maxPages) {
    warnings.push(`PDF 共 ${totalPages} 页，当前预处理前 ${maxPages} 页`);
  } else if (totalPages > maxRenderPages && !pageRange && caps.canRenderImages) {
    warnings.push(`PDF 共 ${totalPages} 页：已提取全部文本层，先预渲染前 ${maxRenderPages} 页图片，其余页拆题时按需自动渲染`);
  }
  if (!caps.canRenderImages) {
    warnings.push('未检测到 PDF 转图片工具（pdftoppm / PyMuPDF），扫描件与几何题图将无法直接渲染预览，建议安装 poppler 或 PyMuPDF。');
  }
  return { pages, totalPages, warnings, engine: caps.pdftoppm ? 'poppler' : 'pypdf' };
}

async function renderPdfImagesPoppler(pdfPath, pagesDir, pageNumbers, dpi = 150) {
  const warnings = [];
  const ranges = groupContiguousPages(pageNumbers);
  for (const { start, end } of ranges) {
    const prefix = `rawp-${start}-${end}`;
    const args = ['-png', '-r', String(dpi), '-f', String(start), '-l', String(end), pdfPath, path.join(pagesDir, prefix)];
    const res = await spawnAsync('pdftoppm', args, { timeout: 120_000 });
    if (res.error || res.status !== 0) {
      warnings.push(`pdftoppm 渲染第 ${start}-${end} 页失败：${(res.stderr || res.error?.message || '').slice(0, 140)}`);
      continue;
    }
    const re = new RegExp(`^${prefix}-(\\d+)\\.png$`);
    const files = fs
      .readdirSync(pagesDir)
      .filter((f) => re.test(f))
      .sort((a, b) => parseInt(a.match(re)[1], 10) - parseInt(b.match(re)[1], 10));
    files.forEach((f, idx) => {
      const pageNum = start + idx;
      const dst = `page-${String(pageNum).padStart(3, '0')}.png`;
      fs.renameSync(path.join(pagesDir, f), path.join(pagesDir, dst));
    });
  }
  return warnings;
}

/**
 * 按需为指定页码补渲染 PNG 图片（仅渲染尚未生成的页），返回渲染统计与更新后的 pages 元数据。
 */
export async function ensurePdfPageImagesAsync(pdfPath, pagesDir, pageNumbers, { dpi = 150 } = {}) {
  if (!fs.existsSync(pdfPath)) return { rendered: [], warnings: [] };
  fs.mkdirSync(pagesDir, { recursive: true });
  const missing = Array.from(new Set(pageNumbers))
    .filter((p) => Number.isInteger(p) && p >= 1)
    .filter((p) => !fs.existsSync(path.join(pagesDir, `page-${String(p).padStart(3, '0')}.png`)))
    .sort((a, b) => a - b);

  if (missing.length === 0) return { rendered: [], warnings: [] };

  const caps = probePdfCapabilities();
  const warnings = [];

  if (caps.pymupdf && caps.pythonBin) {
    const script = [
      'import fitz, sys, os, json',
      'doc = fitz.open(sys.argv[1])',
      'out_dir = sys.argv[2]',
      'dpi = int(sys.argv[3])',
      'targets = json.loads(sys.argv[4])',
      'done = []',
      'for num in targets:',
      '    if 1 <= num <= len(doc):',
      '        pix = doc[num - 1].get_pixmap(dpi=dpi)',
      '        pix.save(os.path.join(out_dir, f"page-{num:03d}.png"))',
      '        done.append(num)',
      'print(json.dumps(done))',
    ].join('\n');
    const res = await spawnAsync(
      caps.pythonBin,
      ['-c', script, pdfPath, pagesDir, String(dpi), JSON.stringify(missing)],
      { timeout: 120_000 },
    );
    if (!res.error && res.status === 0) {
      try {
        return { rendered: JSON.parse(res.stdout.trim()), warnings };
      } catch {}
    } else {
      warnings.push(`按需渲染图片失败：${(res.stderr || res.error?.message || '').slice(0, 140)}`);
    }
  }

  if (caps.pdftoppm) {
    const w = await renderPdfImagesPoppler(pdfPath, pagesDir, missing, dpi);
    warnings.push(...w);
    const done = missing.filter((p) => fs.existsSync(path.join(pagesDir, `page-${String(p).padStart(3, '0')}.png`)));
    return { rendered: done, warnings };
  }

  return { rendered: [], warnings };
}

/**
 * 保留同步导出以兼容旧调用方（小文件/测试用）
 */
export function extractPdfPages(pdfPath, pagesDir, { dpi = 150, maxPages = 60 } = {}) {
  fs.mkdirSync(pagesDir, { recursive: true });
  const caps = probePdfCapabilities();
  const warnings = [];

  if (caps.pymupdf && caps.pythonBin) {
    const script = [
      'import fitz, sys, os, json',
      'doc = fitz.open(sys.argv[1])',
      'out_dir = sys.argv[2]',
      'dpi = int(sys.argv[3])',
      'max_p = int(sys.argv[4])',
      'pages = []',
      'for i, page in enumerate(doc):',
      '    if i >= max_p: break',
      '    num = i + 1',
      '    png = f"page-{num:03d}.png"',
      '    txt = f"page-{num:03d}.txt"',
      '    pix = page.get_pixmap(dpi=dpi)',
      '    pix.save(os.path.join(out_dir, png))',
      '    text = page.get_text("text") or ""',
      '    with open(os.path.join(out_dir, txt), "w", encoding="utf-8") as f: f.write(text)',
      '    pages.append({"page": num, "image": png, "textFile": txt, "textLength": len(text.strip()), "hasText": len(text.strip()) >= 15})',
      'print(json.dumps({"total": len(doc), "pages": pages}))',
    ].join('\n');
    const res = spawnSync(caps.pythonBin, ['-c', script, pdfPath, pagesDir, String(dpi), String(maxPages)], {
      encoding: 'utf8',
      timeout: 120000,
    });
    if (!res.error && res.status === 0) {
      try {
        const parsed = JSON.parse(res.stdout.trim());
        if (parsed.total > maxPages) warnings.push(`PDF 共 ${parsed.total} 页，当前仅预处理前 ${maxPages} 页`);
        return { pages: parsed.pages, totalPages: parsed.total, warnings, engine: 'pymupdf' };
      } catch {
        warnings.push('PyMuPDF 输出解析失败，尝试回退其他工具');
      }
    }
  }

  let totalPages = 0;
  if (caps.pdfinfo) {
    const info = spawnSync('pdfinfo', [pdfPath], { encoding: 'utf8', timeout: 10000 });
    const m = (info.stdout || '').match(/Pages:\s+(\d+)/i);
    if (m) totalPages = parseInt(m[1], 10);
  }

  if (caps.pdftoppm) {
    const args = ['-png', '-r', String(dpi)];
    if (maxPages > 0) args.push('-f', '1', '-l', String(maxPages));
    args.push(pdfPath, path.join(pagesDir, 'rawpage'));
    const res = spawnSync('pdftoppm', args, { encoding: 'utf8', timeout: 120000 });
    if (res.error || res.status !== 0) {
      warnings.push(`pdftoppm 渲染失败：${(res.stderr || res.error?.message || '').slice(0, 160)}`);
    } else {
      const files = fs
        .readdirSync(pagesDir)
        .filter((f) => /^rawpage-\d+\.png$/.test(f))
        .sort((a, b) => parseInt(a.match(/\d+/)[0], 10) - parseInt(b.match(/\d+/)[0], 10));
      files.forEach((f, idx) => {
        const dst = `page-${String(idx + 1).padStart(3, '0')}.png`;
        fs.renameSync(path.join(pagesDir, f), path.join(pagesDir, dst));
      });
      if (files.length > totalPages) totalPages = files.length;
    }
  }

  if (caps.pdftotext) {
    const res = spawnSync('pdftotext', ['-layout', pdfPath, '-'], {
      encoding: 'utf8',
      timeout: 30000,
      maxBuffer: 20 * 1024 * 1024,
    });
    if (!res.error && res.status === 0) {
      const chunks = (res.stdout || '').split('\f');
      while (chunks.length > 0 && chunks[chunks.length - 1].trim() === '') chunks.pop();
      chunks.slice(0, maxPages).forEach((text, idx) => {
        fs.writeFileSync(path.join(pagesDir, `page-${String(idx + 1).padStart(3, '0')}.txt`), cleanExtractedPageText(text), 'utf8');
      });
      if (chunks.length > totalPages) totalPages = chunks.length;
    }
  } else if (caps.pypdf && caps.pythonBin) {
    const script = [
      'import pypdf, sys, os, json',
      'r = pypdf.PdfReader(sys.argv[1])',
      'out = sys.argv[2]',
      'max_p = int(sys.argv[3])',
      'n = min(len(r.pages), max_p)',
      'for i in range(n):',
      '    t = r.pages[i].extract_text() or ""',
      '    with open(os.path.join(out, f"page-{i+1:03d}.txt"), "w", encoding="utf-8") as f: f.write(t)',
      'print(json.dumps({"total": len(r.pages), "extracted": n}))',
    ].join('\n');
    const res = spawnSync(caps.pythonBin, ['-c', script, pdfPath, pagesDir, String(maxPages)], {
      encoding: 'utf8',
      timeout: 30000,
    });
    if (!res.error && res.status === 0) {
      try {
        const parsed = JSON.parse(res.stdout.trim());
        if (parsed.extracted > totalPages) totalPages = parsed.extracted;
      } catch {}
    }
  }

  if (totalPages === 0) {
    warnings.push(
      '本机未检测到 pdftoppm / pdftotext / PyMuPDF / pypdf。已保留原始 source.pdf；若在 DSH 中挂载了 office-kit，Agent 仍可加载 office 技能调用 document_render 逐页读取，或安装 PyMuPDF（pip install pymupdf）/ poppler-utils。',
    );
    return { pages: [], totalPages: 0, warnings, engine: 'none' };
  }

  const count = Math.min(totalPages, maxPages);
  const pages = buildPagesMetadata(pagesDir, count);
  if (!caps.canRenderImages) {
    warnings.push('未检测到 PDF 转图片工具（pdftoppm / PyMuPDF），扫描件与几何题图将无法直接渲染预览，建议安装 poppler 或 PyMuPDF。');
  }
  return { pages, totalPages, warnings, engine: caps.pdftoppm ? 'poppler' : 'pypdf' };
}
