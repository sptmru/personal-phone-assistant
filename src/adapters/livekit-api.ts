import Fastify from 'fastify';
import { DisconnectReason, ParticipantInfo_Kind } from '@livekit/protocol';
import { WebhookReceiver } from 'livekit-server-sdk';
import { z } from 'zod';
import type { Config } from '../config.js';
import { Consultations } from '../consultations.js';
import { agentAuthorized } from '../livekit-store.js';
import type { Store } from '../store.js';
import { sipObservation } from './livekit.js';

const segment = z.strictObject({ id: z.string().regex(/^[A-Za-z0-9_-]{1,120}$/), speaker: z.enum(['agent', 'recipient', 'unknown']),
  text: z.string().trim().min(1).max(4000) });
const base = z.object({ session: z.uuid() });
const invocation = z.discriminatedUnion('action', [
  base.extend({ action: z.literal('attach'), identity: z.string().min(1).max(200), roomSid: z.string().min(1).max(200) }),
  base.extend({ action: z.literal('heartbeat'), ready: z.boolean() }),
  base.extend({ action: z.literal('consult'), mode: z.enum(['blocking', 'background']), requestId: z.uuid(), question: z.string().trim().min(1).max(2000) }),
  base.extend({ action: z.literal('ack'), consultationId: z.uuid() }),
  base.extend({ action: z.literal('transcript'), first: z.number().int().min(1).max(4001), segments: z.array(segment).max(30),
    seal: z.number().int().min(0).max(4000).optional() }),
  base.extend({ action: z.literal('sip_left'), participantSid: z.string().min(1).max(200),
    reason: z.enum(DisconnectReason), attributes: z.record(z.string().max(80), z.string().max(256)) }),
  base.extend({ action: z.literal('stop'), reason: z.string().trim().min(1).max(400) }),
]);

export function buildLiveKitApi(store: Store, config: Config) {
  if (!config.LIVEKIT_API_KEY || !config.LIVEKIT_API_SECRET || !config.LIVEKIT_AGENT_TOKEN_SECRET) {
    throw new Error('Invalid configuration: incomplete private LiveKit credentials');
  }
  const agentSecret = config.LIVEKIT_AGENT_TOKEN_SECRET;
  const app = Fastify({ logger: false, bodyLimit: 160_000 });
  const verify = new WebhookReceiver(config.LIVEKIT_API_KEY, config.LIVEKIT_API_SECRET);
  const consultations = new Consultations(store, config);
  app.setErrorHandler((error, _request, reply) => {
    const code = error instanceof Error && 'statusCode' in error && typeof error.statusCode === 'number' ? error.statusCode : undefined;
    if (!code || code >= 500) process.stderr.write('Private voice request failed\n');
    return reply.code(code && code < 500 ? code : 500).send({ status: 'unavailable' });
  });
  void app.register(async webhook => {
    webhook.removeContentTypeParser('application/json');
    webhook.addContentTypeParser(['application/json', 'application/webhook+json'], { parseAs: 'string' }, (_req, data, done) => done(null, data));
    webhook.post<{ Body: string }>('/webhooks/livekit', async (request, reply) => {
      const event = await verify.receive(request.body, request.headers.authorization).catch(() => undefined);
      if (!event) return reply.code(401).send();
      const departed = event.event === 'participant_left' || event.event === 'participant_connection_aborted';
      if (event.id && event.room && event.participant && (departed || event.event === 'participant_joined')) {
        const facts = sipObservation(event.room.name, event.room.sid, event.participant, departed, 'webhook');
        if (facts) await store.recordVoice(facts, `livekit:${event.id}`);
      }
      return reply.code(204).send();
    });
  });
  app.post<{ Params: { attemptId: string } }>('/internal/voice/:attemptId', async (request, reply) => {
    const id = request.params.attemptId;
    if (!z.uuid().safeParse(id).success || !agentAuthorized(agentSecret, id, request.headers.authorization)) return reply.code(401).send();
    const input = invocation.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ status: 'invalid' });
    const data = input.data;
    const identity = data.action === 'attach' ? { name: data.identity, roomSid: data.roomSid } : undefined;
    const item = await store.livekit.session(id, data.session, identity);
    if (!item) return reply.code(409).send({ status: 'unavailable' });
    const { task, attempt, runtime } = item;
    const ended = attempt.state === 'ended';
    const stop = !ended && Boolean(task.cancel_requested || runtime.stop_requested_at || task.deadline.valueOf() <= Date.now());
    const active = attempt.state === 'active' && !stop;
    switch (data.action) {
      case 'attach':
        if (ended || stop) return reply.code(409).send({ status: 'unavailable' });
        return { objective: task.request.objective, successCriteria: task.request.successCriteria, authority: task.request.authority,
          identity: task.policy.identity, languages: task.policy.languagePolicy, voiceProfile: task.policy.voiceProfile,
          voiceModel: task.policy.voiceModel,
          maxDurationSeconds: task.policy.maxDurationSeconds, deadline: task.deadline, sipIdentity: runtime.sip_identity,
          consultBlockingMs: config.CONSULT_BLOCKING_MS };
      case 'heartbeat':
        if (!ended && !stop) await store.livekit.heartbeat(id, data.session, data.ready);
        return { ended, stop, active, guidance: active ? await store.livekit.guidance(id) : [] };
      case 'consult':
        if (!active) return { status: 'unavailable' };
        return consultations.request({ attemptId: id, providerCallId: runtime.room_name }, data.mode, data.question,
          (attempt.transcript ?? []).slice(-12).map(value => ({ ...value, text: value.text.slice(-2000) })), data.requestId, reply, 'livekit');
      case 'ack':
        return { accepted: active && await store.livekit.ackGuidance(id, data.consultationId) };
      case 'transcript': {
        if (data.first + data.segments.length > 4001) return reply.code(400).send({ status: 'invalid' });
        const accepted = await store.livekit.append(id, data.session, data.first, data.segments, data.seal);
        return reply.code(accepted ? 200 : 409).send({ accepted });
      }
      case 'sip_left': {
        const facts = sipObservation(runtime.room_name, runtime.room_sid ?? '', { identity: runtime.sip_identity,
          sid: data.participantSid, kind: ParticipantInfo_Kind.SIP, disconnectReason: data.reason, attributes: data.attributes }, true, 'agent');
        const accepted = facts ? await store.recordVoice(facts, `livekit-agent-left:${id}:${data.participantSid}`) : false;
        return { accepted };
      }
      case 'stop':
        return { accepted: active && await store.livekit.requestStop(id, 'agent', data.reason) };
    }
  });
  return app;
}
