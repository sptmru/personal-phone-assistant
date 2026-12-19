import { Webhook } from "standardwebhooks";
import { Notifications } from "../../apps/worker/src/notifications.js";
import { NotificationStore } from "../../packages/persistence/src/notification-store.js";
import { Retention } from "../../packages/persistence/src/retention.js";
import { startQueueWorker } from "../../packages/persistence/src/queue.js";
import { OwnerReasoningTasks } from "../../packages/persistence/src/task-store.js";
import { once } from "node:events";
import assert from "node:assert/strict";
import pino from "pino";
import WebSocket, { WebSocketServer } from "ws";
import { LiveInboundWorker } from "../../apps/worker/src/live-inbound.js";
import { callbackReference } from "../../packages/task-management/src/call-plan.js";
import { LiveCallControl } from "../../packages/telephony/src/openai-live.js";
import { InboundStore } from "../../packages/persistence/src/inbound-store.js";
import { createHmac } from "node:crypto";
import {
	PostgreSqlContainer,
	type StartedPostgreSqlContainer,
} from "@testcontainers/postgresql";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { buildApi } from "../../apps/api/src/app.js";
import { connect } from "../../packages/persistence/src/db.js";
import { migrateDatabase } from "../../packages/persistence/src/queue.js";
import {
	callAttempts,
	inboundCalls,
	inbox,
	operations,
	tasks,
	taskEvents,
	workers,
} from "../../packages/persistence/src/schema.js";
import { readConfig } from "../../packages/shared-kernel/src/config.js";

const caller = "+12025550144";
const did = "+12025550145";
const secret = Buffer.alloc(32, 7);
const urlPath = "/webhooks/openai-live";
let pg: StartedPostgreSqlContainer;
let database: ReturnType<typeof connect>;

beforeAll(async () => {
	pg = await new PostgreSqlContainer("postgres:16-alpine").start();
	await migrateDatabase(pg.getConnectionUri());
	database = connect(pg.getConnectionUri());
});
beforeEach(async () => {
	await database.db.execute(
		sql`truncate inbound_calls, provider_inbox, worker_readiness, tasks cascade`,
	);
});
afterAll(async () => {
	await database?.close();
	await pg?.stop();
});

function fixture(
	sessionId: string,
	eventId: string,
	number = did,
	type = "live.transport.incoming",
) {
	return JSON.stringify(
		{
			object: "event",
			id: eventId,
			type,
			created_at: Math.floor(Date.now() / 1000),
			data: {
				...(type === "live.transport.incoming" && { type: "sip" }),
				session_id: sessionId,
				sip_headers: [
					{
						name: "From",
						value: `"Caller" <sip:${caller}@example.invalid>;tag=example`,
					},
					{ name: "To", value: "<sip:project@openai.invalid>" },
					{
						name: "dIVERSION",
						value: `<sip:${number}@twilio.com>;reason=unconditional`,
					},
				],
			},
		},
		null,
		2,
	);
}

function signed(
	body: string,
	deliveryId = "delivery_1",
	timestamp = Math.floor(Date.now() / 1000),
) {
	const signature = createHmac("sha256", secret)
		.update(`${deliveryId}.${timestamp}.${body}`)
		.digest("base64");
	return {
		method: "POST" as const,
		url: urlPath,
		payload: body,
		headers: {
			"content-type": "application/json",
			"webhook-id": deliveryId,
			"webhook-timestamp": String(timestamp),
			"webhook-signature": `v1,${signature}`,
		},
	};
}

const auth = "fixture-authorization-for-inbound-tests";
function config(enabled = true, mode = "assistant") {
	return readConfig({
		DATABASE_URL: pg.getConnectionUri(),
		APP_MODE: "live-test",
		LOG_LEVEL: "silent",
		MCP_CLIENTS: JSON.stringify([
			{ id: "fixture", token: auth, scopes: ["calls:read"] },
		]),
		ENABLE_INBOUND: String(enabled),
		INBOUND_ALLOWED_CALLERS: JSON.stringify([caller]),
		INBOUND_ROUTES: JSON.stringify([{ did, trunk: "fixture-twilio", mode }]),
		INBOUND_OWNER_CALLERS: mode === "owner" ? JSON.stringify([caller]) : "[]",
		INBOUND_TEST_WINDOW: "fixture-window",
		OPENAI_INBOUND_API_KEY: "fixture-only",
		OPENAI_WEBHOOK_SECRET: `whsec_${secret.toString("base64")}`,
	});
}

