import { callbackReference } from "../../../packages/task-management/src/call-plan.js";
import { Ajv } from "ajv";
import { RE2 } from "re2-wasm";
import { z } from "zod";
import { phone } from "../../../packages/shared-kernel/src/config.js";
import { AppError } from "../../../packages/shared-kernel/src/errors.js";
import type {
	CallAttempt,
	Task,
	TaskCursor,
} from "../../../packages/task-management/src/task.js";

const text = (length: number) => z.string().trim().min(1).max(length);
const language = z.enum(["en-US", "ru-RU", "hy-AM"]);
const timestamp = z.iso.datetime({ offset: true });

export const legacyCreate = z.strictObject({
	targetNumber: phone,
	objective: text(4000),
	successCriteria: z.array(text(500)).min(1).max(10),
	authority: z.strictObject({
		permittedActions: z.array(text(300)).max(12),
		permittedData: z.array(text(300)).max(12).default([]),
		permittedCommitments: z.array(text(300)).max(12).default([]),
	}),
	identity: text(200).optional(),
	languagePolicy: z
		.strictObject({
			preferred: language,
			allowedSwitching: z.array(language).max(2).default([]),
		})
		.default({ preferred: "en-US", allowedSwitching: [] }),
	referenceContext: text(6000).optional(),
	resultSchema: z.record(z.string(), z.json()).optional(),
	executionConstraints: z
		.strictObject({
			notBefore: timestamp.optional(),
			deadline: timestamp.optional(),
			maxDurationSeconds: z.number().int().min(60).max(1200).optional(),
		})
		.optional(),
	idempotencyKey: text(120),
});

export const taskId = z.object({ taskId: z.uuid() });
export const createTask = z.strictObject({
	objective: text(4000),
	contacts: z
		.array(z.strictObject({ phone, name: text(200).optional() }))
		.max(50)
		.optional(),
	profile: text(128).optional(),
	trunk: text(128).optional(),
	reasoning_backend: z.enum(["native", "codex", "openrouter"]).optional(),
	autonomy: z.enum(["autonomous", "supervised", "single_call"]).optional(),
	language: text(32).optional(),
	result_language: text(32).optional(),
	constraints: z
		.strictObject({
			max_calls: z.number().int().positive().optional(),
			max_call_duration_seconds: z.number().int().positive().optional(),
			not_before: timestamp.optional(),
			deadline: timestamp.optional(),
		})
		.optional(),
	permissions: z
		.strictObject({
			discover_contacts: z.boolean().optional(),
			leave_voicemail: z.boolean().optional(),
			make_reservations: z.boolean().optional(),
			make_purchases: z.boolean().optional(),
		})
		.optional(),
	context: z.record(z.string(), z.json()).optional(),
	expected_result_schema: z.record(z.string(), z.json()).optional(),
});

const safeRegExp = Object.assign((pattern: string) => new RE2(pattern, "u"), {
	code: "RE2",
});
export function checkResultSchema(schema: Record<string, unknown> | undefined) {
	if (!schema) return;
	if (JSON.stringify(schema).length > 8000)
		throw new AppError(
			"INVALID_SCHEMA",
			422,
			"Result schema exceeds 8,000 characters.",
		);
	try {
		new Ajv({ code: { regExp: safeRegExp }, allowUnionTypes: true }).compile(
			schema,
		);
	} catch {
		throw new AppError(
			"INVALID_SCHEMA",
			422,
			"Result schema must be a supported, self-contained JSON Schema Draft 7 document.",
		);
	}
}

function legacyOutcome(task: Task) {
	if (!task.result) return null;
	if (task.result.limitations.includes("CALL_TERMINATION_PENDING")) return null;
	if (task.result.legacyOutcome) return task.result.legacyOutcome;
	const map = {
		SUCCESS: "succeeded",
		PARTIAL: "partially_succeeded",
		UNSUCCESSFUL: "failed",
		UNKNOWN: "inconclusive",
	};
	return task.state === "CANCELLED" ? "cancelled" : map[task.result.outcome];
}

export function legacyState(task: Task) {
	if (task.result?.limitations.includes("CALL_TERMINATION_PENDING"))
		return "finalizing";
	if (task.state === "CREATED" || task.state === "QUEUED") return "queued";
	if (
		task.state === "COMPLETED" ||
		task.state === "FAILED" ||
		task.state === "CANCELLED"
	)
		return "finished";
	return "running";
}

export function legacyStatus(task: Task) {
	return {
		taskId: task.id,
		state: legacyState(task),
		outcome: legacyOutcome(task),
		cancellationRequested: task.cancellationRequested,
		createdAt: task.createdAt.toISOString(),
		deadline: task.deadline.toISOString(),
	};
}

export function legacyAttempts(attempts: CallAttempt[]) {
	return attempts.map((attempt) => ({
		attemptId: attempt.id,
		state: attempt.state === "ringing" ? "dialing" : attempt.state,
		outcome: attempt.outcome,
		createdAt: attempt.createdAt.toISOString(),
		endedAt: attempt.endedAt?.toISOString() ?? null,
		voiceRuntimeCostCents: attempt.costCents,
	}));
}

