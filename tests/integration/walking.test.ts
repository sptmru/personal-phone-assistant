import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
	PostgreSqlContainer,
	type StartedPostgreSqlContainer,
} from "@testcontainers/postgresql";
import { eq } from "drizzle-orm";
import { PgBoss } from "pg-boss";
import pino from "pino";
import { afterAll, beforeAll, expect, test } from "vitest";
import { buildApi } from "../../apps/api/src/app.js";
import baseline from "../../docs/contracts/legacy-mcp/fixtures.json";
import { connect } from "../../packages/persistence/src/db.js";
import {
	migrateDatabase,
	startQueueWorker,
	taskQueue,
} from "../../packages/persistence/src/queue.js";
import {
	outbox,
	taskEvents,
	tasks,
} from "../../packages/persistence/src/schema.js";
import { readConfig } from "../../packages/shared-kernel/src/config.js";

const writer = "synthetic-writer-token-on-loopback-only";
const reader = "synthetic-reader-token-on-loopback-only";
const approval = randomBytes(32).toString("base64url");
const target = "+12025550144";
const logger = pino({ level: "silent" });
let container: StartedPostgreSqlContainer;
let db: ReturnType<typeof connect>;
let url: string;

const config = () =>
	readConfig({
		DATABASE_URL: url,
		APP_MODE: "local-test",
		LOG_LEVEL: "silent",
		ENABLE_OUTBOUND: "true",
		OUTBOUND_ALLOWED_NUMBERS: JSON.stringify([target]),
		MCP_PUBLIC_URL: "https://phase1.example.test/mcp",
		MCP_OAUTH_APPROVAL_HASH: createHash("sha256")
			.update(approval)
			.digest("hex"),
		MCP_CLIENTS: JSON.stringify([
			{
				id: "fixture-writer",
				token: writer,
				scopes: ["calls:read", "calls:write"],
			},
			{ id: "fixture-reader", token: reader, scopes: ["calls:read"] },
		]),
	});
const headers = (key = writer) => ({
	authorization: `Bearer ${key}`,
	"content-type": "application/json",
});
const legacyArgs = () => ({
	targetNumber: target,
	objective: "Check the synthetic order.",
	successCriteria: ["Order fixture verified"],
	authority: { permittedActions: ["Ask about the synthetic order"] },
	idempotencyKey: randomUUID(),
});

beforeAll(async () => {
	container = await new PostgreSqlContainer("postgres:16-alpine")
		.withDatabase("ppa_test")
		.withUsername("ppa_test")
		.withPassword("synthetic-local-db")
		.start();
	url = container.getConnectionUri();
	db = connect(url);
	await migrateDatabase(url);
	await migrateDatabase(url);
});
afterAll(async () => {
	await db?.close();
	await container?.stop();
});

async function connectMcp(base: string, key: string) {
	const client = new Client({ name: "v2-contract-fixture", version: "1" });
	await client.connect(
		new StreamableHTTPClientTransport(new URL("/mcp", base), {
			requestInit: { headers: headers(key) },
		}),
	);
	return client;
}

async function awaitState(id: string, state: string) {
	const deadline = Date.now() + 10_000;
	while (Date.now() < deadline) {
		const [row] = await db.db.select().from(tasks).where(eq(tasks.id, id));
		if (row?.state === state) return row;
		await delay(50);
	}
	throw new Error(`Timed out observing task state ${state}`);
}

