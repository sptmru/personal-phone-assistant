import type {
	ActionState,
	DialParameters,
} from "../../task-management/src/pending-action.js";
import {
	boolean,
	check,
	doublePrecision,
	index,
	integer,
	jsonb,
	pgTable,
	text,
	timestamp,
	uniqueIndex,
	uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { ReasoningResult } from "../../reasoning/src/reasoning.js";
import type { Scope } from "../../shared-kernel/src/errors.js";
import type {
	CallAttempt,
	ExecutionMode,
	TaskRequest,
	TaskResult,
	TaskState,
} from "../../task-management/src/task.js";

const time = (name: string) =>
	timestamp(name, { withTimezone: true, mode: "date" });

export const tasks = pgTable(
	"tasks",
	{
		id: uuid("id").defaultRandom().primaryKey(),
		actorId: text("actor_id").notNull(),
		idempotencyKey: text("idempotency_key").notNull(),
		request: jsonb("request").$type<TaskRequest>().notNull(),
		mode: text("mode").$type<ExecutionMode>().notNull().default("local-test"),
		state: text("state").$type<TaskState>().notNull(),
		result: jsonb("result").$type<TaskResult>(),
		cancellationRequested: boolean("cancellation_requested")
			.notNull()
			.default(false),
		revision: integer("revision").notNull().default(0),
		createdAt: time("created_at").notNull().defaultNow(),
		notBefore: time("not_before").notNull(),
		deadline: time("deadline").notNull(),
	},
	(table) => [
		uniqueIndex("tasks_actor_operation_key").on(
			table.actorId,
			table.idempotencyKey,
		),
		index("tasks_recent").on(table.createdAt.desc(), table.id.desc()),
		check("tasks_valid_window", sql`${table.deadline} > ${table.notBefore}`),
		check(
			"tasks_valid_state",
			sql`${table.state} in ('CREATED','QUEUED','RUNNING','WAITING_USER','WAITING_RETRY','COMPLETED','FAILED','CANCELLED')`,
		),
	],
);

export const taskEvents = pgTable(
	"task_events",
	{
		id: uuid("id").defaultRandom().primaryKey(),
		taskId: uuid("task_id")
			.notNull()
			.references(() => tasks.id, { onDelete: "cascade" }),
		type: text("type").notNull(),
		state: text("state").$type<TaskState>().notNull(),
		reason: text("reason").notNull(),
		occurredAt: time("occurred_at").notNull().defaultNow(),
	},
	(table) => [
		index("task_events_task_time").on(table.taskId, table.occurredAt),
	],
);

export const callAttempts = pgTable(
	"call_attempts",
	{
		id: uuid("id").defaultRandom().primaryKey(),
		taskId: uuid("task_id")
			.notNull()
			.references(() => tasks.id, { onDelete: "cascade" }),
		state: text("state").$type<CallAttempt["state"]>().notNull(),
		outcome: text("outcome").$type<CallAttempt["outcome"]>(),
		direction: text("direction")
			.$type<"outbound" | "inbound">()
			.notNull()
			.default("outbound"),
		createdAt: time("created_at").notNull().defaultNow(),
		endedAt: time("ended_at"),
		costCents: doublePrecision("cost_cents"),
		usageSeconds: doublePrecision("usage_seconds"),
		observationGap: boolean("observation_gap").notNull().default(false),
		segments: jsonb("segments").$type<CallAttempt["segments"]>(),
	},
	(table) => [
		index("call_attempts_timeline").on(table.taskId, table.createdAt),
	],
);

export const outbox = pgTable(
	"outbox",
	{
		id: uuid("id").defaultRandom().primaryKey(),
		operationKey: text("operation_key").notNull().unique(),
		taskId: uuid("task_id")
			.notNull()
			.references(() => tasks.id, { onDelete: "cascade" }),
		type: text("type").notNull(),
		startAfter: time("start_after").notNull(),
		createdAt: time("created_at").notNull().defaultNow(),
		dispatchedAt: time("dispatched_at"),
	},
	(table) => [
		index("outbox_pending")
			.on(table.createdAt)
			.where(sql`${table.dispatchedAt} is null`),
	],
);

export const inbox = pgTable(
	"provider_inbox",
	{
		provider: text("provider").notNull(),
		eventKey: text("event_key").notNull(),
		receivedAt: time("received_at").notNull().defaultNow(),
		observation: jsonb("observation")
			.$type<Record<string, unknown>>()
			.notNull(),
	},
	(table) => [
		uniqueIndex("provider_inbox_event").on(table.provider, table.eventKey),
	],
);

export const operations = pgTable(
	"operations",
	{
		key: text("key").primaryKey(),
		taskId: uuid("task_id")
			.notNull()
			.references(() => tasks.id, { onDelete: "cascade" }),
		type: text("type").notNull(),
		state: text("state").notNull(),
		attemptId: uuid("attempt_id").references(() => callAttempts.id),
		sessionRef: text("session_ref"),
		stopAt: time("stop_at"),
		leaseOwner: text("lease_owner"),
		leaseUntil: time("lease_until"),
		activeSlot: integer("active_slot"),
		estimateCents: integer("estimate_cents").notNull().default(0),
		createdAt: time("created_at").notNull().defaultNow(),
	},
	(table) => [
		uniqueIndex("operations_capacity_slot").on(table.activeSlot),
		index("operations_task").on(table.taskId),
	],
);

export const workers = pgTable("worker_readiness", {
	id: uuid("id").primaryKey(),
	mode: text("mode").$type<ExecutionMode>().notNull().default("local-test"),
	inbound: boolean("inbound").notNull().default(false),
	inboundOwner: boolean("inbound_owner").notNull().default(false),
	heartbeatAt: time("heartbeat_at").notNull(),
});

export const oauthClients = pgTable("oauth_clients", {
	id: text("id").primaryKey(),
	info: jsonb("info").$type<OAuthClientInformationFull>().notNull(),
	registeredAt: time("registered_at").notNull().defaultNow(),
	approved: boolean("approved").notNull().default(false),
});

export const oauthRequests = pgTable(
	"oauth_requests",
	{
		digest: text("digest").primaryKey(),
		clientId: text("client_id")
			.notNull()
			.references(() => oauthClients.id, { onDelete: "cascade" }),
		resource: text("resource").notNull(),
		scopes: jsonb("scopes").$type<Scope[]>().notNull(),
		redirectUri: text("redirect_uri").notNull(),
		challenge: text("challenge").notNull(),
		state: text("state"),
		approved: boolean("approved").notNull().default(false),
		failures: integer("failures").notNull().default(0),
		expiresAt: time("expires_at").notNull(),
	},
	(table) => [index("oauth_requests_expiry").on(table.expiresAt)],
);

export const oauthGrants = pgTable("oauth_grants", {
	accessDigest: text("access_digest").primaryKey(),
	refreshDigest: text("refresh_digest").notNull().unique(),
	clientId: text("client_id")
		.notNull()
		.references(() => oauthClients.id, { onDelete: "cascade" }),
	resource: text("resource").notNull(),
	scopes: jsonb("scopes").$type<Scope[]>().notNull(),
	accessExpiresAt: time("access_expires_at").notNull(),
	refreshExpiresAt: time("refresh_expires_at").notNull(),
});

export const reasoningSessions = pgTable("reasoning_sessions", {
	taskId: uuid("task_id")
		.primaryKey()
		.references(() => tasks.id, { onDelete: "cascade" }),
	backend: text("backend").$type<"codex" | "openrouter">().notNull(),
	checkpoint: text("checkpoint"),
});

export const delegations = pgTable(
	"delegations",
	{
		id: uuid("id").defaultRandom().primaryKey(),
		taskId: uuid("task_id")
			.notNull()
			.references(() => tasks.id, { onDelete: "cascade" }),
		attemptId: uuid("attempt_id")
			.notNull()
			.references(() => callAttempts.id),
		sessionId: text("session_id").notNull(),
		providerId: text("provider_id").notNull(),
		offsetMs: integer("offset_ms"),
		state: text("state").notNull(),
		delivery: text("delivery").notNull().default("NONE"),
		evidenceSegmentId: uuid("evidence_segment_id"),
		usage: jsonb("usage").$type<NonNullable<ReasoningResult["usage"]>>(),
		createdAt: time("created_at").notNull().defaultNow(),
	},
	(table) => [
		uniqueIndex("delegations_provider_key").on(
			table.sessionId,
			table.providerId,
		),
		uniqueIndex("delegations_one_active")
			.on(table.taskId)
			.where(sql`${table.state} = 'RUNNING'`),
		index("delegations_task").on(table.taskId),
	],
);

export const inboundCalls = pgTable("inbound_calls", {
	sessionId: text("session_id").primaryKey(),
	action: text("action").$type<"accept" | "reject">().notNull(),
	state: text("state")
		.$type<"SUBMITTING" | "APPLIED" | "FAILED" | "UNKNOWN" | "CLOSED">()
		.notNull(),
	reason: text("reason").notNull(),
	did: text("did"),
	caller: text("caller"),
	trunk: text("trunk"),
	mode: text("mode").$type<"assistant" | "task" | "owner">(),
	window: text("test_window"),
	activeSlot: integer("active_slot").unique(),
	stopAt: time("stop_at"),
	cleanupAttempts: integer("cleanup_attempts").notNull().default(0),
	nextCleanupAt: time("next_cleanup_at"),
	cleanupAcknowledgedAt: time("cleanup_acknowledged_at"),
	observingSince: time("observing_since"),
	ownerVerifiedAt: time("owner_verified_at"),
	segments: jsonb("segments").$type<CallAttempt["segments"]>(),
	taskId: uuid("task_id").references(() => tasks.id, { onDelete: "set null" }),
	createdAt: time("created_at").notNull().defaultNow(),
});

export const pendingActions = pgTable(
	"pending_actions",
	{
		id: uuid("id").defaultRandom().primaryKey(),
		taskId: uuid("task_id")
			.notNull()
			.references(() => tasks.id, { onDelete: "cascade" }),
		operationKey: text("operation_key").notNull().unique(),
		state: text("state").$type<ActionState>().notNull(),
		parameters: jsonb("parameters").$type<DialParameters>().notNull(),
		expiresAt: time("expires_at").notNull(),
		decidedAt: time("decided_at"),
		createdAt: time("created_at").notNull().defaultNow(),
	},
	(table) => [index("pending_actions_expiry").on(table.state, table.expiresAt)],
);

export const notificationDeliveries = pgTable("notification_deliveries", {
	eventId: uuid("event_id")
		.primaryKey()
		.references(() => taskEvents.id, { onDelete: "cascade" }),
	attempts: integer("attempts").notNull(),
	lease: uuid("lease").notNull(),
	nextAt: time("next_at").notNull(),
	deliveredAt: time("delivered_at"),
});
