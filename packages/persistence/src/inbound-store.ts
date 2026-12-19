import { and, eq, gt, isNotNull, isNull, lt, lte, or, sql } from "drizzle-orm";
import type {
	InboundDecision,
	IncomingCall,
} from "../../telephony/src/inbound.js";
import type { Observation } from "../../telephony/src/outbound.js";
import { publishInboundMessage, scheduleOwnerReasoning } from "./task-store.js";
import type { Database, Transaction } from "./db.js";
import { inboundCalls, inbox, operations, workers } from "./schema.js";

export type InboundLimits = { maxCalls: number; durationSeconds: number } & (
	| { mode?: "live-test"; window: string }
	| { mode: "production"; timeZone: string }
);
type DecisionState = "APPLIED" | "FAILED" | "UNKNOWN";
const maxCleanupAttempts = 4;

export class InboundStore {
	constructor(private readonly db: Database) {}

	reserve(
		call: IncomingCall,
		proposed: InboundDecision,
		limits?: InboundLimits,
	) {
		return this.db.transaction(async (tx) => {
			// Use the same lock as outbound admission to reserve the shared SIP slot.
			await tx.execute(
				sql`select pg_advisory_xact_lock(hashtext('ppa-outbound-admission'))`,
			);
			const eventKeys = [
				`event:${call.eventId}`,
				`delivery:${call.deliveryId}`,
			];
			const receipt = await tx
				.insert(inbox)
				.values(
					eventKeys.map((eventKey) => ({
						provider: "openai-live-inbound",
						eventKey,
						observation: { sessionId: call.sessionId },
					})),
				)
				.onConflictDoNothing()
				.returning({ eventKey: inbox.eventKey });
			if (receipt.length !== eventKeys.length) return;
			const [existing] = await tx
				.select({ id: inboundCalls.sessionId })
				.from(inboundCalls)
				.where(eq(inboundCalls.sessionId, call.sessionId));
			if (existing) return;

			let decision = proposed;
			if (proposed.action === "accept") {
				if (!limits)
					decision = {
						action: "reject",
						status: 480,
						reason: "INBOUND_DISABLED",
					};
				else {
					const {
						rows: [admission],
					} = await tx.execute<{
						ready: boolean;
						occupied: boolean;
						used: number;
						ownerReady: boolean;
						ownerAttempts: number;
					}>(sql`
						select exists(select 1 from ${workers} where mode = ${limits.mode ?? "live-test"} and inbound and heartbeat_at > now() - interval '5 seconds') ready,
							exists(select 1 from ${workers} where mode = ${limits.mode ?? "live-test"} and inbound_owner and heartbeat_at > now() - interval '5 seconds') "ownerReady",
							(select count(*)::int from ${inboundCalls} where mode = 'owner' and caller = ${call.caller ?? null}
							 and created_at >= now() - interval '10 minutes') "ownerAttempts",
							(exists(select 1 from ${operations} where active_slot is not null) or
							 exists(select 1 from ${inboundCalls} where active_slot is not null)) occupied,
							(select count(*)::int from ${inboundCalls} where ${
								limits.mode === "production"
									? sql`test_window is null and action = 'accept' and created_at >= (date_trunc('day', now() at time zone ${limits.timeZone}) at time zone ${limits.timeZone})`
									: sql`test_window = ${limits.window}`
							}) used`);
					if (!admission.ready)
						decision = {
							action: "reject",
							status: 480,
							reason: "INBOUND_WORKER_UNAVAILABLE",
						};
					else if (proposed.route.mode === "owner" && !admission.ownerReady)
						decision = {
							action: "reject",
							status: 480,
							reason: "OWNER_WORKER_UNAVAILABLE",
						};
					else if (
						proposed.route.mode === "owner" &&
						admission.ownerAttempts >= 3
					)
						decision = {
							action: "reject",
							status: 486,
							reason: "OWNER_ATTEMPT_LIMIT",
						};
					else if (admission.occupied || admission.used >= limits.maxCalls) {
						decision = {
							action: "reject",
							status: 486,
							reason: admission.occupied
								? "CAPACITY_HELD"
								: limits.mode === "production"
									? "DAILY_LIMIT_REACHED"
									: "TEST_LIMIT_REACHED",
						};
					}
				}
			}
			const accepted =
				decision.action === "accept" &&
				limits &&
				decision.route.mode !== "reject"
					? {
							caller: call.caller,
							did: decision.route.did,
							trunk: decision.route.trunk,
							mode: decision.route.mode,
							window: limits.mode === "production" ? null : limits.window,
							activeSlot: 1,
							stopAt: new Date(Date.now() + limits.durationSeconds * 1000),
						}
					: {};
			await tx.insert(inboundCalls).values({
				sessionId: call.sessionId,
				action: decision.action,
				state: "SUBMITTING",
				reason:
					decision.action === "accept" ? "ROUTE_MATCHED" : decision.reason,
				...accepted,
			});
			return decision;
		});
	}

