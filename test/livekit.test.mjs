import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { DisconnectReason, ParticipantInfo_Kind } from '@livekit/protocol';
import { SignJWT } from 'jose';
import pg from 'pg';
import { LiveKitRuntime, sipFailure, sipObservation } from '../dist/adapters/livekit.js';
import { buildLiveKitApi } from '../dist/adapters/livekit-api.js';
import { buildApi } from '../dist/api.js';
import { readConfig } from '../dist/config.js';
import { taskInput } from '../dist/domain.js';
import { Store } from '../dist/store.js';
import { Tasks } from '../dist/tasks.js';
import { Worker } from '../dist/worker.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const target = '+12025550144';
const apiKey = 'synthetic-livekit-api';
const secret = 'synthetic-livekit-api-key-very-long';
const tokenSecret = 'synthetic-livekit-agent-token-root';

async function waitFor(work, timeout = 7000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const value = await work();
    if (value) return value;
    await delay(35);
  }
  throw new Error('Expected state did not arrive');
}

const request = () => taskInput.parse({ targetNumber: target, idempotencyKey: randomUUID(), objective: 'Ask for the opening time.',
  successCriteria: ['Recipient confirms the time.'], authority: { permittedActions: ['Ask for the opening time.'] },
  resultSchema: { type: 'string' } });

function sipPeer(name, status, reason = DisconnectReason.UNKNOWN_REASON) {
  return { kind: ParticipantInfo_Kind.SIP, sid: `PA_${name}`, identity: `sip-${name.slice(4)}`, disconnectReason: reason,
    attributes: { 'sip.callStatus': status, 'sip.callID': `SIP_${name}` } };
}

test('LiveKit SIP normalization requires SIP identity and does not infer a PSTN answer from RTC presence', () => {
  const room = `ppa-${randomUUID()}`;
  assert.equal(sipObservation(room, 'RM_1', sipPeer(room, 'dialing'), false, 'poll').state, 'dialing');
  assert.equal(sipObservation(room, 'RM_1', sipPeer(room, 'active'), false, 'poll').state, 'active');
  assert.equal(sipObservation(room, 'RM_1', sipPeer(room, 'active', DisconnectReason.PARTICIPANT_REMOVED), true, 'webhook'), undefined);
  assert.equal(sipObservation(room, 'RM_1', { ...sipPeer(room, 'active'), kind: ParticipantInfo_Kind.AGENT }, false, 'poll'), undefined);
  assert.deepEqual([486, 603, 480, 503].map(sipFailure), ['busy', 'rejected', 'no_answer', 'error']);
});

