import { randomUUID } from "node:crypto";
import fastifyExpress from "@fastify/express";
import Fastify, { type FastifyRequest, LogController } from "fastify";
import { sql } from "drizzle-orm";
import { z } from "zod";
import openapi from "../../../docs/contracts/openapi.json" with {
	type: "json",
};
import { authenticator } from "../../../packages/authorization/src/access.js";
import { OwnerOAuth } from "../../../packages/authorization/src/owner-oauth.js";
import type { Database } from "../../../packages/persistence/src/db.js";
import { PendingActions } from "../../../packages/persistence/src/pending-actions.js";
import { actionResponse } from "./contracts.js";
import { PostgresTasks } from "../../../packages/persistence/src/task-store.js";
import type { Config } from "../../../packages/shared-kernel/src/config.js";
import { AppError } from "../../../packages/shared-kernel/src/errors.js";
import { Tasks } from "../../../packages/task-management/src/service.js";
import { taskStates } from "../../../packages/task-management/src/task.js";
import {
	callView,
	createTask,
	resultView,
	taskId,
	taskView,
	transcriptView,
} from "./contracts.js";
import { registerInbound } from "./inbound.js";
import { registerMcp } from "./mcp.js";
import {
	createCanonicalTask,
	inspectCall,
	listCanonicalTasks,
} from "./use-cases.js";

const page = z.strictObject({
	limit: z.coerce.number().int().min(1).max(100).default(50),
	cursor: z.string().max(512).optional(),
});
const idempotency = z.string().trim().min(1).max(120).optional();
const callIds = taskId.extend({ callId: z.uuid() });
const actionIds = taskId.extend({ actionId: z.uuid() });

