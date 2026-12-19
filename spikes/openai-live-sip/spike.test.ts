import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Webhook } from 'standardwebhooks';
import { checkCodexProfile } from './codex.ts';
import { ControlError, incomingTestSession, LiveApi, Observation, outboundRequest } from './protocol.ts';
import { waitForInbound } from './spike.ts';

const id = 'live_synthetic';
const caller = '+12025550144';
const did = '+12025550133';
const trunk = {
  provider_url: 'sips:example.pstn.twilio.com:5061', caller_number: did,
  auth: { type: 'digest' as const, username: 'test-fixture', password: 'test-fixture' },
};
const callEvent = {
  type: 'live.transport.incoming',
  data: {
    type: 'sip', session_id: id,
    sip_headers: [
      { name: 'From', value: `<sip:${caller}@example.test>` },
      { name: 'To', value: '<sip:proj_synthetic@sip.api.openai.com>' },
      { name: 'Diversion', value: `<sip:${did}@example.test>;reason=unconditional` },
    ],
  },
};

test('Codex preflight uses a private isolated home and accepts only ChatGPT login', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ppa-codex-auth-test-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const home = join(root, 'profile');
  const workspace = join(root, 'workspace');
  await Promise.all([mkdir(home, { mode: 0o700 }), mkdir(workspace, { mode: 0o700 })]);
  const binary = join(root, 'codex-fixture');
  const auth = join(home, 'auth.json');
  await Promise.all([
    writeFile(auth, '{}', { mode: 0o600 }),
    writeFile(binary, '#!/bin/sh\n[ -n "$HOME" ] && [ -n "$CODEX_HOME" ] && [ -z "$OPENAI_API_KEY$CODEX_API_KEY" ] || exit 1\necho "Logged in using ChatGPT" >&2\n', { mode: 0o700 }),
  ]);
  assert.equal(checkCodexProfile(home, binary, workspace).CODEX_HOME, home);
  await writeFile(binary, '#!/bin/sh\necho "Logged in using API key" >&2\n');
  assert.throws(() => checkCodexProfile(home, binary, workspace), /Sign in to the test profile with ChatGPT/);
  await chmod(auth, 0o644);
  assert.throws(() => checkCodexProfile(home, binary, workspace), /private Codex sign-in/);
});

test('outbound format uses Live, SIP Digest and a G.711 offer while omitting audio format', () => {
  const body = outboundRequest(caller, trunk);
  assert.equal(body.session.model, 'gpt-live-1.2');
  assert.equal(body.session.store, false);
  assert.equal(body.session.delegation.type, 'client');
  assert.equal('format' in body.session.audio, false);
  assert.equal(body.transport.destination, caller);
  assert.deepEqual(body.transport.trunk.audio_codec_preferences, ['PCMU', 'PCMA']);
});

test('create submits once on transport error, ambiguous HTTP status or unreadable success', async () => {
  for (const response of [new Error(), new Response(null, { status: 504 }), new Response('{}', { status: 201 })]) {
    let attempts = 0;
    const api = new LiveApi({}, async () => {
      attempts++;
      if (response instanceof Error) throw response;
      return response;
    });
    await assert.rejects(api.create(caller, trunk, new AbortController().signal), {
      constructor: ControlError, outcome: 'unknown',
    });
    assert.equal(attempts, 1);
  }
});

test('early media cannot establish pickup and transport failure does not become an answered call', () => {
  const observations = new Observation(id);
  observations.read({ type: 'transport.ringing', event_id: 'a', session_id: id });
  assert.equal(observations.state, 'ringing');
  assert.equal(observations.read({ type: 'transport.answered', event_id: 'b', session_id: 'other' }), undefined);
  assert.deepEqual(observations.read({
    type: 'transport.failed', event_id: 'c', session_id: id,
    error: { type: 'call_error', code: 'provider_invite_failed',
      message: 'SIP/2.0 403 from Twilio error code 32201 for private fixture', param: 'private fixture' },
  }), { type: 'transport.failed', code: 'provider_invite_failed', sipStatus: 403, twilioError: 32201 });
  observations.read({ type: 'transport.answered', event_id: 'd', session_id: id });
  assert.equal(observations.state, 'failed');
  assert.deepEqual(observations.read({
    type: 'session.closed', event_id: 'e', reason: 'connection_lost', usage: { seconds: 3 }, session: { id },
  }), { type: 'session.closed', reason: 'connection_lost', seconds: 3 });
});

test('accepted inbound SIP enables delegation on incoming speech without an outbound answered event', async () => {
  const inbound = new Observation(id, 'inbound');
  const outbound = new Observation(id, 'outbound');
  const text = {
    type: 'session.input_transcript.delta', event_id: 'caller-text', delta: 'Check the test order.', start_ms: 0, end_ms: 300,
  };
  inbound.read({ ...text, type: 'session.output_transcript.delta', event_id: 'model-text' });
  assert.equal(inbound.state, 'initialized');
  assert.equal(inbound.read(text)?.type, 'session.input_transcript.delta');
  assert.equal(inbound.state, 'inbound_media');
  outbound.read(text);
  assert.equal(outbound.state, 'initialized');
  assert.equal(inbound.read({
    type: 'session.delegation.created', event_id: 'fixture', offset_ms: 300,
    delegation: { id: 'delegation-fixture', target: 'client' },
  })?.type, 'session.delegation.created');
  assert.equal((await inbound.inspectFixture(300, new AbortController().signal)).matched, true);
});