async function ready() {
	await database.db.insert(workers).values({
		id: "9f695917-579d-47e0-925d-458bce65bb5b",
		mode: "live-test",
		inbound: true,
		heartbeatAt: new Date(),
	});
}

function provider(
	handler = () => Promise.resolve(new Response(null, { status: 200 })),
) {
	return vi.fn<typeof fetch>(handler);
}

test("requires a fresh signature over the original bytes and ignores unrelated signed events", async () => {
	const send = provider();
	const api = await buildApi(database.db, config(), send);
	try {
		const body = fixture("live_invalid", "evt_invalid");
		const request = signed(body);
		const responses = await Promise.all([
			api.inject({ ...request, payload: `${body}\n` }),
			api.inject(
				signed(body, "delivery_old", Math.floor(Date.now() / 1000) - 301),
			),
			api.inject({
				...request,
				headers: { "content-type": "application/json" },
			}),
		]);
		expect(responses.map((response) => response.statusCode)).toEqual([
			400, 400, 400,
		]);
		expect(
			(
				await api.inject(
					signed(
						fixture("live_other", "evt_other", did, "realtime.call.incoming"),
					),
				)
			).statusCode,
		).toBe(204);
		expect(send).not.toHaveBeenCalled();
		expect(await database.db.select().from(inbox)).toEqual([]);
		expect(await database.db.select().from(inboundCalls)).toEqual([]);
	} finally {
		await api.close();
	}
});

test("concurrent deliveries across API instances make one decision per event and SIP session", async () => {
	await ready();
	const send = provider();
	const a = await buildApi(database.db, config(), send);
	const b = await buildApi(database.db, config(), send);
	try {
		const request = signed(fixture("live_first", "evt_first"));
		const responses = await Promise.all([
			a.inject(request),
			b.inject(request),
			b.inject(
				signed(
					fixture("live_first", "evt_same_session", did, "live.call.incoming"),
					"delivery_2",
				),
			),
		]);
		expect(responses.map((response) => response.statusCode)).toEqual([
			204, 204, 204,
		]);
		await b.inject(
			signed(fixture("live_new_session", "evt_first"), "delivery_3"),
		);
		await b.inject(
			signed(fixture("live_new_session", "evt_new_on_same_delivery")),
		);
		expect(send).toHaveBeenCalledTimes(1);
		const [target, init] = send.mock.calls[0];
		expect(target).toBe(
			"https://api.openai.com/v1/live/sessions/live_first/accept",
		);
		expect(JSON.parse(String(init?.body))).toMatchObject({
			session: { type: "live", model: "gpt-live-1.2", store: false },
		});
		expect(await database.db.select().from(inboundCalls)).toEqual([
			expect.objectContaining({
				action: "accept",
				trunk: "fixture-twilio",
				state: "APPLIED",
			}),
		]);
	} finally {
		await Promise.all([a.close(), b.close()]);
	}
});

test("rejects unknown and ambiguous DID, and disabled ingress, without task or capacity effects", async () => {
	const send = provider();
	const api = await buildApi(database.db, config(false), send);
	try {
		const ambiguous = fixture("live_ambiguous", "evt_ambiguous");
		const payload = JSON.parse(ambiguous);
		payload.data.sip_headers.push({
			name: "Diversion",
			value: `<sip:${did}@twilio.com>`,
		});
		for (const [index, body] of [
			fixture("live_unknown", "evt_unknown", "+12025550199"),
			JSON.stringify(payload),
			fixture("live_disabled", "evt_disabled"),
		].entries()) {
			expect(
				(await api.inject(signed(body, `delivery_${index}`))).statusCode,
			).toBe(204);
		}
		expect(
			send.mock.calls.map(([url, init]) => [
				String(url).split("/").at(-1),
				JSON.parse(String(init?.body)),
			]),
		).toEqual([
			["reject", { status_code: 404 }],
			["reject", { status_code: 404 }],
			["reject", { status_code: 480 }],
		]);
		expect(await database.db.select().from(inboundCalls)).toEqual(
			Array(3).fill(
				expect.objectContaining({
					action: "reject",
					caller: null,
					activeSlot: null,
				}),
			),
		);
		expect(await database.db.select().from(tasks)).toEqual([]);
		expect(await database.db.select().from(operations)).toEqual([]);
	} finally {
		await api.close();
	}
});

