import type { PendingActions } from "../../../packages/persistence/src/pending-actions.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import baseline from "../../../docs/contracts/legacy-mcp/fixtures.json" with {
	type: "json",
};
import type { Config } from "../../../packages/shared-kernel/src/config.js";
import {
	AppError,
	type Actor,
	requireScope,
	type Scope,
	scopes,
} from "../../../packages/shared-kernel/src/errors.js";
import type { Tasks } from "../../../packages/task-management/src/service.js";
import {
	actionResponse,
	callView,
	createTask,
	legacyAttempts,
	legacyCreate,
	legacyState,
	legacyStatus,
	resultView,
	taskId,
	taskView,
	transcriptView,
} from "./contracts.js";
import {
	createCanonicalTask,
	inspectCall,
	legacyCreateTask,
	listCanonicalTasks,
} from "./use-cases.js";

function envelope(value: Record<string, unknown>, isError = false) {
	return {
		content: [{ type: "text" as const, text: JSON.stringify(value) }],
		structuredContent: value,
		isError,
	};
}

function serverFor(tasks: Tasks, actor: Actor, actions: PendingActions) {
	const server = new McpServer(baseline.serverInfo);
	const tool = <Schema extends z.ZodObject>(
		name: string,
		schema: Schema,
		scope: Scope,
		run: (input: z.output<Schema>) => Promise<Record<string, unknown>>,
		summary?: string,
	) => {
		const legacy = baseline.toolsList.tools.find((def) => def.name === name);
		const advertised: z.ZodObject = schema;
		server.registerTool(
			name,
			{
				inputSchema: advertised,
				description: legacy?.description ?? summary,
				annotations: legacy?.annotations ?? {
					readOnlyHint: scope === "calls:read",
				},
				_meta: { securitySchemes: [{ type: "oauth2", scopes: [scope] }] },
			},
			async (input) => {
				try {
					requireScope(actor, scope);
					return envelope(await run(schema.parse(input)));
				} catch (error) {
					return envelope(
						{
							error:
								error instanceof AppError
									? error.message
									: "Task operation unavailable.",
						},
						true,
					);
				}
			},
		);
	};
	tool("create_call_task", legacyCreate, "calls:write", async (input) => {
		const task = await legacyCreateTask(tasks, actor, input);
		return { taskId: task.id, state: legacyState(task) };
	});
	tool("get_call_task", taskId, "calls:read", async ({ taskId }) => {
		const { task, attempts } = await tasks.inspect(actor, taskId);
		return { ...legacyStatus(task), attempts: legacyAttempts(attempts) };
	});
	tool("get_call_result", taskId, "calls:read", async ({ taskId }) => {
		const { task, attempts } = await tasks.inspect(actor, taskId);
		const status = legacyStatus(task);
		return {
			...status,
			attemptCount: attempts.length,
			attempts: legacyAttempts(attempts),
			result:
				task.result && status.outcome
					? {
							outcome: status.outcome,
							summary: task.result.summary,
							evidence: task.result.evidence ?? [],
							...(task.result.data !== undefined && { data: task.result.data }),
							...(task.result.dataStatus && {
								dataStatus: task.result.dataStatus,
							}),
						}
					: null,
		};
	});
	tool("get_call_transcript", taskId, "calls:read", async ({ taskId }) => {
		const { task, attempts } = await tasks.inspect(actor, taskId);
		return {
			...legacyStatus(task),
			attempts: attempts.map((attempt) => ({
				attemptId: attempt.id,
				segments:
					attempt.segments?.map(({ id, speaker, text }) => ({
						id,
						speaker,
						text,
					})) ?? null,
			})),
		};
	});
	tool("list_call_tasks", z.object({}), "calls:read", async () => ({
		tasks: (await tasks.list(actor, 50)).map(legacyStatus),
	}));
	tool("cancel_call_task", taskId, "calls:write", async ({ taskId }) =>
		legacyStatus(await tasks.cancel(actor, taskId)),
	);

	const canonId = z.strictObject({ task_id: z.uuid() });
	tool(
		"create_task",
		createTask.extend({
			idempotency_key: z.string().trim().min(1).max(120).optional(),
		}),
		"calls:write",
		async ({ idempotency_key, ...input }) => {
			const task = await createCanonicalTask(
				tasks,
				actor,
				input,
				idempotency_key,
			);
			return { task_id: task.id, status: task.state };
		},
		"Create a durable task within the configured outbound policy.",
	);
	tool(
		"get_task",
		canonId,
		"calls:read",
		async ({ task_id }) => {
			const { task, attempts } = await tasks.inspect(actor, task_id);
			return taskView(task, attempts);
		},
		"Get task state and associated calls.",
	);
	tool(
		"get_task_result",
		canonId,
		"calls:read",
		async ({ task_id }) => {
			const { task, attempts } = await tasks.inspect(actor, task_id);
			return { result: resultView(task, attempts) };
		},
		"Get the observed task result.",
	);
	const callIds = canonId.extend({ call_id: z.uuid() });
	tool(
		"get_call_details",
		callIds,
		"calls:read",
		async ({ task_id, call_id }) => {
			const { task, call } = await inspectCall(tasks, actor, task_id, call_id);
			return callView(task, call);
		},
		"Get call progress and confirmed provider usage.",
	);
	tool(
		"get_call_segments",
		callIds.extend({
			limit: z.number().int().min(1).max(100).default(50),
			cursor: z.string().max(512).optional(),
		}),
		"calls:read",
		async ({ task_id, call_id, limit, cursor }) => {
			const { call } = await inspectCall(tasks, actor, task_id, call_id);
			return transcriptView(call, limit, cursor);
		},
		"Get transcript fragments containing untrusted caller speech.",
	);
	tool(
		"list_tasks",
		z.strictObject({
			limit: z.number().int().min(1).max(100).default(50),
			cursor: z.string().max(512).optional(),
		}),
		"calls:read",
		({ limit, cursor }) => listCanonicalTasks(tasks, actor, limit, cursor),
		"List tasks with an opaque cursor.",
	);
	tool(
		"cancel_task",
		canonId,
		"calls:write",
		async ({ task_id }) => {
			const task = await tasks.cancel(actor, task_id);
			return { task_id: task.id, status: task.state };
		},
		"Cancel a task and prevent further scheduled work.",
	);
	tool(
		"list_pending_actions",
		canonId,
		"calls:read",
		async ({ task_id }) => ({
			actions: (await actions.list(actor, task_id)).map(actionResponse),
		}),
		"List immutable call actions awaiting a decision from the creating client.",
	);
	tool(
		"decide_pending_action",
		canonId.extend({
			action_id: z.uuid(),
			decision: z.enum(["approve", "reject"]),
		}),
		"calls:write",
		async ({ task_id, action_id, decision }) =>
			actionResponse(await actions.decide(actor, task_id, action_id, decision)),
		"Approve or reject one exact call action.",
	);
	return server;
}

