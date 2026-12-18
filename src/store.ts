import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import { TaskError } from './domain.js';
import type { CallAttempt, CallTask, Consultation, ConsultationMode, TaskInput, TaskPolicy, TaskResult,
  TranscriptSegment, VoiceFacts } from './domain.js';

const canceled: TaskResult = { outcome: 'cancelled', summary: 'Cancellation completed.', evidence: [] };
const endedWithoutCall: TaskResult = { outcome: 'inconclusive', summary: 'The task expired before dialing.', evidence: [] };
const stateOrder = { starting: 0, uncertain: 0, dialing: 1, active: 2, ended: 3 } as const;
const migrations = ['001_initial.sql', '002_oauth.sql'];

export class Store {
  readonly pool: Pool;
  constructor(connectionString: string) {
    this.pool = new Pool({ connectionString, statement_timeout: 5000, connectionTimeoutMillis: 5000 });
    this.pool.on('error', () => process.stderr.write('Idle PostgreSQL connection lost\n'));
  }

  private async transaction<T>(work: (db: PoolClient) => Promise<T>): Promise<T> {
    const db = await this.pool.connect();
    try {
      await db.query('BEGIN');
      const value = await work(db);
      await db.query('COMMIT');
      return value;
    } catch (error) {
      await db.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      db.release();
    }
  }

