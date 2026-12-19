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
	inboundCalls,
	inbox,
	operations,
	tasks,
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

function config(enabled = true) {
	return readConfig({
		DATABASE_URL: pg.getConnectionUri(),
		APP_MODE: "live-test",
		LOG_LEVEL: "silent",
		ENABLE_INBOUND: String(enabled),
		INBOUND_ALLOWED_CALLERS: JSON.stringify([caller]),
		INBOUND_ROUTES: JSON.stringify([
			{ did, trunk: "fixture-twilio", mode: "assistant" },
		]),
		INBOUND_TEST_WINDOW: "fixture-window",
		OPENAI_API_KEY: "fixture-only",
		OPENAI_WEBHOOK_SECRET: `whsec_${secret.toString("base64")}`,
	});
}

async function ready() {
	await database.db
		.insert(workers)
		.values({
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
