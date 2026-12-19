import { z } from "zod";
import { connect } from "../../../packages/persistence/src/db.js";
import { OutboundStore } from "../../../packages/persistence/src/outbound-store.js";
import { readConfig } from "../../../packages/shared-kernel/src/config.js";

const command = z.union([
	z.tuple([z.literal("list")]),
	z.tuple([
		z.literal("confirm-ended"),
		z.uuid(),
		z.enum(["provider-finalization", "carrier-cdr"]),
		z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
	]),
]);

const args = command.safeParse(process.argv.slice(2));
if (!args.success) {
	process.stderr.write(
		"Usage: reconcile-outbound list | confirm-ended TASK_ID provider-finalization|carrier-cdr EVIDENCE_REFERENCE\n",
	);
	process.exitCode = 2;
} else {
	const database = connect(readConfig().DATABASE_URL);
	try {
		const store = new OutboundStore(database.db);
		if (args.data[0] === "list") {
			process.stdout.write(
				`${JSON.stringify(await store.unresolved(), null, 2)}\n`,
			);
		} else {
			const [, taskId, source, reference] = args.data;
			if (await store.reconcileEnded(taskId, { source, reference })) {
				process.stdout.write("Confirmed inactive call; capacity released.\n");
			} else {
				process.stderr.write(
					"No unresolved outbound operation matched that task.\n",
				);
				process.exitCode = 1;
			}
		}
	} catch {
		process.stderr.write("Outbound reconciliation failed.\n");
		process.exitCode = 1;
	} finally {
		await database.close();
	}
}
