import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SIPTransport } from '@livekit/protocol';
import { SipClient } from 'livekit-server-sdk';
import { buildApi } from './dist/api.js';
import { buildLiveKitApi } from './dist/adapters/livekit-api.js';
import { LiveKitRuntime } from './dist/adapters/livekit.js';
import { readConfig } from './dist/config.js';
import { Store } from './dist/store.js';
import { Worker } from './dist/worker.js';

const target = '+12025550144';
const caller = '+12025550133';
const token = process.env.SMOKE_MCP_TOKEN;
const url = 'http://127.0.0.1:8080/mcp';
const ruProfile = process.env.SMOKE_RU_PROFILE;

async function runControlPlane() {
  const sip = new SipClient('http://livekit:7880', process.env.LIVEKIT_API_KEY, process.env.LIVEKIT_API_SECRET, { failover: false });
  const trunk = await sip.createSipOutboundTrunk('Local SIP fixture', 'peer:15070', [caller], { transport: SIPTransport.SIP_TRANSPORT_UDP });
  const config = readConfig({ ...process.env, LIVEKIT_URL: 'http://livekit:7880', HTTP_PORT: '8080', ENABLE_OUTBOUND: 'true',
    CODEX_HOME: '/tmp/synthetic', SIP_FROM_NUMBER: caller, OUTBOUND_ALLOWED_NUMBERS: JSON.stringify([target]),
    LIVEKIT_OUTBOUND_TRUNK_ID: trunk.sipTrunkId, LIVEKIT_VOICE_PROFILES: ruProfile
      ? JSON.stringify({ 'ru-RU': { id: ruProfile.split('@')[0], version: Number(ruProfile.split('@')[1]) } })
      : '{"en-US":{"id":"azure-openrouter","version":1}}',
    VOICE_OPENROUTER_MODEL: ruProfile ? process.env.VOICE_OPENROUTER_MODEL : 'test/fixture',
    LIVEKIT_RING_SECONDS: '10', OUTBOUND_MAX_DURATION_SECONDS: '60',
    CONSULT_BLOCKING_MS: '2500', CONSULT_BACKGROUND_MS: '8000',
    MCP_CLIENTS: JSON.stringify([{ id: 'local-smoke', token, scopes: ['calls:read', 'calls:write'] }]) });
  const store = new Store(config.DATABASE_URL);
  const app = buildApi(store, config);
  const internal = buildLiveKitApi(store, config);
  await store.migrate();
  const voice = new LiveKitRuntime(store, config);
  const abort = new AbortController();
  const reasoning = { run: async ({ prompt, task, signal }) => {
    if (!prompt.startsWith('Evaluate')) {
      assert.equal(task.request.referenceContext, 'Synthetic reference scoped to the Reasoning Agent.');
      if (prompt.includes('desk marker')) {
        await delay(350, undefined, { signal });
        return { answer: 'BLUE-DESK', usedTaskContext: true };
      }
      return { answer: '09:00', usedTaskContext: true };
    }
    const { transcript } = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1));
    if (ruProfile) return { answer: JSON.stringify({ outcome: 'inconclusive', summary: 'Russian audio benchmark', segmentIds: [] }),
      usedTaskContext: true };
    const evidence = transcript.find(segment => segment.speaker === 'agent' && segment.text === 'The desk marker is blue.');
    assert.ok(evidence, 'semantic finalization did not receive spoken evidence');
    return { answer: JSON.stringify({ outcome: 'succeeded', summary: 'Synthetic task completed',
      segmentIds: [evidence.id], dataJson: JSON.stringify({ opensAt: '09:00', marker: 'BLUE-DESK' }) }), usedTaskContext: true };
  } };
  for (const event of ['SIGINT', 'SIGTERM']) process.once(event, () => abort.abort());
  try {
    await internal.listen({ host: '0.0.0.0', port: 8081 });
    await app.listen({ host: '0.0.0.0', port: 8080 });
    await new Worker(store, voice, reasoning, config).run(abort.signal);
  } finally {
    await Promise.allSettled([app.close(), internal.close(), store.pool.end()]);
  }
}

