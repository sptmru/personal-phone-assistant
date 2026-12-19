import {
	and,
	desc,
	eq,
	gt,
	gte,
	inArray,
	isNotNull,
	lt,
	lte,
	or,
	sql,
} from "drizzle-orm";
import {
	callbackReference,
	outboundPlan,
} from "../../task-management/src/call-plan.js";
import { AppError } from "../../shared-kernel/src/errors.js";
import {
	type CreateIntent,
	type Task,
	type TaskCursor,
	type TaskStore,
	result,
	terminal,
} from "../../task-management/src/task.js";
import type { Database, Transaction } from "./db.js";
import {
	callAttempts,
	operations,
	outbox,
	pendingActions,
	taskEvents,
	tasks,
} from "./schema.js";

export async function recordState(
	tx: Transaction,
	task: Task,
	reason: string,
	type = "TASK_STATE_CHANGED",
) {
	await tx
		.insert(taskEvents)
		.values({ taskId: task.id, type, state: task.state, reason });
}

export class PostgresTasks implements TaskStore {
	constructor(private readonly db: Database) {}

	create(intent: CreateIntent) {
		const { actorId, idempotencyKey, request, notBefore, deadline, mode } =
			intent;
		return this.db.transaction(async (tx) => {
			await tx.execute(
				sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify([actorId, idempotencyKey])}, 0))`,
			);
			const [existing] = await tx
				.select({
					task: tasks,
					same: sql<boolean>`${tasks.request} = ${JSON.stringify(request)}::jsonb`,
				})
				.from(tasks)
				.where(
					and(
						eq(tasks.actorId, actorId),
						eq(tasks.idempotencyKey, idempotencyKey),
					),
				);
			if (existing) {
				if (!existing.same)
					throw new AppError(
						"IDEMPOTENCY_CONFLICT",
						409,
						"Idempotency key already used with a different request.",
					);
				return existing.task;
			}
			intent.checkAdmission();
			const [task] = await tx
				.insert(tasks)
				.values({
					actorId,
					idempotencyKey,
					request,
					notBefore,
					deadline,
					mode,
					state: "QUEUED",
				})
				.returning();
			await tx.insert(taskEvents).values({
				taskId: task.id,
				type: "TASK_STATE_CHANGED",
				state: "CREATED",
				reason: "REQUEST_ACCEPTED",
			});
			await recordState(tx, task, "DISPATCH_INTENT_PERSISTED");
			await tx.insert(outbox).values({
				taskId: task.id,
				operationKey: `task:${task.id}:execute`,
				type: mode === "local-test" ? "TASK_EXECUTE" : "LIVE_OUTBOUND",
				startAfter: notBefore,
			});
			return task;
		});
	}

	async find(id: string) {
		return (await this.db.select().from(tasks).where(eq(tasks.id, id)))[0] as
			| Task
			| undefined;
	}

	list(limit: number, cursor?: TaskCursor) {
		const boundary = cursor
			? or(
					lt(tasks.createdAt, cursor.date),
					and(eq(tasks.createdAt, cursor.date), lt(tasks.id, cursor.id)),
				)
			: undefined;
		return this.db
			.select()
			.from(tasks)
			.where(boundary)
			.orderBy(desc(tasks.createdAt), desc(tasks.id))
			.limit(limit);
	}

	attempts(id: string) {
		return this.db
			.select()
			.from(callAttempts)
			.where(eq(callAttempts.taskId, id))
			.orderBy(callAttempts.createdAt, callAttempts.id);
	}

	cancel(id: string) {
		return this.db.transaction(async (tx) => {
			const [task] = await tx
				.select()
				.from(tasks)
				.where(eq(tasks.id, id))
				.for("update");
			if (!task || terminal(task.state)) return task;
			const cancelled = result(
				"UNKNOWN",
				task.mode !== "local-test" &&
					task.actorId !== "inbound-owner" &&
					task.state === "RUNNING"
					? "Task cancelled. Call termination is pending."
					: "Cancellation completed.",
				task.mode !== "local-test" &&
					task.actorId !== "inbound-owner" &&
					task.state === "RUNNING"
					? ["CALL_TERMINATION_PENDING"]
					: [],
			);
			const [updated] = await tx
				.update(tasks)
				.set({
					state: "CANCELLED",
					cancellationRequested: true,
					revision: task.revision + 1,
					result: { ...cancelled, legacyOutcome: "cancelled" },
				})
				.where(eq(tasks.id, id))
				.returning();
			await tx
				.update(pendingActions)
				.set({ state: "CANCELLED", decidedAt: new Date() })
				.where(
					and(
						eq(pendingActions.taskId, id),
						inArray(pendingActions.state, ["PENDING", "APPROVED"]),
					),
				);
			await recordState(tx, updated, "CANCEL_REQUESTED");
			return updated;
		});
	}
}

export type IncomingMessage = {
	sessionId: string;
	caller: string | null;
	mode: "assistant" | "task";
	startedAt: Date;
	endedAt: Date;
	segments: NonNullable<
		import("../../task-management/src/task.js").CallAttempt["segments"]
	>;
	observationGap: boolean;
	usageSeconds: number | null;
};

export async function publishInboundMessage(
	tx: Transaction,
	call: IncomingMessage,
) {
	const callerText = call.segments
		.filter(({ speaker }) => speaker === "recipient")
		.map(({ text }) => text)
		.join("")
		.trim()
		.replace(/\s+/g, " ");
	const references = new Set(
		[
			...callerText.matchAll(
				/(?<![\p{L}\p{N}])(?:reference|код|номер)\s*[:#-]?\s*(\d(?:[ -]?\d){7})(?![ -]?\d)/giu,
			),
		].map(([, value]) => value.replace(/\D/g, "")),
	);
	let taskId: string | undefined;
	if (call.mode === "task" && call.caller && references.size === 1) {
		const match = [...references][0];
		const candidates = await tx
			.select({ task: tasks, key: operations.key })
			.from(tasks)
			.innerJoin(operations, eq(operations.taskId, tasks.id))
			.where(
				and(
					eq(operations.type, "OUTBOUND_CREATE"),
					isNotNull(operations.sessionRef),
					inArray(tasks.state, [
						"QUEUED",
						"RUNNING",
						"WAITING_USER",
						"WAITING_RETRY",
					]),
					gt(tasks.deadline, call.endedAt),
					gte(
						operations.createdAt,
						new Date(call.startedAt.getTime() - 24 * 60 * 60 * 1000),
					),
					lte(operations.createdAt, call.startedAt),
				),
			)
			.for("update", { of: tasks });
		const matching = new Set(
			candidates
				.filter(({ task, key }) => {
					const route = /^task:[a-f0-9-]+:outbound-create(?::(\d+))?$/i.exec(
						key,
					);
					return (
						route &&
						callbackReference(task.id) === match &&
						outboundPlan(task.request)[Number(route[1] ?? 0)] === call.caller
					);
				})
				.map(({ task }) => task.id),
		);
		if (matching.size === 1) taskId = [...matching][0];
	}
	if (!taskId) {
		const [created] = await tx
			.insert(tasks)
			.values({
				actorId: "inbound-secretary",
				idempotencyKey: `message:${call.sessionId}`,
				request: {
					objective: "Take an inbound message",
					profile: "secretary",
					reasoning_backend: "native",
					fields: {},
				},
				state: "COMPLETED",
				createdAt: call.startedAt,
				notBefore: call.startedAt,
				deadline: new Date(
					Math.max(call.startedAt.getTime() + 1, call.endedAt.getTime()),
				),
				result: result(
					callerText
						? call.observationGap
							? "PARTIAL"
							: "SUCCESS"
						: "UNKNOWN",
					callerText
						? `Caller message (excerpt): ${callerText.slice(0, 500)}`
						: "No caller message was captured.",
					call.observationGap ? ["OBSERVATION_GAP"] : [],
				),
			})
			.returning();
		taskId = created.id;
		await recordState(tx, created, "INBOUND_MESSAGE_CAPTURED");
	}
	const [attempt] = await tx
		.insert(callAttempts)
		.values({
			taskId,
			state: "ended",
			direction: "inbound",
			outcome: callerText ? "answered" : "unknown",
			createdAt: call.startedAt,
			endedAt: call.endedAt,
			segments: call.segments,
			usageSeconds: call.usageSeconds,
			observationGap: call.observationGap,
		})
		.returning({ id: callAttempts.id });
	if (taskId) {
		const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId));
		if (task.actorId === "inbound-secretary" && callerText && task.result) {
			const evidence = call.segments
				.filter(({ speaker }) => speaker === "recipient")
				.map(({ id }) => ({ attemptId: attempt.id, segmentId: id }));
			await tx
				.update(tasks)
				.set({ result: { ...task.result, evidence } })
				.where(eq(tasks.id, taskId));
		} else {
			await recordState(tx, task, "INBOUND_CALLBACK_LINKED", "CALL_ATTACHED");
		}
	}
	return taskId;
}

export async function scheduleOwnerReasoning(
	tx: Transaction,
	sessionId: string,
	objective: string,
) {
	const now = new Date();
	const [task] = await tx
		.insert(tasks)
		.values({
			actorId: "inbound-owner",
			idempotencyKey: `reason:${sessionId}`,
			mode: "live-test",
			request: {
				objective,
				profile: "owner_interface",
				reasoning_backend: "codex",
				fields: {},
			},
			state: "QUEUED",
			notBefore: now,
			deadline: new Date(now.getTime() + 300_000),
		})
		.onConflictDoNothing()
		.returning();
	if (!task) return;
	await recordState(tx, task, "AUTHENTICATED_OWNER_REQUEST");
	await tx.insert(outbox).values({
		taskId: task.id,
		operationKey: `task:${task.id}:owner-reasoning`,
		type: "OWNER_REASONING",
		startAfter: now,
	});
	return task.id;
}

export class OwnerReasoningTasks {
	constructor(private readonly db: Database) {}

	claim(id: string) {
		return this.db.transaction(async (tx) => {
			const [task] = await tx
				.select()
				.from(tasks)
				.where(eq(tasks.id, id))
				.for("update");
			if (task?.actorId !== "inbound-owner" || terminal(task.state)) return;
			const expired = task.deadline <= new Date();
			if (expired || task.state === "RUNNING") {
				const [updated] = await tx
					.update(tasks)
					.set({
						state: "FAILED",
						revision: task.revision + 1,
						result: result(
							"UNKNOWN",
							expired
								? "The owner request expired."
								: "The prior reasoning turn outcome is unknown.",
						),
					})
					.where(eq(tasks.id, id))
					.returning();
				await recordState(
					tx,
					updated,
					expired ? "DEADLINE_EXPIRED" : "OWNER_REASONING_INTERRUPTED",
				);
				return;
			}
			if (task.state !== "QUEUED") return;
			const [updated] = await tx
				.update(tasks)
				.set({ state: "RUNNING", revision: task.revision + 1 })
				.where(eq(tasks.id, id))
				.returning();
			await recordState(tx, updated, "OWNER_REASONING_STARTED");
			return updated;
		});
	}

	async finish(id: string, answer?: string) {
		await this.db.transaction(async (tx) => {
			const [updated] = await tx
				.update(tasks)
				.set({
					state: answer ? "COMPLETED" : "FAILED",
					revision: sql`${tasks.revision} + 1`,
					result: answer
						? result("SUCCESS", answer)
						: result(
								"UNKNOWN",
								"The isolated reasoning request did not return an answer.",
							),
				})
				.where(
					and(
						eq(tasks.id, id),
						eq(tasks.actorId, "inbound-owner"),
						eq(tasks.state, "RUNNING"),
						eq(tasks.cancellationRequested, false),
					),
				)
				.returning();
			if (updated)
				await recordState(
					tx,
					updated,
					answer ? "OWNER_REASONING_COMPLETED" : "OWNER_REASONING_UNAVAILABLE",
				);
		});
	}
}
