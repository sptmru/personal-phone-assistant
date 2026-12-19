import assert from "node:assert/strict";
import { once } from "node:events";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
	PostgreSqlContainer,
	type StartedPostgreSqlContainer,
} from "@testcontainers/postgresql";
import { eq, sql } from "drizzle-orm";
import { PgBoss } from "pg-boss";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { buildApi } from "../../apps/api/src/app.js";
import { liveConfig } from "../../apps/worker/src/live-config.js";
import { LiveOutboundWorker } from "../../apps/worker/src/live-outbound.js";
import { connect } from "../../packages/persistence/src/db.js";
import {
	type LiveLimits,
	OutboundStore,
} from "../../packages/persistence/src/outbound-store.js";
import {
	liveQueue,
	migrateDatabase,
	startQueueWorker,
} from "../../packages/persistence/src/queue.js";
import {
	callAttempts,
	delegations,
	operations,
	reasoningSessions,
	tasks,
} from "../../packages/persistence/src/schema.js";
import type {
	ReasoningBackend,
	ReasoningResult,
} from "../../packages/reasoning/src/reasoning.js";
import { readConfig } from "../../packages/shared-kernel/src/config.js";
import { OpenAiLive } from "../../packages/telephony/src/openai-live.js";
import type { OutboundTelephony } from "../../packages/telephony/src/outbound.js";

const number = "+12025550144";
const token = "outbound-fixture-token-on-loopback-only";
const sessionId = "live_fixture";
const headers = { Authorization: `Bearer ${token}` };
const logger = pino({ level: "silent" });
const limits: LiveLimits = {
	number,
	durationSeconds: 60,
	budgetCents: 500,
	reservationCents: 500,
};
let container: StartedPostgreSqlContainer;
let db: ReturnType<typeof connect>;
let url: string;

const config = (codex = false) =>
	readConfig({
		DATABASE_URL: url,
		APP_MODE: "live-test",
		ENABLE_OUTBOUND: "true",
		ENABLE_CODEX_REASONING: String(codex),
		OUTBOUND_ALLOWED_NUMBERS: JSON.stringify([number]),
		OUTBOUND_MAX_DURATION_SECONDS: "60",
		MCP_CLIENTS: JSON.stringify([
			{ id: "fixture", token, scopes: ["calls:read", "calls:write"] },
		]),
		LOG_LEVEL: "silent",
	});

beforeAll(async () => {
	container = await new PostgreSqlContainer("postgres:16-alpine").start();
	url = container.getConnectionUri();
	await migrateDatabase(url);
	db = connect(url);
});
beforeEach(async () => {
	await db.db.execute(
		sql`truncate table tasks, provider_inbox restart identity cascade`,
	);
});
afterAll(async () => {
	await db?.close();
	await container?.stop();
});

async function start(provider: OutboundTelephony) {
	const service = new LiveOutboundWorker(
		new OutboundStore(db.db),
		provider,
		limits,
		logger,
	);
	return startQueueWorker(url, db.db, logger, false, service);
}

async function create(api: Awaited<ReturnType<typeof buildApi>>) {
	const response = await api.inject({
		method: "POST",
		url: "/v2/tasks",
		headers,
		payload: {
			objective: "Discuss the fixture",
			contacts: [{ phone: number }],
		},
	});
	expect(response.statusCode).toBe(202);
	return response.json<{ task_id: string }>().task_id;
}

function state(id: string) {
	return expect.poll(
		async () =>
			(await db.db.select().from(tasks).where(eq(tasks.id, id)))[0]?.state,
		{ timeout: 8000 },
	);
}

