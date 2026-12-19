import pino from "pino";
import { connect } from "../../../packages/persistence/src/db.js";
import { OwnerReasoningTasks } from "../../../packages/persistence/src/task-store.js";
import { InboundStore } from "../../../packages/persistence/src/inbound-store.js";
import { LiveCallControl } from "../../../packages/telephony/src/openai-live.js";
import { OutboundStore } from "../../../packages/persistence/src/outbound-store.js";
import { startQueueWorker } from "../../../packages/persistence/src/queue.js";
import { readConfig } from "../../../packages/shared-kernel/src/config.js";
import { isolatedCodex, liveConfig } from "./live-config.js";
import { inboundOwnerConfig } from "./inbound-owner-config.js";
import { LiveInboundWorker } from "./live-inbound.js";
import { LiveOutboundWorker } from "./live-outbound.js";

const config = readConfig();
const logger = pino({ level: config.LOG_LEVEL });
const database = connect(config.DATABASE_URL);
try {
	const live = liveConfig(config);
	const owner = await inboundOwnerConfig(config);
	const ownerBackend = config.ENABLE_OWNER_REASONING
		? isolatedCodex()
		: undefined;
	await ownerBackend?.checkReady();
	await live?.backends.codex?.checkReady();
	const worker = await startQueueWorker(
		config.DATABASE_URL,
		database.db,
		logger,
		config.APP_MODE === "local-test",
		live &&
			new LiveOutboundWorker(
				new OutboundStore(database.db),
				live.provider,
				live.limits,
				logger,
				live.backends,
			),
		config.OPENAI_INBOUND_API_KEY
			? new LiveInboundWorker(
					new InboundStore(database.db),
					new LiveCallControl({
						apiKey: config.OPENAI_INBOUND_API_KEY,
						projectId: config.OPENAI_PROJECT_ID,
					}),
					config.ENABLE_INBOUND,
					logger,
					owner,
					ownerBackend
						? {
								tasks: new OwnerReasoningTasks(database.db),
								backend: ownerBackend,
							}
						: undefined,
				)
			: undefined,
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
