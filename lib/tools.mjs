/**
 * 面向 DSH Agent 的 5 个工具定义（对齐 `docs/cookbook/adding-a-tool.md`）
 *
 * 通过参数注入 `defineTool`（在 index.js 中来自 `@deepseek-ai/dsh-tools`），
 * 以便本文件可在未安装 DSH 的环境中独立单测。
 */

import fs from 'node:fs';
import path from 'node:path';
import { stripChoicePrefix, validateRawQuestion, validateStudyPayload } from './validator.mjs';

function readToolJsonInput(store, { jobId, jsonStr, filePath, fieldName }) {
  if (typeof filePath === 'string' && filePath.trim()) {
    const baseDir = jobId ? store.jobDir(jobId) : store.root;
    const resolved = path.resolve(baseDir, filePath.trim());
    const root = path.resolve(store.root);
    if (resolved !== root && !resolved.startsWith(root + path.sep)) {
      return { ok: false, error: `filePath 必须位于数据目录内: ${filePath}` };
    }
    if (!fs.existsSync(resolved)) {
      return { ok: false, error: `文件不存在: ${filePath}` };
    }
    try {
      return { ok: true, value: JSON.parse(fs.readFileSync(resolved, 'utf8')) };
    } catch (err) {
      return { ok: false, error: `读取/解析 ${filePath} 失败: ${err.message}` };
    }
  }
  if (typeof jsonStr === 'string' && jsonStr.trim()) {
    try {
      return { ok: true, value: JSON.parse(jsonStr) };
    } catch (err) {
      return { ok: false, error: `JSON 解析失败（含大量 LaTeX 反斜杠时建议先写入文件再传 filePath）: ${err.message}` };
    }
  }
  return { ok: false, error: `请提供 ${fieldName} 或 filePath` };
}