test("the legacy MCP client drives the Live SIP contract and reads persisted evidence", async () => {
	const sideband = new WebSocketServer({ host: "127.0.0.1", port: 0 });
	await once(sideband, "listening");
	const address = sideband.address();
	assert(address && typeof address !== "string");
	const commentary = vi.fn();
	sideband.on("connection", (peer) => {
		const send = (type: string, event_id: string, extra = {}) =>
			peer.send(JSON.stringify({ type, event_id, ...extra }));
		peer.on("message", (value) => {
			commentary(JSON.parse(value.toString()));
			send("session.closed", "event-end", {
				session: { id: sessionId },
				reason: "remote_hangup",
				usage: { seconds: 12.5 },
			});
		});
		send("transport.ringing", "e-ring");
		send("transport.answered", "e-answered");
		send("session.input_transcript.delta", "e-transcript", {
			delta: "Fixture 123.",
			start_ms: 100,
			end_ms: 300,
		});
		send("session.input_transcript.delta", "e-transcript", {
			delta: "Duplicate.",
		});
		send("session.delegation.created", "e-delegate", {
			delegation: { id: "dlg_fixture", target: "client" },
		});
	});
	const http = vi.fn<typeof fetch>(async () =>
		Response.json(
			{
				session: { id: sessionId },
				transport: { type: "sip" },
			},
			{ status: 201 },
		),
	);
	const attach = vi.fn((socketUrl: string) => {
		expect(socketUrl).toBe(
			`wss://api.openai.com/v1/live/sessions/${sessionId}/attach`,
		);
		return new WebSocket(`ws://127.0.0.1:${address.port}`);
	});
	const provider = new OpenAiLive(
		{
			apiKey: "fixture-openai",
			projectId: "proj_fixture",
			callerNumber: "+12025550145",
			providerUrl: "sips:fixture.pstn.twilio.com",
			username: "fixture-user",
			password: "fixture-pass",
		},
		http,
		attach,
	);
	const api = await buildApi(db.db, config());
	const worker = await start(provider);
	const client = new Client({ name: "fixture", version: "1" });
	try {
		const address = await api.listen({ host: "127.0.0.1", port: 0 });
		await client.connect(
			new StreamableHTTPClientTransport(new URL(`${address}/mcp`), {
				requestInit: { headers },
			}),
		);
		const queued = await client.callTool({
			name: "create_call_task",
			arguments: {
				targetNumber: number,
				objective: "Discuss the fixture",
				successCriteria: ["An answer is given"],
				authority: { permittedActions: ["ask"] },
				idempotencyKey: "outbound-fixture",
			},
		});
		const id = queued.structuredContent?.taskId;
		assert(typeof id === "string");
		await state(id).toBe("COMPLETED");
		const result = await client.callTool({
			name: "get_call_result",
			arguments: { taskId: id },
		});
		expect(result.structuredContent).toMatchObject({
			outcome: "inconclusive",
			attemptCount: 1,
			attempts: [{ state: "ended", outcome: "answered" }],
		});
		const transcript = await client.callTool({
			name: "get_call_transcript",
			arguments: { taskId: id },
		});
		expect(transcript.structuredContent).toMatchObject({
			attempts: [
				{ segments: [{ text: "Fixture •••.", speaker: "recipient" }] },
			],
		});
		const [call] = await db.db
			.select()
			.from(callAttempts)
			.where(eq(callAttempts.taskId, id));
		const callTool = await client.callTool({
			name: "get_call_details",
			arguments: { task_id: id, call_id: call.id },
		});
		expect(callTool.structuredContent).toMatchObject({
			usage_seconds: 12.5,
			observation_gap: false,
			outcome: "UNKNOWN",
		});
		const segments = await api.inject({
			url: `/v2/tasks/${id}/calls/${call.id}/transcript`,
			headers,
		});
		expect(segments.json().items).toEqual([
			expect.objectContaining({ speaker: "user", start_ms: 100, end_ms: 300 }),
		]);
		expect(http).toHaveBeenCalledTimes(1);
		const [createUrl, request] = http.mock.calls[0];
		expect(createUrl).toBe("https://api.openai.com/v1/live/sessions");
		expect(request?.headers).toMatchObject({
			"OpenAI-Project": "proj_fixture",
		});
		expect(JSON.parse(String(request?.body))).toMatchObject({
			session: {
				store: false,
				model: "gpt-live-1.2",
				delegation: { type: "client" },
			},
			transport: {
				type: "sip",
				destination: number,
				trunk: {
					provider_url: "sips:fixture.pstn.twilio.com",
					auth: {
						type: "digest",
						username: "fixture-user",
						password: "fixture-pass",
					},
					audio_codec_preferences: ["PCMU", "PCMA"],
				},
			},
		});
		expect(commentary).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				type: "session.commentary.append",
				delegation_id: "dlg_fixture",
			}),
		);
		const second = await create(api);
		await state(second).toBe("FAILED");
		const refused = await api.inject({
			url: `/v2/tasks/${second}/result`,
			headers,
		});
		expect(refused.json().limitations).toEqual(["OUTBOUND_BUDGET_EXHAUSTED"]);
		expect(http).toHaveBeenCalledTimes(1);
	} finally {
		await client.close();
		await worker.stop();
		await api.close();
		await new Promise<void>((resolve) => sideband.close(() => resolve()));
	}
});

