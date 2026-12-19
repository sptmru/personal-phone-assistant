import { z } from "zod";
import { connect } from "../../../packages/persistence/src/db.js";
import { InboundStore } from "../../../packages/persistence/src/inbound-store.js";
import { readConfig } from "../../../packages/shared-kernel/src/config.js";

const args = z
	.union([
		z.tuple([z.literal("list")]),
		z.tuple([
			z.literal("confirm-ended"),
			z.string().regex(/^[A-Za-z0-9_-]{1,256}$/),
			z.enum(["provider-finalization", "carrier-cdr"]),
			z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
		]),
	])
	.safeParse(process.argv.slice(2));
if (!args.success) {
	process.stderr.write(
		"Usage: reconcile-inbound list | confirm-ended SESSION_ID provider-finalization|carrier-cdr EVIDENCE_REFERENCE\n",
	);
	process.exitCode = 2;
} else {
	const database = connect(readConfig().DATABASE_URL);
	try {
		const store = new InboundStore(database.db);
		if (args.data[0] === "list")
			process.stdout.write(
				`${JSON.stringify(await store.unresolved(), null, 2)}\n`,
			);
		else {
			const [, sessionId, source, reference] = args.data;
			const confirmed = await store.confirmEnded(sessionId, {
				source,
				reference,
			});
			process.stdout.write(
				confirmed
					? "Confirmed inactive call; capacity released.\n"
					: "No expired active inbound session matched.\n",
			);
			if (!confirmed) process.exitCode = 1;
		}
	} catch {
		process.stderr.write("Inbound reconciliation failed\n");
		process.exitCode = 1;
	} finally {
		await database.close();
	}
}
