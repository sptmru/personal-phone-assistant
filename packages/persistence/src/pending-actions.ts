import { and, eq, inArray, lte } from "drizzle-orm";
import {
	AppError,
	type Actor,
	requireScope,
} from "../../shared-kernel/src/errors.js";
import { approvalJobKey } from "../../task-management/src/pending-action.js";
import { result, terminal } from "../../task-management/src/task.js";
import type { Database, Transaction } from "./db.js";
import { outbox, pendingActions, tasks } from "./schema.js";
import { recordState } from "./task-store.js";

type Action = typeof pendingActions.$inferSelect;
type Task = typeof tasks.$inferSelect;

async function abandon(
	tx: Transaction,
	task: Task,
	action: Action,
	state: "REJECTED" | "EXPIRED",
	now: Date,
) {
	const [updated] = await tx
		.update(pendingActions)
		.set({ state, decidedAt: now })
		.where(eq(pendingActions.id, action.id))
		.returning();
	if (!terminal(task.state)) {
		const [stopped] = await tx
			.update(tasks)
			.set({
				state: "FAILED",
				revision: task.revision + 1,
				result:
					task.result ??
					result(
						"UNKNOWN",
						state === "EXPIRED"
							? "The call approval expired."
							: "The requested call was declined.",
					),
			})
			.where(eq(tasks.id, task.id))
			.returning();
		await recordState(tx, stopped, `DIAL_APPROVAL_${state}`);
	}
	return updated;
}

export class PendingActions {
	constructor(private readonly db: Database) {}

	async list(actor: Actor, taskId: string) {
		requireScope(actor, "calls:read");
		const [task] = await this.db
			.select()
			.from(tasks)
			.where(eq(tasks.id, taskId));
		if (task?.actorId !== actor.id)
			throw new AppError("TASK_NOT_FOUND", 404, "Call Task not found.");
		return this.db
			.select()
			.from(pendingActions)
			.where(eq(pendingActions.taskId, taskId))
			.orderBy(pendingActions.createdAt);
	}

	decide(
		actor: Actor,
		taskId: string,
		actionId: string,
		decision: "approve" | "reject",
	) {
		requireScope(actor, "calls:write");
		return this.db.transaction(async (tx) => {
			const [task] = await tx
				.select()
				.from(tasks)
				.where(eq(tasks.id, taskId))
				.for("update");
			if (task?.actorId !== actor.id)
				throw new AppError("TASK_NOT_FOUND", 404, "Call Task not found.");
			const [action] = await tx
				.select()
				.from(pendingActions)
				.where(
					and(
						eq(pendingActions.taskId, taskId),
						eq(pendingActions.id, actionId),
					),
				)
				.for("update");
			if (!action)
				throw new AppError(
					"ACTION_NOT_FOUND",
					404,
					"Pending action not found.",
				);
			if (
				(decision === "approve" &&
					(action.state === "APPROVED" || action.state === "CONSUMED")) ||
				(decision === "reject" && action.state === "REJECTED")
			)
				return action;
			if (
				action.state !== "PENDING" ||
				task.state !== "WAITING_USER" ||
				task.cancellationRequested
			) {
				throw new AppError(
					"ACTION_NOT_PENDING",
					409,
					"The pending action can no longer be decided.",
				);
			}
			const now = new Date();
			if (action.expiresAt <= now)
				return abandon(tx, task, action, "EXPIRED", now);
			if (decision === "reject")
				return abandon(tx, task, action, "REJECTED", now);
			const [approved] = await tx
				.update(pendingActions)
				.set({ state: "APPROVED", decidedAt: now })
				.where(eq(pendingActions.id, actionId))
				.returning();
			const [resumed] = await tx
				.update(tasks)
				.set({ state: "QUEUED", revision: task.revision + 1 })
				.where(eq(tasks.id, taskId))
				.returning();
			await recordState(tx, resumed, "DIAL_APPROVAL_APPROVED");
			await tx
				.insert(outbox)
				.values({
					taskId,
					type: "LIVE_OUTBOUND",
					operationKey: approvalJobKey(taskId, actionId),
					startAfter: now,
				});
			return approved;
		});
	}

	async expire(now: Date) {
		const candidates = await this.db
			.select({ id: pendingActions.id, taskId: pendingActions.taskId })
			.from(pendingActions)
			.where(
				and(
					inArray(pendingActions.state, ["PENDING", "APPROVED"]),
					lte(pendingActions.expiresAt, now),
				),
			)
			.limit(25);
		for (const candidate of candidates) {
			await this.db.transaction(async (tx) => {
				const [task] = await tx
					.select()
					.from(tasks)
					.where(eq(tasks.id, candidate.taskId))
					.for("update");
				const [action] = await tx
					.select()
					.from(pendingActions)
					.where(eq(pendingActions.id, candidate.id))
					.for("update");
				if (
					task &&
					action &&
					(action.state === "PENDING" || action.state === "APPROVED") &&
					action.expiresAt <= now
				) {
					await abandon(tx, task, action, "EXPIRED", now);
				}
			});
		}
	}
}