test("lost create response retains capacity and a completed replay cannot dial again", async () => {
	const createCall = vi.fn(async () => ({ status: "unknown" }) as const);
	const provider = { create: createCall, observe: vi.fn(), hangup: vi.fn() };
	const api = await buildApi(db.db, config());
	const first = await start(provider);
	let id: string;
	try {
		id = await create(api);
		await state(id).toBe("FAILED");
		expect(await db.db.select().from(operations)).toMatchObject([
			{ state: "UNKNOWN_OUTCOME", activeSlot: 1 },
		]);
	} finally {
		await first.stop();
	}
	const worker = await start(provider);
	const queue = new PgBoss({
		connectionString: url,
		migrate: false,
		schedule: false,
	});
	await queue.start();
	try {
		const duplicate = await queue.send(liveQueue, {
			taskId: id,
			operationKey: `task:${id}:execute`,
		});
		assert(duplicate);
		await expect
			.poll(async () => (await queue.getJobById(liveQueue, duplicate))?.state, {
				timeout: 8000,
			})
			.toBe("completed");
		const other = await create(api);
		await state(other).toBe("FAILED");
		expect(createCall).toHaveBeenCalledTimes(1);
		expect(provider.observe).not.toHaveBeenCalled();
		const store = new OutboundStore(db.db);
		expect(await store.unresolved()).toMatchObject([{ taskId: id }]);
		expect(
			await store.reconcileEnded(id, {
				source: "carrier-cdr",
				reference: "fixture",
			}),
		).toBe(true);
		expect(await store.unresolved()).toEqual([]);
		expect(await db.db.select().from(operations)).toMatchObject([
			{
				state: "RECONCILED",
				activeSlot: null,
				estimateCents: 500,
			},
		]);
		const exhausted = await create(api);
		await state(exhausted).toBe("FAILED");
		expect(createCall).toHaveBeenCalledTimes(1);
	} finally {
		await queue.stop();
		await worker.stop();
		await api.close();
	}
});

