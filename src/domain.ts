import { z } from 'zod';

export const phoneNumber = z.string().regex(/^\+[1-9]\d{6,14}$/);
export const language = z.enum(['en-US', 'ru-RU', 'hy-AM']);
const text = (max: number) => z.string().trim().min(1).max(max);
export const taskInput = z.strictObject({
  targetNumber: phoneNumber,
  objective: text(4000),
  successCriteria: z.array(text(500)).min(1).max(10),
  authority: z.strictObject({
    permittedActions: z.array(text(300)).max(12),
    permittedData: z.array(text(300)).max(12).default([]),
    permittedCommitments: z.array(text(300)).max(12).default([]),
  }),
  identity: text(200).optional(),
  languagePolicy: z.strictObject({
    preferred: language,
    allowedSwitching: z.array(language).max(2).default([]),
  }).default({ preferred: 'en-US', allowedSwitching: [] }),
  referenceContext: text(6000).optional(),
  resultSchema: z.record(z.string(), z.json()).optional(),
  executionConstraints: z.strictObject({
    notBefore: z.iso.datetime({ offset: true }).optional(),
    deadline: z.iso.datetime({ offset: true }).optional(),
    maxDurationSeconds: z.number().int().min(60).max(1200).optional(),
  }).optional(),
  idempotencyKey: text(120),
});
export type TaskInput = z.infer<typeof taskInput>;

export interface TaskPolicy {
  runtimeProvider?: RuntimeProvider;
  outboundTrunkId?: string;
  voiceModel?: string;
  carrier: string;
  fromNumber: string;
  voiceProfile: { id: string; version: number };
  reasoningProvider: string;
  reasoningModel?: string;
  identity: string;
  languagePolicy: TaskInput['languagePolicy'];
  maxDurationSeconds: number;
}

export type TaskState = 'queued' | 'running' | 'finalizing' | 'finished';
export const outcomes = ['succeeded', 'partially_succeeded', 'failed', 'inconclusive', 'cancelled'] as const;
export type TaskOutcome = typeof outcomes[number];
export type AttemptState = 'starting' | 'uncertain' | 'dialing' | 'active' | 'ended';
export type AttemptOutcome = 'answered' | 'busy' | 'no_answer' | 'rejected' | 'error' | 'unknown';
export type RuntimeProvider = 'retell' | 'livekit';
export type ConsultationMode = 'blocking' | 'background';
export type ConsultationStatus = 'pending' | 'running' | 'completed' | 'expired' | 'unavailable';
export interface TranscriptSegment { id: string; speaker: 'agent' | 'recipient' | 'unknown'; text: string }
export interface TaskResult {
  outcome: TaskOutcome;
  summary: string;
  evidence: Array<{ attemptId: string; segmentId: string }>;
  data?: z.core.util.JSONType;
  dataStatus?: 'validated' | 'unavailable' | 'invalid';
}
export interface CallTask {
  id: string;
  client_id: string;
  state: TaskState;
  request: Omit<TaskInput, 'idempotencyKey'>;
  policy: TaskPolicy;
  not_before: Date;
  deadline: Date;
  created_at: Date;
  cancel_requested: boolean;
  thread_id: string | null;
  result: TaskResult | null;
}
export interface CallAttempt {
  id: string;
  task_id: string;
  state: AttemptState;
  outcome: AttemptOutcome | null;
  provider_call_id: string | null;
  created_at: Date;
  ended_at: Date | null;
  transcript: TranscriptSegment[] | null;
  cost_cents: number | null;
  runtime_provider: RuntimeProvider;
}
export interface VoiceFacts {
  providerCallId: string;
  attemptId?: string;
  state: 'dialing' | 'active' | 'ended';
  outcome?: AttemptOutcome;
  transcript?: TranscriptSegment[];
  costCents?: number;
  livekit?: {
    roomSid: string;
    participantSid?: string;
    sipCallId?: string;
    carrierIds?: Record<string, string>;
    answeredAt?: Date;
    observation: string;
  };
}
export interface VoiceRuntime {
  start(task: CallTask, attempt: CallAttempt, signal?: AbortSignal): Promise<VoiceFacts>;
  lookup(attempt: CallAttempt, task: CallTask): Promise<VoiceFacts | undefined>;
  stop(providerCallId: string): Promise<void>;
  inject(providerCallId: string, context: string, signal: AbortSignal, consultation?: Consultation): Promise<void>;
  cleanupUndialed?(attemptId: string): Promise<void>;
}
export interface Consultation {
  id: string;
  attempt_id: string;
  task_id: string;
  mode: ConsultationMode;
  status: ConsultationStatus;
  question: string;
  excerpt: TranscriptSegment[];
  deadline: Date;
  answer: string | null;
}
export interface ReasoningTurn {
  task: CallTask;
  prompt: string;
  outputSchema?: Record<string, z.core.util.JSONType>;
  signal: AbortSignal;
  rememberThread(threadId: string): Promise<void>;
}
export interface ReasoningProvider {
  checkReady?(signal: AbortSignal): Promise<void>;
  run(turn: ReasoningTurn): Promise<{ answer: string; usedTaskContext: boolean }>;
}

export class TaskError extends Error {}
export class StartRejected extends Error {}

export function languageProfile(policy: TaskInput['languagePolicy']) {
  return [policy.preferred, ...[...new Set(policy.allowedSwitching)]
    .filter(code => code !== policy.preferred).sort()].join(',');
}