  async migrate() {
    await this.transaction(async db => {
      await db.query('SELECT pg_advisory_xact_lock(810601)');
      await db.query('CREATE TABLE IF NOT EXISTS migrations (version integer PRIMARY KEY)');
      const applied = await db.query<{ version: number }>('SELECT version FROM migrations');
      const versions = new Set(applied.rows.map(row => row.version));
      for (const [index, file] of migrations.entries()) {
        const version = index + 1;
        if (versions.has(version)) continue;
        await db.query(await readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
        await db.query('INSERT INTO migrations VALUES ($1)', [version]);
      }
    });
  }

  async create(clientId: string, input: TaskInput, resolvePolicy: () => TaskPolicy, notBefore: Date, deadline: Date) {
    const { idempotencyKey, ...request } = input;
    return this.transaction(async db => {
      // Serialize only identical client keys, including retries after config changes.
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify([clientId, idempotencyKey])]);
      const existing = (await db.query<CallTask & { same: boolean }>(`SELECT *, request = $3::jsonb AS same
        FROM call_tasks WHERE client_id = $1 AND idempotency_key = $2`, [clientId, idempotencyKey, request])).rows[0];
      if (existing) {
        if (!existing.same) throw new TaskError('Idempotency key already used with a different request.');
        return existing;
      }
      if (deadline <= notBefore || deadline.getTime() <= Date.now()) throw new TaskError('Invalid task execution window.');
      const inserted = await db.query<CallTask>(`INSERT INTO call_tasks(id, client_id, idempotency_key, request, policy, not_before, deadline)
        VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *`, [randomUUID(), clientId, idempotencyKey, request, resolvePolicy(), notBefore, deadline]);
      return inserted.rows[0]!;
    });
  }

  async task(id: string) {
    return (await this.pool.query<CallTask>('SELECT * FROM call_tasks WHERE id = $1', [id])).rows[0];
  }

  async list() {
    return (await this.pool.query<CallTask>('SELECT * FROM call_tasks ORDER BY created_at DESC LIMIT 50')).rows;
  }

  async attempts(taskId: string) {
    return (await this.pool.query<CallAttempt>('SELECT * FROM call_attempts WHERE task_id = $1 ORDER BY created_at', [taskId])).rows;
  }

  async cancel(id: string) {
    return (await this.pool.query<CallTask>(`UPDATE call_tasks SET cancel_requested = state <> 'finished' OR cancel_requested,
      result = CASE WHEN state = 'queued' THEN $2::jsonb ELSE result END,
      state = CASE WHEN state = 'queued' THEN 'finished' ELSE state END WHERE id = $1 RETURNING *`, [id, canceled])).rows[0];
  }

  async claimCall() {
    return this.transaction(async db => {
      await db.query(`UPDATE call_tasks SET state = 'finished', result = $1 WHERE state = 'queued' AND deadline <= now()`, [endedWithoutCall]);
      if ((await db.query(`SELECT 1 FROM call_attempts WHERE state <> 'ended' LIMIT 1`)).rowCount) return;
      const task = (await db.query<CallTask>(`SELECT * FROM call_tasks WHERE state = 'queued'
        AND not_before <= now() AND deadline > now() ORDER BY not_before, created_at LIMIT 1 FOR UPDATE SKIP LOCKED`)).rows[0];
      if (!task) return;
      const attempt = (await db.query<CallAttempt>(`INSERT INTO call_attempts (id, task_id) VALUES ($1,$2) RETURNING *`, [randomUUID(), task.id])).rows[0]!;
      await db.query(`UPDATE call_tasks SET state = 'running' WHERE id = $1`, [task.id]);
      return { task, attempt };
    });
  }

  async liveAttempt() {
    return (await this.pool.query<CallAttempt>(`SELECT * FROM call_attempts WHERE state <> 'ended' LIMIT 1`)).rows[0];
  }

  async unknownStart(id: string) {
    await this.pool.query(`UPDATE call_attempts SET state = 'uncertain' WHERE id = $1 AND state = 'starting'`, [id]);
  }

  async endBeforeDial(attempt: CallAttempt, summary: string) {
    await this.transaction(async db => {
      await db.query(`UPDATE call_attempts SET state = 'ended', outcome = 'error', ended_at = now() WHERE id = $1 AND state = 'starting'`, [attempt.id]);
      await this.finishWith(db, attempt.task_id, { outcome: 'failed', summary, evidence: [] }, 'running');
    });
  }

  private async findAttempt(db: PoolClient, providerId: string, attemptId?: string) {
    return (await db.query<CallAttempt>(`SELECT * FROM call_attempts
      WHERE (($1::uuid IS NOT NULL AND id = $1 AND (provider_call_id IS NULL OR provider_call_id = $2))
        OR ($1::uuid IS NULL AND provider_call_id = $2)) FOR UPDATE`, [attemptId ?? null, providerId])).rows[0];
  }

  async recordVoice(facts: VoiceFacts, eventKey?: string) {
    return this.transaction(async db => {
      const attempt = await this.findAttempt(db, facts.providerCallId, facts.attemptId);
      if (!attempt) return false;
      if (eventKey) {
        const insert = await db.query(`INSERT INTO voice_events(event_key, attempt_id) VALUES ($1,$2)
          ON CONFLICT DO NOTHING`, [eventKey, attempt.id]);
        if (!insert.rowCount) return true;
      }
      const state = stateOrder[facts.state] >= stateOrder[attempt.state] ? facts.state : attempt.state;
      const outcome = attempt.outcome && attempt.outcome !== 'unknown' ? attempt.outcome : facts.outcome ?? attempt.outcome ?? 'unknown';
      // Freeze the first complete terminal transcript so evidence IDs stay stable.
      const transcript = facts.state === 'ended' && facts.transcript?.length && !attempt.transcript?.length
        ? facts.transcript : attempt.transcript;
      await db.query(`UPDATE call_attempts SET provider_call_id = $2, state = $3,
        outcome = CASE WHEN $3 = 'ended' THEN $4 ELSE outcome END,
        ended_at = CASE WHEN $3 = 'ended' THEN COALESCE(ended_at, now()) ELSE ended_at END,
        transcript = $5, cost_cents = COALESCE($6, cost_cents) WHERE id = $1`,
      [attempt.id, facts.providerCallId, state, outcome, transcript === null ? null : JSON.stringify(transcript), facts.costCents ?? null]);
      if (state === 'ended') {
        await db.query(`UPDATE call_tasks SET state = 'finalizing' WHERE id = $1 AND state = 'running'`, [attempt.task_id]);
        await db.query(`UPDATE consultations SET status = 'unavailable' WHERE attempt_id = $1 AND status IN ('pending','running')`, [attempt.id]);
      }
      return true;
    });
  }

  async finalizing() {
    const task = (await this.pool.query<CallTask>(`SELECT t.* FROM call_tasks t JOIN call_attempts a ON a.task_id = t.id
      WHERE t.state = 'finalizing' AND (t.cancel_requested OR a.transcript IS NOT NULL
        OR a.ended_at <= now() - interval '12 seconds') ORDER BY a.ended_at LIMIT 1`)).rows[0];
    if (!task) return;
    const [attempt] = await this.attempts(task.id);
    if (attempt) return { task, attempt };
  }

  private async finishWith(db: Pool | PoolClient, id: string, result: TaskResult, expected: CallTask['state']) {
    await db.query(`UPDATE call_tasks SET state = 'finished',
      result = CASE WHEN cancel_requested THEN $4::jsonb ELSE $2::jsonb END
      WHERE id = $1 AND state = $3`, [id, result, expected, canceled]);
  }

  async finish(id: string, result: TaskResult) {
    await this.finishWith(this.pool, id, result, 'finalizing');
  }

  async rememberThread(taskId: string, threadId: string) {
    const result = await this.pool.query(`UPDATE call_tasks SET thread_id = $2 WHERE id = $1
      AND (thread_id IS NULL OR thread_id = $2)`, [taskId, threadId]);
    if (!result.rowCount) throw new Error('Task thread assignment changed');
  }

  async createConsultation(facts: VoiceFacts, mode: ConsultationMode, question: string, excerpt: TranscriptSegment[], budgetMs: number, requestKey: string) {
    return this.transaction(async db => {
      const attempt = await this.findAttempt(db, facts.providerCallId, facts.attemptId);
      if (!attempt || attempt.state !== 'active') return;
      const task = (await db.query<CallTask>(`SELECT * FROM call_tasks WHERE id = $1 AND state = 'running'
        AND NOT cancel_requested AND deadline > now() FOR UPDATE`, [attempt.task_id])).rows[0];
      if (!task) return;
      const deadline = new Date(Math.min(Date.now() + budgetMs, task.deadline.valueOf()));
      const key = createHash('sha256').update(requestKey).digest('hex');
      const inserted = await db.query<Consultation>(`INSERT INTO consultations(id, attempt_id, task_id, request_key, mode, question, excerpt, deadline)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (attempt_id, request_key) DO NOTHING RETURNING *`,
      [randomUUID(), attempt.id, task.id, key, mode, question, JSON.stringify(excerpt), deadline]);
      return inserted.rows[0] ?? (await db.query<Consultation>(`SELECT * FROM consultations WHERE attempt_id = $1 AND request_key = $2`, [attempt.id, key])).rows[0];
    });
  }

  async claimConsultation() {
    return (await this.pool.query<Consultation>(`UPDATE consultations SET status = 'running' WHERE id = (
      SELECT c.id FROM consultations c JOIN call_attempts a ON a.id = c.attempt_id JOIN call_tasks t ON t.id = c.task_id
      WHERE c.status = 'pending' AND c.deadline > now() AND a.state = 'active' AND t.state = 'running' AND NOT t.cancel_requested
      ORDER BY (c.mode = 'blocking') DESC, c.created_at LIMIT 1 FOR UPDATE OF c SKIP LOCKED) RETURNING *`)).rows[0];
  }

  async recoverConsultations() {
    await this.pool.query(`UPDATE consultations SET status = 'unavailable' WHERE status = 'running'`);
  }

  async consultation(id: string) {
    return (await this.pool.query<Consultation & { deliverable: boolean; provider_call_id: string | null }>(`
      SELECT c.*, (a.state = 'active' AND t.state = 'running' AND NOT t.cancel_requested AND c.deadline > now()) AS deliverable,
      a.provider_call_id FROM consultations c JOIN call_attempts a ON a.id = c.attempt_id JOIN call_tasks t ON t.id = c.task_id
      WHERE c.id = $1`, [id])).rows[0];
  }

  async settleConsultation(id: string, status: 'completed' | 'unavailable' | 'expired', answer?: string) {
    await this.pool.query(`UPDATE consultations c SET
      status = CASE WHEN c.deadline <= now() THEN 'expired' WHEN a.state <> 'active' OR t.cancel_requested THEN 'unavailable' ELSE $2 END,
      answer = CASE WHEN $2 = 'completed' AND c.deadline > now() AND a.state = 'active' AND NOT t.cancel_requested THEN $3 ELSE NULL END
      FROM call_attempts a, call_tasks t WHERE c.id = $1 AND a.id = c.attempt_id AND t.id = c.task_id
      AND c.status IN ('pending','running')`, [id, status, answer ?? null]);
  }

  async expireConsultations() {
    await this.pool.query(`UPDATE consultations SET status = 'expired' WHERE status IN ('pending','running') AND deadline <= now()`);
  }
}