test("cancel during submission stops the late known session and preserves cancellation", async () => {
	const completion = Promise.withResolvers<{
		status: "accepted";
		sessionId: string;
	}>();
	const hung = Promise.withResolvers<void>();
	const provider: OutboundTelephony = {
		create: vi.fn(() => completion.promise),
		observe: async (_id, _signal, event) => {
			await hung.promise;
			await event({
				id: "closed-cancel",
				kind: "closed",
				reason: "close_requested",
				seconds: 0,
			});
		},
		hangup: vi.fn(async () => {
			hung.resolve();
			return true;
		}),
	};
	const api = await buildApi(db.db, config());
	const worker = await start(provider);
	try {
		const id = await create(api);
		await expect
			.poll(() => vi.mocked(provider.create).mock.calls.length, {
				timeout: 8000,
			})
			.toBe(1);
		const cancel = await api.inject({
			method: "POST",
			url: `/v2/tasks/${id}/cancel`,
			headers,
		});
		expect(cancel.json().status).toBe("CANCELLED");
		completion.resolve({ status: "accepted", sessionId });
		await expect
			.poll(async () => (await db.db.select().from(operations))[0]?.state, {
				timeout: 8000,
			})
			.toBe("RESOLVED");
		expect(provider.hangup).toHaveBeenCalledExactlyOnceWith(sessionId);
		await state(id).toBe("CANCELLED");
		const [call] = await db.db
			.select()
			.from(callAttempts)
			.where(eq(callAttempts.taskId, id));
		expect(call).toMatchObject({ state: "ended", usageSeconds: 0 });
	} finally {
		completion.resolve({ status: "accepted", sessionId });
		await worker.stop();
		await api.close();
	}
});

test("a worker restart reattaches an expired known operation without redial", async () => {
	const api = await buildApi(db.db, config());
	const store = new OutboundStore(db.db);
	const provider: OutboundTelephony = {
		create: vi.fn(),
		observe: vi.fn(async (_id, _signal, event) => {
			await event({ id: "answer-recovery", kind: "answered" });
			await event({
				id: "close-recovery",
				kind: "closed",
				reason: "remote_hangup",
				seconds: 2,
			});
		}),
		hangup: vi.fn(),
	};
	const taskId = await create(api);
	const prepared = await store.prepare(
		{ taskId, operationKey: `task:${taskId}:execute` },
		"crashed-worker",
		limits,
	);
	assert(prepared);
	await store.open(prepared.claim, sessionId);
	await db.db
		.update(operations)
		.set({ leaseUntil: new Date(0) })
		.where(eq(operations.taskId, taskId));
	const worker = await start(provider);
	try {
		await state(taskId).toBe("COMPLETED");
		const [call] = await db.db
			.select()
			.from(callAttempts)
			.where(eq(callAttempts.taskId, taskId));
		expect(call).toMatchObject({
			state: "ended",
			observationGap: true,
			usageSeconds: 2,
		});
		expect(provider.observe).toHaveBeenCalledTimes(1);
		expect(provider.create).not.toHaveBeenCalled();
	} finally {
		await worker.stop();
		await api.close();
	}
});

test("a lost response stays uncertain even when it arrives as an upstream 502", async () => {
	const settings = {
		apiKey: "fixture",
		providerUrl: "sips:fixture.pstn.twilio.com",
		callerNumber: "+12025550145",
		username: "fixture",
		password: "fixture",
	};
	const http = vi
		.fn<typeof fetch>()
		.mockResolvedValueOnce(new Response("", { status: 502 }))
		.mockResolvedValueOnce(Response.json({ session: {} }, { status: 201 }))
		.mockResolvedValueOnce(new Response("", { status: 401 }));
	const provider = new OpenAiLive(settings, http);
	await expect(provider.create(number, "fixture")).resolves.toEqual({
		status: "unknown",
	});
	await expect(provider.create(number, "fixture")).resolves.toEqual({
		status: "unknown",
	});
	await expect(provider.create(number, "fixture")).resolves.toEqual({
		status: "rejected",
	});
	expect(http).toHaveBeenCalledTimes(3);
});