	async record(sessionId: string, state: DecisionState) {
		await this.db
			.update(inboundCalls)
			.set({ state, ...(state === "FAILED" && { activeSlot: null }) })
			.where(
				and(
					eq(inboundCalls.sessionId, sessionId),
					eq(inboundCalls.state, "SUBMITTING"),
				),
			);
	}

	expired(now: Date) {
		return this.db
			.select({ sessionId: inboundCalls.sessionId })
			.from(inboundCalls)
			.where(
				and(isNotNull(inboundCalls.activeSlot), lte(inboundCalls.stopAt, now)),
			);
	}

	async claimCleanup(sessionId: string, now: Date) {
		const [claimed] = await this.db
			.update(inboundCalls)
			.set({
				cleanupAttempts: sql`${inboundCalls.cleanupAttempts} + 1`,
				nextCleanupAt: sql`${now.toISOString()}::timestamptz + interval '5 seconds' * power(2, ${inboundCalls.cleanupAttempts})`,
			})
			.where(
				and(
					eq(inboundCalls.sessionId, sessionId),
					isNotNull(inboundCalls.activeSlot),
					lt(inboundCalls.cleanupAttempts, maxCleanupAttempts),
					isNull(inboundCalls.cleanupAcknowledgedAt),
					or(
						isNull(inboundCalls.nextCleanupAt),
						lte(inboundCalls.nextCleanupAt, now),
					),
				),
			)
			.returning({ id: inboundCalls.sessionId });
		return !!claimed;
	}

	async acknowledgeCleanup(sessionId: string) {
		await this.db
			.update(inboundCalls)
			.set({ cleanupAcknowledgedAt: new Date() })
			.where(
				and(
					eq(inboundCalls.sessionId, sessionId),
					isNull(inboundCalls.cleanupAcknowledgedAt),
				),
			);
	}

	unresolved(now = new Date()) {
		return this.db
			.select({
				session_id: inboundCalls.sessionId,
				decision_state: inboundCalls.state,
				deadline: inboundCalls.stopAt,
				cleanup_attempts: inboundCalls.cleanupAttempts,
				cleanup_acknowledged_at: inboundCalls.cleanupAcknowledgedAt,
			})
			.from(inboundCalls)
			.where(
				and(isNotNull(inboundCalls.activeSlot), lte(inboundCalls.stopAt, now)),
			);
	}

	confirmEnded(
		sessionId: string,
		evidence: {
			source: "provider-finalization" | "carrier-cdr";
			reference: string;
		},
	) {
		return this.db.transaction(async (tx) => {
			const [call] = await tx
				.select()
				.from(inboundCalls)
				.where(eq(inboundCalls.sessionId, sessionId))
				.for("update");
			if (!call?.activeSlot || !call.stopAt || call.stopAt > new Date())
				return false;
			await tx.insert(inbox).values({
				provider: "operator-inbound",
				eventKey: sessionId,
				observation: evidence,
			});
			await this.complete(tx, call, true, null);
			return true;
		});
	}