test('Upgrade from migrations 001–002 preserves Retell evidence, Codex thread and an existing MCP OAuth grant',
  { skip: !databaseUrl }, async t => {
    const database = new URL(databaseUrl);
    const schema = `upgrade_test_${randomUUID().replaceAll('-', '')}`;
    const admin = new pg.Pool({ connectionString: databaseUrl });
    await admin.query(`CREATE SCHEMA ${schema}`);
    database.searchParams.set('options', `-c search_path=${schema}`);
    const store = new Store(database.href);
    const resource = 'https://upgrade.example.test/mcp';
    const config = readConfig({ DATABASE_URL: database.href, MCP_PUBLIC_URL: resource, MCP_OAUTH_APPROVAL_HASH: 'a'.repeat(64) });
    const app = buildApi(store, config);
    const client = new Client({ name: 'migration-test', version: '1' });
    t.after(async () => {
      await client.close();
      await app.close();
      await store.pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    });
    const [clientId, taskId, attemptId, consultId] = Array.from({ length: 4 }, () => randomUUID());
    const access = randomBytes(32).toString('base64url');
    const hash = value => createHash('sha256').update(value).digest('hex');
    const snapshot = { carrier: 'retell', voiceProfile: { id: 'legacy-profile', version: 1 }, reasoningProvider: 'codex' };
    const transcript = [{ id: 'segment-1', speaker: 'recipient', text: 'Synthetic historical evidence.' }];
    const result = { outcome: 'succeeded', summary: 'Synthetic historical result', evidence: [{ attemptId, segmentId: 'segment-1' }] };
    await store.transaction(async db => {
      for (const file of ['001_initial.sql', '002_oauth.sql']) {
        await db.query(await readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
      }
      await db.query('CREATE TABLE migrations (version integer PRIMARY KEY); INSERT INTO migrations VALUES (1), (2)');
      await db.query(`INSERT INTO mcp_oauth_clients(id,metadata,approved_at) VALUES($1,'{}',now())`, [clientId]);
      await db.query(`INSERT INTO mcp_oauth_grants(refresh_digest,access_digest,client_id,resource,scopes,access_expires_at,refresh_expires_at)
        VALUES($1,$2,$3,$4,'{calls:read}',now()+interval '1 hour',now()+interval '1 day')`, [hash('synthetic-refresh'), hash(access), clientId, resource]);
      await db.query(`INSERT INTO call_tasks(id,client_id,idempotency_key,request,policy,state,not_before,deadline,thread_id,result)
        VALUES($1,$2,'prior-task',$3,$4,'finished',now(),now()+interval '1 day','synthetic-codex-thread',$5)`,
      [taskId, `oauth:${new URL(resource).origin}:${clientId}`, request(), snapshot, result]);
      await db.query(`INSERT INTO call_attempts(id,task_id,provider_call_id,state,outcome,ended_at,transcript,cost_cents)
        VALUES($1,$2,'legacy-retell-call','ended','answered',now(),$3,12)`, [attemptId, taskId, JSON.stringify(transcript)]);
      await db.query(`INSERT INTO consultations(id,attempt_id,task_id,request_key,mode,status,question,excerpt,deadline,answer)
        VALUES($1,$2,$3,'prior-consult','blocking','completed','Synthetic historical question',$4,now(),'Synthetic historical answer')`,
      [consultId, attemptId, taskId, JSON.stringify(transcript)]);
    });
    await store.migrate();
    await store.migrate();
    assert.deepEqual((await store.pool.query('SELECT version FROM migrations ORDER BY version')).rows.map(row => row.version), [1, 2, 3]);
    const task = await store.task(taskId);
    assert.deepEqual(task.policy, snapshot);
    assert.equal(task.thread_id, 'synthetic-codex-thread');
    assert.equal((await store.attempts(taskId))[0].runtime_provider, 'retell');
    assert.equal((await store.consultation(consultId)).answer, 'Synthetic historical answer');
    assert.equal(await store.livekit.get(attemptId), undefined);

    const base = await app.listen({ port: 0, host: '127.0.0.1' });
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', base), { requestInit: { headers: { authorization: `Bearer ${access}` } } }));
    const persisted = await client.callTool({ name: 'get_call_result', arguments: { taskId } });
    assert.deepEqual(persisted.structuredContent.result, result);
    assert.equal(persisted.structuredContent.attempts[0].voiceRuntimeCostCents, 12);
    const evidence = await client.callTool({ name: 'get_call_transcript', arguments: { taskId } });
    assert.deepEqual(evidence.structuredContent.attempts[0].segments, transcript);
  });

test('LiveKit worker and private control through PostgreSQL and the official SDK', { skip: !databaseUrl }, async t => {
  const database = new URL(databaseUrl);
  const schema = `livekit_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: databaseUrl });
  await admin.query(`CREATE SCHEMA ${schema}`);
  database.searchParams.set('options', `-c search_path=${schema}`);
  const store = new Store(database.href);
  await store.migrate();
  let mode = 'answer';
  const rooms = new Map();
  const dispatches = new Map();
  const stops = [];
  const starts = [];
  const provider = createServer(async (req, res) => {
    const raw = [];
    for await (const chunk of req) raw.push(chunk);
    const body = JSON.parse(Buffer.concat(raw));
    const action = req.url.split('/').at(-1);
    const name = body.roomName ?? body.room ?? body.name;
    const room = rooms.get(name);
    const send = (payload, code = 200) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(payload));
    const missing = () => send({ code: 'not_found', msg: 'not found' }, 404);
    switch (action) {
      case 'ListSIPOutboundTrunk': return send({ items: [{ sipTrunkId: 'ST_local', numbers: ['+12025550133'] }] });
      case 'CreateRoom': {
        assert.equal(body.egress, undefined);
        const created = { name, sid: `RM_${name}` };
        rooms.set(name, { created });
        return send(created);
      }
      case 'DeleteRoom': rooms.delete(name); return send({});
      case 'ListRooms': return send({ rooms: body.names.flatMap(key => rooms.has(key) ? [rooms.get(key).created] : []) });
      case 'CreateDispatch': {
        assert.equal(body.agentName, 'ppa-outbound');
        const detail = JSON.parse(body.metadata);
        dispatches.set(detail.attemptId, detail);
        return send({ id: `AD_${name}`, room: name });
      }
      case 'GetParticipant':
        if (body.identity === 'fixture-agent') return send({ sid: 'PA_agent', identity: body.identity, kind: 'AGENT' });
        return room?.peer ? send(room.peer) : missing();
      case 'RemoveParticipant':
        stops.push(name);
        if (!room?.peer) return missing();
        delete room.peer;
        return send({});
      case 'CreateSIPParticipant': {
        assert.equal(body.waitUntilAnswered, true);
        assert.equal(body.sipCallTo, target);
        assert.equal(body.sipTrunkId, 'ST_local');
        assert.equal(body.maxCallDuration, '60s');
        assert.equal(body.ringingTimeout, '5s');
        const id = name.slice(4);
        assert.ok((await store.livekit.get(id)).dial_requested_at);
        starts.push(name);
        if (typeof mode === 'number') return send({ code: 'aborted', msg: 'SIP final result', meta: { sip_status_code: String(mode) } }, 409);
        room.peer = sipPeer(name, mode === 'ringing' ? 'dialing' : 'active');
        if (mode === 'lost' || mode === 'ringing') return req.socket.destroy();
        return send({ roomName: name, participantIdentity: room.peer.identity, participantId: room.peer.sid, sipCallId: room.peer.attributes['sip.callID'] });
      }
      default: return missing();
    }
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  const config = readConfig({ DATABASE_URL: database.href, CODEX_HOME: '/tmp/ppa-livekit-test', ENABLE_OUTBOUND: 'true',
    SIP_FROM_NUMBER: '+12025550133', OUTBOUND_MAX_DURATION_SECONDS: '60', OUTBOUND_ALLOWED_NUMBERS: JSON.stringify([target]),
    LIVEKIT_URL: `http://127.0.0.1:${provider.address().port}`, LIVEKIT_API_KEY: apiKey, LIVEKIT_API_SECRET: secret,
    LIVEKIT_AGENT_TOKEN_SECRET: tokenSecret, VOICE_OPENROUTER_MODEL: 'test/synthetic-model', LIVEKIT_OUTBOUND_TRUNK_ID: 'ST_local', LIVEKIT_RING_SECONDS: '5',
    LIVEKIT_VOICE_PROFILES: '{"en-US":{"id":"azure-openrouter","version":1}}', CONSULT_BLOCKING_MS: '1000' });
  const tasks = new Tasks(store, config);
  const voice = new LiveKitRuntime(store, config);
  let finalizations = 0;
  const reasoning = { run: async ({ prompt, signal }) => {
    if (prompt.startsWith('Evaluate')) {
      finalizations++;
      return { answer: JSON.stringify({ outcome: 'succeeded', summary: 'Confirmed', segmentIds: ['segment-1'], dataJson: '"09:00"' }), usedTaskContext: false };
    }
    if (prompt.includes('late guidance')) await delay(1200, undefined, { signal });
    return { answer: '09:00', usedTaskContext: true };
  } };
  const internal = buildLiveKitApi(store, config);
  const base = await internal.listen({ port: 0, host: '127.0.0.1' });
  const publicApi = buildApi(store, config);
  let worker;
  let running;
  function resume() {
    worker = new AbortController();
    running = new Worker(store, voice, reasoning, config).run(worker.signal);
  }
  async function pause() { worker?.abort(); await running; }
  t.after(async () => {
    await pause();
    await Promise.all([internal.close(), publicApi.close(), store.pool.end()]);
    provider.close();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  resume();

  async function create() {
    const { taskId } = await tasks.create('fixture', request());
    const attempt = await waitFor(async () => (await store.attempts(taskId))[0]);
    const { token } = await waitFor(() => dispatches.get(attempt.id));
    const name = attempt.provider_call_id;
    const roomSid = `RM_${name}`;
    const session = randomUUID();
    const agent = (action, data = {}, custom = {}) => fetch(`${base}/internal/voice/${custom.id ?? attempt.id}`, {
      method: 'POST', headers: { authorization: `Bearer ${custom.token ?? token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ action, session, ...data }),
    });
    const context = await agent('attach', { identity: 'fixture-agent', roomSid });
    assert.equal(context.status, 200);
    assert.equal((await context.json()).objective, 'Ask for the opening time.');
    assert.equal((await agent('attach', { session: randomUUID(), identity: 'second-agent', roomSid })).status, 409);
    assert.equal((await agent('heartbeat', { ready: true }, { id: randomUUID() })).status, 401);
    await agent('heartbeat', { ready: true });
    async function event(kind, peer, eventId = randomUUID(), valid = true) {
      const raw = JSON.stringify({ event: kind, id: eventId, room: { name, sid: roomSid }, participant: peer });
      const authorization = await new SignJWT({ sha256: createHash('sha256').update(raw).digest('base64') })
        .setProtectedHeader({ alg: 'HS256' }).setIssuer(apiKey).setExpirationTime('1m').sign(Buffer.from(valid ? secret : tokenSecret));
      return fetch(`${base}/webhooks/livekit`, { method: 'POST', headers: { authorization, 'content-type': 'application/webhook+json' }, body: raw });
    }
    async function attemptIs(state) { return waitFor(async () => (await store.attempts(taskId))[0].state === state); }
    async function seal(count = 0) {
      assert.equal((await agent('transcript', { first: count + 1, segments: [], seal: count })).status, 200);
    }
    return { taskId, attempt, agent, event, name, seal, attemptIs, finished: () => waitFor(async () => {
      const task = await store.task(taskId);
      return task.state === 'finished' && task;
    }) };
  }

  await t.test('Lifecycle, stable transcript, blocking and acknowledged background guidance', async () => {
    const item = await create();
    await item.attemptIs('active');
    assert.equal((await publicApi.inject({ method: 'POST', url: '/internal/voice/' + item.attempt.id })).statusCode, 404);
    const consult = (mode, question, requestId = randomUUID()) => item.agent('consult', { mode, question, requestId }).then(res => res.json());
    const segment = { id: 'segment-1', speaker: 'recipient', text: 'At 09:00.' };
    for (let retry = 0; retry < 2; retry++) {
      assert.equal((await item.agent('transcript', { first: 1, segments: [segment] })).status, 200);
    }
    assert.equal((await consult('blocking', 'Opening time?')).answer, '09:00');
    const requestId = randomUUID();
    assert.deepEqual(await consult('background', 'Opening time?', requestId), { status: 'queued' });
    assert.deepEqual(await consult('background', 'Opening time?', requestId), { status: 'queued' });
    const guidance = await waitFor(async () => (await item.agent('heartbeat', { ready: true }).then(res => res.json())).guidance[0]);
    assert.equal((await item.agent('ack', { consultationId: guidance.id }).then(res => res.json())).accepted, true);
    assert.equal((await store.consultation(guidance.id)).status, 'completed');
    assert.equal((await consult('background', 'late guidance')).status, 'queued');
    const ended = sipPeer(item.name, 'hangup', DisconnectReason.CLIENT_INITIATED);
    assert.equal((await item.event('participant_left', ended, randomUUID(), false)).status, 401);
    const eventId = randomUUID();
    assert.equal((await item.event('participant_left', ended, eventId)).status, 204);
    assert.equal((await item.event('participant_left', ended, eventId)).status, 204);
    assert.equal((await item.event('participant_joined', sipPeer(item.name, 'active'))).status, 204);
    assert.equal((await item.agent('heartbeat', { ready: true }).then(res => res.json())).guidance.length, 0);
    assert.equal((await item.agent('ack', { consultationId: guidance.id }).then(res => res.json())).accepted, false);
    assert.equal((await store.task(item.taskId)).state, 'finalizing');
    assert.equal(finalizations, 0);
    assert.equal((await item.agent('transcript', { first: 2, segments: [], seal: 2 })).status, 409);
    await item.seal(1);
    await item.seal(1);
    const result = await item.finished();
    assert.equal(result.result.dataStatus, 'validated');
    assert.deepEqual(result.result.evidence, [{ attemptId: item.attempt.id, segmentId: segment.id }]);
    const [finished] = await store.attempts(item.taskId);
    assert.deepEqual(finished.transcript, [segment]);
    assert.equal(finished.cost_cents, null);
  });

  for (const [status, expected] of [[486, 'busy'], [603, 'rejected'], [480, 'no_answer'], [503, 'error']]) {
    await t.test(`SIP final result ${status}`, async () => {
      mode = status;
      const item = await create();
      await item.attemptIs('ended');
      await item.seal();
      assert.equal((await item.finished()).result.outcome, 'failed');
      assert.equal((await store.attempts(item.taskId))[0].outcome, expected);
    });
  }

  await t.test('Lost response, worker restart and missing webhook preserve one dial and hold the slot', async () => {
    mode = 'lost';
    const item = await create();
    await waitFor(() => starts.includes(item.name));
    const present = rooms.get(item.name);
    rooms.delete(item.name);
    await item.attemptIs('uncertain');
    await pause();
    resume();
    const next = await tasks.create('fixture', request());
    await delay(1300);
    assert.equal((await store.task(next.taskId)).state, 'queued');
    assert.equal(starts.filter(name => name === item.name).length, 1);
    await store.cancel(next.taskId);
    rooms.set(item.name, present);
    await item.attemptIs('active');
    await item.agent('transcript', { first: 1, segments: [], seal: 0 });
    const ended = sipPeer(item.name, 'hangup', DisconnectReason.CLIENT_INITIATED);
    assert.equal((await item.agent('sip_left', { participantSid: ended.sid, reason: ended.disconnectReason, attributes: ended.attributes }).then(res => res.json())).accepted, true);
    await item.finished();
  });

  for (const condition of ['ringing', 'active', 'agent stop', 'agent crash', 'duration']) {
    await t.test(`Termination under ${condition}`, async () => {
      mode = condition === 'ringing' ? 'ringing' : 'answer';
      const item = await create();
      await item.attemptIs(condition === 'ringing' ? 'dialing' : 'active');
      if (condition === 'ringing' || condition === 'active') await store.cancel(item.taskId);
      if (condition === 'agent stop') {
        assert.equal((await item.agent('stop', { reason: 'Synthetic goodbye' }).then(res => res.json())).accepted, true);
      }
      if (condition === 'agent crash') await store.pool.query("UPDATE livekit_attempts SET heartbeat_at = now() - interval '8 seconds' WHERE attempt_id = $1", [item.attempt.id]);
      if (condition === 'duration') await store.pool.query("UPDATE livekit_attempts SET dial_requested_at = now() - interval '61 seconds' WHERE attempt_id = $1", [item.attempt.id]);
      await waitFor(async () => (await store.livekit.get(item.attempt.id)).stop_requested_at);
      assert.equal((await store.task(item.taskId)).state, 'running');
      if (condition === 'agent crash') {
        await waitFor(() => stops.includes(item.name));
        await item.event('participant_left', sipPeer(item.name, 'dialing', DisconnectReason.PARTICIPANT_REMOVED));
        await item.attemptIs('uncertain');
        assert.equal((await store.task(item.taskId)).state, 'running');
        assert.equal(await store.livekit.confirmCarrierEnd(item.attempt.id, 'answered', 'carrier_cdr', 'synthetic'), true);
      } else {
        const peer = sipPeer(item.name, 'hangup', condition === 'ringing' ? DisconnectReason.USER_UNAVAILABLE : DisconnectReason.CLIENT_INITIATED);
        await item.event('participant_left', peer);
      }
      if (condition === 'agent crash') {
        await store.pool.query("UPDATE call_attempts SET ended_at = now() - interval '21 seconds' WHERE id = $1", [item.attempt.id]);
        const finished = await item.finished();
        assert.equal(finished.result.outcome, 'inconclusive');
        assert.equal(finished.result.dataStatus, 'unavailable');
        assert.equal((await item.agent('transcript', { first: 1, segments: [], seal: 0 })).status, 409);
      } else {
        await item.seal();
        const finished = await item.finished();
        if (condition === 'ringing' || condition === 'active') assert.equal(finished.result.outcome, 'cancelled');
      }
    });
  }

  await t.test('Queued legacy snapshots and old attempt correlations stay Retell', async () => {
    const old = await store.create('legacy', request(), () => ({ carrier: 'retell', voiceProfile: { id: 'old', version: 1 } }),
      new Date(), new Date(Date.now() + 60_000));
    await delay(300);
    assert.equal((await store.task(old.id)).state, 'queued');
    assert.equal((await store.attempts(old.id)).length, 0);
    await pause();
    const { attempt } = await store.claimCall('retell');
    assert.equal(attempt.runtime_provider, 'retell');
    assert.equal(await store.recordVoice({ attemptId: attempt.id, providerCallId: 'legacy-id', state: 'active' }), true);
    assert.equal(await store.recordVoice({ attemptId: attempt.id, providerCallId: 'legacy-id', state: 'ended', livekit: {
      roomSid: 'fake-room', observation: 'unrelated',
    } }), false);
  });
});