export async function buildApi(
	db: Database,
	config: Config,
	inboundFetch?: typeof fetch,
) {
	const app = Fastify({
		logger: { level: config.LOG_LEVEL },
		logController: new LogController({ disableRequestLogging: true }),
		genReqId: () => randomUUID(),
		bodyLimit: 64_000,
	});
	const store = new PostgresTasks(db);
	const actions = new PendingActions(db);
	const tasks = new Tasks(store, {
		enabled: config.APP_MODE !== "disabled" && config.ENABLE_OUTBOUND,
		mode: config.APP_MODE === "disabled" ? "local-test" : config.APP_MODE,
		allowedNumbers:
			config.APP_MODE === "production" ? null : config.OUTBOUND_ALLOWED_NUMBERS,
		maxCalls:
			config.APP_MODE === "production"
				? config.OUTBOUND_PRODUCTION_MAX_CALLS_PER_TASK
				: config.OUTBOUND_LIVE_MAX_CALLS_PER_TASK,
		reasoningBackends: [
			...(config.ENABLE_CODEX_REASONING ? ["codex"] : []),
			...(config.ENABLE_OPENROUTER_REASONING ? ["openrouter"] : []),
		],
	});
	const owner =
		config.MCP_PUBLIC_URL && config.MCP_OAUTH_APPROVAL_HASH
			? new OwnerOAuth(
					db,
					config.MCP_PUBLIC_URL,
					config.MCP_OAUTH_APPROVAL_HASH,
				)
			: undefined;
	const authenticate = authenticator(config, owner);
	if (owner) {
		await app.register(fastifyExpress);
		app.use(owner.middleware());
	}
	registerMcp(
		app,
		tasks,
		authenticate,
		config,
		owner?.issuer.href ?? config.MCP_OAUTH_ISSUER,
		actions,
	);

	async function actor(request: FastifyRequest) {
		const identity = await authenticate(request.headers.authorization);
		if (!identity) throw new AppError("UNAUTHORIZED", 401, "Unauthorized");
		return identity;
	}

	app.setErrorHandler((error, request, reply) => {
		if (error instanceof AppError) {
			if (error.statusCode === 401) reply.header("WWW-Authenticate", "Bearer");
			return reply.code(error.statusCode).send({
				code: error.code,
				message: error.message,
				correlation_id: request.id,
			});
		}
		if (error instanceof z.ZodError) {
			return reply.code(400).send({
				code: "INVALID_REQUEST",
				message: "Invalid request.",
				correlation_id: request.id,
			});
		}
		const status = (error as { statusCode?: number }).statusCode ?? 500;
		if (status >= 400 && status < 500) {
			return reply.code(status).send({
				code: "INVALID_REQUEST",
				message: "Invalid request.",
				correlation_id: request.id,
			});
		}
		request.log.error(
			{ errorType: error instanceof Error ? error.name : "unknown" },
			"Request failed",
		);
		return reply.code(500).send({
			code: "SERVICE_UNAVAILABLE",
			message: "Service unavailable.",
			correlation_id: request.id,
		});
	});

	await registerInbound(app, db, config, inboundFetch);

	app.get("/healthz", async () => ({ status: "ok" }));
	app.get("/readyz", async (_request, reply) => {
		try {
			const queue =
				config.APP_MODE === "live-test" || config.APP_MODE === "production"
					? "live-outbound"
					: "task-execution";
			const control = await db.execute<{ ready: boolean }>(sql`
        select exists (select 1 from pgboss.queue where name = ${queue})
          and exists (select 1 from worker_readiness where mode = ${config.APP_MODE}
          and heartbeat_at > now() - interval '10 seconds'
          and (not ${config.ENABLE_INBOUND} or inbound)) ready`);
			if (config.APP_MODE !== "disabled" && control.rows[0]?.ready)
				return { status: "ok" };
		} catch {
			/* Missing migration or database. */
		}
		return reply.code(503).send({ status: "unavailable" });
	});
	app.get("/openapi.json", async () => openapi);
	app.get("/metrics", async (_request, reply) => {
		const { rows: counts } = await db.execute<{
			state: string;
			count: string;
		}>(sql`select state, count(*)::text from tasks group by state`);
		const { rows: backlog } = await db.execute<{ count: string }>(
			sql`select count(*)::text from outbox where dispatched_at is null`,
		);
		const {
			rows: [telephony],
		} = await db.execute<{
			inbound_reserved: number;
			inbound_unresolved: number;
			approvals_pending: number;
			notifications_exhausted: number;
		}>(sql`
			select (select count(*)::int from inbound_calls where active_slot is not null) inbound_reserved,
			       (select count(*)::int from inbound_calls where active_slot is not null and stop_at < now()) inbound_unresolved,
			       (select count(*)::int from pending_actions where state = 'PENDING') approvals_pending,
			       (select count(*)::int from notification_deliveries where attempts >= 5 and delivered_at is null and next_at <= now()) notifications_exhausted`);
		const byStatus = new Map(counts.map(({ state, count }) => [state, count]));
		return reply
			.type("text/plain; version=0.0.4; charset=utf-8")
			.send(
				[
					"# TYPE ppa_tasks gauge",
					...taskStates.map(
						(state) =>
							`ppa_tasks{status="${state}"} ${byStatus.get(state) ?? 0}`,
					),
					"# TYPE ppa_task_dispatch_backlog gauge",
					`ppa_task_dispatch_backlog ${backlog[0]?.count ?? 0}`,
					"# TYPE ppa_inbound_slots_reserved gauge",
					`ppa_inbound_slots_reserved ${telephony.inbound_reserved}`,
					"# TYPE ppa_inbound_sessions_unresolved gauge",
					`ppa_inbound_sessions_unresolved ${telephony.inbound_unresolved}`,
					"# TYPE ppa_call_approvals_pending gauge",
					`ppa_call_approvals_pending ${telephony.approvals_pending}`,
					"# TYPE ppa_notifications_exhausted gauge",
					`ppa_notifications_exhausted ${telephony.notifications_exhausted}`,
					"",
				].join("\n"),
			);
	});

	app.post("/v2/tasks", async (request, reply) => {
		const identity = await actor(request);
		const task = await createCanonicalTask(
			tasks,
			identity,
			createTask.parse(request.body),
			idempotency.parse(request.headers["idempotency-key"]),
		);
		return reply
			.code(202)
			.header("Location", `/v2/tasks/${task.id}`)
			.send({ task_id: task.id, status: task.state });
	});
	app.get("/v2/tasks", async (request) => {
		const identity = await actor(request);
		const { limit, cursor } = page.parse(request.query);
		return listCanonicalTasks(tasks, identity, limit, cursor);
	});
	app.get("/v2/tasks/:taskId", async (request) => {
		const identity = await actor(request);
		const { task, attempts } = await tasks.inspect(
			identity,
			taskId.parse(request.params).taskId,
		);
		return taskView(task, attempts);
	});
	app.get("/v2/tasks/:taskId/result", async (request) => {
		const identity = await actor(request);
		const { task, attempts } = await tasks.inspect(
			identity,
			taskId.parse(request.params).taskId,
		);
		return resultView(task, attempts);
	});
	app.get("/v2/tasks/:taskId/calls/:callId", async (request) => {
		const identity = await actor(request);
		const { taskId, callId } = callIds.parse(request.params);
		const { task, call } = await inspectCall(tasks, identity, taskId, callId);
		return callView(task, call);
	});
	app.get("/v2/tasks/:taskId/calls/:callId/transcript", async (request) => {
		const identity = await actor(request);
		const { taskId, callId } = callIds.parse(request.params);
		const { limit, cursor } = page.parse(request.query);
		const { call } = await inspectCall(tasks, identity, taskId, callId);
		return transcriptView(call, limit, cursor);
	});
	app.get("/v2/tasks/:taskId/actions", async (request) => {
		const identity = await actor(request);
		return {
			actions: (
				await actions.list(identity, taskId.parse(request.params).taskId)
			).map(actionResponse),
		};
	});
	app.post("/v2/tasks/:taskId/actions/:actionId/decision", async (request) => {
		const identity = await actor(request);
		const { taskId, actionId } = actionIds.parse(request.params);
		const { decision } = z
			.strictObject({ decision: z.enum(["approve", "reject"]) })
			.parse(request.body);
		return actionResponse(
			await actions.decide(identity, taskId, actionId, decision),
		);
	});

	app.post("/v2/tasks/:taskId/cancel", async (request) => {
		const identity = await actor(request);
		const task = await tasks.cancel(
			identity,
			taskId.parse(request.params).taskId,
		);
		return taskView(task, await store.attempts(task.id));
	});
	return app;
}