	async claim(now: Date, ownerEnabled: boolean) {
		const [call] = await this.db
			.update(inboundCalls)
			.set({ observingSince: now })
			.where(
				and(
					eq(inboundCalls.state, "APPLIED"),
					isNotNull(inboundCalls.activeSlot),
					isNull(inboundCalls.observingSince),
					ownerEnabled ? undefined : sql`${inboundCalls.mode} <> 'owner'`,
					gt(inboundCalls.stopAt, now),
				),
			)
			.returning();
		return call;
	}

	async markOwnerVerified(sessionId: string) {
		await this.db
			.update(inboundCalls)
			.set({ ownerVerifiedAt: new Date() })
			.where(
				and(
					eq(inboundCalls.sessionId, sessionId),
					eq(inboundCalls.mode, "owner"),
					isNotNull(inboundCalls.activeSlot),
					isNull(inboundCalls.ownerVerifiedAt),
				),
			);
	}

	createOwnerTask(sessionId: string, objective: string) {
		return this.db.transaction(async (tx) => {
			const [call] = await tx
				.select()
				.from(inboundCalls)
				.where(eq(inboundCalls.sessionId, sessionId))
				.for("update");
			if (
				call?.mode !== "owner" ||
				!call.ownerVerifiedAt ||
				!call.activeSlot ||
				!call.stopAt ||
				call.stopAt <= new Date()
			)
				return;
			const taskId = await scheduleOwnerReasoning(tx, sessionId, objective);
			if (taskId)
				await tx
					.update(inboundCalls)
					.set({ taskId })
					.where(eq(inboundCalls.sessionId, sessionId));
			return taskId;
		});
	}

	async capture(
		sessionId: string,
		event: Extract<Observation, { kind: "transcript" }>,
	) {
		await this.db.transaction(async (tx) => {
			const [call] = await tx
				.select()
				.from(inboundCalls)
				.where(eq(inboundCalls.sessionId, sessionId))
				.for("update");
			if (!call?.activeSlot || call.mode === "owner") return;
			const segments = call.segments ?? [];
			if (segments.length >= 128 || segments.some(({ id }) => id === event.id))
				return;
			await tx
				.update(inboundCalls)
				.set({
					segments: [
						...segments,
						{
							id: event.id,
							text: event.delta,
							speaker: event.speaker,
							observedAt: new Date().toISOString(),
							startMs: event.startMs,
							endMs: event.endMs,
						},
					],
				})
				.where(eq(inboundCalls.sessionId, sessionId));
		});
	}

	async close(
		sessionId: string,
		observationGap = true,
		usageSeconds: number | null = null,
	) {
		await this.db.transaction(async (tx) => {
			const [call] = await tx
				.select()
				.from(inboundCalls)
				.where(eq(inboundCalls.sessionId, sessionId))
				.for("update");
			if (call?.activeSlot)
				await this.complete(tx, call, observationGap, usageSeconds);
		});
	}

	private async complete(
		tx: Transaction,
		call: typeof inboundCalls.$inferSelect,
		observationGap: boolean,
		usageSeconds: number | null,
	) {
		const taskId =
			call.state === "APPLIED" &&
			(call.mode === "assistant" || call.mode === "task")
				? await publishInboundMessage(tx, {
						sessionId: call.sessionId,
						caller: call.caller,
						mode: call.mode,
						startedAt: call.createdAt,
						endedAt: new Date(),
						segments: call.segments ?? [],
						observationGap:
							observationGap ||
							!call.observingSince ||
							(call.segments?.length ?? 0) >= 128,
						usageSeconds,
					})
				: call.taskId;
		await tx
			.update(inboundCalls)
			.set({ state: "CLOSED", activeSlot: null, segments: null, taskId })
			.where(eq(inboundCalls.sessionId, call.sessionId));
	}
}
