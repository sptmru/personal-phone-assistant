import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { terminal } from "../../task-management/src/task.js";
import type { Database } from "./db.js";
import {
	callAttempts,
	inbox,
	inboundCalls,
	operations,
	tasks,
} from "./schema.js";

export class Retention {
	constructor(private readonly db: Database) {}

	async pruneEvents(before: Date) {
		await this.db.execute(sql`
			delete from ${inbox} where (provider, event_key) in (
				select provider, event_key from ${inbox}
				where received_at < ${before.toISOString()}::timestamptz
				  and provider in ('openai-live', 'openai-live-inbound')
				order by received_at limit 1000 for update skip locked
			)`);
	}

	deleteTask(taskId: string) {
		return this.db.transaction(async (tx) => {
			const [task] = await tx
				.select({ state: tasks.state })
				.from(tasks)
				.where(eq(tasks.id, taskId))
				.for("update");
			if (!task) return "not-found";
			if (!terminal(task.state)) return "active";
			const [outbound] = await tx
				.select({ key: operations.key })
				.from(operations)
				.where(
					and(eq(operations.taskId, taskId), isNotNull(operations.activeSlot)),
				)
				.limit(1);
			const [inbound] = await tx
				.select({ id: inboundCalls.sessionId })
				.from(inboundCalls)
				.where(
					and(
						eq(inboundCalls.taskId, taskId),
						isNotNull(inboundCalls.activeSlot),
					),
				)
				.limit(1);
			if (outbound || inbound) return "active";
			const {
				rows: [job],
			} = await tx.execute<{ active: boolean }>(sql`
				select exists(select 1 from pgboss.job where data->>'taskId' = ${taskId} and state = 'active') active`);
			if (job.active) return "active";
			const calls = await tx
				.select({ id: callAttempts.id })
				.from(callAttempts)
				.where(eq(callAttempts.taskId, taskId));
			if (calls.length)
				await tx.delete(inbox).where(
					and(
						inArray(inbox.provider, ["openai-live", "operator"]),
						inArray(
							sql<string>`${inbox.observation}->>'attemptId'`,
							calls.map(({ id }) => id),
						),
					),
				);
			// Retain the opaque SIP decision key so delayed deliveries cannot claim it again.
			await tx
				.update(inboundCalls)
				.set({
					caller: null,
					did: null,
					trunk: null,
					segments: null,
					ownerVerifiedAt: null,
					taskId: null,
				})
				.where(eq(inboundCalls.taskId, taskId));
			await tx.delete(tasks).where(eq(tasks.id, taskId));
			return "deleted";
		});
	}
}