test("holds uncertain acceptance and rejects a different session while the slot is occupied", async () => {
	await ready();
	const send = provider();
	send.mockRejectedValueOnce(new Error("fixture provider timeout"));
	const api = await buildApi(database.db, config(), send);
	try {
		const request = signed(fixture("live_unknown_outcome", "evt_one"));
		await api.inject(request);
		await api.inject(request);
		await api.inject(signed(fixture("live_busy", "evt_two"), "delivery_2"));
		expect(send).toHaveBeenCalledTimes(2);
		expect(JSON.parse(String(send.mock.calls[1][1]?.body))).toEqual({
			status_code: 486,
		});
		const [first] = await database.db
			.select()
			.from(inboundCalls)
			.where(eq(inboundCalls.sessionId, "live_unknown_outcome"));
		expect(first).toMatchObject({ state: "UNKNOWN", activeSlot: 1 });
	} finally {
		await api.close();
	}
});

async function runInboundConversation(
	mode: "assistant" | "task",
	words: string,
) {
	await ready();
	const sessionId = "live_message";
	const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
	await once(server, "listening");
	const address = server.address();
	assert(address && typeof address !== "string");
	const append = vi.fn();
	server.on("connection", (peer) => {
		const event = (type: string, event_id: string, data = {}) =>
			peer.send(JSON.stringify({ type, event_id, ...data }));
		event("session.input_transcript.delta", "message_1", {
			delta: words,
			start_ms: 100,
			end_ms: 1200,
		});
		event("session.input_transcript.delta", "message_1", {
			delta: "duplicate should be dropped",
		});
		event("session.delegation.created", "delegation_1", {
			delegation: { type: "client", id: "del_message", target: "client" },
		});
		peer.on("message", (value) => {
			append(JSON.parse(value.toString()));
			event("session.closed", "closed_1", {
				session: { id: sessionId },
				reason: "remote_hangup",
				usage: { seconds: 2 },
			});
		});
	});
	const send = provider();
	const control = new LiveCallControl(
		{ apiKey: "fixture-only" },
		send,
		() => new WebSocket(`ws://127.0.0.1:${address.port}`),
	);
	const worker = new LiveInboundWorker(
		new InboundStore(database.db),
		control,
		true,
		pino({ level: "silent" }),
	);
	const api = await buildApi(database.db, config(true, mode), send);
	try {
		expect(
			(await api.inject(signed(fixture(sessionId, "evt_message")))).statusCode,
		).toBe(204);
		await worker.recover();
		const read = async () =>
			(
				await database.db
					.select()
					.from(inboundCalls)
					.where(eq(inboundCalls.sessionId, sessionId))
			)[0];
		await expect
			.poll(async () => (await read()).state, { timeout: 5000 })
			.toBe("CLOSED");
		const call = await read();
		expect(call.activeSlot).toBeNull();
		expect(call.segments).toBeNull();
		expect(append).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				type: "session.commentary.append",
				delegation_id: "del_message",
			}),
		);
		expect(JSON.stringify(append.mock.calls)).not.toContain(words);
		expect(send).toHaveBeenCalledTimes(1);
		const headers = { Authorization: `Bearer ${auth}` };
		const task = await api.inject({ url: `/v2/tasks/${call.taskId}`, headers });
		expect(task.statusCode).toBe(200);
		const { calls } = task.json<{ calls: string[] }>();
		const [attempt] = await database.db
			.select()
			.from(callAttempts)
			.where(eq(callAttempts.taskId, call.taskId ?? ""));
		expect(calls).toContain(attempt.id);
		const transcript = await api.inject({
			url: `/v2/tasks/${call.taskId}/calls/${attempt.id}/transcript`,
			headers,
		});
		expect(transcript.statusCode).toBe(200);
		expect(transcript.body).toContain(words);
		expect(transcript.body).not.toContain("duplicate should be dropped");
		return call.taskId;
	} finally {
		await worker.stop();
		await api.close();
		for (const peer of server.clients) peer.terminate();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}

