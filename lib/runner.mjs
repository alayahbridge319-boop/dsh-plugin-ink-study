/**
 * 双模式 DSH Agent 执行器：
 * 1. 优先复用 DSH 进程内服务（ctx.agents + ctx.agentDefaultModel + ctx.sessions，免冷启动、真流式）；
 * 2. 若未在 DSH 宿主中或缺少 agents 服务，回退到 `dsh --profile headless -`（通过 stdin 传入 prompt，避开 Windows 命令行长度上限）。
 */

import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

let dshCliCache = null;

function needsWindowsShell(bin) {
  return process.platform === 'win32' && /\.(cmd|bat)$/i.test(String(bin || ''));
}

function extractText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('');
}

export function hasDshCli(dshBin = 'dsh') {
  if (dshCliCache && dshCliCache.bin === dshBin) return dshCliCache.ok;
  const res = spawnSync(dshBin, ['--version'], {
    encoding: 'utf8',
    timeout: 15000,
    shell: needsWindowsShell(dshBin),
  });
  const ok = !res.error && res.status === 0;
  dshCliCache = { bin: dshBin, ok };
  return ok;
}

export function createAgentRunner({ ctx = null, dshBin = 'dsh', cwd = process.cwd(), customRun = null, logger = null } = {}) {
  function getMode() {
    if (typeof customRun === 'function') return 'custom';
    const agents = ctx?.get?.('agents');
    const defaultModel = ctx?.get?.('agentDefaultModel');
    const sessions = ctx?.get?.('sessions');
    if (agents && defaultModel && sessions) return 'dsh-inprocess';
    if (hasDshCli(dshBin)) return 'dsh-headless';
    return 'unavailable';
  }

  async function runInProcess(prompt, { onDelta, signal, workDir } = {}) {
    await ctx.get('loader')?.await?.();
    const agents = ctx.get('agents');
    const defaultModel = ctx.get('agentDefaultModel');
    const sessions = ctx.get('sessions');
    const { createUserMessage } = await import('@deepseek-ai/dsh-llm');
    const agentPkg = await import('@deepseek-ai/dsh-agent').catch(() => ({}));
    const approvalPkg = await import('@deepseek-ai/dsh-user-approval').catch(() => ({}));
    const brandPkg = await import('@deepseek-ai/dsh-brand').catch(() => ({}));

    const selection = defaultModel.currentSelection();
    const rawSessionId = `ink-study-${randomUUID()}`;
    const sessionId = typeof brandPkg.brandString === 'function' ? brandPkg.brandString(rawSessionId) : rawSessionId;

    const presets = ctx.get('agentPresets');
    const resolvedPresetId = presets ? (await presets.resolve(undefined))?.id : undefined;

    const { agent } = await agents.create({
      sessionId,
      meta: { cwd: workDir || cwd, ...(resolvedPresetId ? { agentPreset: resolvedPresetId } : {}) },
      agentOptions: { ...selection },
      setup: async (agentCtx) => {
        if (typeof agentPkg.installModelSelection === 'function') {
          agentPkg.installModelSelection(agentCtx);
        }
        if (presets && resolvedPresetId) {
          await presets.mount(agentCtx, resolvedPresetId);
        }
      },
    });

    await agent.whenIdle();
    const approval = ctx.get('approval');
    if (typeof approvalPkg.setApprovalPolicy === 'function' && approval?.overrideOf?.(agent.session) !== 'never') {
      try {
        approvalPkg.setApprovalPolicy(agent.session, 'never');
      } catch (err) {
        logger?.warn?.('dsh-ink-study: unable to set approvalPolicy=never', err);
      }
    }

    const firstSeq = agent.session.seq;
    let finalText = '';
    let streamText = '';
    let failure = null;

    const stopStream = ctx.on('agent/assistant-stream', ({ agent: subject, frame }) => {
      if (subject !== agent) return;
      if (frame?.chunk?.type === 'text-delta' && frame.chunk.text) {
        streamText += frame.chunk.text;
        onDelta?.(frame.chunk.text);
      }
    });
    const stopError = ctx.on('agent/error', ({ agent: subject, error }) => {
      if (subject === agent) failure = { error, atOffset: agent.session.seq };
    });
    const stopEvent = (agent.ctx || ctx).on('session/event', (session, event) => {
      if (session !== agent.session || event.seq < firstSeq) return;
      if (event.type === 'turn/end' && failure && event.seq >= failure.atOffset) {
        failure = null;
      }
      if (event.type === 'assistant/message') {
        const txt = extractText(event.data?.message?.content);
        if (txt) finalText = txt;
      }
    });

    const onAbort = () => {
      try {
        agent.abort?.();
      } catch {}
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      agent.followup(
        createUserMessage({
          content: [{ type: 'text', text: prompt }],
          source: { kind: 'user' },
        }),
      );
      const subagents = ctx.get('subagents');
      while (true) {
        await agent.whenIdle();
        const idleSeq = agent.session.seq;
        if (!(await subagents?.waitForTreeWork?.(agent)) && agent.status === 'idle' && agent.session.seq === idleSeq) {
          break;
        }
      }
      await sessions.flush(agent.session);

      let turnEndReason;
      if (typeof agent.session.eventAt === 'function') {
        for (let seq = firstSeq; seq < agent.session.seq; seq++) {
          const ev = agent.session.eventAt(seq);
          if (!ev) continue;
          if (ev.type === 'assistant/message') {
            const txt = extractText(ev.data?.message?.content);
            if (txt) finalText = txt;
          } else if (ev.type === 'turn/end') {
            turnEndReason = ev.data?.reason;
          }
        }
      }
      if (failure) throw failure.error;
      if (turnEndReason?.kind === 'error') {
        throw new Error(`${turnEndReason.error?.code || 'AGENT_ERROR'}: ${turnEndReason.error?.message || 'Agent turn failed'}`);
      }
      return finalText || streamText;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      stopStream();
      stopError();
      stopEvent();
      try {
        await agent.dispose?.();
      } catch (err) {
        logger?.warn?.('dsh-ink-study: failed to dispose transient agent', err);
      }
    }
  }

  function runHeadless(prompt, { onDelta, signal, workDir } = {}) {
    return new Promise((resolve, reject) => {
      const child = spawn(dshBin, ['--profile', 'headless', '-'], {
        cwd: workDir || cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: needsWindowsShell(dshBin),
      });
      let out = '';
      let errOut = '';

      const onAbort = () => child.kill('SIGTERM');
      signal?.addEventListener('abort', onAbort, { once: true });

      child.stdout.on('data', (buf) => {
        const chunk = buf.toString('utf8');
        out += chunk;
        onDelta?.(chunk);
      });
      child.stderr.on('data', (buf) => {
        errOut += buf.toString('utf8');
      });
      child.on('error', (err) => {
        signal?.removeEventListener('abort', onAbort);
        reject(err);
      });
      child.on('close', (code) => {
        signal?.removeEventListener('abort', onAbort);
        if (signal?.aborted) {
          reject(new Error('任务已取消'));
          return;
        }
        if (code === 0) resolve(out);
        else reject(new Error(`dsh headless 退出码 ${code}: ${errOut.slice(0, 400)}`));
      });

      child.stdin.write(prompt, 'utf8');
      child.stdin.end();
    });
  }

  async function run(prompt, opts = {}) {
    const mode = getMode();
    if (mode === 'custom') return await customRun(prompt, opts);
    if (mode === 'dsh-inprocess') return await runInProcess(prompt, opts);
    if (mode === 'dsh-headless') return await runHeadless(prompt, opts);
    throw new Error(
      `当前环境未检测到可用的 DSH Agent（未挂载 ctx.agents 且 PATH 中找不到 "${dshBin}"）。请在 DSH 中加载本插件，或安装 dsh CLI 后重试。`,
    );
  }

  return { getMode, run };
}
