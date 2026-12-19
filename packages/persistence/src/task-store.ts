import { and, desc, eq, lt, or, sql } from "drizzle-orm";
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
import { callAttempts, outbox, taskEvents, tasks } from "./schema.js";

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
				type: mode === "live-test" ? "LIVE_OUTBOUND" : "TASK_EXECUTE",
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
				task.mode === "live-test" && task.state === "RUNNING"
					? "Task cancelled. Call termination is pending."
					: "Cancellation completed.",
				task.mode === "live-test" && task.state === "RUNNING"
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
			await recordState(tx, updated, "CANCEL_REQUESTED");
			return updated;
		});
	}
}
