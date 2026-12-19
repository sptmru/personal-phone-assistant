import { readConfig } from "../../shared-kernel/src/config.js";
import { migrateDatabase } from "./queue.js";

try {
	await migrateDatabase(readConfig().DATABASE_URL);
	process.stdout.write("Database migrations and task queue verified\n");
} catch (error) {
	process.stderr.write(
		`Database migration failed (${error instanceof Error ? error.name : "unknown"})\n`,
	);
	process.exitCode = 1;
}