test("secretary captures one message with evidence and resolves no private delegation", async () => {
	const words = "Please tell the owner I can meet on Tuesday.";
	const id = await runInboundConversation("assistant", words);
	const [task] = await database.db
		.select()
		.from(tasks)
		.where(eq(tasks.id, id ?? ""));
	expect(task).toMatchObject({
		state: "COMPLETED",
		result: {
			outcome: "SUCCESS",
			summary: `Caller message (excerpt): ${words}`,
			evidence: [{ segmentId: "message_1" }],
		},
	});
});

async function callbackTask(id: string, number = caller, ended = false) {
	await database.db.insert(tasks).values({
		id,
		actorId: "fixture",
		idempotencyKey: id,
		mode: "live-test",
		state: ended ? "COMPLETED" : "WAITING_RETRY",
		request: {
			objective: "Private objective",
			contacts: [{ phone: number }],
			fields: {},
		},
		notBefore: new Date(),
		deadline: new Date(Date.now() + 60_000),
	});
	await database.db.insert(operations).values({
		key: `task:${id}:outbound-create`,
		taskId: id,
		type: "OUTBOUND_CREATE",
		state: "RESOLVED",
		sessionRef: "outgoing_fixture",
	});
}

test("callback with the same recent destination and one explicit reference attaches without changing the existing task", async () => {
	const id = "12345678-1000-4000-8000-000000000001";
	await callbackTask(id);
	await callbackTask("12345679-1000-4000-8000-000000000001");
	const linked = await runInboundConversation(
		"task",
		`Calling about reference ${callbackReference(id)}. Tuesday works.`,
	);
	expect(linked).toBe(id);
	const [task] = await database.db.select().from(tasks).where(eq(tasks.id, id));
	expect(task).toMatchObject({
		state: "WAITING_RETRY",
		revision: 0,
		result: null,
	});
});

test("callback with the same reference on two eligible tasks becomes a separate message", async () => {
	const id = "12345678-1000-4000-8000-000000000001";
	await callbackTask(id);
	await callbackTask("12345678-1000-4000-8000-000000000002");
	const captured = await runInboundConversation(
		"task",
		`Calling about reference ${callbackReference(id)}. Tuesday works.`,
	);
	expect(captured).not.toBe(id);
	const [task] = await database.db
		.select()
		.from(tasks)
		.where(eq(tasks.id, captured ?? ""));
	expect(task.actorId).toBe("inbound-secretary");
});

