import { z } from "zod";
import { connect } from "../../../packages/persistence/src/db.js";
import { Retention } from "../../../packages/persistence/src/retention.js";
import { readConfig } from "../../../packages/shared-kernel/src/config.js";

const args = z
	.tuple([z.literal("--confirm-delete"), z.uuid()])
	.safeParse(process.argv.slice(2));
if (!args.success) {
	process.stderr.write("Usage: delete-task-content --confirm-delete TASK_ID\n");
	process.exitCode = 2;
} else {
	const database = connect(readConfig().DATABASE_URL);
	try {
		const state = await new Retention(database.db).deleteTask(args.data[1]);
		process.stdout.write(`${state}\n`);
		if (state !== "deleted") process.exitCode = 1;
	} catch {
		process.stderr.write("Task content deletion failed\n");
		process.exitCode = 1;
	} finally {
		await database.close();
	}
}
