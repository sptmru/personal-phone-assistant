import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { buildApi } from '../dist/api.js';
import { RetellRuntime } from '../dist/adapters/retell.js';
import { readConfig } from '../dist/config.js';
import { Store } from '../dist/store.js';
import { compileResultSchema } from '../dist/tasks.js';
import { Worker } from '../dist/worker.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const apiKey = 'retell-synthetic-test-key';
const writeToken = 'write-synthetic-token-at-least-32-characters';
const readToken = 'read-synthetic-token-at-least-32-characters';
const target = '+12025550144';
const configuration = {
  DATABASE_URL: databaseUrl ?? 'unused', ENABLE_OUTBOUND: 'true', VOICE_RUNTIME: 'retell', SIP_FROM_NUMBER: '+12025550133',
  OUTBOUND_ALLOWED_NUMBERS: JSON.stringify([target]), RETELL_API_KEY: apiKey,
  RETELL_AGENT_PROFILES: '{"en-US":{"id":"agent_test","version":7}}', CODEX_HOME: '/tmp/ppa-fixture-codex',
  CONSULT_BLOCKING_MS: '1000', CONSULT_BACKGROUND_MS: '500',
  MCP_CLIENTS: JSON.stringify([{ id: 'writer', token: writeToken, scopes: ['calls:read', 'calls:write'] },
    { id: 'reader', token: readToken, scopes: ['calls:read'] }]),
};

async function waitFor(inspect, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await inspect();
    if (result) return result;
    await delay(50);
  }
  throw new Error('Timed out waiting for expected state');
}

function sign(raw, now = Date.now()) {
  return `v=${now},d=${createHmac('sha256', apiKey).update(raw + now).digest('hex')}`;
}

async function connectMcp(baseUrl, token) {
  const client = new Client({ name: 'ppa-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', baseUrl), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  }));
  return client;
}

const taskInput = () => ({ idempotencyKey: randomUUID(), targetNumber: target,
  objective: 'Ask for the opening time.', successCriteria: ['The recipient confirms the opening time.'],
  authority: { permittedActions: ['Ask for the opening time'] }, referenceContext: 'Synthetic shop number 17.',
  resultSchema: { type: 'object', required: ['opensAt'], additionalProperties: false, properties: { opensAt: { type: 'string' } } },
});

test('result schema checks data and rejects remote schema references and unsafe regex syntax', () => {
  const validate = compileResultSchema({ type: 'string', pattern: '^\\d{2}:\\d{2}$' });
  assert.equal(validate('09:00'), true);
  assert.equal(validate('tomorrow'), false);
  assert.throws(() => compileResultSchema({ $ref: 'https://example.test/schema.json' }), /self-contained/);
  assert.throws(() => compileResultSchema({ type: 'string', pattern: '(.)\\1' }), /self-contained/);
});

test('OAuth resource discovery, JWT audience, issuer, client, owner, expiry and scope', async t => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...await exportJWK(publicKey), kid: 'fixture' };
  const jwks = createServer((_req, reply) => reply.end(JSON.stringify({ keys: [jwk] })));
  await new Promise(resolve => jwks.listen(0, '127.0.0.1', resolve));
  const issuer = 'https://id.example.test';
  const audience = 'https://phone.example.test/mcp';
  const fixtureStore = { list: async () => [] };
  const app = buildApi(fixtureStore, { ...readConfig(configuration), MCP_PUBLIC_URL: audience,
    MCP_OAUTH_ISSUER: issuer, MCP_OAUTH_JWKS_URL: `http://127.0.0.1:${jwks.address().port}/jwks`,
    MCP_OAUTH_OWNER_SUB: 'owner', MCP_OAUTH_CLIENT_IDS: ['chatgpt-test'] });
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  t.after(async () => { await app.close(); jwks.close(); });
  const resource = await fetch(`${address}/.well-known/oauth-protected-resource/mcp`);
  assert.equal((await resource.json()).resource, audience);
  const missing = await fetch(`${address}/mcp`);
  assert.equal(missing.status, 401);
  assert.match(missing.headers.get('www-authenticate'), /oauth-protected-resource\/mcp/);
  const jwt = ({ aud = audience, iss = issuer, sub = 'owner', id = 'chatgpt-test', exp = '1 minute' } = {}) =>
    new SignJWT({ scope: 'calls:read', client_id: id }).setProtectedHeader({ alg: 'RS256', kid: 'fixture' })
      .setIssuer(iss).setSubject(sub).setAudience(aud).setExpirationTime(exp).sign(privateKey);
  for (const invalid of [{ aud: 'https://wrong.test/mcp' }, { iss: 'https://wrong.test' }, { sub: 'other' }, { id: 'other' }, { exp: '1 second ago' }]) {
    const token = await jwt(invalid);
    const response = await fetch(`${address}/mcp`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(response.status, 401);
  }
  const client = await connectMcp(address, await jwt());
  try {
    assert.deepEqual((await client.callTool({ name: 'list_call_tasks' })).structuredContent, { tasks: [] });
    assert.equal((await client.callTool({ name: 'create_call_task', arguments: taskInput() })).isError, true);
  } finally { await client.close(); }
});

