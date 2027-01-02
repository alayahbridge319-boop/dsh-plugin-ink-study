/**
 * dsh-plugin-ink-study — DeepSeek Harness (DSH) 官方 Cordis 插件入口
 *
 * 严格对齐 `deepseek-ai/deepseek-harness@master`（v0.3.0-rc.4）：
 * - 导出 `name`、`Config`（@deepseek-ai/schemastery）与 `apply(ctx, config)`
 * - 通过 `ctx.inject(...)` 按需挂载可选服务（`skills` / `tools` / `webServer`），
 *   因此在 `dsh --profile web` 与 `dsh --profile headless` 下均可安全加载
 * - 通过 `ctx.effect(() => ctx.webServer.register(...))` 注册路由，确保 HMR/卸载无泄漏
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Schema from '@deepseek-ai/schemastery';
import { createApiHandler, createStaticStudyHandler } from './lib/http-handler.mjs';
import { createAgentRunner } from './lib/runner.mjs';
import { createInkStudySkillProvider } from './lib/skill-provider.mjs';
import { StudyStore } from './lib/store.mjs';
import { registerStudyTools } from './lib/tools.mjs';

const PLUGIN_ROOT = path.dirname(fileURLToPath(import.meta.url));
const SKILL_ROOT = path.join(PLUGIN_ROOT, 'skills');

export const name = 'ink-study';

export const Config = Schema.object({
  apiPrefix: Schema.string().default('/api/ink-study').description('HTTP/SSE 连接通道前缀（无末尾斜杠）'),
  studyPrefix: Schema.string().default('/study').description('托管素笺学习前端的路径前缀（无末尾斜杠）'),
  authMode: Schema.union(['required', 'anonymous'])
    .default('required')
    .description('required 复用 DSH 登录态（推荐同源）；anonymous 用于独立前端跨域并配合 apiToken 与 --trusted-host'),
  apiToken: Schema.string().default('').description('可选 Bearer Token（也可通过 INK_STUDY_TOKEN 环境变量提供）'),
  corsOrigin: Schema.string().default('*').description('跨域 Access-Control-Allow-Origin 值'),
  dataDir: Schema.string().default('').description('题库与 PDF 任务存储目录（留空则用 ~/.dsh/ink-study-data）'),
  frontendDist: Schema.string().default('').description('可选：ink-study/dist 绝对路径；留空时自动使用插件内置的 ./web 目录'),
  enableSkills: Schema.boolean().default(true).description('是否向 ctx.skills 注册 4 个内置制题/解题/修订/自定义题库 Skill'),
  enableTools: Schema.boolean().default(true).description('是否向 ctx.tools 注册 9 个 study_* 校验、落盘与自定义题库工具'),
  dshBin: Schema.string().default('dsh').description('当进程内 ctx.agents 不可用时回退的 dsh 可执行命令'),
  maxRetries: Schema.number().default(3).description('单题/拆题自动校验重试次数'),
  maxPdfMb: Schema.number().default(50).description('单个上传 PDF 上限（MB）'),
});

function cleanPrefix(p, fallback) {
  const s = String(p || fallback).trim().replace(/\/+$/, '');
  return s.startsWith('/') ? s : `/${s}`;
}

export function apply(ctx, rawConfig = {}) {
  const config = typeof Config === 'function' ? Config(rawConfig) : rawConfig;
  const apiPrefix = cleanPrefix(config.apiPrefix, '/api/ink-study');
  const studyPrefix = cleanPrefix(config.studyPrefix, '/study');
  const dataDir = config.dataDir
    ? path.resolve(config.dataDir)
    : path.join(os.homedir(), '.dsh', 'ink-study-data');
  const apiToken = config.apiToken || process.env.INK_STUDY_TOKEN || '';

  const store = new StudyStore(dataDir);
  const runner = createAgentRunner({ ctx, dshBin: config.dshBin || 'dsh', cwd: dataDir, logger: ctx.logger });
  let skillsRegistered = false;
  let registeredTools = [];
  let toolError = null;

  // 1. 注册 4 个内置 Skill（ink-study-pdf-ingest / ink-study-solve / ink-study-revise / ink-study-custom-bank）
  if (config.enableSkills !== false) {
    ctx.inject(['skills'], (skillCtx) => {
      skillCtx.skills.registerProvider((control) =>
        createInkStudySkillProvider({
          skillRoot: SKILL_ROOT,
          dataDir,
          pluginRoot: PLUGIN_ROOT,
          logger: skillCtx.logger,
          control,
        }),
      );
      skillsRegistered = true;
      skillCtx.logger?.info?.('[ink-study] 已注册 4 个内置 Skill (dsh-ink-study)');
    });
  }

  // 2. 注册 9 个面向模型的 study_* 工具（校验、落盘与自定义题库读写）
  if (config.enableTools !== false) {
    ctx.inject(['tools'], (toolCtx) => {
      void import('@deepseek-ai/dsh-tools')
        .then(({ defineTool }) => {
          const names = registerStudyTools(toolCtx, defineTool, store);
          registeredTools = names;
          toolError = null;
          toolCtx.logger?.info?.(`[ink-study] 已注册工具: ${names.join(', ')}`);
        })
        .catch((err) => {
          toolError = err instanceof Error ? err.message : String(err);
          toolCtx.logger?.warn?.('[ink-study] 未能加载/注册 study_* 工具', err);
        });
    });
  }

  // 3. 注册 HTTP/SSE 连接通道 + 可选前端 /study 同源托管
  ctx.inject(['webServer'], (webCtx) => {
    const admitRequest = (req) => {
      const conn = webCtx.get('connection');
      if (typeof conn?.requestRejection === 'function') {
        return conn.requestRejection(req);
      }
      return null;
    };

    const apiHandler = createApiHandler({
      store,
      runner,
      skillRoot: SKILL_ROOT,
      apiPrefix,
      authMode: config.authMode || 'required',
      apiToken,
      corsOrigin: config.corsOrigin ?? '*',
      maxRetries: config.maxRetries ?? 3,
      maxPdfMb: config.maxPdfMb ?? 50,
      standalone: false,
      admitRequest,
      getDiagnostics: () => ({
        skillsRegistered,
        tools: registeredTools,
        ...(toolError ? { toolError } : {}),
        hasConnectionGate: typeof webCtx.get('connection')?.requestRejection === 'function',
        hasAgentPresets: Boolean(webCtx.get('agentPresets')),
        defaultModel: webCtx.get('agentDefaultModel')?.currentSelection?.() ?? null,
      }),
      listModels: async (provider) => {
        const llm = webCtx.get('llm');
        if (!llm || typeof llm.listModels !== 'function') return [];
        const target = provider || webCtx.get('agentDefaultModel')?.currentSelection?.()?.provider || 'deepseek-account';
        const result = await llm.listModels(target);
        return Array.isArray(result) ? result : [];
      },
    });

    webCtx.effect(
      () =>
        webCtx.webServer.register({
          kind: 'prefix',
          path: apiPrefix,
          auth: config.authMode || 'required',
          handler: apiHandler,
        }),
      'ink-study: api routes',
    );

    const bundledWebDir = path.join(PLUGIN_ROOT, 'web');
    const resolvedDist = config.frontendDist
      ? path.resolve(config.frontendDist)
      : fs.existsSync(path.join(bundledWebDir, 'index.html'))
        ? bundledWebDir
        : '';

    if (resolvedDist) {
      if (fs.existsSync(resolvedDist)) {
        const staticHandler = createStaticStudyHandler(resolvedDist, studyPrefix);
        webCtx.effect(
          () =>
            webCtx.webServer.register({
              kind: 'prefix',
              path: studyPrefix,
              auth: config.authMode || 'required',
              handler: staticHandler,
            }),
          'ink-study: frontend static',
        );
        webCtx.on('webserver/entry-url', (baseUrl, entries) => {
          entries.push({
            label: 'ink-study',
            url: `${String(baseUrl).replace(/\/+$/, '')}${studyPrefix}/`,
            open: false,
          });
        });
        webCtx.logger?.info?.(`[ink-study] 已挂载前端静态托管: ${studyPrefix}/ -> ${resolvedDist}`);
      } else {
        webCtx.logger?.warn?.(`[ink-study] frontendDist 不存在，跳过托管: ${resolvedDist}`);
      }
    }

    webCtx.logger?.info?.(`[ink-study] 连接通道已就绪: ${apiPrefix} (dataDir=${dataDir}, mode=${runner.getMode()})`);
  });
}

export default { name, Config, apply };
