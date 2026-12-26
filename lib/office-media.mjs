/**
 * 多格式文档预处理（Word .docx/.doc、PPT .pptx/.ppt、图片 .png/.jpg/.jpeg/.webp）
 * - 优先使用 LibreOffice (soffice --headless --convert-to pdf) 转高清 PDF 再交由 PDF 渲染管线；
 * - 若未安装 LibreOffice，自动降级为内置 Python 标准库 ZIP/XML 解析（支持 .docx 含 OMML 公式与嵌入图、.pptx 按幻灯片顺序提文与嵌入图）；
 * - 图片文件支持单张或多张批量直传，按页序保存供 DSH 视觉拆题。
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { extractPdfPagesAsync, probePdfCapabilities } from './pdf.mjs';

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif']);
const WORD_EXTS = new Set(['.docx', '.doc']);
const PPT_EXTS = new Set(['.pptx', '.ppt']);

let officeCapsCache = null;
let officeCapsAt = 0;

function findSofficeBin() {
  for (const bin of ['soffice', 'libreoffice']) {
    const res = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 4000 });
    if (!res.error && res.status === 0) return bin;
  }
  return null;
}

export function probeOfficeCapabilities(force = false) {
  const now = Date.now();
  if (!force && officeCapsCache && now - officeCapsAt < 60_000) {
    return { ...officeCapsCache };
  }
  const pdfCaps = probePdfCapabilities(force);
  const sofficeBin = findSofficeBin();
  officeCapsCache = {
    libreoffice: Boolean(sofficeBin),
    sofficeBin,
    pythonZip: Boolean(pdfCaps.pythonBin),
    supportedFormats: ['pdf', 'docx', 'doc', 'pptx', 'ppt', 'png', 'jpg', 'jpeg', 'webp'],
  };
  officeCapsAt = now;
  return { ...officeCapsCache };
}

export function detectFileKind(filename = '', mimeType = '', buf = null) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  const mime = String(mimeType || '').toLowerCase();

  if (ext === '.pdf' || mime === 'application/pdf') return 'pdf';
  if (WORD_EXTS.has(ext) || mime.includes('wordprocessingml') || mime === 'application/msword') return 'word';
  if (PPT_EXTS.has(ext) || mime.includes('presentationml') || mime === 'application/vnd.ms-powerpoint') return 'ppt';
  if (IMAGE_EXTS.has(ext) || mime.startsWith('image/')) return 'image';

  if (buf && buf.length >= 4) {
    if (buf.subarray(0, 4).toString('latin1') === '%PDF') return 'pdf';
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image'; // PNG
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image'; // JPEG
    if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.length >= 12 && buf.subarray(8, 12).toString('latin1') === 'WEBP') {
      return 'image';
    }
  }
  return 'unknown';
}

function normalizeImageExt(filename = '', mimeType = '', buf = null) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  if (IMAGE_EXTS.has(ext)) return ext === '.jpeg' ? '.jpg' : ext;
  const mime = String(mimeType || '').toLowerCase();
  if (mime.includes('png')) return '.png';
  if (mime.includes('webp')) return '.webp';
  if (mime.includes('gif')) return '.gif';
  if (mime.includes('bmp')) return '.bmp';
  if (buf && buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50) return '.png';
  return '.jpg';
}

function spawnAsync(cmd, args, { timeout = 120_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    let settled = false;
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {}
    }, timeout);
    child.stdout.on('data', (b) => out.push(b));
    child.stderr.on('data', (b) => err.push(b));
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status: null, stdout: '', stderr: '', error });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        status: code,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        error: null,
      });
    });
  });
}

/**
 * 将单张或多张上传图片整理为按页编号的 pages/page-001.<ext> 供 DSH 视觉拆题
 */
export async function ingestImagesAsync(files, pagesDir) {
  fs.mkdirSync(pagesDir, { recursive: true });
  const pages = [];
  const warnings = [];

  for (let i = 0; i < files.length; i++) {
    const item = files[i];
    const num = i + 1;
    const ext = normalizeImageExt(item.filename, item.mimeType, item.buffer);
    const imgName = `page-${String(num).padStart(3, '0')}${ext}`;
    const txtName = `page-${String(num).padStart(3, '0')}.txt`;
    fs.writeFileSync(path.join(pagesDir, imgName), item.buffer);
    fs.writeFileSync(path.join(pagesDir, txtName), '', 'utf8');
    pages.push({
      page: num,
      image: imgName,
      textFile: txtName,
      textLength: 0,
      hasText: false,
    });
  }

  return {
    pages,
    totalPages: pages.length,
    warnings,
    engine: 'image-direct',
  };
}

