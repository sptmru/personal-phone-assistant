import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema.js";

export function connect(url: string) {
	const pool = new pg.Pool({
		connectionString: url,
		connectionTimeoutMillis: 5_000,
		statement_timeout: 8_000,
	});
	pool.on("error", () =>
		process.stderr.write("Idle database connection failed\n"),
	);
	return { db: drizzle(pool, { schema }), close: () => pool.end() };
}
export type Database = ReturnType<typeof connect>["db"];
export type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
