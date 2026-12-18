import { createHash } from 'node:crypto';
import Retell from 'retell-sdk';
import { z } from 'zod';
import { StartRejected } from '../domain.js';
import type { AttemptOutcome, CallAttempt, CallTask, ConsultationMode, TranscriptSegment, VoiceFacts, VoiceRuntime } from '../domain.js';

const callId = z.string().min(1).max(200);
const callObject = z.object({
  call_id: callId,
  call_type: z.literal('phone_call'),
  direction: z.literal('outbound'),
  call_status: z.enum(['registered', 'not_connected', 'ongoing', 'ended', 'error']),
  metadata: z.unknown(),
  transcript: z.string().nullish(),
  transcript_object: z.array(z.object({ role: z.string(), content: z.string() })).nullish(),
  disconnection_reason: z.string().nullish(),
  call_cost: z.object({ combined_cost: z.number().nonnegative() }).nullish(),
});
const correlation = z.object({ ppa_attempt_id: z.uuid() });
const nonConnections: Record<string, AttemptOutcome> = {
  dial_busy: 'busy', dial_no_answer: 'no_answer', user_declined: 'rejected', dial_failed: 'error',
  telephony_provider_permission_denied: 'error', sip_routing_error: 'error', invalid_destination: 'error',
  registered_call_timeout: 'error', voicemail_reached: 'no_answer',
};

function segments(call: z.infer<typeof callObject>): TranscriptSegment[] | undefined {
  if (call.transcript_object?.length) {
    return call.transcript_object.map(({ role, content }, index) => ({
      id: `segment-${index + 1}`,
      speaker: role === 'agent' ? 'agent' : role === 'user' ? 'recipient' : 'unknown',
      text: content,
    }));
  }
  if (call.transcript) return [{ id: 'segment-1', speaker: 'unknown', text: call.transcript }];
}

function normalize(raw: unknown, event?: 'call_started' | 'call_ended' | 'call_analyzed'): VoiceFacts | undefined {
  const parsed = callObject.safeParse(raw);
  if (!parsed.success) return;
  const call = parsed.data;
  const attempt = correlation.safeParse(call.metadata);
  const terminal = ['ended', 'error', 'not_connected'].includes(call.call_status) || event === 'call_ended' || event === 'call_analyzed';
  const transcript = segments(call);
  const reason = call.disconnection_reason ?? '';
  const outcome = nonConnections[reason] ?? (call.call_status === 'error' || reason.startsWith('error_') ? 'error'
    : transcript?.length || ['user_hangup', 'agent_hangup', 'max_duration_reached'].includes(reason) ? 'answered' : 'unknown');
  return {
    providerCallId: call.call_id,
    attemptId: attempt.success ? attempt.data.ppa_attempt_id : undefined,
    state: terminal ? 'ended' : call.call_status === 'ongoing' || event === 'call_started' ? 'active' : 'dialing',
    outcome: terminal ? outcome : undefined,
    transcript,
    costCents: terminal ? call.call_cost?.combined_cost : undefined,
  };
}

export class RetellRuntime implements VoiceRuntime {
  private readonly client: Retell;
  constructor(apiKey: string, baseURL?: string) {
    this.client = new Retell({ apiKey, baseURL, maxRetries: 0, timeout: 5000 });
  }

  async start(task: CallTask, attempt: CallAttempt) {
    const request = task.request;
    try {
      const call = await this.client.call.createPhoneCall({
        from_number: task.policy.fromNumber,
        to_number: request.targetNumber,
        idempotency_key: attempt.id,
        metadata: { ppa_attempt_id: attempt.id },
        override_agent_id: task.policy.voiceProfile.id,
        override_agent_version: task.policy.voiceProfile.version,
        honor_internal_dnc: true,
        agent_override: { agent: {
          data_storage_setting: 'basic_attributes_only',
          opt_in_signed_url: true,
          max_call_duration_ms: task.policy.maxDurationSeconds * 1000,
          contact_memory_config: { enable_read: false, enable_update: false },
        } },
        retell_llm_dynamic_variables: {
          ppa_identity: task.policy.identity,
          ppa_objective: request.objective,
          ppa_success_criteria: JSON.stringify(request.successCriteria),
          ppa_authority: JSON.stringify(request.authority),
          ppa_languages: JSON.stringify(task.policy.languagePolicy),
        },
      });
      const facts = normalize(call);
      if (!facts) throw new Error('Unrecognized call response');
      return { ...facts, attemptId: attempt.id };
    } catch (error) {
      if (error instanceof Retell.APIError && [400, 401, 403, 404, 422].includes(error.status ?? 0)) {
        throw new StartRejected('Voice runtime rejected the dial request.');
      }
      throw error;
    }
  }

  async lookup(attempt: CallAttempt, _task: CallTask) {
    if (attempt.provider_call_id) return normalize(await this.client.call.retrieve(attempt.provider_call_id));
    const page = await this.client.call.list({
      limit: 2,
      filter_criteria: { metadata: [{ key: 'ppa_attempt_id', type: 'string', op: 'eq', value: attempt.id }] },
    });
    if (page.items.length !== 1 || page.has_more) return;
    const candidate = normalize(page.items[0]);
    if (candidate?.attemptId === attempt.id) return candidate;
  }

  async stop(providerCallId: string) {
    await this.client.call.stop(providerCallId);
  }

  async inject(providerCallId: string, context: string, signal: AbortSignal) {
    const result = await this.client.call.updateLive(providerCallId, {
      call_control: { additional_context: context, trigger_response: false },
    }, { signal });
    if (!result.success) throw new Error('Live context update rejected');
  }
}

export async function verifyRetell(raw: string, signature: unknown, apiKey?: string) {
  return Boolean(apiKey && typeof signature === 'string' && await Retell.verify(raw, apiKey, signature));
}

const eventEnvelope = z.object({ event: z.enum(['call_started', 'call_ended', 'call_analyzed']), call: z.unknown() });
export function readEvent(raw: unknown) {
  const parsed = eventEnvelope.safeParse(raw);
  if (!parsed.success) return;
  const { event, call } = parsed.data;
  const facts = normalize(call, event);
  if (facts) return { facts, key: `retell:${event}:${facts.providerCallId}` };
}

const invocationEnvelope = z.object({
  name: z.enum(['consult_blocking', 'consult_background']),
  args: z.object({ question: z.string().trim().min(1).max(2000) }),
  call: z.unknown(),
});
export function readInvocation(raw: unknown) {
  const parsed = invocationEnvelope.safeParse(raw);
  if (!parsed.success) return;
  const { name, args, call } = parsed.data;
  const facts = normalize(call);
  if (!facts || facts.state !== 'active') return;
  const mode: ConsultationMode = name === 'consult_blocking' ? 'blocking' : 'background';
  const excerpt = (facts.transcript ?? []).slice(-12).map(segment => ({ ...segment, text: segment.text.slice(-2000) }));
  const requestKey = createHash('sha256').update(JSON.stringify([name, args.question, excerpt])).digest('hex');
  return { facts: { ...facts, transcript: undefined }, mode, question: args.question, excerpt, requestKey };
}