test("a worker crash after claiming submission cannot trigger a replacement call", async () => {
	const api = await buildApi(db.db, config());
	const store = new OutboundStore(db.db);
	const provider = { create: vi.fn(), observe: vi.fn(), hangup: vi.fn() };
	const taskId = await create(api);
	await store.prepare(
		{ taskId, operationKey: `task:${taskId}:execute` },
		"crashed-worker",
		limits,
	);
	await db.db
		.update(operations)
		.set({ leaseUntil: new Date(0) })
		.where(eq(operations.taskId, taskId));
	const worker = await start(provider);
	try {
		await state(taskId).toBe("FAILED");
		expect(await db.db.select().from(operations)).toMatchObject([
			{ state: "UNKNOWN_OUTCOME", activeSlot: 1, sessionRef: null },
		]);
		expect(provider.create).not.toHaveBeenCalled();
		expect(provider.hangup).not.toHaveBeenCalled();
	} finally {
		await worker.stop();
		await api.close();
	}
});

test("the persisted deadline triggers hangup and a control ACK alone keeps the slot reserved", async () => {
	const api = await buildApi(db.db, config());
	const store = new OutboundStore(db.db);
	const provider: OutboundTelephony = {
		create: vi.fn(),
		observe: (_id, signal) =>
			new Promise((resolve) => {
				if (signal.aborted) resolve();
				else signal.addEventListener("abort", () => resolve(), { once: true });
			}),
		hangup: vi.fn(async () => true),
	};
	const taskId = await create(api);
	const prepared = await store.prepare(
		{ taskId, operationKey: `task:${taskId}:execute` },
		"crashed-worker",
		limits,
	);
	assert(prepared);
	await store.open(prepared.claim, sessionId);
	await db.db
		.update(operations)
		.set({ leaseUntil: new Date(0), stopAt: new Date(0) })
		.where(eq(operations.taskId, taskId));
	const worker = await start(provider);
	try {
		await state(taskId).toBe("FAILED");
		expect(provider.hangup).toHaveBeenCalledExactlyOnceWith(sessionId);
		expect(await db.db.select().from(operations)).toMatchObject([
			{ state: "UNKNOWN_OUTCOME", activeSlot: 1, sessionRef: sessionId },
		]);
		expect(provider.create).not.toHaveBeenCalled();
	} finally {
		await worker.stop();
		await api.close();
	}
});

test("credentials, secure trunk, reservation and duration are required before live worker startup", () => {
	expect(() => liveConfig(config(), {})).toThrow(/OPENAI_API_KEY/);
	expect(() =>
		liveConfig(config(), {
			OPENAI_API_KEY: "fixture",
			SIP_PROVIDER_URL: "sip:fixture.pstn.twilio.com",
			SIP_CALLER_NUMBER: "+12025550145",
			SIP_USERNAME: "fixture",
			SIP_PASSWORD: "fixture",
			OUTBOUND_LIVE_BUDGET_CENTS: "500",
			OUTBOUND_LIVE_RESERVATION_CENTS: "500",
		}),
	).toThrow(/SIP_PROVIDER_URL/);
});

