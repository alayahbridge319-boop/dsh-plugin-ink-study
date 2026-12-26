import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { createApiHandler } from '../lib/http-handler.mjs';
import { detectFileKind, extractOfficeDocumentAsync, ingestImagesAsync } from '../lib/office-media.mjs';
import { StudyStore } from '../lib/store.mjs';

test('office-media detects PDF, Word, PPT, and Image formats accurately', () => {
  assert.equal(detectFileKind('exam.pdf', 'application/pdf'), 'pdf');
  assert.equal(detectFileKind('notes.docx', ''), 'word');
  assert.equal(detectFileKind('legacy.doc', ''), 'word');
  assert.equal(detectFileKind('slides.pptx', ''), 'ppt');
  assert.equal(detectFileKind('photo.jpg', 'image/jpeg'), 'image');
  assert.equal(detectFileKind('scan.png', ''), 'image');
  assert.equal(detectFileKind('archive.zip', 'application/zip'), 'unknown');
});

test('office-media ingests multi-image uploads and extracts OOXML .docx / .pptx text', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ink-study-media-'));
  try {
    // 1. Multi-image upload
    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    const fakeJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const imgDir = path.join(tmp, 'img-pages');
    const imgRes = await ingestImagesAsync(
      [
        { filename: 'p1.png', mimeType: 'image/png', buffer: fakePng },
        { filename: 'p2.jpeg', mimeType: 'image/jpeg', buffer: fakeJpg },
      ],
      imgDir,
    );
    assert.equal(imgRes.totalPages, 2);
    assert.equal(imgRes.pages[0].image, 'page-001.png');
    assert.equal(imgRes.pages[1].image, 'page-002.jpg');
    assert.equal(imgRes.pages[0].hasText, false);
    assert.ok(fs.existsSync(path.join(imgDir, 'page-001.png')));
    assert.ok(fs.existsSync(path.join(imgDir, 'page-002.jpg')));

    // 2. Build tiny valid .docx & .pptx via Python zipfile to test OOXML extraction
    const docxPath = path.join(tmp, 'sample.docx');
    const pptxPath = path.join(tmp, 'sample.pptx');
    const makeZip = spawnSync(
      'python',
      [
        '-c',
        `import zipfile, sys
with zipfile.ZipFile(sys.argv[1], 'w') as z:
    z.writestr('word/document.xml', '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>1. 求极限 lim x->0 sin(x)/x。</w:t></w:r></w:p></w:body></w:document>')
with zipfile.ZipFile(sys.argv[2], 'w') as z:
    z.writestr('ppt/slides/slide1.xml', '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>第一页：考研数学二高数公式</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>')
`,
        docxPath,
        pptxPath,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(makeZip.status, 0);

    const docRes = await extractOfficeDocumentAsync(docxPath, 'word', path.join(tmp, 'doc-job'), path.join(tmp, 'doc-pages'));
    assert.equal(docRes.totalPages, 1);
    const docTxt = fs.readFileSync(path.join(tmp, 'doc-pages', 'page-001.txt'), 'utf8');
    assert.ok(docTxt.includes('sin(x)/x'));

    const pptRes = await extractOfficeDocumentAsync(pptxPath, 'ppt', path.join(tmp, 'ppt-job'), path.join(tmp, 'ppt-pages'));
    assert.equal(pptRes.totalPages, 1);
    const pptTxt = fs.readFileSync(path.join(tmp, 'ppt-pages', 'page-001.txt'), 'utf8');
    assert.ok(pptTxt.includes('考研数学二高数公式'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('DELETE /api/ink-study/jobs/:jobId/questions/:qid deletes raw/solved question cleanly', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ink-study-delq-'));
  const store = new StudyStore(tmp);
  const job = store.createJob({ title: '删除测试', sourceType: 'text', filename: 't.txt', subject: '数学' });
  store.saveRawQuestion(job.id, { id: 'q-001', sourceNumber: '1', page: 1, stem: '第一题', hasFigure: false });
  store.saveRawQuestion(job.id, { id: 'q-002', sourceNumber: '2', page: 1, stem: '第二题', hasFigure: false });
  store.appendFeedback(job.id, 'q-001', '测试意见');

  const handler = createApiHandler({
    store,
    runner: { getMode: () => 'unavailable', run: async () => '' },
    skillRoot: path.resolve(import.meta.dirname, '..', 'skills'),
    authMode: 'anonymous',
  });
  const srv = http.createServer((req, res) => void handler(req, res));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  try {
    const r1 = await fetch(`http://127.0.0.1:${port}/api/ink-study/jobs/${job.id}/questions/q-001`, { method: 'DELETE' });
    assert.equal(r1.status, 200);
    const d1 = await r1.json();
    assert.equal(d1.ok, true);
    assert.equal(d1.job.questions.length, 1);
    assert.equal(d1.job.questions[0].id, 'q-002');
    assert.equal(store.getRawQuestion(job.id, 'q-001'), null);

    // Deleting same question again returns 404
    const r2 = await fetch(`http://127.0.0.1:${port}/api/ink-study/jobs/${job.id}/questions/q-001`, { method: 'DELETE' });
    assert.equal(r2.status, 404);
  } finally {
    await new Promise((r) => srv.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('POST /api/ink-study/jobs/:jobId/solve-all solves multiple questions concurrently', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ink-study-batch-'));
  const store = new StudyStore(tmp);
  const job = store.createJob({ title: '并发批解测试', sourceType: 'text', filename: 'b.txt', subject: '数学' });
  for (const idx of [1, 2, 3]) {
    store.saveRawQuestion(job.id, {
      id: `q-00${idx}`,
      sourceNumber: String(idx),
      page: 1,
      stem: `计算 $1+${idx}$。`,
      hasFigure: false,
    });
  }

  let active = 0;
  let maxActive = 0;
  const handler = createApiHandler({
    store,
    runner: {
      getMode: () => 'custom',
      run: async (prompt) => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 40));
        active--;
        const m = prompt.match(/计算 \$1\+(\d)\$/);
        const n = m ? Number(m[1]) : 1;
        const qid = `q-00${n}`;
        return JSON.stringify({
          id: qid,
          stem: `计算 $1+${n}$。`,
          answer: `$${1 + n}$`,
          solution: {
            summary: `直接相加得 $${1 + n}$。`,
            steps: [{ title: '计算', body: `$1+${n}=${1 + n}$。` }],
          },
          meta: { subject: '数学', difficulty: 1, source: 'b.txt', tags: ['加法'] },
        });
      },
    },
    skillRoot: path.resolve(import.meta.dirname, '..', 'skills'),
    authMode: 'anonymous',
  });
  const srv = http.createServer((req, res) => void handler(req, res));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  try {
    const resp = await fetch(`http://127.0.0.1:${port}/api/ink-study/jobs/${job.id}/solve-all`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ concurrency: 2 }),
    });
    assert.equal(resp.status, 200);
    const sseText = await resp.text();
    assert.ok(sseText.includes('event: done'));
    assert.ok(maxActive >= 2, `Expected concurrent execution (>=2), got maxActive=${maxActive}`);
    const detail = store.getJobDetail(job.id);
    assert.equal(detail.questions.filter((q) => q.question !== null).length, 3);
  } finally {
    await new Promise((r) => srv.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
