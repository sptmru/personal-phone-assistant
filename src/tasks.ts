import { setTimeout as delay } from 'node:timers/promises';
import { Ajv } from 'ajv';
import { RE2 } from 're2-wasm';
import { languageProfile, TaskError } from './domain.js';
import type { Consultation, TaskInput } from './domain.js';
import type { Config } from './config.js';
import type { Store } from './store.js';

const regularExpression = Object.assign((pattern: string) => new RE2(pattern, 'u'), { code: 'RE2' });
export function compileResultSchema(schema: NonNullable<TaskInput['resultSchema']>) {
  const serialized = JSON.stringify(schema);
  if (serialized.length > 8000) throw new TaskError('Result schema exceeds 8,000 characters.');
  // Compilation is local. References to external documents are never loaded.
  try { return new Ajv({ code: { regExp: regularExpression }, allowUnionTypes: true }).compile(schema); }
  catch { throw new TaskError('Result schema must be a supported, self-contained JSON Schema Draft 7 document.'); }
}

export class Tasks {
  constructor(readonly store: Store, private readonly config: Config) {}

  async create(clientId: string, input: TaskInput) {
    if (input.resultSchema) compileResultSchema(input.resultSchema);
    const now = new Date();
    const constraints = input.executionConstraints;
    const notBefore = constraints?.notBefore ? new Date(constraints.notBefore) : now;
    const deadline = constraints?.deadline ? new Date(constraints.deadline) : new Date(now.valueOf() + 86_400_000);
    const task = await this.store.create(clientId, input, () => {
      if (!this.config.ENABLE_OUTBOUND || !this.config.SIP_FROM_NUMBER) throw new TaskError('Outbound calling is disabled.');
      if (!this.config.OUTBOUND_ALLOWED_NUMBERS.includes(input.targetNumber)) throw new TaskError('The destination is outside the configured test allowlist.');
      const profile = this.config.RETELL_AGENT_PROFILES[languageProfile(input.languagePolicy)];
      if (!profile) throw new TaskError('There is no voice profile for this language policy.');
      return {
        fromNumber: this.config.SIP_FROM_NUMBER,
        carrier: this.config.CARRIER_LABEL,
        voiceProfile: profile,
        identity: input.identity ?? this.config.DEFAULT_IDENTITY,
        languagePolicy: input.languagePolicy,
        reasoningProvider: 'codex',
        reasoningModel: this.config.CODEX_MODEL,
        maxDurationSeconds: Math.min(constraints?.maxDurationSeconds ?? Infinity, this.config.OUTBOUND_MAX_DURATION_SECONDS),
      };
    }, notBefore, deadline);
    return { taskId: task.id, state: task.state };
  }
}

export async function awaitBlocking(store: Store, consultation: Consultation, signal: AbortSignal) {
  while (Date.now() < consultation.deadline.valueOf() && !signal.aborted) {
    const current = await store.consultation(consultation.id);
    if (!current?.deliverable) return { status: 'unavailable' };
    if (current.status === 'completed') return { status: 'completed', answer: current.answer };
    if (current.status === 'expired' || current.status === 'unavailable') return { status: current.status };
    await delay(100, undefined, { signal }).catch(() => undefined);
  }
  return { status: signal.aborted ? 'unavailable' : 'expired' };
}
