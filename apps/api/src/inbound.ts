import type { FastifyInstance } from "fastify";
import { Webhook } from "standardwebhooks";
import type { Database } from "../../../packages/persistence/src/db.js";
import { InboundStore } from "../../../packages/persistence/src/inbound-store.js";
import type { Config } from "../../../packages/shared-kernel/src/config.js";
import {
	inboundDecision,
	verifyIncoming,
} from "../../../packages/telephony/src/inbound.js";
import { LiveCallControl } from "../../../packages/telephony/src/openai-live.js";

export async function registerInbound(
	app: FastifyInstance,
	db: Database,
	config: Config,
	send?: typeof fetch,
) {
	if (!config.OPENAI_WEBHOOK_SECRET || !config.OPENAI_INBOUND_API_KEY) return;
	const verifier = new Webhook(config.OPENAI_WEBHOOK_SECRET);
	const provider = new LiveCallControl(
		{
			apiKey: config.OPENAI_INBOUND_API_KEY,
			projectId: config.OPENAI_PROJECT_ID,
		},
		send,
	);
	const store = new InboundStore(db);
	const limits =
		config.ENABLE_INBOUND && config.INBOUND_TEST_WINDOW
			? {
					window: config.INBOUND_TEST_WINDOW,
					maxCalls: config.INBOUND_MAX_CALLS,
					durationSeconds: config.INBOUND_MAX_DURATION_SECONDS,
				}
			: undefined;
	await app.register(async (scope) => {
		// Encapsulation preserves the normal JSON parser for REST and MCP.
		scope.removeContentTypeParser("application/json");
		scope.addContentTypeParser(
			"application/json",
			{ parseAs: "buffer" },
			(_request, body, done) => done(null, body),
		);
		scope.post<{ Body: Buffer }>(
			"/webhooks/openai-live",
			async (request, reply) => {
				if (!Buffer.isBuffer(request.body))
					return reply.code(400).send({ code: "INVALID_WEBHOOK" });
				let call: ReturnType<typeof verifyIncoming>;
				try {
					call = verifyIncoming(verifier, request.body, request.headers);
				} catch {
					return reply.code(400).send({ code: "INVALID_WEBHOOK" });
				}
				if (call) {
					const proposed = inboundDecision(
						call,
						config.INBOUND_ROUTES,
						config.INBOUND_ALLOWED_CALLERS,
						config.INBOUND_OWNER_CALLERS,
					);
					const decision = await store.reserve(call, proposed, limits);
					if (decision)
						await store.record(
							call.sessionId,
							await provider.decide(call.sessionId, decision),
						);
				}
				return reply.code(204).send();
			},
		);
	});
}
