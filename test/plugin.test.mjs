import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createApiHandler } from '../lib/http-handler.mjs';
import { parsePageRange } from '../lib/pdf.mjs';
import { extractJsonObject, repairJsonLatexEscapes } from '../lib/prompts.mjs';
import { createAgentRunner } from '../lib/runner.mjs';
import { BUNDLED_SKILL_RANK, createInkStudySkillProvider } from '../lib/skill-provider.mjs';
import { StudyStore } from '../lib/store.mjs';
import { buildStudyToolSpecs } from '../lib/tools.mjs';
import { validateStudyPayload } from '../lib/validator.mjs';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKILL_ROOT = path.join(PLUGIN_ROOT, 'skills');

function parseSse(text) {
  const events = [];
  let ev = 'message';
  let data = [];
  for (const line of text.split(/\r?\n/)) {
    if (line === '') {
      if (data.length) {
        events.push({ event: ev, data: JSON.parse(data.join('\n')) });
        ev = 'message';
        data = [];
      }
    } else if (line.startsWith('event:')) {
      ev = line.slice(6).trim();
    } else if (line.startsWith('data:')) {
      data.push(line.slice(5).trimStart());
    }
  }
  return events;
}

describe('dsh-plugin-ink-study', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ink-study-plugin-test-'));
  let server;
  let baseUrl;
  let mockHandler = async () => '{}';
  const TOKEN = 'test-secret-token';

  before(async () => {
    const store = new StudyStore(path.join(tmpDir, 'data'));
    const runner = createAgentRunner({
      customRun: async (prompt, opts) => mockHandler(prompt, opts),
    });
    const handler = createApiHandler({
      store,
      runner,
      skillRoot: SKILL_ROOT,
      apiPrefix: '/api/ink-study',
      authMode: 'anonymous',
      apiToken: TOKEN,
      maxRetries: 3,
      standalone: true,
    });
    server = http.createServer((req, res) => void handler(req, res, undefined));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}/api/ink-study`;
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('registers 4 bundled skills matching DSH SkillProvider contract', async () => {
    const provider = createInkStudySkillProvider({
      skillRoot: SKILL_ROOT,
      dataDir: path.join(tmpDir, 'data'),
      pluginRoot: PLUGIN_ROOT,
    });
    assert.equal(provider.name, 'dsh-ink-study');
    const res = await provider.list({});
    assert.equal(res.complete, true);
    assert.deepEqual(
      res.candidates.map((c) => c.name).sort(),
      ['ink-study-custom-bank', 'ink-study-pdf-ingest', 'ink-study-revise', 'ink-study-solve'],
    );
    for (const c of res.candidates) {
      assert.equal(c.rank, BUNDLED_SKILL_RANK);
      assert.equal(c.source, 'bundled');
      assert.deepEqual(c.invocation, { modelInvocable: true, userInvocable: true });
    }
    const def = await provider.get(res.candidates[0], {});
    assert.ok(def);
    assert.equal('rank' in def, false);
    assert.equal('locator' in def, false);
    assert.ok(def.content.includes('dataDir'));
  });

  it('validates a well-formed bank and rejects malformed payloads', async () => {
    const sample = {
      id: 'fixture-bank',
      title: '测试校验夹具',
      questions: [
        {
          id: 'q-001',
          stem: '计算 $1 + 2 =$（　）。',
          choices: ['$2$', '$3$', '$4$', '$5$'],
          answer: 'B',
          solution: {
            summary: '直接相加得 $3$。',
            steps: [{ title: '相加', body: '$1 + 2 = 3$。' }],
          },
          meta: { subject: '数学', difficulty: 1, source: 'unit-test' },
        },
      ],
    };
    const ok = await validateStudyPayload(sample);
    assert.equal(ok.valid, true, ok.errors.join('\n'));
    assert.equal(ok.questionCount, 1);

    const bad = {
      ...sample.questions[0],
      answer: 'Z',
      choices: ['A. 1', '2'],
      solution: {
        summary: 's',
        steps: [{ title: 't', body: '$\\frac{1$' }],
        figures: {
          f: { type: 'svg', viewBox: '0 0 100 100', svg: '<svg viewBox="0 0 100 100"><script>1</script></svg>' },
        },
      },
    };
    const res = await validateStudyPayload(bad);
    assert.equal(res.valid, false);
    assert.ok(res.errors.some((e) => e.includes('超出 choices')));
    assert.ok(res.errors.some((e) => e.includes('<script>')));
    assert.ok(res.warnings.some((w) => w.includes('前缀')));
  });

  it('enforces validation and revision backup in model-facing tools', async () => {
    const store = new StudyStore(path.join(tmpDir, 'tools-data'));
    const job = store.createJob({ title: 'Tool Test', sourceType: 'text', rawText: '1+1=?' });
    const tools = new Map(buildStudyToolSpecs(store).map((t) => [t.name, t]));

    const rawRes = await tools.get('study_save_raw_question').execute({
      jobId: job.id,
      questionJson: JSON.stringify({
        id: 'q-001',
        sourceNumber: '1',
        page: 1,
        stem: '求 $1+1$',
        choices: ['A. 1', 'B. 2'],
        hasFigure: false,
        meta: { subject: '数学', difficulty: 1, source: 'test' },
      }),
    });
    assert.equal(rawRes.saved, true);
    assert.deepEqual(store.getRawQuestion(job.id, 'q-001').choices, ['1', '2']);

    const badSave = await tools.get('study_save_question').execute({
      jobId: job.id,
      questionJson: JSON.stringify({ id: 'q-001', stem: 'x' }),
    });
    assert.equal(badSave.saved, false);

    const validQ = {
      id: 'q-001',
      stem: '求 $1+1$。',
      choices: ['1', '2'],
      answer: 'B',
      solution: { summary: '直接相加得 2。', steps: [{ title: '相加', body: '$1+1=2$，选 B。' }] },
      meta: { subject: '数学', difficulty: 1, source: 'test' },
    };
    const v1 = await tools.get('study_save_question').execute({ jobId: job.id, questionJson: JSON.stringify(validQ) });
    assert.equal(v1.saved, true);
    assert.equal(v1.revision, 1);

    // 重复保存相同内容（含键顺序不同）：不跳号、不产生冗余备份
    const reordered = {
      meta: { source: 'test', difficulty: 1, subject: '数学' },
      answer: 'B',
      choices: ['1', '2'],
      stem: '求 $1+1$。',
      id: 'q-001',
      solution: { steps: [{ body: '$1+1=2$，选 B。', title: '相加' }], summary: '直接相加得 2。' },
    };
    const v1Dup = store.saveQuestion(job.id, reordered, { status: 'needs_review', note: '重复回写' });
    assert.equal(v1Dup.meta.revision, 1);
    assert.equal(v1Dup.unchanged, true);
    assert.equal(fs.existsSync(path.join(store.jobDir(job.id), 'revisions', 'q-001', 'v001.json')), false);

    const v2 = await tools.get('study_save_question').execute({
      jobId: job.id,
      questionJson: JSON.stringify({ ...validQ, solution: { ...validQ.solution, summary: '更新后的结论：2。' } }),
      note: '润色',
    });
    assert.equal(v2.revision, 2);
    assert.ok(fs.existsSync(path.join(store.jobDir(job.id), 'revisions', 'q-001', 'v001.json')));

    // filePath 传参（避免 LaTeX 反斜杠二次转义）与越界拦截
    const draftPath = path.join(store.jobDir(job.id), 'draft.json');
    fs.writeFileSync(
      draftPath,
      JSON.stringify({ ...validQ, solution: { ...validQ.solution, summary: '文件导入：$1+1=2$。' } }),
      'utf8',
    );
    const valFile = await tools.get('study_validate_question').execute({ jobId: job.id, filePath: 'draft.json' });
    assert.equal(valFile.valid, true);
    const v3 = await tools.get('study_save_question').execute({ jobId: job.id, filePath: 'draft.json' });
    assert.equal(v3.saved, true);
    assert.equal(v3.revision, 3);
    const esc = await tools.get('study_validate_question').execute({ jobId: job.id, filePath: '../../outside.json' });
    assert.equal(esc.valid, false);
  });

  it('runs full HTTP/SSE pipeline: auth -> pdf/text -> ingest -> auto-retry solve -> revise -> approve -> publish', async () => {
    const headers = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };

    // 401 without token
    const unauth = await fetch(`${baseUrl}/health`);
    assert.equal(unauth.status, 401);

    // Health
    const health = await (await fetch(`${baseUrl}/health`, { headers })).json();
    assert.equal(health.ok, true);
    assert.equal(health.runnerMode, 'custom');

    // Reject non-PDF
    const badPdf = await fetch(`${baseUrl}/jobs/pdf?filename=fake.pdf`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/pdf' },
      body: Buffer.from('not a pdf'),
    });
    assert.equal(badPdf.status, 400);

    // Create text job
    const created = await (
      await fetch(`${baseUrl}/jobs/text`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ title: '测试卷', subject: '数学', text: '1. 解方程 2x=6' }),
      })
    ).json();
    const jobId = created.job.id;
    assert.ok(jobId);

    // Stage A: ingest
    mockHandler = async () =>
      JSON.stringify({
        questions: [
          {
            id: 'q-001',
            sourceNumber: '1',
            page: 1,
            stem: '解方程 $2x = 6$。',
            hasFigure: false,
            meta: { subject: '数学', difficulty: 1, source: '测试卷' },
          },
        ],
      });
    const ingestEvents = parseSse(await (await fetch(`${baseUrl}/jobs/${jobId}/ingest`, { method: 'POST', headers })).text());
    assert.equal(ingestEvents.at(-1).event, 'done');
    assert.equal(ingestEvents.at(-1).data.count, 1);

    // Stage B: solve with 1 failed validation attempt -> auto retry succeeds
    let calls = 0;
    mockHandler = async (prompt) => {
      calls++;
      if (calls === 1) {
        return JSON.stringify({
          id: 'q-001',
          stem: '解方程 $2x = 6$。',
          answer: '$x=3$',
          solution: { summary: '坏公式', steps: [{ title: 't', body: '$\\frac{6$' }] },
          meta: { subject: '数学', difficulty: 1, source: '测试卷' },
        });
      }
      assert.ok(prompt.includes('未通过校验'));
      return JSON.stringify({
        id: 'q-001',
        stem: '解方程 $2x = 6$。',
        answer: '$x=3$',
        solution: { summary: '两边同除以 2 得 $x=3$。', steps: [{ title: '求解', body: '$x = 6/2 = 3$。' }] },
        meta: { subject: '数学', difficulty: 1, source: '测试卷' },
      });
    };
    const solveEvents = parseSse(
      await (await fetch(`${baseUrl}/jobs/${jobId}/questions/q-001/solve`, { method: 'POST', headers })).text(),
    );
    assert.equal(calls, 2);
    assert.equal(solveEvents.at(-1).event, 'done');
    assert.equal(solveEvents.at(-1).data.ok, true);

    // Stage D: revise with feedback
    mockHandler = async (prompt) => {
      assert.ok(prompt.includes('补上验算'));
      return JSON.stringify({
        id: 'wrong-id-should-be-ignored',
        stem: '解方程 $2x = 6$。',
        answer: '$x=3$',
        solution: {
          summary: '两边同除以 2 得 $x=3$，代回验算成立。',
          steps: [
            { title: '求解', body: '$x = 6/2 = 3$。' },
            { title: '验算', body: '代入左边得 $2 \\times 3 = 6$，成立。' },
          ],
        },
        meta: { subject: '数学', difficulty: 1, source: '测试卷' },
      });
    };
    const revEvents = parseSse(
      await (
        await fetch(`${baseUrl}/jobs/${jobId}/questions/q-001/revise`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ feedback: '补上验算步骤' }),
        })
      ).text(),
    );
    assert.equal(revEvents.at(-1).event, 'done');
    const qEvt = revEvents.find((e) => e.event === 'question');
    assert.equal(qEvt.data.question.id, 'q-001'); // ID 必须保持不变
    assert.equal(qEvt.data.revision, 2);
    assert.equal(qEvt.data.question.solution.steps.length, 2);

    // Approve & publish & fetch banks
    const appRes = await (
      await fetch(`${baseUrl}/jobs/${jobId}/questions/q-001/approve`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ approved: true }),
      })
    ).json();
    assert.equal(appRes.item.status, 'approved');

    const pubRes = await (
      await fetch(`${baseUrl}/jobs/${jobId}/publish`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ onlyApproved: true }),
      })
    ).json();
    assert.equal(pubRes.ok, true);
    assert.equal(pubRes.bank.questions.length, 1);

    const banksRes = await (await fetch(`${baseUrl}/banks`, { headers })).json();
    assert.equal(banksRes.banks.length, 1);
    assert.equal(banksRes.banks[0].id, pubRes.bank.id);
  });

  it('streams multi-turn Markdown/LaTeX answers via POST /chat with quote & context', async () => {
    const headers = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };

    const bad = await fetch(`${baseUrl}/chat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ messages: [] }),
    });
    assert.equal(bad.status, 400);

    const badRole = await fetch(`${baseUrl}/chat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ messages: [{ role: 'assistant', content: 'hi' }] }),
    });
    assert.equal(badRole.status, 400);

    let capturedPrompt = '';
    mockHandler = async (prompt, opts) => {
      capturedPrompt = prompt;
      opts?.onDelta?.('因为 ');
      opts?.onDelta?.('$x^2 \\ge 0$。');
      return '因为 $x^2 \\ge 0$。';
    };

    const resp = await fetch(`${baseUrl}/chat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        question: { id: 'q-001', stem: '求 $x^2$ 最小值', answer: '0', solution: { summary: '非负', steps: [] } },
        quote: { text: '$x^2$', source: 'question' },
        includeSolution: true,
        messages: [
          { role: 'user', content: '为什么最小是 0？' },
          { role: 'assistant', content: '平方非负。' },
          { role: 'user', content: '能写公式吗？' },
        ],
      }),
    });
    assert.equal(resp.status, 200);
    const events = parseSse(await resp.text());
    const deltas = events.filter((e) => e.event === 'delta').map((e) => e.data.delta);
    const doneEvt = events.find((e) => e.event === 'done');
    assert.deepEqual(deltas, ['因为 ', '$x^2 \\ge 0$。']);
    assert.equal(doneEvt?.data?.ok, true);
    assert.equal(doneEvt?.data?.reply, '因为 $x^2 \\ge 0$。');
    assert.ok(capturedPrompt.includes('求 $x^2$ 最小值'));
    assert.ok(capturedPrompt.includes('来自题目'));
    assert.ok(capturedPrompt.includes('能写公式吗？'));
  });

  it('repairs unescaped LaTeX backslashes in JSON and parses page ranges accurately', () => {
    // 含单反斜杠 \frac / \text / \alpha / \sqrt / \right / \begin / \nabla 的模型输出
    const broken = '前置说明 $x \\in \\{1,2\\}$：\n```json\n{"stem":"求 $\\frac{1}{2}$ 与 $\\alpha + \\sqrt{x} + \\text{值} + \\right) + \\begin{cases}1\\end{cases} + \\nabla f$。\n第二行","ok":true}\n```'.replace(/\\\\/g, '\\');
    // 构造真正带单反斜杠的原始模型输出字符串
    const rawSingleSlash =
      '说明 {非JSON}：\n```text\nignored\n```\n```json\n{"stem":"求 $\\frac{1}{2} + \\alpha + \\sqrt{x} + \\text{OK} + \\right) + \\beta + \\nabla f$。\\n第二行","n":1}\n```';
    const rawCorrupted = rawSingleSlash.replace(/\\\\(frac|alpha|sqrt|text|right|beta|nabla)/g, '\\$1');
    const repaired = repairJsonLatexEscapes(rawCorrupted);
    assert.ok(repaired.includes('\\\\frac'));
    assert.ok(repaired.includes('\\\\alpha'));
    const parsed = extractJsonObject(rawCorrupted);
    assert.equal(parsed.n, 1);
    assert.ok(parsed.stem.includes('\\frac{1}{2}'));
    assert.ok(parsed.stem.includes('\\alpha'));
    assert.ok(parsed.stem.includes('\\text{OK}'));
    assert.ok(parsed.stem.includes('\\right)'));
    assert.ok(parsed.stem.includes('\\beta'));
    assert.ok(parsed.stem.includes('\\nabla f'));
    assert.ok(parsed.stem.includes('\n第二行'));
    assert.ok(typeof broken === 'string');

    assert.deepEqual(parsePageRange('1-3, 5', 10).pages, [1, 2, 3, 5]);
    assert.deepEqual(parsePageRange('第 2～4 页', 10).pages, [2, 3, 4]);
    assert.deepEqual(parsePageRange('前3页', 10).pages, [1, 2, 3]);
    assert.deepEqual(parsePageRange('后2页', 10).pages, [9, 10]);
    assert.equal(parsePageRange('全部', 5).pages.length, 5);
    assert.equal(parsePageRange('全部', 5).explicit, false);
    assert.deepEqual(parsePageRange('99-100', 5).pages, []);
  });

  it('persists customRequirements & pageRange, injects them into prompts, and normalizes quirky LLM outputs', async () => {
    const headers = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
    const created = await (
      await fetch(`${baseUrl}/jobs/text`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          title: '自定义要求测试卷',
          subject: '数学',
          text: '1. 计算定积分 ∫_0^1 x^2 dx',
          customRequirements: '解析要给两种解法',
        }),
      })
    ).json();
    const jobId = created.job.id;
    assert.equal(created.job.customRequirements, '解析要给两种解法');

    // 通过 PUT /jobs/:jobId/config 更新要求与页码范围
    const cfgRes = await (
      await fetch(`${baseUrl}/jobs/${jobId}/config`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ customRequirements: '解析写两种解法并标出易错点', pageRange: '1-2' }),
      })
    ).json();
    assert.equal(cfgRes.ok, true);
    assert.equal(cfgRes.job.customRequirements, '解析写两种解法并标出易错点');
    assert.equal(cfgRes.job.pageRange, '1-2');

    // Stage A: 检验 customRequirements 被注入 prompt，且能自动归一化 numeric sourceNumber / choices:null / \(...\)
    let ingestPrompt = '';
    mockHandler = async (prompt) => {
      ingestPrompt = prompt;
      return JSON.stringify({
        questions: [
          {
            sourceNumber: 1,
            page: '1',
            stem: '计算定积分 \\(\\int_0^1 x^2\\,dx\\)。',
            choices: null,
            hasFigure: false,
            meta: { subject: '数学' },
          },
        ],
      });
    };
    const ingEvents = parseSse(
      await (
        await fetch(`${baseUrl}/jobs/${jobId}/ingest`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ customRequirements: '只提取积分题并写两种解法' }),
        })
      ).text(),
    );
    assert.equal(ingEvents.at(-1).event, 'done');
    assert.equal(ingEvents.at(-1).data.count, 1);
    assert.ok(ingestPrompt.includes('只提取积分题并写两种解法'));
    assert.equal(ingEvents.at(-1).data.job.questions[0].raw.stem, '计算定积分 $\\int_0^1 x^2\\,dx$。');

    // Stage B: 检验 customRequirements 传递 + 归一化 figure:null / choices:[] / extraKey / \(...\)
    let solvePrompt = '';
    mockHandler = async (prompt) => {
      solvePrompt = prompt;
      return JSON.stringify({
        id: 'q-001',
        stem: '计算定积分 $\\int_0^1 x^2\\,dx$。',
        figure: null,
        choices: [],
        extraHarmlessField: 'should-be-stripped',
        answer: '$\\frac{1}{3}$',
        solution: {
          summary: '直接用牛顿-莱布尼茨公式得 \\(\\frac{1}{3}\\)。',
          steps: [
            { title: '法一：原函数', body: '原函数为 $\\frac{x^3}{3}$，代入上下限得 $\\frac{1}{3}$。', figure: null },
          ],
          figures: null,
        },
        meta: { subject: '数学', difficulty: '2', source: '自定义要求测试卷' },
      });
    };
    const solEvents = parseSse(
      await (
        await fetch(`${baseUrl}/jobs/${jobId}/questions/q-001/solve`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ customRequirements: '必须写两种解法并在最后标出易错点' }),
        })
      ).text(),
    );
    assert.equal(solEvents.at(-1).event, 'done');
    assert.equal(solEvents.at(-1).data.ok, true);
    assert.ok(solvePrompt.includes('必须写两种解法并在最后标出易错点'));

    // 即时 POST /solve 也支持 customRequirements
    let adhocPrompt = '';
    mockHandler = async (prompt) => {
      adhocPrompt = prompt;
      return JSON.stringify({
        id: 'q-adhoc',
        stem: '求 $2+3$',
        answer: '$5$',
        solution: { summary: '得 $5$。', steps: [{ title: '加法', body: '$2+3=5$。' }] },
        meta: { subject: '数学', difficulty: 1, source: '测试' },
      });
    };
    const adhocEvents = parseSse(
      await (
        await fetch(`${baseUrl}/solve`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            id: 'q-adhoc',
            stem: '求 $2+3$',
            customRequirements: '用小学生也能听懂的口吻讲',
          }),
        })
      ).text(),
    );
    assert.equal(adhocEvents.at(-1).event, 'solution');
    assert.ok(adhocPrompt.includes('用小学生也能听懂的口吻讲'));
  });

  it('supports native AI custom bank tools and HTTP /banks CRUD without any separate token', async () => {
    const store = new StudyStore(path.join(tmpDir, 'custom-bank-tools-data'));
    const tools = new Map(buildStudyToolSpecs(store).map((t) => [t.name, t]));
    assert.ok(tools.has('study_list_banks'));
    assert.ok(tools.has('study_get_bank'));
    assert.ok(tools.has('study_upsert_custom_bank'));
    assert.ok(tools.has('study_delete_bank'));

    const created = await tools.get('study_upsert_custom_bank').execute({
      bankJson: JSON.stringify({
        title: 'AI 对话直接生成的自定义题库',
        subject: '数学',
        slides: [
          {
            id: 'slide-1',
            answerText: '$\\frac{1}{3}$',
            stageBackground: { color: '#fbf8f1', veilOpacity: 0.65, veilColor: '#ffffff', pattern: 'dots' },
            boards: [
              {
                id: 'b-q1',
                title: '第 1 题',
                role: 'question',
                w: 620,
                h: 320,
                glassStyle: 'liquid-glass',
                elements: [
                  {
                    id: 'txt-1',
                    kind: 'text',
                    name: '题干',
                    x: 20,
                    y: 20,
                    w: 560,
                    h: 120,
                    opacity: 1,
                    visible: true,
                    text: '求 $\\int_0^1 x^2\\,dx$。',
                  },
                ],
              },
            ],
          },
        ],
      }),
    });
    assert.equal(created.saved, true);
    assert.equal(created.isCustomSlides, true);
    assert.equal(created.questionCount, 1);

    const listed = await tools.get('study_list_banks').execute({});
    assert.equal(listed.count, 1);
    assert.equal(listed.banks[0].id, created.id);

    const fetched = await tools.get('study_get_bank').execute({ bankId: created.id });
    assert.equal(fetched.found, true);
    assert.equal(fetched.bank.questions[0].customSlide.boards[0].glassStyle, 'liquid-glass');

    // Update existing bank via tool
    const updated = await tools.get('study_upsert_custom_bank').execute({
      bankId: created.id,
      bankJson: JSON.stringify({
        title: 'AI 修改后的题库',
        subject: '数学',
        slides: [
          fetched.bank.questions[0].customSlide,
          { id: 'slide-2', boards: [{ title: '第 2 题', role: 'question', w: 540, h: 280, elements: [{ kind: 'text', text: '新增第 2 题' }] }] },
        ],
      }),
    });
    assert.equal(updated.saved, true);
    assert.equal(updated.questionCount, 2);

    const removed = await tools.get('study_delete_bank').execute({ bankId: created.id });
    assert.equal(removed.deleted, true);

    // HTTP POST / PUT / DELETE /banks on plugin server
    const headers = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
    const httpCreate = await fetch(`${baseUrl}/banks`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        title: 'HTTP 自定义题库',
        subject: '物理',
        slides: [{ id: 's1', boards: [{ title: '力学', role: 'question', w: 560, h: 300, elements: [{ kind: 'text', text: '$F=ma$' }] }] }],
      }),
    });
    assert.equal(httpCreate.status, 201);
    const httpCreatedData = await httpCreate.json();
    assert.equal(httpCreatedData.bank.isCustomSlides, true);

    const httpPut = await fetch(`${baseUrl}/banks/${encodeURIComponent(httpCreatedData.bank.id)}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ ...httpCreatedData.bank, title: 'HTTP 修改题库' }),
    });
    assert.equal(httpPut.status, 200);
    assert.equal((await httpPut.json()).bank.title, 'HTTP 修改题库');

    const httpDel = await fetch(`${baseUrl}/banks/${encodeURIComponent(httpCreatedData.bank.id)}`, {
      method: 'DELETE',
      headers,
    });
    assert.equal(httpDel.status, 200);
    assert.equal((await httpDel.json()).deleted, true);
  });

  it('strictly isolates studio jobs and banks across x-ink-study-user accounts', async () => {
    const headersA = {
      Authorization: `Bearer ${TOKEN}`,
      'Content-Type': 'application/json',
      'x-ink-study-user': 'user-alpha-001',
    };
    const headersB = {
      Authorization: `Bearer ${TOKEN}`,
      'Content-Type': 'application/json',
      'x-ink-study-user': 'user-beta-002',
    };

    // 账号 A 创建一个制题任务
    const createRes = await fetch(`${baseUrl}/jobs/text`, {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({
        title: '账号A私密真题',
        subject: '数学',
        rawQuestions: [{ id: 'q-001', sourceNumber: '1', stem: '账号A的题目：求 $1+1$。', page: 1 }],
      }),
    });
    assert.equal(createRes.status, 201);
    const { job: jobA } = await createRes.json();
    assert.equal(jobA.ownerId, 'user-alpha-001');

    // 账号 A 可正常看到自己的任务
    const listA = await (await fetch(`${baseUrl}/jobs`, { headers: headersA })).json();
    assert.ok(listA.jobs.some((j) => j.id === jobA.id));

    // 账号 B 列表看不到账号 A（以及未归属旧任务）
    const listB = await (await fetch(`${baseUrl}/jobs`, { headers: headersB })).json();
    assert.equal(listB.jobs.length, 0);

    // 账号 B 尝试读取、修改配置、删题或发布账号 A 的任务，一律 403 拦截
    assert.equal((await fetch(`${baseUrl}/jobs/${jobA.id}`, { headers: headersB })).status, 403);
    assert.equal(
      (
        await fetch(`${baseUrl}/jobs/${jobA.id}/config`, {
          method: 'PUT',
          headers: headersB,
          body: JSON.stringify({ title: '篡改标题' }),
        })
      ).status,
      403,
    );
    assert.equal(
      (await fetch(`${baseUrl}/jobs/${jobA.id}/questions/q-001`, { method: 'DELETE', headers: headersB })).status,
      403,
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/jobs/${jobA.id}/publish`, {
          method: 'POST',
          headers: headersB,
          body: JSON.stringify({}),
        })
      ).status,
      403,
    );

    // 账号 A 在 /banks 写入的题库，同样对账号 B 不可见且 403 禁止读写删
    const bankCreateA = await fetch(`${baseUrl}/banks`, {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({
        title: '账号A私密题库',
        subject: '数学',
        slides: [{ id: 's1', boards: [{ title: 'T1', role: 'question', w: 500, h: 280, elements: [{ kind: 'text', text: 'secret' }] }] }],
      }),
    });
    assert.equal(bankCreateA.status, 201);
    const { bank: bankA } = await bankCreateA.json();

    const banksA = await (await fetch(`${baseUrl}/banks`, { headers: headersA })).json();
    assert.ok(banksA.banks.some((b) => b.id === bankA.id));
    assert.equal(banksA.banks[0]._ownerId, undefined);

    const banksB = await (await fetch(`${baseUrl}/banks`, { headers: headersB })).json();
    assert.equal(banksB.banks.length, 0);
    assert.equal((await fetch(`${baseUrl}/banks/${bankA.id}`, { headers: headersB })).status, 403);
    assert.equal(
      (
        await fetch(`${baseUrl}/banks/${bankA.id}`, {
          method: 'PUT',
          headers: headersB,
          body: JSON.stringify({ ...bankA, title: '被越权篡改' }),
        })
      ).status,
      403,
    );
    assert.equal((await fetch(`${baseUrl}/banks/${bankA.id}`, { method: 'DELETE', headers: headersB })).status, 403);
  });
});
