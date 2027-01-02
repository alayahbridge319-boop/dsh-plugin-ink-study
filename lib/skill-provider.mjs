/**
 * 对齐 `packages/skill/skill-office/src/index.ts` 的官方 DSH SkillProvider 实现（零外部依赖）
 */

import fs from 'node:fs/promises';
import path from 'node:path';

export const BUNDLED_SKILL_RANK = 600; // @deepseek-ai/dsh-skill 源码定义值
export const SKILL_NAMES = [
  'ink-study-pdf-ingest',
  'ink-study-solve',
  'ink-study-revise',
  'ink-study-custom-bank',
];

function unquote(val) {
  const s = val.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

export function parseSkillMarkdown(raw, filePath) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(raw);
  if (!match?.[1]) {
    throw new Error(`dsh-ink-study: ${filePath} 缺少 YAML frontmatter`);
  }
  const meta = {};
  for (const line of match[1].split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const val = unquote(line.slice(idx + 1));
    if (key) meta[key] = val;
  }
  if (!meta.description) {
    throw new Error(`dsh-ink-study: ${filePath} 缺少 description 字段`);
  }
  return {
    name: meta.name || path.basename(path.dirname(filePath)),
    description: meta.description,
    whenToUse: meta.whenToUse || undefined,
    content: raw.slice(match[0].length).trim(),
  };
}

export function createInkStudySkillProvider({ skillRoot, dataDir, pluginRoot, logger, control }) {
  const reportedFailures = new Map();

  async function readSkill(skillName, signal) {
    const filePath = path.join(skillRoot, skillName, 'SKILL.md');
    let raw;
    try {
      raw = await fs.readFile(filePath, { encoding: 'utf8', signal });
    } catch (err) {
      if (signal?.aborted) throw err;
      const persistent = err?.code === 'ENOENT' || err?.code === 'ENOTDIR';
      const msg = String(err);
      if (reportedFailures.get(skillName) !== msg) {
        reportedFailures.set(skillName, msg);
        logger?.warn?.(`dsh-ink-study: skill "${skillName}" unavailable: ${msg}`);
      }
      return { kind: 'failed', error: err, persistent };
    }
    try {
      const parsed = parseSkillMarkdown(raw, filePath);
      reportedFailures.delete(skillName);
      return { kind: 'loaded', ...parsed };
    } catch (err) {
      return { kind: 'failed', error: err, persistent: true };
    }
  }

  return {
    name: 'dsh-ink-study',
    async list(options = {}) {
      const reads = await Promise.all(
        SKILL_NAMES.map(async (skillName) => ({ skillName, read: await readSkill(skillName, options.signal) })),
      );
      const candidates = [];
      for (const { skillName, read } of reads) {
        if (read.kind === 'failed') continue;
        const dir = path.join(skillRoot, skillName);
        candidates.push({
          name: skillName,
          description: read.description,
          ...(read.whenToUse ? { whenToUse: read.whenToUse } : {}),
          invocation: { modelInvocable: true, userInvocable: true },
          provider: 'dsh-ink-study',
          source: 'bundled',
          rank: BUNDLED_SKILL_RANK,
          resourceBase: { kind: 'directory', path: dir.split(path.sep).join('/') },
          locator: path.join(dir, 'SKILL.md'),
        });
      }
      return {
        candidates,
        complete: reads.every(({ read }) => read.kind === 'loaded' || read.persistent),
      };
    },
    async get(candidate, options = {}) {
      const { rank: _rank, locator: _locator, ...summary } = candidate;
      const read = await readSkill(candidate.name, options.signal);
      if (read.kind === 'failed') {
        if (!read.persistent) throw read.error;
        control?.invalidate?.();
        return undefined;
      }
      const runtimeSection = [
        '## 当前宿主路径与工具（运行时注入）',
        '',
        `- 数据根目录（\`dataDir\`）：\`${dataDir}\``,
        `- 拆题 Schema：\`${path.join(pluginRoot, 'schemas', 'raw-question.schema.json')}\``,
        `- 校验模块：\`${path.join(pluginRoot, 'lib', 'validator.mjs')}\``,
        '- 已注册工具（若当前会话可见）：`study_list_jobs`、`study_get_job`、`study_save_raw_question`、`study_validate_question`、`study_save_question`、`study_list_banks`、`study_get_bank`、`study_upsert_custom_bank`、`study_delete_bank`。',
      ].join('\n');
      return {
        ...summary,
        content: `${read.content}\n\n${runtimeSection}`,
      };
    },
  };
}