async function ownerConversation(
	probe: "valid" | "invalid" | "isolation-fault" | "verify-only",
) {
	const session = `live_owner_${probe}`;
	const fixturePin = "519386";
	const objective = "Explain why the sky appears blue.";
	const socket = new WebSocketServer({ host: "127.0.0.1", port: 0 });
	await once(socket, "listening");
	const address = socket.address();
	assert(address && typeof address !== "string");
	const commands: Array<Record<string, string>> = [];
	const logs: string[] = [];
	const logger = pino(
		{ level: "debug" },
		{
			write: (line) => {
				logs.push(line);
			},
		},
	);
	const answerOwnerQuestion = vi.fn(
		async () => "Blue light scatters more strongly than red light.",
	);
	const backend = { answerOwnerQuestion, close: async () => undefined };
	let finishAnswer: (() => void) | undefined;
	if (probe === "valid")
		answerOwnerQuestion.mockImplementation(async () => {
			await new Promise<void>((resolve) => {
				finishAnswer = resolve;
			});
			return "Blue light scatters more strongly than red light.";
		});
	socket.on("connection", (peer) => {
		const event = (type: string, event_id: string, data = {}) =>
			peer.send(JSON.stringify({ type, event_id, ...data }));
		const digits = (value: string, prefix: string) => {
			for (const [index, digit] of [...value].entries())
				event("transport.dtmf.received", `${prefix}_${index}`, {
					event: digit,
				});
		};
		peer.on("message", (value) => {
			const command = JSON.parse(value.toString());
			commands.push(command);
			const response = { client_event_id: command.event_id };
			if (command.type === "session.input_audio.mute") {
				event("session.input_audio.muted", "bad_ack", {
					client_event_id: "old-command",
				});
				digits(`${fixturePin}#`, "early");
				event("session.input_transcript.delta", "early_spoken", {
					delta: fixturePin,
				});
				event("session.delegation.created", "early_delegate", {
					delegation: { id: "old_delegation", target: "client" },
				});
				event("session.input_audio.muted", "muted", response);
			} else if (command.type === "session.output_audio.fixture.play") {
				event("session.output_audio.fixture.played", "prompt_played", response);
				if (probe === "isolation-fault")
					event("session.input_transcript.delta", "bad_isolation", {
						delta: fixturePin,
					});
				digits(probe === "invalid" ? "000000#" : `${fixturePin}#`, "confirmed");
			} else if (command.type === "session.input_audio.unmute") {
				event("session.input_transcript.delta", "pre_unmute_spoken", {
					delta: fixturePin,
				});
				event("session.input_audio.unmuted", "unmuted", response);
			} else if (command.type === "session.instructions.append") {
				event("session.input_transcript.delta", "owner_request", {
					delta: objective,
				});
				event("session.delegation.created", "owner_delegate", {
					delegation: { id: "owner_del", target: "client" },
				});
			} else if (command.type === "session.commentary.append") {
				event("session.closed", "remote_hangup", {
					session: { id: session },
					reason: "remote_hangup",
					usage: { seconds: 4 },
				});
			}
		});
	});
	const send = vi.fn<typeof fetch>(async (url) => {
		if (String(url).endsWith("/hangup")) {
			for (const peer of socket.clients)
				peer.send(
					JSON.stringify({
						type: "session.closed",
						event_id: "closed_after_hangup",
						session: { id: session },
						reason: "close_requested",
						usage: { seconds: 4 },
					}),
				);
		}
		return new Response(null, { status: 200 });
	});
	const worker = new LiveInboundWorker(
		new InboundStore(database.db),
		new LiveCallControl(
			{ apiKey: "fixture-only" },
			send,
			() => new WebSocket(`ws://127.0.0.1:${address.port}`),
		),
		true,
		logger,
		{ pin: Buffer.from(fixturePin), prompt: "AAAAAA==" },
		probe === "verify-only"
			? undefined
			: { tasks: new OwnerReasoningTasks(database.db), backend },
	);
	const queue = await startQueueWorker(
		pg.getConnectionUri(),
		database.db,
		logger,
		false,
		undefined,
		worker,
	);
	const api = await buildApi(database.db, config(true, "owner"), send);
	try {
		const resp = await api.inject(signed(fixture(session, "evt_owner")));
		expect(resp.statusCode).toBe(204);
		expect(send.mock.calls[0][0]).toBe(
			`https://api.openai.com/v1/live/sessions/${session}/accept`,
		);
		const call = async () =>
			(
				await database.db
					.select()
					.from(inboundCalls)
					.where(eq(inboundCalls.sessionId, session))
			)[0];
		await expect
			.poll(async () => (await call())?.state, { timeout: 5000 })
			.toBe("CLOSED");
		const final = await call();
		expect(final.ownerVerifiedAt !== null).toBe(
			probe === "valid" || probe === "verify-only",
		);
		if (probe === "valid") {
			expect(final.taskId).toBeTruthy();
			await expect
				.poll(() => answerOwnerQuestion.mock.calls.length, { timeout: 5000 })
				.toBe(1);
			finishAnswer?.();
			const get = () =>
				api.inject({
					url: `/v2/tasks/${final.taskId}/result`,
					headers: { Authorization: `Bearer ${auth}` },
				});
			await expect
				.poll(async () => (await get()).json()?.summary, { timeout: 5000 })
				.toBe("Blue light scatters more strongly than red light.");
			expect(answerOwnerQuestion).toHaveBeenCalledWith(
				final.taskId,
				objective,
				expect.any(AbortSignal),
			);
			expect(commands.map(({ type }) => type)).toEqual([
				"session.input_audio.mute",
				"session.output_audio.fixture.play",
				"session.input_audio.unmute",
				"session.instructions.append",
				"session.commentary.append",
			]);
		} else {
			expect(final.taskId).toBeNull();
			expect(answerOwnerQuestion).not.toHaveBeenCalled();
			expect(commands.map(({ type }) => type)).toEqual([
				"session.input_audio.mute",
				"session.output_audio.fixture.play",
			]);
		}
		const persistent = [
			await database.db.select().from(inboundCalls),
			await database.db.select().from(inbox),
			await database.db.select().from(tasks),
			await database.db.select().from(callAttempts),
		];
		expect(
			JSON.stringify({
				persistent,
				commands,
				requests: send.mock.calls,
				reasoning: answerOwnerQuestion.mock.calls,
				logs,
			}),
		).not.toContain(fixturePin);
		expect(JSON.stringify(persistent)).not.toContain("early_spoken");
	} finally {
		finishAnswer?.();
		await queue.stop();
		await api.close();
		for (const peer of socket.clients) peer.terminate();
		await new Promise<void>((resolve) => socket.close(() => resolve()));
	}
}

