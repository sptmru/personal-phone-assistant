// Copy into an archive of the legacy commit and run against a disposable database.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApi } from './dist/api.js';
import { readConfig } from './dist/config.js';
import { Store } from './dist/store.js';

const database = process.env.TEST_DATABASE_URL;
const output = process.env.LEGACY_CONTRACT_OUT;
assert.ok(database && output, 'Set the disposable TEST_DATABASE_URL and LEGACY_CONTRACT_OUT');
assert.equal(new URL(database).hostname, '127.0.0.1');
const writerToken = 'synthetic-contract-writer-for-local-test-only';
const readerToken = 'synthetic-contract-reader-for-local-test-only';
const fixtureNumber = '+12025550144';
const missingId = '00000000-0000-4000-8000-000000000099';
const fixtureTaskId = '00000000-0000-4000-8000-000000000011';
const fixtureAttemptId = '00000000-0000-4000-8000-000000000022';
const fixtureDate = '2026-01-01T10:00:00.000Z';

const store = new Store(database);
const config = readConfig({
  DATABASE_URL: database,
  ENABLE_OUTBOUND: 'true',
  VOICE_RUNTIME: 'retell',
  SIP_FROM_NUMBER: '+12025550133',
  OUTBOUND_ALLOWED_NUMBERS: JSON.stringify([fixtureNumber]),
  RETELL_API_KEY: 'synthetic-fixture-no-provider-requests',
  RETELL_AGENT_PROFILES: '{"en-US":{"id":"fixture-agent","version":1}}',
  CODEX_HOME: '/tmp/synthetic-fixture-no-codex-run',
  MCP_PUBLIC_URL: 'https://phase1.example.test/mcp',
  MCP_OAUTH_APPROVAL_HASH: '0'.repeat(64),
  MCP_CLIENTS: JSON.stringify([
    { id: 'contract-writer', token: writerToken, scopes: ['calls:read', 'calls:write'] },
    { id: 'contract-reader', token: readerToken, scopes: ['calls:read'] },
  ]),
});
const app = buildApi(store, config);
const clients = [];

try {
  await store.migrate();
  assert.equal((await store.list()).length, 0, 'Use an empty contract database');
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  const endpoint = new URL('/mcp', url);
  async function connect(token) {
    const client = new Client({ name: 'phase1-contract-capture', version: '1' });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(endpoint, {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }));
    return client;
  }
  const writer = await connect(writerToken);
  const reader = await connect(readerToken);
  const args = {
    targetNumber: fixtureNumber,
    objective: 'Ask for the opening time.',
    successCriteria: ['The recipient confirms the opening time.'],
    authority: { permittedActions: ['Ask for the opening time'] },
    executionConstraints: { notBefore: '2098-01-01T00:00:00Z', deadline: '2098-01-02T00:00:00Z' },
    idempotencyKey: 'synthetic-contract-capture',
  };
  const call = (name, args, client = writer) => client.callTool({ name, arguments: args });
  const created = await call('create_call_task', args);
  assert.equal(created.isError, false);
  const taskId = created.structuredContent.taskId;
  assert.match(taskId, /^[0-9a-f-]{36}$/);
  await store.pool.query('UPDATE call_tasks SET created_at = $1 WHERE id = $2', [fixtureDate, taskId]);
  const mutating = await call('create_call_task', { ...args, objective: 'Different objective' });
  assert.equal(mutating.structuredContent.error, 'Idempotency key already used with a different request.');

  const results = {
    create: created,
    replay: await call('create_call_task', args),
    conflict: mutating,
    readOnlyCreate: await call('create_call_task', args, reader),
    missing: await call('get_call_task', { taskId: missingId }, reader),
    invalidInput: await call('get_call_task', { taskId: 'invalid' }, reader),
    queuedTask: await call('get_call_task', { taskId }, reader),
    queuedResult: await call('get_call_result', { taskId }, reader),
    queuedTranscript: await call('get_call_transcript', { taskId }, reader),
    list: await call('list_call_tasks', {}, reader),
    cancelledTask: await call('cancel_call_task', { taskId }),
    cancelledResult: await call('get_call_result', { taskId }, reader),
  };
  assert.deepEqual(results.create, results.replay);
  assert.equal(results.cancelledResult.structuredContent.result.outcome, 'cancelled');

  const transcript = [{ id: 'fixture-segment', speaker: 'recipient', text: 'We open at nine.' }];
  const completed = {
    outcome: 'succeeded', summary: 'The recipient confirmed the opening time.',
    evidence: [{ attemptId: fixtureAttemptId, segmentId: 'fixture-segment' }],
    data: { opensAt: '09:00' }, dataStatus: 'validated',
  };
  await store.pool.query(`INSERT INTO call_attempts
      (id, task_id, state, outcome, created_at, ended_at, transcript, cost_cents)
      VALUES ($1, $2, 'ended', 'answered', $3, $4, $5, 1.25)`,
  [fixtureAttemptId, taskId, fixtureDate, '2026-01-01T10:00:30.000Z', JSON.stringify(transcript)]);
  await store.pool.query(`UPDATE call_tasks SET result = $1, cancel_requested = false WHERE id = $2`, [completed, taskId]);
  results.completedTask = await call('get_call_task', { taskId }, reader);
  results.completedResult = await call('get_call_result', { taskId }, reader);
  results.completedTranscript = await call('get_call_transcript', { taskId }, reader);
  assert.deepEqual(results.completedResult.structuredContent.result, completed);
  assert.deepEqual(results.completedTranscript.structuredContent.attempts[0].segments, transcript);

  for (const result of Object.values(results)) {
    if (result.structuredContent) assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  }
  const unauthorized = await fetch(endpoint);
  const wrongOrigin = await fetch(endpoint, { headers: { authorization: `Bearer ${writerToken}`, origin: 'https://other.example.test' } });
  const metadata = await fetch(new URL('/.well-known/oauth-protected-resource/mcp', url));
  const issuer = await fetch(new URL('/.well-known/oauth-authorization-server', url));
  assert.equal(unauthorized.status, 401);
  assert.equal(wrongOrigin.status, 403);
  const fixture = {
    source: 'ad54e0f95ca7d8190fea111e241f17fbda13d58e',
    serverInfo: writer.getServerVersion(),
    capabilities: writer.getServerCapabilities(),
    toolsList: await writer.listTools(),
    readerToolsList: await reader.listTools(),
    http: {
      unauthenticated: { status: unauthorized.status, challenge: unauthorized.headers.get('www-authenticate'), body: await unauthorized.json() },
      forbiddenOrigin: { status: wrongOrigin.status, body: await wrongOrigin.json() },
      resourceMetadata: await metadata.json(),
      issuerMetadata: await issuer.json(),
    },
    results,
  };
  await writeFile(output, JSON.stringify(fixture, null, 2).replaceAll(taskId, fixtureTaskId) + '\n');
} finally {
  await Promise.all(clients.map(client => client.close()));
  await app.close();
  await store.pool.end();
}