async function callThroughMcp() {
  const client = new Client({ name: 'local-livekit-smoke', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  const tool = async (name, args) => {
    const response = await client.callTool({ name, arguments: args });
    assert.equal(response.isError, false);
    return response.structuredContent;
  };
  try {
    const request = {
      idempotencyKey: crypto.randomUUID(), targetNumber: target, objective: 'Verify the synthetic opening time and desk marker',
      successCriteria: ['Report both synthetic facts'], authority: { permittedActions: ['Consult about the supplied synthetic context', 'send_dtmf:2'] },
      referenceContext: 'Synthetic reference scoped to the Reasoning Agent.',
      resultSchema: { type: 'object', additionalProperties: false, properties: { opensAt: { type: 'string' }, marker: { type: 'string' } },
        required: ['opensAt', 'marker'] },
    };
    const { taskId } = await tool('create_call_task', ruProfile ? {
      idempotencyKey: request.idempotencyKey, targetNumber: target,
      objective: 'Говорите по-русски. После приветствия кратко повторяйте контрольное слово, код или предмет из реплики. ' +
        'На вопрос о временах года ответьте шестью отдельными предложениями по делу. При перебивании ответьте на новую просьбу. ' +
        'Не звоните повторно, не используйте внешние действия и не завершайте разговор сами.',
      successCriteria: ['Повторить услышанное и ответить после перебивания'],
      authority: { permittedActions: ['Подтвердить только услышанные тестовые фразы'] },
      languagePolicy: { preferred: 'ru-RU', allowedSwitching: [] },
    } : request);
    const until = Date.now() + (ruProfile ? 75_000 : 55_000);
    let last;
    let seenActive = false;
    while (Date.now() < until) {
      last = await tool('get_call_result', { taskId });
      seenActive ||= last.attempts?.some(attempt => attempt.state === 'active');
      if (last.state === 'finished') break;
      await delay(250);
    }
    const transcript = await tool('get_call_transcript', { taskId });
    const segments = transcript.attempts[0]?.segments;
    if (ruProfile) {
      assert.equal(last.state, 'finished');
      assert.equal(last.attemptCount, 1);
      assert.equal(last.attempts[0].outcome, 'answered');
      assert.ok(seenActive);
      const inputs = segments.filter(segment => segment.speaker === 'recipient').map(segment => segment.text);
      const corpus = JSON.parse(readFileSync('/app/ru-corpus.json', 'utf8'));
      console.log(JSON.stringify({ profile: ruProfile, inputMatches: corpus.map(({ id, expect }) => ({
        id, matched: inputs.some(text => new RegExp(expect, 'iu').test(text)),
      })), inputs, spokenSegments: segments.filter(segment => segment.speaker === 'agent').map(segment => segment.text) }));
      return;
    }
    // The test data is entirely synthetic. Include it in failures to make the smoke test diagnosable.
    console.log(JSON.stringify({ state: last.state, outcome: last.outcome, seenActive, attempts: last.attempts, segments }));
    assert.ok(seenActive, 'the SIP attempt never reported active');
    assert.equal(last.state, 'finished');
    assert.equal(last.attemptCount, 1);
    assert.equal(last.attempts[0].outcome, 'answered');
    assert.equal(last.result.outcome, 'succeeded');
    assert.equal(last.result.dataStatus, 'validated');
    assert.deepEqual(last.result.data, { opensAt: '09:00', marker: 'BLUE-DESK' });
    assert.ok(segments.some(segment => segment.speaker === 'recipient' && segment.text === 'What did you find?'));
    assert.ok(segments.some(segment => segment.speaker === 'agent' && segment.text === 'The office opens at nine.'));
    assert.ok(segments.some(segment => segment.speaker === 'agent' && segment.text === 'I will wait.'));
    assert.ok(!segments.some(segment => segment.text.includes('keep checking')), 'interrupted output entered transcript evidence');
    assert.ok(segments.some(segment => segment.id === last.result.evidence[0].segmentId && segment.text === 'The desk marker is blue.'));
    console.log('MCP result, transcript seal, evidence and both consultations verified.');
  } finally { await client.close(); }
}

if (process.argv[2] === 'control') await runControlPlane();
else if (process.argv[2] === 'call') await callThroughMcp();
else throw new Error('Specify control or call');