export function callView(task: Task, call: CallAttempt) {
	const states = {
		starting: "INITIATING",
		dialing: "INITIATING",
		ringing: "RINGING",
		active: "CONNECTED",
		uncertain: "UNCERTAIN",
		ended: "ENDED",
	} as const;
	const outcomes = {
		answered: "UNKNOWN",
		busy: "BUSY",
		no_answer: "NO_ANSWER",
		rejected: "REJECTED",
		error: "TECHNICAL_FAILURE",
		unknown: "UNKNOWN",
	} as const;
	return {
		task_id: task.id,
		call_id: call.id,
		direction: call.direction ?? "outbound",
		state: task.result?.limitations.includes("CALL_TERMINATION_PENDING")
			? "TERMINATING"
			: states[call.state],
		outcome: call.outcome ? outcomes[call.outcome] : null,
		created_at: call.createdAt.toISOString(),
		ended_at: call.endedAt?.toISOString() ?? null,
		observation_gap: call.observationGap ?? false,
		usage_seconds: call.usageSeconds ?? null,
	};
}

export function transcriptView(
	call: CallAttempt,
	limit: number,
	cursor?: string,
) {
	const segments = call.segments ?? [];
	const start =
		cursor === undefined
			? 0
			: segments.findIndex(
					({ id }) =>
						Buffer.from(JSON.stringify([call.id, id])).toString("base64url") ===
						cursor,
				) + 1;
	if (cursor !== undefined && start === 0)
		throw new AppError("INVALID_CURSOR", 400, "Invalid transcript cursor.");
	const selected = segments.slice(start, start + limit);
	const speakers = {
		recipient: "user",
		agent: "assistant",
		unknown: "unknown",
	};
	return {
		items: selected.map((segment) => ({
			segment_id: segment.id,
			speaker: speakers[segment.speaker],
			text: segment.text,
			observed_at: segment.observedAt ?? call.createdAt.toISOString(),
			start_ms: segment.startMs ?? null,
			end_ms: segment.endMs ?? null,
			status: "fragment",
			provenance: "openai-live",
		})),
		next_cursor:
			start + selected.length < segments.length
				? Buffer.from(
						JSON.stringify([call.id, selected[selected.length - 1].id]),
					).toString("base64url")
				: null,
	};
}

export function taskView(task: Task, attempts: CallAttempt[]) {
	return {
		task_id: task.id,
		status: task.state,
		outcome: task.result?.outcome ?? null,
		objective: task.request.objective,
		callback_reference: callbackReference(task.id),
		cancellation_requested: task.cancellationRequested,
		created_at: task.createdAt.toISOString(),
		deadline: task.deadline.toISOString(),
		revision: task.revision,
		calls: attempts.map((attempt) => attempt.id),
	};
}

export function resultView(task: Task, attempts: CallAttempt[]) {
	if (!task.result) return null;
	const answered = attempts.filter(
		(attempt) => attempt.outcome === "answered",
	).length;
	const unanswered = attempts.filter(
		(attempt) =>
			attempt.outcome &&
			["busy", "no_answer", "rejected"].includes(attempt.outcome),
	).length;
	return {
		task_id: task.id,
		status: task.state,
		outcome: task.result.outcome,
		summary: task.result.summary,
		findings: task.result.findings,
		limitations: task.result.limitations,
		next_steps: task.result.nextSteps,
		calls: {
			total: attempts.length,
			answered,
			unanswered,
			unknown: attempts.length - answered - unanswered,
		},
	};
}

export function parseCursor(
	value: string | undefined,
	actorId: string,
): TaskCursor | undefined {
	if (value === undefined) return;
	try {
		const cursor = z
			.tuple([z.string(), timestamp, z.uuid()])
			.parse(JSON.parse(Buffer.from(value, "base64url").toString("utf8")));
		if (cursor[0] !== actorId) throw new Error("Cursor scope");
		return { date: new Date(cursor[1]), id: cursor[2] };
	} catch {
		throw new AppError("INVALID_CURSOR", 400, "Invalid list cursor.");
	}
}

export function cursorFor(task: Task, actorId: string) {
	return Buffer.from(
		JSON.stringify([actorId, task.createdAt.toISOString(), task.id]),
	).toString("base64url");
}

export function actionResponse(action: {
	id: string;
	taskId: string;
	state: string;
	expiresAt: Date;
	parameters: { number: string; trunk: string; maxDurationSeconds: number };
}) {
	return {
		action_id: action.id,
		task_id: action.taskId,
		status: action.state,
		capability: "calls:write",
		action: "dial",
		expires_at: action.expiresAt.toISOString(),
		parameters: {
			number: action.parameters.number,
			trunk: action.parameters.trunk,
			max_duration_seconds: action.parameters.maxDurationSeconds,
		},
	};
}
