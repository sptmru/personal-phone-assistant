import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { CallAttempt, CallTask, TranscriptSegment, VoiceFacts } from './domain.js';
import type { Store } from './store.js';

export const roomName = (id: string) => `ppa-${id}`;
export const sipIdentity = (id: string) => `sip-${id}`;
export const agentToken = (secret: string, id: string) => createHmac('sha256', secret).update(`outbound-agent:${id}`).digest('base64url');
export const heartbeatLimitMs = 7000;

export function agentAuthorized(secret: string, id: string, header?: string) {
  const expected = Buffer.from(`Bearer ${agentToken(secret, id)}`);
  const supplied = Buffer.from(header ?? '');
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

interface LiveKitAttempt {
  attempt_id: string;
  room_name: string;
  sip_identity: string;
  room_sid: string | null;
  dispatch_id: string | null;
  agent_session: string | null;
  agent_identity: string | null;
  ready_at: Date | null;
  heartbeat_at: Date | null;
  dial_requested_at: Date | null;
  answered_at: Date | null;
  sip_participant_sid: string | null;
  sip_call_id: string | null;
  stop_requested_at: Date | null;
  transcript_state: 'pending' | 'complete' | 'incomplete';
}

export class LiveKitStore {
  constructor(private readonly store: Store) {}

  async get(id: string, db: Pool | PoolClient = this.store.pool) {
    return (await db.query<LiveKitAttempt>('SELECT * FROM livekit_attempts WHERE attempt_id = $1', [id])).rows[0];
  }

  async journal(db: PoolClient, id: string, event: string, detail: object = {}, key = event) {
    await db.query(`INSERT INTO livekit_journal (attempt_id,event_key,event_type,detail) VALUES($1,$2,$3,$4)
      ON CONFLICT DO NOTHING`, [id, key, event, detail]);
  }

  async bindRoom(id: string, sid: string) {
    await this.store.transaction(async db => {
      const result = await db.query(`UPDATE livekit_attempts SET room_sid = $2 WHERE attempt_id = $1 AND room_sid IS NULL`, [id, sid]);
      if (!result.rowCount) throw new Error('Attempt already has a room');
      await this.journal(db, id, 'room_created', { sid });
    });
  }

  async bindDispatch(id: string, dispatchId: string) {
    await this.store.transaction(async db => {
      const result = await db.query(`UPDATE livekit_attempts SET dispatch_id = $2 WHERE attempt_id = $1 AND dispatch_id IS NULL`, [id, dispatchId]);
      if (!result.rowCount) throw new Error('Attempt already has a dispatch');
      await this.journal(db, id, 'dispatched', { dispatchId });
    });
  }

  async dispatchRequested(id: string) {
    await this.store.transaction(db => this.journal(db, id, 'dispatch_requested'));
  }

  async beginDial(id: string, allowed: string[], signal: AbortSignal) {
    return this.store.transaction(async db => {
      const acquired = await db.query(`SELECT a.id FROM call_attempts a WHERE a.id = $1 AND a.state = 'starting' FOR UPDATE`, [id]);
      if (!acquired.rowCount) return;
      const task = (await db.query<{ deadline: Date }>(`SELECT t.deadline FROM call_tasks t JOIN call_attempts a ON a.task_id = t.id
        WHERE a.id = $1 AND t.state = 'running' AND NOT t.cancel_requested AND t.deadline > clock_timestamp()
        AND t.request->>'targetNumber' = ANY($2::text[]) FOR UPDATE OF t`, [id, allowed])).rows[0];
      if (!task) return;
      signal.throwIfAborted();
      const started = (await db.query<{ dial_requested_at: Date }>(`UPDATE livekit_attempts SET dial_requested_at = clock_timestamp()
        WHERE attempt_id = $1 AND dispatch_id IS NOT NULL AND ready_at IS NOT NULL AND dial_requested_at IS NULL
        AND stop_requested_at IS NULL AND heartbeat_at > clock_timestamp() - interval '7 seconds'
        RETURNING dial_requested_at`, [id])).rows[0];
      if (!started) return;
      await this.journal(db, id, 'dial_requested');
      return { startedAt: started.dial_requested_at, deadline: task.deadline };
    });
  }

  // Store.recordVoice owns the attempt lock before applying an observation.
  async observe(db: PoolClient, attempt: CallAttempt, facts: VoiceFacts, eventKey?: string) {
    const proof = facts.livekit!;
    const state = await this.get(attempt.id, db);
    if (!state?.dial_requested_at || state.room_sid !== proof.roomSid ||
      (state.sip_participant_sid && proof.participantSid && state.sip_participant_sid !== proof.participantSid) ||
      (state.sip_call_id && proof.sipCallId && state.sip_call_id !== proof.sipCallId)) return false;
    await db.query(`UPDATE livekit_attempts SET sip_participant_sid = COALESCE(sip_participant_sid,$2),
      sip_call_id = COALESCE(sip_call_id,$3), carrier_ids = carrier_ids || $4::jsonb,
      answered_at = CASE WHEN $7::timestamptz IS NOT NULL THEN $7
        WHEN $5 AND $6 THEN COALESCE(answered_at,clock_timestamp()) ELSE answered_at END
      WHERE attempt_id = $1`, [attempt.id, proof.participantSid ?? null, proof.sipCallId ?? null,
      proof.carrierIds ?? {}, facts.state === 'active', attempt.state !== 'ended', proof.answeredAt ?? null]);
    const kind = facts.state === 'ended' ? 'terminated' : facts.state === 'active' ? 'answered' : 'dial_confirmed';
    await this.journal(db, attempt.id, kind, { observation: proof.observation, outcome: facts.outcome }, eventKey ?? kind);
    return true;
  }

  async requestStop(id: string, cause: 'agent' | 'cancel' | 'limit' | 'agent_lost', reason?: string) {
    return this.store.transaction(async db => {
      const live = await db.query(`SELECT id FROM call_attempts WHERE id = $1 AND state <> 'ended'
        AND ($2 <> 'agent' OR state = 'active') FOR UPDATE`, [id, cause]);
      if (!live.rowCount) return false;
      const result = await db.query(`UPDATE livekit_attempts SET stop_requested_at = clock_timestamp()
        WHERE attempt_id = $1 AND dial_requested_at IS NOT NULL AND stop_requested_at IS NULL`, [id]);
      if (result.rowCount) await this.journal(db, id, 'stop_requested', { cause, agentReason: reason });
      return true;
    });
  }

  async session(id: string, session: string, identity?: { name: string; roomSid: string }) {
    return this.store.transaction(async db => {
      const attempt = (await db.query<CallAttempt>('SELECT * FROM call_attempts WHERE id = $1 FOR UPDATE', [id])).rows[0];
      const runtime = await this.get(id, db);
      if (!attempt || !runtime) return;
      const task = (await db.query<CallTask>('SELECT * FROM call_tasks WHERE id = $1', [attempt.task_id])).rows[0];
      if (!task) return;
      if (!runtime.agent_session) {
        if (!identity || runtime.dial_requested_at || runtime.room_sid !== identity.roomSid || attempt.state !== 'starting' ||
          task.cancel_requested || task.deadline.valueOf() <= Date.now()) return;
        await db.query(`UPDATE livekit_attempts SET agent_session = $2, agent_identity = $3,
          heartbeat_at = clock_timestamp() WHERE attempt_id = $1`, [id, session, identity.name]);
      } else if (runtime.agent_session !== session) return;
      return { attempt, task, runtime };
    });
  }

  async heartbeat(id: string, session: string, ready: boolean) {
    await this.store.pool.query(`UPDATE livekit_attempts l SET heartbeat_at = clock_timestamp(),
      ready_at = CASE WHEN $3 THEN COALESCE(l.ready_at, clock_timestamp()) ELSE l.ready_at END
      FROM call_attempts a, call_tasks t WHERE l.attempt_id = $1 AND l.agent_session = $2 AND a.id = l.attempt_id
      AND a.task_id = t.id AND a.state <> 'ended' AND NOT t.cancel_requested AND l.stop_requested_at IS NULL`, [id, session, ready]);
  }

  async append(id: string, session: string, first: number, segments: TranscriptSegment[], seal?: number) {
    return this.store.transaction(async db => {
      // Same lock order as voice observations and transcript expiry.
      await db.query('SELECT id FROM call_attempts WHERE id = $1 FOR UPDATE', [id]);
      const runtime = (await db.query<LiveKitAttempt>('SELECT * FROM livekit_attempts WHERE attempt_id = $1 FOR UPDATE', [id])).rows[0];
      if (!runtime?.dial_requested_at || runtime.agent_session !== session || runtime.transcript_state === 'incomplete') return false;
      if (runtime.transcript_state === 'complete') {
        const existing = (await db.query(`SELECT 1 FROM livekit_journal WHERE attempt_id = $1 AND event_key = 'transcript_sealed'
          AND detail->>'segments' = $2`, [id, String(seal)])).rowCount;
        return !segments.length && Boolean(existing);
      }
      for (const [index, segment] of segments.entries()) {
        const inserted = await db.query(`INSERT INTO livekit_transcript_segments(attempt_id,sequence,segment) VALUES ($1,$2,$3)
          ON CONFLICT (attempt_id,sequence) DO UPDATE SET segment = EXCLUDED.segment
          WHERE livekit_transcript_segments.segment = EXCLUDED.segment`, [id, first + index, segment]);
        if (!inserted.rowCount) throw new Error('Transcript sequence conflict');
      }
      const { count, max, transcript } = (await db.query<{ count: number; max: number; transcript: TranscriptSegment[] }>(`
        SELECT count(*)::int AS count, COALESCE(max(sequence),0) AS max, COALESCE(jsonb_agg(segment ORDER BY sequence),'[]') AS transcript
        FROM livekit_transcript_segments WHERE attempt_id = $1`, [id])).rows[0]!;
      await db.query('UPDATE call_attempts SET transcript = $2 WHERE id = $1', [id, JSON.stringify(transcript)]);
      if (seal !== undefined) {
        if (count !== seal || max !== seal) return false;
        await db.query(`UPDATE livekit_attempts SET transcript_state = 'complete' WHERE attempt_id = $1`, [id]);
        await this.journal(db, id, 'transcript_sealed', { segments: seal });
      }
      return true;
    });
  }

  async expireTranscripts() {
    await this.store.pool.query(`WITH expired AS (
      UPDATE livekit_attempts l SET transcript_state = 'incomplete' FROM call_attempts a
      WHERE a.id = l.attempt_id AND l.transcript_state = 'pending' AND a.state = 'ended'
      AND a.ended_at <= now() - interval '20 seconds' RETURNING l.attempt_id
    ) INSERT INTO livekit_journal(attempt_id,event_key,event_type)
      SELECT attempt_id,'transcript_incomplete','transcript_incomplete' FROM expired ON CONFLICT DO NOTHING`);
  }

  async stageGuidance(id: string, context: string) {
    await this.store.pool.query(`INSERT INTO livekit_guidance (consultation_id,guidance)
      SELECT id,$2 FROM consultations WHERE id = $1 AND mode = 'background' AND status = 'running'
      AND deadline > clock_timestamp() ON CONFLICT DO NOTHING`, [id, context]);
  }

  async guidance(attemptId: string) {
    return (await this.store.pool.query<{ id: string; guidance: string; deadline: Date }>(`
      SELECT c.id,g.guidance,c.deadline FROM livekit_guidance g JOIN consultations c ON c.id = g.consultation_id
      JOIN call_attempts a ON a.id = c.attempt_id JOIN call_tasks t ON t.id = c.task_id
      JOIN livekit_attempts l ON l.attempt_id = a.id
      WHERE a.id = $1 AND a.state = 'active' AND t.state = 'running' AND NOT t.cancel_requested
      AND l.stop_requested_at IS NULL AND c.status = 'running' AND c.deadline > clock_timestamp()
      AND g.acknowledged_at IS NULL ORDER BY c.created_at LIMIT 4`, [attemptId])).rows;
  }

  async ackGuidance(attemptId: string, id: string) {
    return this.store.transaction(async db => {
      const attempt = (await db.query<CallAttempt>(`SELECT * FROM call_attempts
        WHERE id = $1 AND state = 'active' FOR UPDATE`, [attemptId])).rows[0];
      if (!attempt) return false;
      const task = await db.query(`SELECT id FROM call_tasks WHERE id = $1 AND state = 'running'
        AND NOT cancel_requested AND deadline > clock_timestamp() FOR UPDATE`, [attempt.task_id]);
      if (!task.rowCount || (await this.get(attemptId, db))?.stop_requested_at) return false;
      const receipt = (await db.query<{ guidance: string }>(`UPDATE livekit_guidance g
        SET acknowledged_at = COALESCE(g.acknowledged_at,clock_timestamp()) FROM consultations c
        WHERE g.consultation_id = $2 AND c.id = $2 AND c.attempt_id = $1
        AND c.status IN ('running','completed') AND c.deadline > clock_timestamp() RETURNING g.guidance`, [attemptId, id])).rows[0];
      if (!receipt) return false;
      await db.query(`UPDATE consultations SET status = 'completed', answer = $2 WHERE id = $1 AND status = 'running'`,
        [id, receipt.guidance]);
      return true;
    });
  }

  async guidanceAcknowledged(id: string) {
    return Boolean((await this.store.pool.query(`SELECT 1 FROM livekit_guidance WHERE consultation_id = $1 AND acknowledged_at IS NOT NULL`, [id])).rowCount);
  }

  async confirmCarrierEnd(id: string, outcome: NonNullable<CallAttempt['outcome']>, source: string, reference: string) {
    const live = await this.get(id);
    if (!live?.room_sid || !live.dial_requested_at) return false;
    return this.store.recordVoice({ attemptId: id, providerCallId: live.room_name, state: 'ended', outcome,
      livekit: { roomSid: live.room_sid, observation: `${source}:${reference}` } }, `livekit-carrier:${id}:${source}:${reference}`);
  }
}