test("legacy MCP shape and durable work survive API disconnect and worker restart", async () => {
	const first = await buildApi(db.db, config());
	const base = await first.listen({ host: "127.0.0.1", port: 0 });
	const client = await connectMcp(base, writer);
	const args = legacyArgs();
	let id = "";
	try {
		const { tools } = await client.listTools();
		expect(tools.slice(0, 6)).toEqual(baseline.toolsList.tools);
		const reply = await client.callTool({
			name: "create_call_task",
			arguments: args,
		});
		expect(reply.isError).toBe(false);
		const structured = reply.structuredContent as {
			taskId: string;
			state: string;
		};
		expect(structured.state).toBe("queued");
		id = structured.taskId;
		expect(
			await client.callTool({ name: "create_call_task", arguments: args }),
		).toEqual(reply);
		const conflict = await client.callTool({
			name: "create_call_task",
			arguments: { ...args, objective: "Different" },
		});
		expect(conflict.structuredContent).toEqual(
			baseline.results.conflict.structuredContent,
		);
	} finally {
		await client.close();
		await first.close();
	}
	expect(
		(await db.db.select().from(outbox).where(eq(outbox.taskId, id)))[0]
			.dispatchedAt,
	).toBeNull();
	const api = await buildApi(db.db, config());
	const worker = await startQueueWorker(url, db.db, logger, true);
	try {
		const finished = await awaitState(id, "COMPLETED");
		expect(finished.result?.outcome).toBe("UNKNOWN");
		const response = await api.inject({
			method: "GET",
			url: `/v2/tasks/${id}`,
			headers: headers(reader),
		});
		expect(response.json()).toMatchObject({
			task_id: id,
			status: "COMPLETED",
			outcome: "UNKNOWN",
		});
		expect(
			(await api.inject({ method: "GET", url: "/readyz" })).statusCode,
		).toBe(200);
	} finally {
		await worker.stop();
		await api.close();
	}

	const replay = new PgBoss({
		connectionString: url,
		migrate: false,
		schedule: false,
	});
	await replay.start();
	const next = await startQueueWorker(url, db.db, logger, true);
	try {
		const replayId = await replay.send(taskQueue, {
			taskId: id,
			operationKey: `task:${id}:execute`,
		});
		assert(replayId);
		await expect
			.poll(async () => (await replay.getJobById(taskQueue, replayId))?.state)
			.toBe("completed");
		const events = await db.db
			.select()
			.from(taskEvents)
			.where(eq(taskEvents.taskId, id));
		expect(events.filter((event) => event.state === "RUNNING")).toHaveLength(1);
		expect(events.filter((event) => event.state === "COMPLETED")).toHaveLength(
			1,
		);
	} finally {
		await next.stop();
		await replay.stop();
	}
});

test("REST enforces scope, serializes duplicate create and preserves queued cancellation", async () => {
	const api = await buildApi(db.db, config());
	const payload = {
		objective: "Inspect one fixture",
		contacts: [{ phone: target }],
		constraints: {
			not_before: new Date(Date.now() + 30_000).toISOString(),
		},
	};
	const idem = randomUUID();
	const post = {
		method: "POST" as const,
		url: "/v2/tasks",
		payload,
		headers: { ...headers(), "idempotency-key": idem },
	};
	try {
		expect((await api.inject({ ...post, headers: {} })).statusCode).toBe(401);
		expect(
			(await api.inject({ ...post, headers: headers(reader) })).statusCode,
		).toBe(403);
		const concurrent = await Promise.all([api.inject(post), api.inject(post)]);
		expect(concurrent.every((response) => response.statusCode === 202)).toBe(
			true,
		);
		expect(concurrent[0].json()).toEqual(concurrent[1].json());
		const { task_id: id } = concurrent[0].json();
		expect(
			await db.db.select().from(outbox).where(eq(outbox.taskId, id)),
		).toHaveLength(1);
		const cancelled = await api.inject({
			method: "POST",
			url: `/v2/tasks/${id}/cancel`,
			headers: { authorization: `Bearer ${writer}` },
		});
		expect(cancelled.json()).toMatchObject({
			status: "CANCELLED",
			cancellation_requested: true,
		});
		expect(
			(
				await api.inject({
					method: "POST",
					url: `/v2/tasks/${id}/cancel`,
					headers: { authorization: `Bearer ${writer}` },
				})
			).json(),
		).toEqual(cancelled.json());
		const list = await api.inject({
			method: "GET",
			url: "/v2/tasks?limit=1",
			headers: headers(reader),
		});
		expect(list.json().items).toHaveLength(1);
		expect(list.json().next_cursor).toBeTruthy();
	} finally {
		await api.close();
	}
});

