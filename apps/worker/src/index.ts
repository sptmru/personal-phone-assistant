import pino from "pino";
import { connect } from "../../../packages/persistence/src/db.js";
import { startQueueWorker } from "../../../packages/persistence/src/queue.js";
import { readConfig } from "../../../packages/shared-kernel/src/config.js";

const config = readConfig();
const logger = pino({ level: config.LOG_LEVEL });
const database = connect(config.DATABASE_URL);
try {
	const worker = await startQueueWorker(
		config.DATABASE_URL,
		database.db,
		logger,
		config.APP_MODE === "local-test",
	);
	let stopping = false;
	const stop = async () => {
		if (stopping) return;
		stopping = true;
		try {
			await worker.stop();
		} catch {
			logger.error("Worker shutdown failed");
			process.exitCode = 1;
		} finally {
			await database.close();
		}
	};
	process.once("SIGTERM", () => {
		void stop();
	});
	process.once("SIGINT", () => {
		void stop();
	});
} catch (error) {
	logger.error(
		{ errorType: error instanceof Error ? error.name : "unknown" },
		"Worker startup failed",
	);
	await database.close();
	process.exitCode = 1;
}