/**
 * 提取 Word (.docx/.doc) 或 PPT (.pptx/.ppt)：
 * 1. 若存在 LibreOffice，先无头转 PDF 再走高清 PNG + 文本层管线（保留公式、版面与配图）；
 * 2. 否则对 .docx / .pptx 使用内置 Python zipfile+XML 解析文本与嵌入图片。
 */
export async function extractOfficeDocumentAsync(
  sourcePath,
  kind,
  jobDir,
  pagesDir,
  { pageRange = '' } = {},
) {
  fs.mkdirSync(pagesDir, { recursive: true });
  const officeCaps = probeOfficeCapabilities();
  const pdfCaps = probePdfCapabilities();
  const warnings = [];
  const ext = path.extname(sourcePath).toLowerCase();

  // Path 1: LibreOffice -> PDF -> PNG + Text
  if (officeCaps.sofficeBin) {
    const tmpProfile = path.join(jobDir, '.lo-profile');
    fs.mkdirSync(tmpProfile, { recursive: true });
    const profileUri = `file://${tmpProfile.replace(/\\/g, '/')}`;
    const conv = await spawnAsync(
      officeCaps.sofficeBin,
      [
        `-env:UserInstallation=${profileUri}`,
        '--headless',
        '--norestore',
        '--convert-to',
        'pdf',
        '--outdir',
        jobDir,
        sourcePath,
      ],
      { timeout: 120_000 },
    );
    try {
      fs.rmSync(tmpProfile, { recursive: true, force: true });
    } catch {}

    const baseNoExt = path.basename(sourcePath, ext);
    const convertedPdf = path.join(jobDir, `${baseNoExt}.pdf`);
    const targetPdf = path.join(jobDir, 'source.pdf');
    if (!conv.error && conv.status === 0 && fs.existsSync(convertedPdf)) {
      if (convertedPdf !== targetPdf) {
        fs.renameSync(convertedPdf, targetPdf);
      }
      const extracted = await extractPdfPagesAsync(targetPdf, pagesDir, { pageRange });
      return {
        ...extracted,
        warnings: [...warnings, ...extracted.warnings],
        engine: `libreoffice+${extracted.engine}`,
      };
    }
    warnings.push(`LibreOffice 转换异常，已自动回退 XML 文本解析：${(conv.stderr || conv.error?.message || '').slice(0, 120)}`);
  }

  // Path 2: Pure Python stdlib OOXML extractor for .docx / .pptx
  if ((ext === '.docx' || ext === '.pptx') && pdfCaps.pythonBin) {
    const pyScript = `
import sys, os, json, re, zipfile
import xml.etree.ElementTree as ET

src, kind, out_dir = sys.argv[1], sys.argv[2], sys.argv[3]
os.makedirs(out_dir, exist_ok=True)
pages = []
warnings = []

def strip_ns(tag):
    return tag.split('}', 1)[-1] if '}' in tag else tag

with zipfile.ZipFile(src, 'r') as zf:
    names = zf.namelist()
    media_files = sorted([n for n in names if (n.startswith('word/media/') or n.startswith('ppt/media/')) and os.path.splitext(n)[1].lower() in ('.png', '.jpg', '.jpeg', '.webp')])

    if kind == 'ppt' or any(n.startswith('ppt/slides/slide') for n in names):
        slides = [n for n in names if re.match(r'^ppt/slides/slide(\\d+)\\.xml$', n)]
        slides.sort(key=lambda s: int(re.search(r'slide(\\d+)\\.xml$', s).group(1)))
        for idx, sl in enumerate(slides, 1):
            root = ET.fromstring(zf.read(sl))
            lines = []
            for p in root.iter():
                if strip_ns(p.tag) == 'p':
                    parts = [t.text for t in p.iter() if strip_ns(t.tag) == 't' and t.text]
                    line = ''.join(parts).strip()
                    if line:
                        lines.append(line)
            txt_content = '\\n'.join(lines).strip()
            txt_name = f'page-{idx:03d}.txt'
            with open(os.path.join(out_dir, txt_name), 'w', encoding='utf-8') as fp:
                fp.write(txt_content)
            pages.append({
                'page': idx,
                'image': None,
                'textFile': txt_name,
                'textLength': len(txt_content),
                'hasText': len(txt_content) >= 10,
            })
    else:
        doc_xml = zf.read('word/document.xml')
        root = ET.fromstring(doc_xml)
        blocks = []
        body = None
        for child in root:
            if strip_ns(child.tag) == 'body':
                body = child
                break
        if body is not None:
            for elem in body:
                tag = strip_ns(elem.tag)
                if tag == 'p':
                    parts = [t.text for t in elem.iter() if strip_ns(t.tag) == 't' and t.text]
                    line = ''.join(parts).strip()
                    if line:
                        blocks.append(line)
                elif tag == 'tbl':
                    for tr in elem.iter():
                        if strip_ns(tr.tag) == 'tr':
                            cells = []
                            for tc in tr:
                                if strip_ns(tc.tag) == 'tc':
                                    cparts = [t.text for t in tc.iter() if strip_ns(t.tag) == 't' and t.text]
                                    cells.append(''.join(cparts).strip())
                            row_txt = ' | '.join([c for c in cells if c])
                            if row_txt:
                                blocks.append(row_txt)
        # 按约 2200 字符逻辑分页，便于按页拆题
        chunks = []
        cur, cur_len = [], 0
        for b in blocks:
            if cur and cur_len + len(b) > 2200:
                chunks.append('\\n'.join(cur))
                cur, cur_len = [b], len(b)
            else:
                cur.append(b)
                cur_len += len(b) + 1
        if cur:
            chunks.append('\\n'.join(cur))
        if not chunks:
            chunks = ['']
        for idx, chunk in enumerate(chunks, 1):
            txt_name = f'page-{idx:03d}.txt'
            with open(os.path.join(out_dir, txt_name), 'w', encoding='utf-8') as fp:
                fp.write(chunk)
            pages.append({
                'page': idx,
                'image': None,
                'textFile': txt_name,
                'textLength': len(chunk),
                'hasText': len(chunk) >= 10,
            })

    # 将文档内嵌入图片也落盘，便于模型按需查看原题图
    for m_idx, mf in enumerate(media_files[:24], 1):
        mext = os.path.splitext(mf)[1].lower()
        if mext == '.jpeg':
            mext = '.jpg'
        mname = f'media-{m_idx:03d}{mext}'
        with open(os.path.join(out_dir, mname), 'wb') as outf:
            outf.write(zf.read(mf))
        if m_idx <= len(pages) and pages[m_idx - 1]['image'] is None:
            pages[m_idx - 1]['image'] = mname

if not office_has_lo:
    pass
print(json.dumps({'pages': pages, 'totalPages': len(pages), 'warnings': warnings}))
`.replace('if not office_has_lo:\n    pass\n', '');

    const res = await spawnAsync(pdfCaps.pythonBin, ['-c', pyScript, sourcePath, kind, pagesDir], { timeout: 60_000 });
    if (!res.error && res.status === 0) {
      try {
        const parsed = JSON.parse(res.stdout.trim());
        warnings.push('已通过内置 OOXML 解析提取文本与内嵌图片（如需像素级页面截图预览，建议服务器安装 LibreOffice）。');
        return {
          pages: parsed.pages || [],
          totalPages: parsed.totalPages || 0,
          warnings: [...warnings, ...(parsed.warnings || [])],
          engine: 'ooxml-python',
        };
      } catch {
        warnings.push('OOXML 解析结果读取失败');
      }
    } else {
      warnings.push(`OOXML 解析失败：${(res.stderr || res.error?.message || '').slice(0, 140)}`);
    }
  }

  warnings.push(
    ext === '.doc' || ext === '.ppt'
      ? `旧版 ${ext} 格式需要服务器安装 LibreOffice（soffice）才可转档，或先另存为 .docx / .pptx / .pdf 后上传。`
      : '未能解析该文档，请确认文件未加密且格式完整。',
  );
  return { pages: [], totalPages: 0, warnings, engine: 'none' };
}