test("owner requires the correlated mute and unmute before creating a reasoning task which survives hangup", () =>
	ownerConversation("valid"));
test("spoofed caller ID with a wrong PIN earns no owner capability", () =>
	ownerConversation("invalid"));
test("a transcript during acknowledged keypad capture aborts the owner session", () =>
	ownerConversation("isolation-fault"));
test("verification-only owner route closes after a valid dummy PIN without opening a reasoning task", () =>
	ownerConversation("verify-only"));

test("signed notification retries keep a stable event ID and disclose no task content", async () => {
	const id = "12345678-1000-4000-8000-000000000001";
	await callbackTask(id, caller, true);
	const [{ id: eventId }] = await database.db
		.insert(taskEvents)
		.values({
			taskId: id,
			type: "TASK_STATE_CHANGED",
			state: "COMPLETED",
			reason: "INBOUND_MESSAGE_CAPTURED",
		})
		.returning();
	let now = new Date();
	const older = new Date(now.getTime() - 60_000);
	const send = provider();
	send.mockResolvedValueOnce(new Response(null, { status: 503 }));
	const signingSecret = `whsec_${secret.toString("base64")}`;
	const store = new NotificationStore(database.db);
	const a = new Notifications(
		store,
		signingSecret,
		"https://webhook.fixture.invalid",
		older,
		send,
		() => now,
	);
	const b = new Notifications(
		store,
		signingSecret,
		"https://webhook.fixture.invalid",
		older,
		send,
		() => now,
	);
	await Promise.all([a.pump(), b.pump()]);
	expect(send).toHaveBeenCalledTimes(1);
	await a.pump();
	expect(send).toHaveBeenCalledTimes(1);
	now = new Date(now.getTime() + 5_000);
	await Promise.all([a.pump(), b.pump()]);
	await b.pump();
	expect(send).toHaveBeenCalledTimes(2);
	for (const [, request] of send.mock.calls) {
		const headers = request?.headers as Record<string, string>;
		const event = new Webhook(signingSecret).verify(
			String(request?.body),
			headers,
		);
		expect(headers["webhook-id"]).toBe(eventId);
		expect(event).toEqual({
			id: eventId,
			type: "inbound.message",
			schema_version: 1,
			occurred_at: expect.any(String),
			data: { task_id: id, status: "COMPLETED" },
		});
	}
});

test("content deletion requires a finished call, erases the task, and preserves a SIP replay tombstone", async () => {
	const id = await runInboundConversation(
		"assistant",
		"Please erase this fixture message.",
	);
	assert(id);
	const retention = new Retention(database.db);
	await database.db
		.update(inboundCalls)
		.set({ activeSlot: 1 })
		.where(eq(inboundCalls.taskId, id));
	expect(await retention.deleteTask(id)).toBe("active");
	await database.db
		.update(inboundCalls)
		.set({ activeSlot: null })
		.where(eq(inboundCalls.taskId, id));
	expect(await retention.deleteTask(id)).toBe("deleted");
	expect(await database.db.select().from(tasks)).toEqual([]);
	expect(await database.db.select().from(callAttempts)).toEqual([]);
	expect(await database.db.select().from(taskEvents)).toEqual([]);
	const [remaining] = await database.db.select().from(inboundCalls);
	expect(remaining).toMatchObject({
		sessionId: "live_message",
		caller: null,
		did: null,
		taskId: null,
		segments: null,
	});
	const send = provider();
	const api = await buildApi(database.db, config(), send);
	try {
		expect(
			(
				await api.inject(
					signed(fixture("live_message", "evt_after_delete"), "fresh_delivery"),
				)
			).statusCode,
		).toBe(204);
		expect(send).not.toHaveBeenCalled();
	} finally {
		await api.close();
	}
});