test("built-in ChatGPT OAuth uses resource discovery, approval, PKCE, refresh and revocation", async () => {
	const api = await buildApi(db.db, config());
	const base = await api.listen({ host: "127.0.0.1", port: 0 });
	const resource = config().MCP_PUBLIC_URL;
	assert.ok(resource);
	const redirect = "https://chatgpt.com/connector_platform_oauth_redirect";
	const form = (
		path: string,
		body: Record<string, string>,
		extra?: Record<string, string>,
	) =>
		fetch(new URL(path, base), {
			method: "POST",
			body: new URLSearchParams(body),
			redirect: "manual",
			headers: extra,
		});
	try {
		const noToken = await fetch(new URL("/mcp", base));
		expect(noToken.headers.get("www-authenticate")).toBe(
			baseline.http.unauthenticated.challenge,
		);
		const resourceDoc = await fetch(
			new URL("/.well-known/oauth-protected-resource/mcp", base),
		);
		expect(await resourceDoc.json()).toEqual(baseline.http.resourceMetadata);
		const issuer = await fetch(
			new URL("/.well-known/oauth-authorization-server", base),
		);
		expect(await issuer.json()).toEqual(baseline.http.issuerMetadata);
		const registration = await fetch(new URL("/register", base), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				redirect_uris: [redirect],
				token_endpoint_auth_method: "client_secret_post",
			}),
		});
		expect(registration.status).toBe(201);
		const { client_id, client_secret } = await registration.json();
		const verifier = randomBytes(32).toString("base64url");
		const challenge = createHash("sha256").update(verifier).digest("base64url");
		const authorize = new URL("/authorize", base);
		authorize.search = new URLSearchParams({
			client_id,
			response_type: "code",
			redirect_uri: redirect,
			code_challenge_method: "S256",
			code_challenge: challenge,
			scope: "calls:read",
			resource,
		}).toString();
		const approvalForm = await fetch(authorize, { redirect: "manual" });
		expect(approvalForm.status).toBe(200);
		const nonce = /name="request" value="([^"]+)"/.exec(
			await approvalForm.text(),
		)?.[1];
		assert.ok(nonce);
		const approved = await form(
			"/oauth/approve",
			{ request: nonce, password: approval },
			{ origin: "null" },
		);
		expect(approved.status).toBe(303);
		const location = approved.headers.get("location");
		assert.ok(location);
		const code = new URL(location).searchParams.get("code");
		assert.ok(code);
		const grant = {
			grant_type: "authorization_code",
			client_id,
			client_secret,
			code,
			redirect_uri: redirect,
			resource,
		};
		expect(
			(
				await form("/token", {
					...grant,
					code_verifier: randomBytes(32).toString("base64url"),
				})
			).status,
		).toBe(400);
		const authorized = await form("/token", {
			...grant,
			code_verifier: verifier,
		});
		expect(authorized.status).toBe(200);
		const first = await authorized.json();
		expect(first.scope).toBe("calls:read");
		expect(
			(await form("/token", { ...grant, code_verifier: verifier })).status,
		).toBe(400);
		const client = await connectMcp(base, first.access_token);
		try {
			expect(
				(await client.callTool({ name: "list_call_tasks", arguments: {} }))
					.isError,
			).toBe(false);
			expect(
				(
					await client.callTool({
						name: "create_call_task",
						arguments: legacyArgs(),
					})
				).structuredContent,
			).toEqual(baseline.results.readOnlyCreate.structuredContent);
		} finally {
			await client.close();
		}
		const refresh = {
			grant_type: "refresh_token",
			client_id,
			client_secret,
			refresh_token: first.refresh_token,
			resource,
		};
		const refreshed = await form("/token", refresh);
		expect(refreshed.status).toBe(200);
		const next = await refreshed.json();
		expect(next.refresh_token).not.toBe(first.refresh_token);
		expect((await form("/token", refresh)).status).toBe(400);
		expect(
			(
				await form("/revoke", {
					client_id,
					client_secret,
					token: next.access_token,
				})
			).status,
		).toBe(200);
		expect(
			(
				await fetch(new URL("/mcp", base), {
					headers: headers(next.access_token),
				})
			).status,
		).toBe(401);
	} finally {
		await api.close();
	}
});