test('delegation reconstructs the synthetic fixture from deltas and suppresses replay', async () => {
  const observations = new Observation(id);
  observations.read({ type: 'transport.answered', event_id: 'a', session_id: id });
  observations.read({ type: 'session.input_transcript.delta', event_id: 'b', delta: 'Check', start_ms: 0, end_ms: 400 });
  observations.read({ type: 'session.input_transcript.delta', event_id: 'c', delta: ' test-order.', start_ms: 400, end_ms: 900 });
  const event = {
    type: 'session.delegation.created', event_id: 'd', offset_ms: 1_000,
    delegation: { id: 'delegation-fixture', target: 'client' },
  };
  assert.equal(observations.read(event)?.type, 'session.delegation.created');
  assert.equal(observations.read(event), undefined);
  assert.equal(observations.read({ ...event, event_id: 'e' }), undefined);
  assert.deepEqual(await observations.inspectFixture(1_000, new AbortController().signal),
    { matched: true, fragments: 2, check: true, test: true, order: true });
  observations.gap = true;
  assert.deepEqual(await observations.inspectFixture(1_000, new AbortController().signal),
    { matched: false, fragments: 0, check: false, test: false, order: false });
});

test('dummy keypad window drops transcript and exposes no received digit or error message', () => {
  const observations = new Observation(id);
  observations.keypadProbe = true;
  assert.deepEqual(observations.read({
    type: 'session.input_transcript.delta', event_id: 'a', delta: 'secret fixture', start_ms: 0, end_ms: 400,
  }), { type: 'probe.transcript_during_keypad_window', source: 'session.input_transcript.delta' });
  assert.equal(observations.callerFragments.length, 0);
  assert.deepEqual(observations.read({ type: 'transport.dtmf.received', event_id: 'b', event: '9' }),
    { type: 'transport.dtmf.received', dummyMatched: false });
  assert.deepEqual(observations.read({ type: 'transport.dtmf.received', event: '5' }),
    { type: 'probe.invalid_received_dtmf' });
  assert.deepEqual(observations.read({ type: 'error', event_id: 'c', error: { message: 'private' } }),
    { type: 'error', clientEventId: undefined });
});

test('incoming SIP matches exact controlled caller and DID and rejects ambiguous caller metadata', () => {
  assert.equal(incomingTestSession(callEvent, caller, did), id);
  assert.equal(incomingTestSession(callEvent, did, caller), undefined);
  const ambiguous = structuredClone(callEvent);
  ambiguous.data.sip_headers.push({ name: 'From', value: `<sip:${caller}@other.test>` });
  assert.equal(incomingTestSession(ambiguous, caller, did), undefined);
  const unrelated = { ...callEvent, type: 'realtime.call.incoming' };
  assert.equal(incomingTestSession(unrelated, caller, did), undefined);
});

test('loopback webhook refuses unsigned, stale and unsigned-body substitutions before claiming a session', async () => {
  const port = await new Promise<number>(resolve => {
    const reserved = createServer().listen(0, '127.0.0.1', () => {
      const address = reserved.address();
      assert.ok(address && typeof address !== 'string');
      reserved.close(() => resolve(address.port));
    });
  });
  const verifier = new Webhook(Buffer.from('synthetic-signing-secret').toString('base64'));
  const signal = AbortSignal.timeout(3_000);
  let claims = 0;
  const pending = waitForInbound({
    verifier, callers: { caller, did }, port, signal,
    claim: () => { claims++; return true; },
  });
  await new Promise(resolve => setImmediate(resolve));
  const url = `http://127.0.0.1:${port}/openai/webhook`;
  const now = new Date();
  const body = JSON.stringify({ ...callEvent, created_at: Math.floor(now.valueOf() / 1000) });
  function signed(payload: string, time: Date) {
    return {
      'webhook-id': 'wh_synthetic',
      'webhook-timestamp': String(Math.floor(time.valueOf() / 1000)),
      'webhook-signature': verifier.sign('wh_synthetic', time, payload),
    };
  }
  assert.equal((await fetch(url, { method: 'POST', body })).status, 400);
  assert.equal((await fetch(url, { method: 'POST', headers: signed(body + ' ', now), body })).status, 400);
  assert.equal((await fetch(url, { method: 'POST', headers: signed(body, new Date(now.valueOf() - 600_000)), body })).status, 400);
  assert.equal(claims, 0);
  assert.equal((await fetch(url, { method: 'POST', headers: signed(body, now), body })).status, 204);
  assert.equal(await pending, id);
  assert.equal(claims, 1);
});
