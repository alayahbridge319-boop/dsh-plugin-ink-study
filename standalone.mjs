#!/usr/bin/env node
/**
 * 独立运行入口（不依赖安装完整 DSH 宿主，即可启动 HTTP/SSE 通道 + PDF 制题存储 + 可选前端托管）
 *
 * 环境变量：
 *   INK_STUDY_HOST          默认 127.0.0.1（局域网联调可设为本机具体 IPv4）
 *   INK_STUDY_PORT          默认 3081
 *   INK_STUDY_DATA_DIR      默认 ../.ink-study-data
 *   INK_STUDY_FRONTEND_DIST 默认 ../dist（存在时在 /study 托管）
 *   INK_STUDY_TOKEN         可选 Bearer Token（非回环访问必填）
 *   INK_STUDY_DSH_BIN       默认 dsh（自动调用 `dsh --profile headless -`）
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApiHandler, createStaticStudyHandler } from './lib/http-handler.mjs';
import { createAgentRunner } from './lib/runner.mjs';
import { StudyStore } from './lib/store.mjs';

const PLUGIN_ROOT = path.dirname(fileURLToPath(import.meta.url));
const SKILL_ROOT = path.join(PLUGIN_ROOT, 'skills');

const host = process.env.INK_STUDY_HOST || '127.0.0.1';
const port = parseInt(process.env.INK_STUDY_PORT || '3081', 10);
const dataDir = path.resolve(process.env.INK_STUDY_DATA_DIR || path.join(PLUGIN_ROOT, '..', '.ink-study-data'));
const frontendDist = path.resolve(process.env.INK_STUDY_FRONTEND_DIST || path.join(PLUGIN_ROOT, '..', 'dist'));
const apiToken = process.env.INK_STUDY_TOKEN || '';
const dshBin = process.env.INK_STUDY_DSH_BIN || 'dsh';
const apiPrefix = '/api/ink-study';
const studyPrefix = '/study';

const store = new StudyStore(dataDir);
const runner = createAgentRunner({ dshBin, cwd: dataDir, logger: console });
const apiHandler = createApiHandler({
  store,
  runner,
  skillRoot: SKILL_ROOT,
  apiPrefix,
  authMode: 'anonymous',
  apiToken,
  corsOrigin: '*',
  standalone: true,
});
const hasDist = fs.existsSync(path.join(frontendDist, 'index.html'));
const staticHandler = hasDist ? createStaticStudyHandler(frontendDist, studyPrefix) : null;

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${host}:${port}`);
  if (url.pathname === apiPrefix || url.pathname.startsWith(`${apiPrefix}/`) || url.pathname === '/v1/solve') {
    void apiHandler(req, res, undefined);
    return;
  }
  if (staticHandler && (url.pathname === studyPrefix || url.pathname.startsWith(`${studyPrefix}/`))) {
    staticHandler(req, res);
    return;
  }
  if (url.pathname === '/' && staticHandler) {
    res.writeHead(302, { Location: `${studyPrefix}/` });
    res.end();
    return;
  }
  res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ error: 'Not Found' }));
});

server.requestTimeout = 0;
server.headersTimeout = 60_000;
server.keepAliveTimeout = 65_000;

server.listen(port, host, () => {
  console.log('');
  console.log('===============================================');
  console.log('  素笺学习 InkStudy · DSH 连接通道（Standalone）');
  console.log('===============================================');
  console.log(`  API   : http://${host}:${port}${apiPrefix}`);
  if (hasDist) console.log(`  Study : http://${host}:${port}${studyPrefix}/`);
  console.log(`  Data  : ${dataDir}`);
  console.log(`  Runner: ${runner.getMode()}`);
  console.log(`  Token : ${apiToken ? '已启用' : '未设置（仅允许本机回环）'}`);
  console.log('');
});
