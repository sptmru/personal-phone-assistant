export const taskStates = [
	"CREATED",
	"QUEUED",
	"RUNNING",
	"WAITING_USER",
	"WAITING_RETRY",
	"COMPLETED",
	"FAILED",
	"CANCELLED",
] as const;
export type TaskState = (typeof taskStates)[number];
export type Outcome = "SUCCESS" | "PARTIAL" | "UNSUCCESSFUL" | "UNKNOWN";
export type ExecutionMode = "local-test" | "live-test" | "production";
export type TaskResult = {
	outcome: Outcome;
	legacyOutcome?:
		| "succeeded"
		| "partially_succeeded"
		| "failed"
		| "inconclusive"
		| "cancelled";
	summary: string;
	findings: Array<Record<string, unknown>>;
	limitations: string[];
	nextSteps: string[];
	evidence?: Array<{ attemptId: string; segmentId: string }>;
	data?: unknown;
	dataStatus?: "validated" | "unavailable" | "invalid";
};
export type TaskRequest = {
	objective: string;
	legacyTarget?: string;
	contacts?: Array<{ phone: string; name?: string }>;
	profile?: string;
	trunk?: string;
	reasoning_backend?: "native" | "codex" | "openrouter";
	autonomy?: "autonomous" | "supervised" | "single_call";
	fields: Record<string, unknown>;
};
export type Task = {
	id: string;
	actorId: string;
	request: TaskRequest;
	state: TaskState;
	result: TaskResult | null;
	cancellationRequested: boolean;
	revision: number;
	createdAt: Date;
	notBefore: Date;
	deadline: Date;
};
export type CallAttempt = {
	id: string;
	direction?: "inbound" | "outbound";
	state: "starting" | "uncertain" | "dialing" | "ringing" | "active" | "ended";
	outcome:
		| "answered"
		| "busy"
		| "no_answer"
		| "rejected"
		| "error"
		| "unknown"
		| null;
	createdAt: Date;
	endedAt: Date | null;
	costCents: number | null;
	usageSeconds?: number | null;
	observationGap?: boolean;
	segments: Array<{
		id: string;
		speaker: "agent" | "recipient" | "unknown";
		text: string;
		observedAt?: string;
		startMs?: number;
		endMs?: number;
	}> | null;
};
export type TaskCursor = { date: Date; id: string };
export type CreateIntent = {
	actorId: string;
	idempotencyKey: string;
	request: TaskRequest;
	notBefore: Date;
	deadline: Date;
	mode: ExecutionMode;
	checkAdmission(): void;
};
export interface TaskStore {
	create(intent: CreateIntent): Promise<Task>;
	find(id: string): Promise<Task | undefined>;
	list(limit: number, cursor?: TaskCursor): Promise<Task[]>;
	cancel(id: string): Promise<Task | undefined>;
	attempts(id: string): Promise<CallAttempt[]>;
}

export function terminal(state: TaskState) {
	return state === "COMPLETED" || state === "FAILED" || state === "CANCELLED";
}

export function result(
	outcome: Outcome,
	summary: string,
	limitations: string[] = [],
): TaskResult {
	return { outcome, summary, limitations, findings: [], nextSteps: [] };
}