export function buildStudyToolSpecs(store) {
  return [
    {
      name: 'study_list_jobs',
      description: '列出素笺学习（InkStudy）当前的 PDF/文本制题任务及其各状态题目数量。',
      parameters: {},
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      async execute(_args, exec) {
        if (exec?.signal?.aborted) throw exec.signal.reason ?? new Error('aborted');
        const jobs = store.listJobs();
        return { count: jobs.length, jobs };
      },
    },
    {
      name: 'study_get_job',
      description: '查看指定制题任务的详细信息，包括预处理页面列表、每道题的状态、原始摘录、成品题与用户反馈。',
      parameters: {
        jobId: { type: 'string', required: true, description: '任务 ID，例如 pdf-20261218-a1b2' },
        includeBodies: { type: 'boolean', description: '是否包含每道题完整的 raw/question 正文（默认 false 节省上下文）' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      async execute(args, exec) {
        if (exec?.signal?.aborted) throw exec.signal.reason ?? new Error('aborted');
        const detail = store.getJobDetail(args.jobId);
        if (!detail) return { found: false, error: `任务不存在: ${args.jobId}` };
        if (!args.includeBodies) {
          return {
            found: true,
            id: detail.id,
            title: detail.title,
            filename: detail.filename,
            pageCount: detail.pageCount,
            pages: detail.pages,
            warnings: detail.warnings,
            questions: detail.questions.map(({ raw, question, ...meta }) => ({
              ...meta,
              hasRaw: Boolean(raw),
              hasQuestion: Boolean(question),
            })),
          };
        }
        return { found: true, job: detail };
      },
    },
    {
      name: 'study_save_raw_question',
      description: '保存 Stage A 从 PDF/文本中拆出的一道原始题（raw-question），落盘供 Stage B 逐题精制。',
      parameters: {
        jobId: { type: 'string', required: true, description: '所属任务 ID' },
        questionJson: {
          type: 'string',
          description: '符合 schemas/raw-question.schema.json 的单题 JSON 字符串（与 filePath 二选一）',
        },
        filePath: {
          type: 'string',
          description: '相对当前任务目录的 JSON 文件路径（推荐，避免 LaTeX 反斜杠二次转义；与 questionJson 二选一）',
        },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      async execute(args, exec) {
        if (exec?.signal?.aborted) throw exec.signal.reason ?? new Error('aborted');
        const loaded = readToolJsonInput(store, {
          jobId: args.jobId,
          jsonStr: args.questionJson,
          filePath: args.filePath,
          fieldName: 'questionJson',
        });
        if (!loaded.ok) return { saved: false, errors: [loaded.error] };
        const raw = loaded.value;
        if (Array.isArray(raw.choices)) {
          raw.choices = raw.choices.map(stripChoicePrefix);
        }
        const check = validateRawQuestion(raw);
        if (!check.valid) return { saved: false, errors: check.errors };
        const saved = store.saveRawQuestion(args.jobId, raw);
        return { saved: true, id: saved.id, sourceNumber: saved.sourceNumber, page: saved.page };
      },
    },
    {
      name: 'study_validate_question',
      description: '校验单道成品题或完整题库 JSON（Schema、KaTeX 编译、SVG 安全与 viewBox 一致性、选择题格式）。',
      parameters: {
        payloadJson: {
          type: 'string',
          description: '符合 solution.schema.json 的单题或题库 JSON 字符串（与 filePath 二选一）',
        },
        filePath: {
          type: 'string',
          description: '数据目录内（或相对 jobId 任务目录）的 JSON 文件路径（推荐，避免 LaTeX 反斜杠二次转义）',
        },
        jobId: {
          type: 'string',
          description: '可选：与相对 filePath 配合使用，定位到对应任务目录',
        },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      async execute(args, exec) {
        if (exec?.signal?.aborted) throw exec.signal.reason ?? new Error('aborted');
        const loaded = readToolJsonInput(store, {
          jobId: args.jobId,
          jsonStr: args.payloadJson,
          filePath: args.filePath,
          fieldName: 'payloadJson',
        });
        if (!loaded.ok) return { valid: false, errors: [loaded.error], warnings: [] };
        return await validateStudyPayload(loaded.value);
      },
    },
    {
      name: 'study_save_question',
      description: '强校验通过后保存 Stage B/D 成品题到指定任务（自动将旧版备份到 revisions/ 并设为 needs_review 待用户审核）。',
      parameters: {
        jobId: { type: 'string', required: true, description: '所属任务 ID' },
        questionJson: {
          type: 'string',
          description: '符合 solution.schema.json 的单题 JSON 字符串（与 filePath 二选一）',
        },
        filePath: {
          type: 'string',
          description: '相对当前任务目录的 JSON 文件路径（推荐，避免 LaTeX 反斜杠二次转义；与 questionJson 二选一）',
        },
        note: { type: 'string', description: '可选：本次制作或修订说明' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      async execute(args, exec) {
        if (exec?.signal?.aborted) throw exec.signal.reason ?? new Error('aborted');
        const loaded = readToolJsonInput(store, {
          jobId: args.jobId,
          jsonStr: args.questionJson,
          filePath: args.filePath,
          fieldName: 'questionJson',
        });
        if (!loaded.ok) return { saved: false, errors: [loaded.error] };
        const parsed = loaded.value;
        const check = await validateStudyPayload(parsed);
        if (!check.valid) {
          return { saved: false, errors: check.errors, warnings: check.warnings };
        }
        const result = store.saveQuestion(args.jobId, parsed, { status: 'needs_review', note: args.note || '' });
        return {
          saved: true,
          id: result.question.id,
          revision: result.meta.revision,
          status: result.meta.status,
          warnings: check.warnings,
        };
      },
    },
    {
      name: 'study_list_banks',
      description: '列出素笺学习（InkStudy）本机全部已保存的题库（含自定义 PPT 题库与制题工坊题库），供查看或进一步修改。',
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      async execute(_args, exec) {
        if (exec?.signal?.aborted) throw exec.signal.reason ?? new Error('aborted');
        const banks = store.listBanks().map((b) => ({
          id: b.id,
          title: b.title,
          description: b.description || '',
          folderId: b.folderId ?? null,
          isCustomSlides: Boolean(b.isCustomSlides),
          questionCount: Array.isArray(b.questions) ? b.questions.length : 0,
        }));
        return { count: banks.length, banks };
      },
    },
    {
      name: 'study_get_bank',
      description: '读取指定题库的完整 JSON（包含全部 customSlide 小画板、图层顺序、蒙版、手绘笔迹与大白板背景），修改已有题库前务必先调用。',
      parameters: {
        bankId: { type: 'string', required: true, description: '题库 ID（可先通过 study_list_banks 查看）' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      async execute(args, exec) {
        if (exec?.signal?.aborted) throw exec.signal.reason ?? new Error('aborted');
        const bank = store.getBank(args.bankId);
        if (!bank) return { found: false, error: `题库不存在: ${args.bankId}` };
        return { found: true, bank };
      },
    },
    {
      name: 'study_upsert_custom_bank',
      description:
        '按素笺自定义题库 PPT 规范直接创建新题库或修改覆盖已有题库（免费开放全部功能：一题一页、多小画板、自定义初始宽高、苹果液态玻璃/全透明材质、图层栈排序、图片与柔白蒙版、6种手绘画笔、外面大白板背景与 LaTeX 公式）。',
      parameters: {
        bankId: {
          type: 'string',
          description: '可选：修改已有题库时传入原题库 ID；留空则自动生成新 ID 创建全新题库',
        },
        bankJson: {
          type: 'string',
          description: '符合 ink-study-custom-bank Skill 规范的 JSON 字符串（含 { title, subject, slides } 或完整 { questions }，与 filePath 二选一）',
        },
        filePath: {
          type: 'string',
          description: '数据目录内的 JSON 文件路径（含大量 LaTeX 或内联图片时强烈推荐先写文件再传 filePath；与 bankJson 二选一）',
        },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      async execute(args, exec) {
        if (exec?.signal?.aborted) throw exec.signal.reason ?? new Error('aborted');
        const loaded = readToolJsonInput(store, {
          jsonStr: args.bankJson,
          filePath: args.filePath,
          fieldName: 'bankJson',
        });
        if (!loaded.ok) return { saved: false, error: loaded.error };
        try {
          const saved = store.saveBank(loaded.value, args.bankId || '');
          return {
            saved: true,
            id: saved.id,
            title: saved.title,
            questionCount: Array.isArray(saved.questions) ? saved.questions.length : 0,
            isCustomSlides: Boolean(saved.isCustomSlides),
            hint: '已直接写入素笺学习本机题库，切回「素笺学习」面板即可自动显示并开始刷题或继续可视化编辑。',
          };
        } catch (err) {
          return { saved: false, error: err instanceof Error ? err.message : String(err) };
        }
      },
    },
    {
      name: 'study_delete_bank',
      description: '删除素笺学习本机存储中的指定题库。',
      parameters: {
        bankId: { type: 'string', required: true, description: '要删除的题库 ID' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      async execute(args, exec) {
        if (exec?.signal?.aborted) throw exec.signal.reason ?? new Error('aborted');
        const deleted = store.deleteBank(args.bankId);
        return deleted ? { deleted: true, bankId: args.bankId } : { deleted: false, error: `题库不存在: ${args.bankId}` };
      },
    },
  ];
}

export function registerStudyTools(toolCtx, defineTool, store) {
  const specs = buildStudyToolSpecs(store);
  for (const spec of specs) {
    toolCtx.tools.register(defineTool(spec));
  }
  return specs.map((s) => s.name);
}
