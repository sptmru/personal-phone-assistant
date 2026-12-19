import { connect } from "../../../packages/persistence/src/db.js";
import { readConfig } from "../../../packages/shared-kernel/src/config.js";
import { buildApi } from "./app.js";

const config = readConfig();
const database = connect(config.DATABASE_URL);
try {
	const app = await buildApi(database.db, config);
	app.addHook("onClose", database.close);
	await app.listen({ host: config.HTTP_HOST, port: config.HTTP_PORT });
	const stop = () => {
		void app.close().catch(() => {
			process.exitCode = 1;
		});
	};
	process.once("SIGTERM", stop);
	process.once("SIGINT", stop);
} catch (error) {
	process.stderr.write(
		`API startup failed (${error instanceof Error ? error.name : "unknown"})\n`,
	);
	await database.close();
	process.exitCode = 1;
}