export type Authenticate = (
	authorization?: string,
) => Promise<Actor | undefined>;

export function registerMcp(
	app: FastifyInstance,
	tasks: Tasks,
	authenticate: Authenticate,
	config: Config,
	issuer: string | undefined,
	actions: PendingActions,
) {
	const resource = config.MCP_PUBLIC_URL;
	const metadataPath = "/.well-known/oauth-protected-resource/mcp";
	if (resource && issuer) {
		const metadata = {
			resource,
			authorization_servers: [issuer],
			scopes_supported: scopes,
			bearer_methods_supported: ["header"],
		};
		app.get(metadataPath, async () => metadata);
		app.get("/.well-known/oauth-protected-resource", async () => metadata);
	}
	app.route({
		method: ["POST", "GET", "DELETE"],
		url: "/mcp",
		bodyLimit: 64_000,
		handler: async (request, reply) => {
			const origin = request.headers.origin;
			if (origin && (!resource || origin !== new URL(resource).origin)) {
				return reply.code(403).send({ error: "Origin not allowed" });
			}
			const actor = await authenticate(request.headers.authorization);
			if (!actor) {
				const challenge =
					resource && issuer
						? `Bearer resource_metadata="${new URL(metadataPath, resource)}", scope="${scopes.join(" ")}"`
						: "Bearer";
				return reply
					.header("WWW-Authenticate", challenge)
					.code(401)
					.send({ error: "Unauthorized" });
			}
			const server = serverFor(tasks, actor, actions);
			const transport = new StreamableHTTPServerTransport({
				sessionIdGenerator: undefined,
				enableJsonResponse: true,
			});
			await server.connect(transport);
			reply.hijack();
			try {
				await transport.handleRequest(request.raw, reply.raw, request.body);
			} finally {
				await server.close();
			}
		},
	});
}
