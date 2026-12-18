import { setTimeout as delay } from 'node:timers/promises';
import { DisconnectReason, ParticipantInfo_Kind } from '@livekit/protocol';
import type { ParticipantInfo } from '@livekit/protocol';
import { AgentDispatchClient, RoomServiceClient, ServerError, SipCallError, SipClient } from 'livekit-server-sdk';
import { z } from 'zod';
import type { Config } from '../config.js';
import { StartRejected } from '../domain.js';
import type { AttemptOutcome, CallAttempt, CallTask, Consultation, VoiceFacts, VoiceRuntime } from '../domain.js';
import { agentToken, heartbeatLimitMs, roomName, sipIdentity } from '../livekit-store.js';
import type { Store } from '../store.js';

export const outboundAgent = 'ppa-outbound';
const uuid = z.uuid();
const stopGraceMs = 4500;

export function attemptFromRoom(room: string) {
  const parsed = uuid.safeParse(room.slice(4));
  return parsed.success && room === roomName(parsed.data) ? parsed.data : undefined;
}

export function sipFailure(code: number): AttemptOutcome {
  if ([486, 600].includes(code)) return 'busy';
  if ([408, 480].includes(code)) return 'no_answer';
  if ([603, 607, 608].includes(code)) return 'rejected';
  return 'error';
}

export function sipObservation(room: string, roomSid: string,
  participant: Pick<ParticipantInfo, 'sid' | 'identity' | 'kind' | 'attributes' | 'disconnectReason'>,
  departed: boolean, source: string): VoiceFacts | undefined {
  const id = attemptFromRoom(room);
  if (!id || !roomSid || participant.identity !== sipIdentity(id) || participant.kind !== ParticipantInfo_Kind.SIP || !participant.sid) return;
  const status = participant.attributes['sip.callStatus'];
  const reason = participant.disconnectReason;
  let outcome: AttemptOutcome | undefined;
  if (departed) {
    switch (reason) {
      case DisconnectReason.USER_UNAVAILABLE: outcome = 'no_answer'; break;
      // USER_REJECTED aggregates busy and decline. The SIP response takes precedence when available.
      case DisconnectReason.USER_REJECTED: outcome = 'rejected'; break;
      case DisconnectReason.SIP_TRUNK_FAILURE:
      case DisconnectReason.MEDIA_FAILURE:
      case DisconnectReason.JOIN_FAILURE: outcome = 'error'; break;
      case DisconnectReason.CLIENT_INITIATED: break;
      default: return; // An SFU kick, network loss or room deletion cannot confirm SIP teardown.
    }
  } else if (!['active', 'automation', 'dialing', 'ringing'].includes(status ?? '')) return;
  const carrierIds = Object.fromEntries(['sip.callIDFull', 'sip.twilio.callSid', 'sip.twilio.accountSid', 'ppa.carrierCallId']
    .flatMap(key => participant.attributes[key] ? [[key, participant.attributes[key].slice(0, 256)]] : []));
  const timestamp = Number(participant.attributes['lk.sip.answerTime']);
  const answeredAt = Number.isSafeInteger(timestamp) && timestamp >= 1_577_836_800_000 && timestamp < Date.now() + 60_000
    ? new Date(timestamp) : undefined;
  return { attemptId: id, providerCallId: room, state: departed ? 'ended' : ['active', 'automation'].includes(status!) ? 'active' : 'dialing', outcome,
    livekit: { roomSid, participantSid: participant.sid, sipCallId: participant.attributes['sip.callID'], carrierIds, answeredAt,
      observation: `${source}:${departed ? DisconnectReason[reason] : status}` } };
}

export class LiveKitRuntime implements VoiceRuntime {
  private readonly rooms: RoomServiceClient;
  private readonly sip: SipClient;
  private readonly dispatch: AgentDispatchClient;
  private readonly tokenSecret: string;

  constructor(private readonly store: Store, private readonly config: Config) {
    const { LIVEKIT_URL: url, LIVEKIT_API_KEY: key, LIVEKIT_API_SECRET: secret, LIVEKIT_AGENT_TOKEN_SECRET: tokenSecret } = config;
    if (!url || !key || !secret || !tokenSecret) throw new Error('Invalid configuration: incomplete LiveKit runtime');
    const options = { failover: false, requestTimeout: 4 };
    this.rooms = new RoomServiceClient(url, key, secret, options);
    this.sip = new SipClient(url, key, secret, options);
    this.dispatch = new AgentDispatchClient(url, key, secret, options);
    this.tokenSecret = tokenSecret;
  }

