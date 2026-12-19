import { randomUUID } from "node:crypto";
import { eq, isNull, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { fromDrizzle, PgBoss } from "pg-boss";
import { resolve } from "node:path";
import type { Logger } from "pino";
import { result, terminal } from "../../task-management/src/task.js";
import { connect, type Database } from "./db.js";
import { outbox, tasks, workers } from "./schema.js";
import { recordState } from "./task-store.js";

export const taskQueue = "task-execution";
type TaskJob = { taskId: string; operationKey: string };

export async function migrateDatabase(url: string) {
	const database = connect(url);
	const queue = new PgBoss({
		connectionString: url,
		supervise: false,
		schedule: false,
	});
	queue.on("error", () =>
		process.stderr.write("Queue migration connection failed\n"),
	);
	try {
		await migrate(database.db, {
			migrationsFolder: resolve("packages/persistence/migrations"),
		});
		await queue.start();
		await queue.createQueue(taskQueue, {
			retryLimit: 5,
			retryBackoff: true,
			retryDelay: 1,
		});
	} finally {
		await queue.stop();
		await database.close();
	}
}

export async function dispatchOutbox(db: Database, queue: PgBoss) {
	return db.transaction(async (tx) => {
		const records = await tx
			.select()
			.from(outbox)
			.where(isNull(outbox.dispatchedAt))
			.orderBy(outbox.createdAt, outbox.id)
			.limit(25)
			.for("update", { skipLocked: true });
		for (const record of records) {
			const job = await queue.send(
				taskQueue,
				{
					taskId: record.taskId,
					operationKey: record.operationKey,
				} satisfies TaskJob,
				{
					startAfter: record.startAfter,
					id: record.id,
					db: fromDrizzle(tx, sql),
				},
			);
			if (!job) throw new Error("Queue did not accept the outbox operation");
			await tx
				.update(outbox)
				.set({ dispatchedAt: new Date() })
				.where(eq(outbox.id, record.id));
		}
		return records.length;
	});
}

async function completeLocalTask(db: Database, job: TaskJob) {
	if (job.operationKey !== `task:${job.taskId}:execute`)
		throw new Error("Invalid task execution operation");
	await db.transaction(async (tx) => {
		const [task] = await tx
			.select()
			.from(tasks)
			.where(eq(tasks.id, job.taskId))
			.for("update");
		if (!task || terminal(task.state) || task.cancellationRequested) return;
		const expired = task.deadline <= new Date();
		if (!expired)
			await recordState(
				tx,
				{ ...task, state: "RUNNING" },
				"LOCAL_TEST_JOB_STARTED",
			);
		const [updated] = await tx
			.update(tasks)
			.set({
				state: expired ? "FAILED" : "COMPLETED",
				revision: task.revision + (expired ? 1 : 2),
				result: expired
					? result("UNKNOWN", "The task expired before execution.")
					: result(
							"UNKNOWN",
							"The task was processed by the local test worker.",
							["LOCAL_TEST_NO_TELEPHONY"],
						),
			})
			.where(eq(tasks.id, job.taskId))
			.returning();
		await recordState(
			tx,
			updated,
			expired ? "DEADLINE_EXPIRED" : "LOCAL_TEST_JOB_COMPLETED",
		);
	});
}

export async function startQueueWorker(
	url: string,
	db: Database,
	logger: Logger,
	localTest: boolean,
) {
	const queue = new PgBoss({
		connectionString: url,
		migrate: false,
		schedule: false,
	});
	queue.on("error", (error: Error) =>
		logger.error({ errorType: error.name }, "Queue error"),
	);
	await queue.start();
	const workerId = randomUUID();
	let busy: Promise<void> | undefined;
	async function pump() {
		if (busy) return busy;
		busy = (async () => {
			await dispatchOutbox(db, queue);
			if (localTest) {
				await db
					.insert(workers)
					.values({ id: workerId, heartbeatAt: new Date() })
					.onConflictDoUpdate({
						target: workers.id,
						set: { heartbeatAt: new Date() },
					});
			}
		})();
		try {
			await busy;
		} finally {
			busy = undefined;
		}
	}
	try {
		if (localTest) {
			await queue.work<TaskJob>(
				taskQueue,
				{ pollingIntervalSeconds: 0.5 },
				async (jobs) => {
					for (const job of jobs) await completeLocalTask(db, job.data);
				},
			);
		}
		await pump();
	} catch (error) {
		await queue.stop();
		throw error;
	}
	const interval = setInterval(() => {
		void pump().catch(() => logger.error("Task dispatch or heartbeat failed"));
	}, 500);
	logger.info({ localTest }, "Task queue worker started");
	return {
		async stop() {
			clearInterval(interval);
			await busy?.catch(() => undefined);
			await queue.stop();
			await db.delete(workers).where(eq(workers.id, workerId));
		},
	};
}
