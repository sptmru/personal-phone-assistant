import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import { readConfig } from '../config.js';
import { CodexReasoningProvider, openCodex, readAccount } from './provider.js';

import type { CallTask } from '../domain.js';

const connection = z.object({ data: z.array(z.object({ name: z.string(), tools: z.record(z.string(), z.unknown()) })) });
const threadResult = z.object({ thread: z.object({ id: z.string() }) });
const toolResult = z.object({ isError: z.boolean().optional(), content: z.array(z.object({ type: z.string(), text: z.string().optional() })) });

async function benchmarkModel(config: ReturnType<typeof readConfig>) {
  const provider = new CodexReasoningProvider(config);
  function task(marker: string): CallTask {
    return { id: randomUUID(), client_id: 'probe', state: 'running', not_before: new Date(),
      deadline: new Date(Date.now() + 120_000), created_at: new Date(), cancel_requested: false,
      thread_id: null, result: null, request: { targetNumber: '+12025550144', objective: 'Read the synthetic reference marker',
        authority: { permittedActions: ['Read synthetic marker'], permittedData: [], permittedCommitments: [] },
        successCriteria: ['Return the exact marker'], languagePolicy: { preferred: 'en-US', allowedSwitching: [] },
        referenceContext: marker }, policy: { carrier: 'probe', fromNumber: '+12025550133', identity: 'Synthetic probe',
        voiceProfile: { id: 'probe', version: 0 }, reasoningProvider: 'codex', reasoningModel: config.CODEX_MODEL, maxDurationSeconds: 60,
        languagePolicy: { preferred: 'en-US', allowedSwitching: [] } } };
  }
  async function measure(current: CallTask, budgetMs: number, phase: string) {
    const begin = performance.now();
    const signal = AbortSignal.timeout(budgetMs);
    let status = 'unavailable';
    try {
      const answer = await provider.run({ task: current, signal,
        prompt: 'Call get_task_context and return only the exact synthetic marker in referenceContext.',
        rememberThread: async id => { current.thread_id = id; },
      });
      status = answer.usedTaskContext && answer.answer.trim() === current.request.referenceContext ? 'passed' : 'unexpected-answer';
    } catch { if (signal.aborted) status = 'expired'; }
    console.log(JSON.stringify({ phase, budgetMs, elapsedMs: Math.round(performance.now() - begin), status }));
    return status === 'passed';
  }
  try {
    const first = task('probe-marker-alpha');
    const second = task('probe-marker-beta');
    const initial = await measure(first, 30_000, 'cold turn');
    if (!initial) throw new Error('Authenticated model baseline failed');
    for (const budget of [2000, 10_000, 30_000]) await measure(first, budget, 'consultation budget');
    const isolated = await measure(second, 30_000, 'different task');
    await provider.close();
    const resumed = await measure(first, 30_000, 'after App Server restart');
    if (!isolated || !resumed || !first.thread_id || first.thread_id === second.thread_id) {
      throw new Error('Task isolation or restart verification failed');
    }
  } finally { await provider.close(); }
}

async function main() {
  const config = readConfig({ DATABASE_URL: 'unused-by-probe', ...process.env });
  const url = process.env.MCP_PROBE_URL;
  if (url && !process.env.MCP_PROBE_BEARER) throw new Error('Set MCP_PROBE_BEARER for the optional remote MCP check');
  const marker = 'synthetic-context-probe';
  const begin = performance.now();
  const extra = url ? [`mcp_servers.remote={url=${JSON.stringify(url)},bearer_token_env_var="MCP_PROBE_BEARER",enabled_tools=["list_call_tasks"],required=true}`] : [];
  const server = await openCodex(config, JSON.stringify({ referenceContext: marker }), AbortSignal.timeout(10_000), extra,
    url ? { MCP_PROBE_BEARER: process.env.MCP_PROBE_BEARER! } : {});
  let authenticated = false;
  try {
    const signal = AbortSignal.timeout(20_000);
    const startupMs = Math.round(performance.now() - begin);
    const account = await readAccount(server.app, signal, process.argv.includes('--refresh'));
    authenticated = Boolean(account.type);
    const task = threadResult.parse(await server.app.request('thread/start', { cwd: server.cwd, sandbox: 'read-only', approvalPolicy: 'never' }, signal));
    const inventory = connection.parse(await server.app.request('mcpServerStatus/list', { threadId: task.thread.id }, signal));
    const available = inventory.data.map(server => ({ name: server.name, tools: Object.keys(server.tools) }));
    const expectedServers = url ? ['remote', 'task_context'] : ['task_context'];
    if (JSON.stringify(available.map(server => server.name).sort()) !== JSON.stringify(expectedServers)) throw new Error('Unexpected MCP inventory');
    const started = performance.now();
    const output = toolResult.parse(await server.app.request('mcpServer/tool/call', {
      threadId: task.thread.id, server: 'task_context', tool: 'get_task_context', arguments: {},
    }, signal));
    if (output.isError || !output.content.some(part => part.text?.includes(marker))) throw new Error('Scoped MCP tool returned unexpected data');
    const scopedToolMs = Math.round(performance.now() - started);
    let remoteToolMs: number | undefined;
    if (url) {
      const remoteStart = performance.now();
      const remote = toolResult.parse(await server.app.request('mcpServer/tool/call', {
        threadId: task.thread.id, server: 'remote', tool: 'list_call_tasks', arguments: {},
      }, signal));
      if (remote.isError || !remote.content.some(part => part.text && 'tasks' in JSON.parse(part.text))) throw new Error('Remote MCP tool returned unexpected data');
      remoteToolMs = Math.round(performance.now() - remoteStart);
    }
    console.log(JSON.stringify({ codex: server.meta.userAgent, startupMs, account, available, scopedToolMs, remoteToolMs }, null, 2));
  } finally { await server.close(); }
  if (process.argv.includes('--model-turns')) {
    if (!authenticated) throw new Error('Authenticate the dedicated Codex profile before running model turns');
    await benchmarkModel(config);
  }
}

main().catch(error => {
  if (error instanceof z.ZodError) console.error(error.issues.map(issue => issue.path.join('.')).join(', '));
  else console.error(error instanceof Error ? error.message : 'Codex probe failed');
  process.exitCode = 1;
});
