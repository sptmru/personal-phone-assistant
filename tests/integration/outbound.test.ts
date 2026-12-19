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
	pendingActions,
	reasoningSessions,
	tasks,
} from "../../packages/persistence/src/schema.js";
import type {
	ReasoningBackend,
	ReasoningResult,
} from "../../packages/reasoning/src/reasoning.js";
import { OpenRouterBackend } from "../../packages/reasoning/src/openrouter.js";
import { readConfig } from "../../packages/shared-kernel/src/config.js";
import { OpenAiLive } from "../../packages/telephony/src/openai-live.js";
import type { OutboundTelephony } from "../../packages/telephony/src/outbound.js";

const number = "+12025550144";
const token = "outbound-fixture-token-on-loopback-only";
const sessionId = "live_fixture";
const headers = { Authorization: `Bearer ${token}` };
const logger = pino({ level: "silent" });
const limits: LiveLimits = {
	numbers: [number],
	maxCalls: 1,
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

async function start(provider: OutboundTelephony, allowed = limits) {
	const service = new LiveOutboundWorker(
		new OutboundStore(db.db),
		provider,
		allowed,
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

test.each(["current", "cancel", "closed", "superseded", "timeout"] as const)(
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
			if (scenario === "timeout") {
				await expect
					.poll(() => append.mock.calls.length, { timeout: 35_000 })
					.toBe(2);
				expect(append.mock.calls.map(([frame]) => frame.type)).toEqual([
					"session.thinking.append",
					"session.commentary.append",
				]);
				expect(append.mock.calls[1][0].content).toContain("could not verify");
				expect(signal.aborted).toBe(true);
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
			} else if (scenario === "timeout") close(peer);
			else {
				await expect.poll(() => signal.aborted).toBe(true);
				expect(append).not.toHaveBeenCalled();
			}
			await dispatch;
			if (scenario === "timeout") expect(append).toHaveBeenCalledTimes(2);
			const records = await db.db.select().from(delegations);
			expect(records.find((item) => item.providerId === "first")?.state).toBe(
				scenario === "current"
					? "COMPLETED"
					: scenario === "timeout"
						? "TIMED_OUT"
						: "CANCELLED",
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

test.each(["two-calls", "budget", "unknown"] as const)(
	"durable ordered call plan preserves context and respects %s",
	async (scenario) => {
		const secondNumber = "+12025550146";
		const activeLimits = {
			...limits,
			numbers: [number, secondNumber],
			maxCalls: 2,
			reservationCents: 250,
			budgetCents: scenario === "budget" ? 250 : 500,
		};
		const configured = readConfig({
			DATABASE_URL: url,
			APP_MODE: "live-test",
			ENABLE_OUTBOUND: "true",
			ENABLE_OPENROUTER_REASONING: "true",
			OUTBOUND_LIVE_MAX_CALLS_PER_TASK: "2",
			OUTBOUND_ALLOWED_NUMBERS: JSON.stringify(activeLimits.numbers),
			OUTBOUND_MAX_DURATION_SECONDS: "60",
			MCP_CLIENTS: JSON.stringify([
				{ id: "fixture", token, scopes: ["calls:read", "calls:write"] },
			]),
			LOG_LEVEL: "silent",
		});
		const api = await buildApi(db.db, configured);
		const store = new OutboundStore(db.db);
		const create = vi.fn<OutboundTelephony["create"]>(async (phone) =>
			scenario === "unknown"
				? { status: "unknown" }
				: {
						status: "accepted",
						sessionId: phone === number ? "first-sip" : "second-sip",
					},
		);
		const outbound = vi.fn();
		const tel: OutboundTelephony = {
			create,
			observe: async (id, signal, handle) => {
				const first = id === "first-sip";
				const submitted = Promise.withResolvers<void>();
				await handle({ id: "answer", kind: "answered" });
				await handle({
					id: "speech",
					kind: "transcript",
					speaker: "recipient",
					delta: first ? "Thursday is open." : "Friday is open.",
					endMs: 200,
				});
				await handle(
					{
						id: "delegate",
						kind: "delegation",
						delegationId: "scope",
						offsetMs: 250,
					},
					{
						signal,
						isCurrent: () => !signal.aborted,
						append: (delegationId, content, kind) => {
							if (kind === "thinking") return true;
							outbound(id, delegationId, content);
							submitted.resolve();
							return true;
						},
					},
				);
				await Promise.race([submitted.promise, once(signal, "abort")]);
				await handle({
					id: "end",
					kind: "closed",
					reason: "remote_hangup",
					seconds: 3,
				});
			},
			hangup: vi.fn(async () => true),
		};
		const requests = vi.fn<typeof fetch>(async (_target, options) => {
			const wire = JSON.parse(String(options?.body));
			const input = JSON.parse(wire.messages[1].content);
			const historyRound = wire.tools?.length && wire.messages.length === 2;
			return Response.json({
				usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.001 },
				choices: historyRound
					? [
							{
								finish_reason: "tool_calls",
								message: {
									role: "assistant",
									tool_calls: [
										{
											id: "tool-scope",
											type: "function",
											function: {
												name: "get_previous_call_context",
												arguments: "{}",
											},
										},
									],
								},
							},
						]
					: [
							{
								finish_reason: "stop",
								message: {
									role: "assistant",
									content: JSON.stringify({
										evidence_id: input.evidence[0].id,
										quote: input.evidence[0].text,
									}),
								},
							},
						],
			});
		});
		const router = new OpenRouterBackend(
			{
				apiKey: "fixture",
				model: "fixture/pinned",
				baseUrl: "https://router.example/api/v1",
				maxPromptPrice: 1,
				maxCompletionPrice: 2,
			},
			requests,
		);
		const service = new LiveOutboundWorker(store, tel, activeLimits, logger, {
			openrouter: router,
		});
		const worker = await startQueueWorker(url, db.db, logger, false, service);
		try {
			const payload = {
				objective: "Compare two appointment days",
				contacts: [
					{ phone: number },
					{ phone: secondNumber },
					{ phone: secondNumber },
				],
				constraints: { max_calls: 2 },
				reasoning_backend: "openrouter",
			};
			const disallowed = await api.inject({
				method: "POST",
				url: "/v2/tasks",
				headers,
				payload: { ...payload, constraints: {} },
			});
			expect(disallowed.statusCode).toBe(422);
			const accepted = await api.inject({
				method: "POST",
				url: "/v2/tasks",
				headers,
				payload,
			});
			expect(accepted.statusCode).toBe(202);
			const taskId = accepted.json().task_id;
			await state(taskId).toBe(scenario === "unknown" ? "FAILED" : "COMPLETED");
			expect(create.mock.calls.map(([phone]) => phone)).toEqual(
				scenario === "two-calls" ? [number, secondNumber] : [number],
			);
			if (scenario === "unknown") {
				expect(requests).not.toHaveBeenCalled();
				expect(await store.unresolved()).toHaveLength(1);
			} else if (scenario === "budget") {
				const task = (
					await db.db.select().from(tasks).where(eq(tasks.id, taskId))
				)[0];
				expect(task.result).toMatchObject({
					outcome: "PARTIAL",
					limitations: expect.arrayContaining(["OUTBOUND_BUDGET_EXHAUSTED"]),
					evidence: [
						expect.objectContaining({ attemptId: expect.any(String) }),
					],
				});
				expect(requests).toHaveBeenCalledTimes(1);
			} else {
				expect(requests).toHaveBeenCalledTimes(3);
				const bodies = requests.mock.calls.map(([, options]) =>
					JSON.parse(String(options?.body)),
				);
				expect(bodies.map((body) => body.session_id)).toEqual([
					taskId,
					taskId,
					taskId,
				]);
				expect(bodies[1].messages[1].content).toContain("previous_selection");
				expect(bodies[2].messages.at(-1)).toMatchObject({
					role: "tool",
					tool_call_id: "tool-scope",
					content: expect.stringContaining("Thursday is open."),
				});
				expect(
					outbound.mock.calls.map(([id, scope, text]) => [
						id,
						scope,
						text.includes("Thursday"),
					]),
				).toEqual([
					["first-sip", "scope", true],
					["second-sip", "scope", false],
				]);
				expect(
					await db.db
						.select()
						.from(delegations)
						.where(eq(delegations.taskId, taskId)),
				).toEqual(
					expect.arrayContaining([
						expect.objectContaining({
							sessionId: "first-sip",
							usage: {
								inputTokens: 10,
								outputTokens: 5,
								cost: 0.001,
								requests: 1,
								historyToolCalls: 0,
							},
						}),
						expect.objectContaining({
							sessionId: "second-sip",
							usage: {
								inputTokens: 20,
								outputTokens: 10,
								cost: 0.002,
								requests: 2,
								historyToolCalls: 1,
							},
						}),
					]),
				);
			}
		} finally {
			await worker.stop();
			await api.close();
		}
	},
);

function approvedProvider() {
	return {
		create: vi
			.fn<OutboundTelephony["create"]>()
			.mockImplementation(async (phone) => ({
				status: "accepted",
				sessionId: `live_${phone.slice(1)}`,
			})),
		observe: vi
			.fn<OutboundTelephony["observe"]>()
			.mockImplementation(async (_id, _signal, event) => {
				await event({ kind: "answered", id: "answered" });
				await event({
					kind: "closed",
					id: "closed",
					seconds: 2,
					reason: "remote_hangup",
				});
			}),
		hangup: vi.fn<OutboundTelephony["hangup"]>().mockResolvedValue(true),
	};
}

async function supervised(
	api: Awaited<ReturnType<typeof buildApi>>,
	numbers = [number],
) {
	const response = await api.inject({
		method: "POST",
		url: "/v2/tasks",
		headers,
		payload: {
			objective: "Ask the fixture about a visit",
			contacts: numbers.map((phone) => ({ phone })),
			autonomy: "supervised",
		},
	});
	expect(response.statusCode).toBe(202);
	return response.json<{ task_id: string }>().task_id;
}

async function getAction(
	api: Awaited<ReturnType<typeof buildApi>>,
	id: string,
	phone = number,
) {
	await expect
		.poll(
			async () => {
				const request = await api.inject({
					url: `/v2/tasks/${id}/actions`,
					headers,
				});
				return request
					.json()
					.actions?.find(
						(action: { parameters: { number: string }; status: string }) =>
							action.parameters.number === phone && action.status === "PENDING",
					);
			},
			{ timeout: 5000 },
		)
		.toMatchObject({
			status: "PENDING",
			parameters: { number: phone, trunk: "default", max_duration_seconds: 60 },
		});
	const response = await api.inject({
		url: `/v2/tasks/${id}/actions`,
		headers,
	});
	return response
		.json()
		.actions.find(
			(action: { parameters: { number: string } }) =>
				action.parameters.number === phone,
		).action_id as string;
}

test("supervised calls require separate immutable approvals and concurrent approval dials each number once", async () => {
	const second = "+12025550145";
	const api = await buildApi(db.db, {
		...config(),
		OUTBOUND_ALLOWED_NUMBERS: [number, second],
		OUTBOUND_LIVE_MAX_CALLS_PER_TASK: 2,
		MCP_CLIENTS: [
			...config().MCP_CLIENTS,
			{
				id: "another",
				token: "another-authorized-fixture-client-only",
				scopes: ["calls:read", "calls:write"],
			},
		],
	});
	const provider = approvedProvider();
	const worker = await start(provider, {
		...limits,
		numbers: [number, second],
		maxCalls: 2,
		budgetCents: 2 * limits.reservationCents,
	});
	try {
		const id = await supervised(api, [number, second]);
		const action = await getAction(api, id);
		const url = `/v2/tasks/${id}/actions/${action}/decision`;
		const approve = {
			method: "POST" as const,
			url,
			headers,
			payload: { decision: "approve" },
		};
		expect(provider.create).not.toHaveBeenCalled();
		expect(
			(
				await api.inject({
					...approve,
					headers: {
						Authorization: "Bearer another-authorized-fixture-client-only",
					},
				})
			).statusCode,
		).toBe(404);
		expect(
			(
				await api.inject({
					...approve,
					payload: { decision: "approve", number: second },
				})
			).statusCode,
		).toBe(400);
		const replies = await Promise.all([
			api.inject(approve),
			api.inject(approve),
		]);
		expect(replies.map((reply) => reply.statusCode)).toEqual([200, 200]);
		const nextAction = await getAction(api, id, second);
		expect(provider.create.mock.calls.map(([phone]) => phone)).toEqual([
			number,
		]);
		await api.inject({
			...approve,
			url: `/v2/tasks/${id}/actions/${nextAction}/decision`,
		});
		await state(id).toBe("COMPLETED");
		expect(provider.create.mock.calls.map(([phone]) => phone)).toEqual([
			number,
			second,
		]);
		expect(
			(await db.db.select().from(pendingActions)).map(({ state }) => state),
		).toEqual(["CONSUMED", "CONSUMED"]);
	} finally {
		await api.close();
		await worker.stop();
	}
});

test("declined, expired and cancelled supervised actions cannot start a call", async () => {
	const api = await buildApi(db.db, config());
	const provider = approvedProvider();
	const worker = await start(provider);
	try {
		for (const mode of ["rejected", "expired", "cancelled"] as const) {
			const id = await supervised(api);
			const action = await getAction(api, id);
			const url = `/v2/tasks/${id}/actions/${action}/decision`;
			if (mode === "expired") {
				await db.db
					.update(pendingActions)
					.set({ expiresAt: new Date(0) })
					.where(eq(pendingActions.id, action));
				await state(id).toBe("FAILED");
			} else if (mode === "cancelled") {
				expect(
					(
						await api.inject({
							method: "POST",
							url: `/v2/tasks/${id}/cancel`,
							headers,
						})
					).statusCode,
				).toBe(200);
			} else {
				const denied = await api.inject({
					method: "POST",
					url,
					headers,
					payload: { decision: "reject" },
				});
				expect(denied.json().status).toBe("REJECTED");
			}
			const [row] = await db.db
				.select()
				.from(pendingActions)
				.where(eq(pendingActions.id, action));
			expect(row.state).toBe(mode.toUpperCase());
			expect(
				(
					await api.inject({
						method: "POST",
						url,
						headers,
						payload: { decision: "approve" },
					})
				).statusCode,
			).toBe(409);
		}
		expect(provider.create).not.toHaveBeenCalled();
	} finally {
		await api.close();
		await worker.stop();
	}
});

test("approved call parameters are rechecked with the policy of the restarted worker", async () => {
	const api = await buildApi(db.db, config());
	const provider = approvedProvider();
	const worker = await start(provider);
	let stopped = false;
	let next: Awaited<ReturnType<typeof start>> | undefined;
	try {
		const id = await supervised(api);
		const action = await getAction(api, id);
		await worker.stop();
		stopped = true;
		next = await start(provider, { ...limits, durationSeconds: 30 });
		const approved = await api.inject({
			method: "POST",
			url: `/v2/tasks/${id}/actions/${action}/decision`,
			headers,
			payload: { decision: "approve" },
		});
		expect(approved.statusCode).toBe(200);
		await state(id).toBe("FAILED");
		expect(provider.create).not.toHaveBeenCalled();
		const [task] = await db.db.select().from(tasks).where(eq(tasks.id, id));
		expect(task.result?.limitations).toContain("DIAL_PARAMETERS_CHANGED");
	} finally {
		await api.close();
		if (!stopped) await worker.stop();
		await next?.stop();
	}
});

test("production calls an authenticated explicit E.164 destination without a fixture allowlist and enforces the task budget", async () => {
	const api = await buildApi(db.db, {
		...config(),
		APP_MODE: "production",
		OUTBOUND_ALLOWED_NUMBERS: [],
	});
	const provider = approvedProvider();
	const service = new LiveOutboundWorker(
		new OutboundStore(db.db),
		provider,
		{
			mode: "production",
			durationSeconds: 60,
			maxCalls: 5,
			productionBudget: {
				centsPerMinute: 60,
				taskCents: 90,
				dailyCents: 150,
				monthlyCents: 300,
				timeZone: "Asia/Yerevan",
			},
		},
		logger,
	);
	const worker = await startQueueWorker(
		url,
		db.db,
		logger,
		false,
		service,
		undefined,
		30,
		true,
	);
	try {
		const targets = ["+12025550180", "+12025550181"];
		const result = await api.inject({
			method: "POST",
			url: "/v2/tasks",
			headers,
			payload: {
				objective: "Production routing fixture",
				contacts: targets.map((phone) => ({ phone })),
			},
		});
		expect(result.statusCode).toBe(202);
		const { task_id: id } = result.json<{ task_id: string }>();
		await state(id).toBe("COMPLETED");
		expect(provider.create.mock.calls.map(([phone]) => phone)).toEqual([
			targets[0],
		]);
		const [task] = await db.db.select().from(tasks).where(eq(tasks.id, id));
		expect(task).toMatchObject({
			mode: "production",
			result: {
				limitations: expect.arrayContaining(["OUTBOUND_BUDGET_EXHAUSTED"]),
			},
		});
		expect(
			(await db.db.select().from(operations)).map(
				({ estimateCents }) => estimateCents,
			),
		).toEqual([60]);
		expect((await api.inject({ url: "/readyz" })).statusCode).toBe(200);
	} finally {
		await api.close();
		await worker.stop();
	}
});