  async start(task: CallTask, attempt: CallAttempt, signal = new AbortController().signal): Promise<VoiceFacts> {
    const id = attempt.id;
    const name = roomName(id);
    const trunk = task.policy.outboundTrunkId;
    if (attempt.runtime_provider !== 'livekit' || !trunk) throw new StartRejected('LiveKit trunk snapshot is missing.');
    let roomSid: string;
    try {
      signal.throwIfAborted();
      const trunks = await this.sip.listSipOutboundTrunk({ trunkIds: [trunk] });
      if (!trunks.some(item => item.sipTrunkId === trunk && item.numbers.includes(task.policy.fromNumber))) {
        throw new StartRejected('The configured LiveKit trunk does not contain the snapshotted caller ID.');
      }
      const room = await this.rooms.createRoom({ name, maxParticipants: 2, emptyTimeout: 30, departureTimeout: 15 });
      roomSid = room.sid;
      if (!roomSid) throw new Error('Room SID unavailable');
      await this.store.livekit.bindRoom(id, roomSid);
      const metadata = JSON.stringify({ attemptId: id, token: agentToken(this.tokenSecret, id) });
      await this.store.livekit.dispatchRequested(id);
      const dispatch = await this.dispatch.createDispatch(name, outboundAgent, { metadata });
      if (!dispatch.id) throw new Error('Dispatch ID unavailable');
      await this.store.livekit.bindDispatch(id, dispatch.id);
      const readiness = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
      while (true) {
        readiness.throwIfAborted();
        const [live, current] = await Promise.all([this.store.livekit.get(id), this.store.task(task.id)]);
        if (!current || current.cancel_requested || current.deadline.valueOf() - Date.now() < 5000) throw new Error('Call window closed');
        if (live?.ready_at && live.agent_identity && live.heartbeat_at && Date.now() - live.heartbeat_at.valueOf() < heartbeatLimitMs) {
          const agent = await this.rooms.getParticipant(name, live.agent_identity);
          if (agent.kind !== ParticipantInfo_Kind.AGENT) throw new Error('Invalid agent participant');
          break;
        }
        await delay(150, undefined, { signal: readiness });
      }
    } catch (error) {
      await this.cleanupUndialed(id).catch(() => undefined);
      if (signal.aborted) throw error;
      if (error instanceof StartRejected) throw error;
      throw new StartRejected('The LiveKit voice agent did not become ready before dialing.');
    }
    // No retry is permitted after this commit, including after process death or an ambiguous HTTP response.
    const request = await this.store.livekit.beginDial(id, this.config.OUTBOUND_ALLOWED_NUMBERS, signal);
    if (!request) {
      await this.cleanupUndialed(id).catch(() => undefined);
      throw new StartRejected('The call execution window or authorization changed before dialing.');
    }
    const remaining = Math.floor((request.deadline.valueOf() - Date.now()) / 1000);
    if (remaining <= 0 || signal.aborted) {
      return { attemptId: id, providerCallId: name, state: 'ended', outcome: 'error', livekit: { roomSid, observation: 'request_not_sent' } };
    }
    const duration = Math.min(task.policy.maxDurationSeconds, remaining);
    const ringSeconds = Math.min(this.config.LIVEKIT_RING_SECONDS, duration);
    const livekit = { roomSid, observation: 'create_answered' };
    try {
      const call = await this.sip.createSipParticipant(trunk, task.request.targetNumber, name, {
        fromNumber: task.policy.fromNumber, participantIdentity: sipIdentity(id), hidePhoneNumber: true,
        waitUntilAnswered: true, ringingTimeout: ringSeconds, maxCallDuration: duration, timeout: ringSeconds + 8,
      });
      if (call.roomName !== name || call.participantIdentity !== sipIdentity(id) || !call.sipCallId || !call.participantId) {
        throw new Error('Unrecognized SIP dial response');
      }
      return { attemptId: id, providerCallId: name, state: 'active', livekit: { ...livekit,
        participantSid: call.participantId, sipCallId: call.sipCallId } };
    } catch (error) {
      if (error instanceof SipCallError && Number.isInteger(error.sipStatusCode) && error.sipStatusCode! >= 400 && error.sipStatusCode! < 700) {
        return { attemptId: id, providerCallId: name, state: 'ended', outcome: sipFailure(error.sipStatusCode!),
          livekit: { roomSid, observation: `sip_final:${error.sipStatusCode}` } };
      }
      throw error;
    }
  }

  async lookup(attempt: CallAttempt, _task: CallTask) {
    const live = await this.store.livekit.get(attempt.id);
    if (!live?.dial_requested_at || !live.room_sid) return;
    const room = (await this.rooms.listRooms([live.room_name])).find(candidate => candidate.sid === live.room_sid);
    if (!room) return;
    const participant = await this.rooms.getParticipant(live.room_name, live.sip_identity).catch(error => {
      if (error instanceof ServerError && error.status === 404) return;
      throw error;
    });
    if (participant) return sipObservation(live.room_name, room.sid, participant, false, 'poll');
  }

  async stop(providerCallId: string) {
    const id = attemptFromRoom(providerCallId);
    if (!id) throw new Error('Invalid LiveKit call reference');
    const live = await this.store.livekit.get(id);
    if (!live?.stop_requested_at || !live.room_sid) return;
    // Give the agent time to request native SIP teardown via its room before removing the RTC participant.
    if (Date.now() - live.stop_requested_at.valueOf() < stopGraceMs) return;
    const room = (await this.rooms.listRooms([live.room_name])).find(candidate => candidate.sid === live.room_sid);
    if (!room) return;
    await this.rooms.removeParticipant(live.room_name, live.sip_identity).catch(error => {
      if (!(error instanceof ServerError && error.status === 404)) throw error;
    });
  }

  async cleanupUndialed(id: string) {
    const live = await this.store.livekit.get(id);
    if (!live?.room_sid || live.dial_requested_at) return;
    const room = (await this.rooms.listRooms([live.room_name])).find(candidate => candidate.sid === live.room_sid);
    if (room) await this.rooms.deleteRoom(live.room_name);
  }

  async inject(providerCallId: string, context: string, signal: AbortSignal, consultation?: Consultation) {
    if (!consultation || providerCallId !== roomName(consultation.attempt_id)) throw new Error('Invalid guidance correlation');
    signal.throwIfAborted();
    await this.store.livekit.stageGuidance(consultation.id, context);
    while (true) {
      signal.throwIfAborted();
      if (!(await this.store.consultation(consultation.id))?.deliverable) throw new Error('Call no longer eligible for guidance');
      if (await this.store.livekit.guidanceAcknowledged(consultation.id)) return;
      await delay(100, undefined, { signal });
    }
  }
}