test('PostgreSQL slice through MCP with signed Retell boundary, consultations, restart and cancellation', { skip: !databaseUrl }, async t => {
  const config = readConfig(configuration);
  const store = new Store(databaseUrl);
  await store.migrate();
  const calls = new Map();
  const starts = [];
  const updates = [];
  let stopCount = 0;
  let ambiguousStart = false;
  const retell = createServer(async (req, reply) => {
    assert.equal(req.headers.authorization, `Bearer ${apiKey}`);
    let raw = '';
    for await (const chunk of req) raw += chunk.toString();
    const body = raw ? JSON.parse(raw) : {};
    const id = req.url.split('/').at(-1);
    reply.setHeader('content-type', 'application/json');
    if (req.url === '/v2/create-phone-call') {
      starts.push(body);
      const call = { call_type: 'phone_call', direction: 'outbound', call_id: `call_${randomUUID()}`, call_status: 'registered',
        metadata: body.metadata };
      calls.set(call.call_id, call);
      if (ambiguousStart) { req.socket.destroy(); return; }
      return reply.end(JSON.stringify(call));
    }
    if (req.url === '/v3/list-calls') {
      const wanted = body.filter_criteria.metadata[0].value;
      return reply.end(JSON.stringify({ has_more: false, items: [...calls.values()].filter(call => call.metadata.ppa_attempt_id === wanted) }));
    }
    if (req.url.startsWith('/v2/get-call/')) return reply.end(JSON.stringify(calls.get(id)));
    if (req.url.startsWith('/v2/update-live-call/')) {
      updates.push({ id, body });
      return reply.end(JSON.stringify({ success: true }));
    }
    if (req.url.startsWith('/v2/stop-call/')) {
      stopCount++;
      Object.assign(calls.get(id), { call_status: 'ended', disconnection_reason: 'manual_stopped' });
      reply.statusCode = 204;
      return reply.end();
    }
    reply.statusCode = 404;
    return reply.end();
  });
  await new Promise(resolve => retell.listen(0, '127.0.0.1', resolve));
  const voice = new RetellRuntime(apiKey, `http://127.0.0.1:${retell.address().port}`);
  const threadObservations = [];
  const reason = { run: async ({ prompt, task, signal, rememberThread }) => {
    threadObservations.push({ taskId: task.id, threadId: task.thread_id });
    if (!task.thread_id) await rememberThread(`thread-${task.id}`);
    if (prompt.includes('should expire') || prompt.includes('hang up during')) await delay(1500, undefined, { signal });
    if (prompt.startsWith('Evaluate')) return { answer: JSON.stringify({ outcome: 'succeeded',
      summary: 'The recipient confirmed 09:00.', segmentIds: ['segment-2'], dataJson: '{"opensAt":"09:00"}' }), usedTaskContext: false };
    return { answer: 'The scoped reference is shop 17.', usedTaskContext: true };
  } };
  let abort = new AbortController();
  let running = new Worker(store, voice, reason, config).run(abort.signal);
  const app = buildApi(store, config);
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  const client = await connectMcp(address, writeToken);
  const reader = await connectMcp(address, readToken);
  t.after(async () => {
    abort.abort();
    await running;
    await Promise.all([client.close(), reader.close(), app.close(), store.pool.end()]);
    retell.close();
  });
  const callTool = (name, args) => client.callTool({ name, arguments: args });
  const signed = (path, body, signature, at) => {
    const raw = JSON.stringify(body, null, 2);
    return fetch(`${address}/webhooks/retell${path}`, { method: 'POST', body: raw,
      headers: { 'content-type': 'application/json', 'x-retell-signature': signature ?? sign(raw, at) } });
  };
  const event = (event, call, signature, at) => signed('', { event, call }, signature, at);
  const consult = (name, question, call) => signed('/consult', { name, args: { question }, call }).then(response => response.json());

  const tools = (await client.listTools()).tools;
  assert.equal(tools.length, 6);
  assert.deepEqual(tools.find(tool => tool.name === 'create_call_task')._meta.securitySchemes, [{ type: 'oauth2', scopes: ['calls:write'] }]);
  const input = taskInput();
  assert.equal((await reader.callTool({ name: 'create_call_task', arguments: input })).isError, true);
  assert.equal((await callTool('create_call_task', { ...input, targetNumber: '+12025550199' })).isError, true);
  const [first, repeated] = await Promise.all([callTool('create_call_task', input), callTool('create_call_task', input)]);
  assert.equal(first.isError, false);
  const { taskId } = first.structuredContent;
  assert.equal(repeated.structuredContent.taskId, taskId);
  assert.equal((await callTool('create_call_task', { ...input, objective: 'Conflicting intent' })).isError, true);
  const phoneCall = await waitFor(() => [...calls.values()][0]);
  assert.equal(starts.length, 1);
  assert.equal(starts[0].idempotency_key, phoneCall.metadata.ppa_attempt_id);
  assert.equal(starts[0].from_number, configuration.SIP_FROM_NUMBER);
  assert.equal(starts[0].override_agent_version, 7);
  assert.equal(starts[0].agent_override.agent.data_storage_setting, 'basic_attributes_only');
  phoneCall.call_status = 'ongoing';
  assert.equal((await event('call_started', phoneCall, 'invalid')).status, 401);
  assert.equal((await event('call_started', phoneCall, undefined, Date.now() - 600_000)).status, 401);
  assert.equal((await event('call_started', phoneCall)).status, 204);
  const answer = await consult('consult_blocking', 'What is the shop reference?', phoneCall);
  assert.deepEqual(answer, { status: 'completed', answer: 'The scoped reference is shop 17.' });
  assert.deepEqual(await consult('consult_blocking', 'What is the shop reference?', phoneCall), answer);
  assert.deepEqual(await consult('consult_background', 'Confirm the reference', phoneCall), { status: 'queued' });
  await waitFor(() => updates.length === 1);
  assert.equal(updates[0].id, phoneCall.call_id);
  assert.equal(updates[0].body.call_control.trigger_response, false);
  assert.match(updates[0].body.call_control.additional_context, /shop 17/);
  assert.deepEqual(await consult('consult_background', 'This should expire', phoneCall), { status: 'queued' });
  await waitFor(async () => (await store.pool.query(`SELECT 1 FROM consultations WHERE question = 'This should expire' AND status = 'expired'`)).rowCount);
  assert.deepEqual(await consult('consult_background', 'We hang up during this', phoneCall), { status: 'queued' });
  Object.assign(phoneCall, { call_status: 'ended', disconnection_reason: 'user_hangup', recording_url: 'https://audio.example.invalid/private',
    transcript_object: [{ role: 'agent', content: 'When do you open?' }, { role: 'user', content: 'At 09:00.' }], call_cost: { combined_cost: 3.2 } });
  assert.equal((await event('call_ended', phoneCall)).status, 204);
  assert.equal((await event('call_ended', phoneCall)).status, 204);
  assert.equal((await event('call_started', { ...phoneCall, call_status: 'ongoing' })).status, 204);
  await waitFor(async () => (await store.task(taskId)).state === 'finished');
  const result = (await callTool('get_call_result', { taskId })).structuredContent;
  const transcript = (await reader.callTool({ name: 'get_call_transcript', arguments: { taskId } })).structuredContent;
  assert.equal(result.outcome, 'succeeded');
  assert.equal(result.attempts[0].outcome, 'answered');
  assert.equal(result.attempts[0].state, 'ended');
  assert.equal(result.attempts[0].voiceRuntimeCostCents, 3.2);
  assert.deepEqual(result.result.data, { opensAt: '09:00' });
  assert.equal(result.result.dataStatus, 'validated');
  assert.deepEqual(result.result.evidence, [{ attemptId: transcript.attempts[0].attemptId, segmentId: 'segment-2' }]);
  assert.equal(transcript.attempts[0].segments[1].text, 'At 09:00.');
  assert.equal(updates.length, 1);
  assert.equal(threadObservations[1].threadId, `thread-${taskId}`);
  const stored = await store.pool.query(`SELECT (SELECT jsonb_agg(a) FROM call_attempts a) AS attempts,
    (SELECT jsonb_agg(e) FROM voice_events e) AS events`);
  assert.doesNotMatch(JSON.stringify(stored.rows), /recording_url|audio.example/);
  assert.equal(stored.rows[0].events.filter(row => row.event_key.startsWith('retell:call_ended:')).length, 1);

  ambiguousStart = true;
  const retryResult = await callTool('create_call_task', taskInput());
  const secondId = retryResult.structuredContent.taskId;
  await waitFor(async () => (await store.attempts(secondId))[0]?.state === 'uncertain');
  abort.abort();
  await running;
  abort = new AbortController();
  running = new Worker(store, voice, reason, config).run(abort.signal);
  await waitFor(async () => (await store.attempts(secondId))[0]?.provider_call_id);
  assert.equal(starts.length, 2);
  const cancelled = (await callTool('cancel_call_task', { taskId: secondId })).structuredContent;
  assert.equal(cancelled.cancellationRequested, true);
  assert.notEqual(cancelled.state, 'finished');
  await waitFor(async () => (await store.task(secondId)).result?.outcome === 'cancelled', 10_000);
  assert.equal(stopCount, 1);
  assert.equal(starts.length, 2);
});