test.each(["current", "cancel", "closed", "superseded"] as const)(
	"Codex sideband result respects the %s fence",
	async (scenario) => {
		const sideband = new WebSocketServer({ host: "127.0.0.1", port: 0 });
		await once(sideband, "listening");
		const address = sideband.address();
		assert(address && typeof address !== "string");
		const observed = Promise.withResolvers<WebSocket>();
		const append = vi.fn();
		const release = Promise.withResolvers<ReasoningResult>();
		const started = Promise.withResolvers<AbortSignal>();
		const run = vi.fn<ReasoningBackend["run"]>(
			async (_input, _checkpoint, signal) => {
				if (run.mock.calls.length === 1) {
					started.resolve(signal);
					return release.promise; // Also exercises an adapter that resolves despite cancellation.
				}
				return {
					checkpoint: "current-thread",
					content: "Current consultation",
				};
			},
		);
		const evt = (peer: WebSocket, type: string, event_id: string, extra = {}) =>
			peer.send(JSON.stringify({ type, event_id, ...extra }));
		const close = (peer: WebSocket) =>
			evt(peer, "session.closed", "end", {
				session: { id: sessionId },
				reason: "remote_hangup",
				usage: { seconds: 2 },
			});
		sideband.on("connection", (peer) => {
			peer.on("message", (value) => append(JSON.parse(value.toString())));
			evt(peer, "transport.answered", "answer");
			evt(peer, "session.input_transcript.delta", "speech", {
				delta: "Thursday is available.",
				start_ms: 100,
				end_ms: 200,
			});
			evt(peer, "session.delegation.created", "delegation-one", {
				offset_ms: 250,
				delegation: { id: "first", target: "client" },
			});
			observed.resolve(peer);
		});
		const tel = new OpenAiLive(
			{
				apiKey: "fixture",
				providerUrl: "sips:fixture.pstn.twilio.com",
				callerNumber: "+12025550145",
				username: "fixture",
				password: "fixture",
			},
			async (target) => {
				if (String(target).endsWith("/hangup")) {
					close(await observed.promise);
					return new Response(null, { status: 200 });
				}
				return Response.json(
					{ session: { id: sessionId }, transport: { type: "sip" } },
					{ status: 201 },
				);
			},
			() => new WebSocket(`ws://127.0.0.1:${address.port}`),
		);
		const api = await buildApi(db.db, config(true));
		const store = new OutboundStore(db.db);
		const worker = new LiveOutboundWorker(store, tel, limits, logger, {
			codex: { run },
		});
		let dispatch: Promise<void> | undefined;
		try {
			const created = await api.inject({
				method: "POST",
				url: "/v2/tasks",
				headers,
				payload: {
					objective: "Check availability",
					contacts: [{ phone: number }],
					reasoning_backend: "codex",
				},
			});
			expect(created.statusCode).toBe(202);
			const taskId = created.json().task_id;
			dispatch = worker.run({ taskId, operationKey: `task:${taskId}:execute` });
			const signal = await started.promise;
			const peer = await observed.promise;
			expect(run.mock.calls[0][0].evidence).toMatchObject([
				{ text: "Thursday is available." },
			]);
			evt(peer, "session.output_transcript.delta", "other-speech", {
				delta: "While I check...",
				start_ms: 330,
				end_ms: 450,
			});
			await expect
				.poll(
					async () =>
						(await db.db.select().from(callAttempts))[0]?.segments?.length,
				)
				.toBe(2);

			if (scenario === "cancel") {
				await api.inject({
					method: "POST",
					url: `/v2/tasks/${taskId}/cancel`,
					headers,
				});
			} else if (scenario === "closed") {
				close(peer);
				await expect.poll(() => signal.aborted).toBe(true);
			} else if (scenario === "superseded") {
				evt(peer, "session.delegation.created", "delegation-two", {
					offset_ms: 500,
					delegation: { id: "second", target: "client" },
				});
				await expect.poll(() => signal.aborted).toBe(true);
			}
			release.resolve({
				content: "First consultation",
				checkpoint: "first-thread",
			});
			if (scenario === "current" || scenario === "superseded") {
				await expect.poll(() => append.mock.calls.length).toBe(1);
				expect(append.mock.calls[0][0]).toMatchObject({
					delegation_id: scenario === "current" ? "first" : "second",
					content:
						scenario === "current"
							? "First consultation"
							: "Current consultation",
				});
				await expect
					.poll(
						async () =>
							(await db.db.select().from(reasoningSessions))[0]?.checkpoint,
					)
					.toBe(scenario === "current" ? "first-thread" : "current-thread");
				close(peer);
			} else {
				await expect.poll(() => signal.aborted).toBe(true);
				expect(append).not.toHaveBeenCalled();
			}
			await dispatch;
			const records = await db.db.select().from(delegations);
			expect(records.find((item) => item.providerId === "first")?.state).toBe(
				scenario === "current" ? "COMPLETED" : "CANCELLED",
			);
		} finally {
			release.resolve({});
			await worker.stop();
			await dispatch;
			await api.close();
			await new Promise<void>((resolve) => sideband.close(() => resolve()));
		}
	},
);