test("uncertain decision cleanup is fenced across workers and retains the slot for operator evidence", async () => {
	await ready();
	const sessionId = "live_operator_review";
	const api = await buildApi(
		database.db,
		config(),
		provider(() => Promise.reject(new Error("fixture timeout"))),
	);
	const a = new InboundStore(database.db);
	const b = new InboundStore(database.db);
	try {
		await api.inject(signed(fixture(sessionId, "evt_operator_review")));
		const evidence = {
			source: "carrier-cdr" as const,
			reference: "fixture-ended-cdr",
		};
		expect(await a.confirmEnded(sessionId, evidence)).toBe(false);
		await database.db
			.update(inboundCalls)
			.set({ stopAt: new Date(0) })
			.where(eq(inboundCalls.sessionId, sessionId));
		const now = Date.now();
		const initial = await Promise.all([
			a.claimCleanup(sessionId, new Date(now)),
			b.claimCleanup(sessionId, new Date(now)),
		]);
		expect(initial.sort()).toEqual([false, true]);
		for (const seconds of [6, 17, 38])
			expect(
				await a.claimCleanup(sessionId, new Date(now + seconds * 1000)),
			).toBe(true);
		expect(await b.claimCleanup(sessionId, new Date(now + 100_000))).toBe(
			false,
		);
		expect(await a.unresolved()).toEqual([
			expect.objectContaining({
				session_id: sessionId,
				decision_state: "UNKNOWN",
				cleanup_attempts: 4,
			}),
		]);
		expect(await a.confirmEnded(sessionId, evidence)).toBe(true);
		expect(await b.confirmEnded(sessionId, evidence)).toBe(false);
		expect(await a.unresolved()).toEqual([]);
	} finally {
		await api.close();
	}
});

test("accepted inbound hangup without a finalization event retains the shared slot and does not retry", async () => {
	await ready();
	const sessionId = "live_hangup_ack";
	const send = provider();
	const api = await buildApi(database.db, config(), send);
	const store = new InboundStore(database.db);
	const worker = new LiveInboundWorker(
		store,
		new LiveCallControl({ apiKey: "fixture-only" }, send),
		true,
		pino({ level: "silent" }),
	);
	try {
		await api.inject(signed(fixture(sessionId, "evt_hangup_ack")));
		await database.db
			.update(inboundCalls)
			.set({ stopAt: new Date(0) })
			.where(eq(inboundCalls.sessionId, sessionId));
		await worker.recover();
		const [call] = await database.db
			.select()
			.from(inboundCalls)
			.where(eq(inboundCalls.sessionId, sessionId));
		expect(call).toMatchObject({
			state: "APPLIED",
			activeSlot: 1,
			cleanupAcknowledgedAt: expect.any(Date),
		});
		expect(
			await store.claimCleanup(sessionId, new Date(Date.now() + 100_000)),
		).toBe(false);
		await api.inject(
			signed(
				fixture("live_busy_after_ack", "evt_busy_after_ack"),
				"delivery_2",
			),
		);
		expect(
			send.mock.calls.map(([url]) => String(url).split("/").at(-1)),
		).toEqual(["accept", "hangup", "reject"]);
	} finally {
		await api.close();
		await worker.stop();
	}
});

test("production accepts the secretary DID without a test caller list and preserves the daily inbound ceiling", async () => {
	await database.db
		.insert(workers)
		.values({
			id: "9f695917-579d-47e0-925d-458bce65bb5b",
			mode: "production",
			inbound: true,
			heartbeatAt: new Date(),
		});
	const send = provider();
	const api = await buildApi(
		database.db,
		{
			...config(),
			APP_MODE: "production",
			INBOUND_TEST_WINDOW: undefined,
			INBOUND_ALLOWED_CALLERS: [],
			INBOUND_DAILY_MAX_CALLS: 1,
		},
		send,
	);
	try {
		const resp = await api.inject(
			signed(fixture("live_production", "evt_prod")),
		);
		expect(resp.statusCode).toBe(204);
		await new InboundStore(database.db).close("live_production", false, 1);
		await api.inject(
			signed(fixture("live_prod_over_cap", "evt_prod_over_cap"), "delivery_2"),
		);
		expect(
			send.mock.calls.map(([url]) => String(url).split("/").at(-1)),
		).toEqual(["accept", "reject"]);
		const [declined] = await database.db
			.select()
			.from(inboundCalls)
			.where(eq(inboundCalls.sessionId, "live_prod_over_cap"));
		expect(declined.reason).toBe("DAILY_LIMIT_REACHED");
	} finally {
		await api.close();
	}
});
