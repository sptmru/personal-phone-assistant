import { and, eq, isNotNull, lte, sql } from "drizzle-orm";
import type {
	InboundDecision,
	IncomingCall,
} from "../../telephony/src/inbound.js";
import type { Database } from "./db.js";
import { inboundCalls, inbox, operations, workers } from "./schema.js";

export type InboundLimits = {
	window: string;
	maxCalls: number;
	durationSeconds: number;
};
type DecisionState = "APPLIED" | "FAILED" | "UNKNOWN";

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
					}>(sql`
						select exists(select 1 from ${workers} where inbound and heartbeat_at > now() - interval '5 seconds') ready,
							(exists(select 1 from ${operations} where active_slot is not null) or
							 exists(select 1 from ${inboundCalls} where active_slot is not null)) occupied,
							(select count(*)::int from ${inboundCalls} where test_window = ${limits.window}) used`);
					if (!admission.ready)
						decision = {
							action: "reject",
							status: 480,
							reason: "INBOUND_WORKER_UNAVAILABLE",
						};
					else if (admission.occupied || admission.used >= limits.maxCalls) {
						decision = {
							action: "reject",
							status: 486,
							reason: admission.occupied
								? "CAPACITY_HELD"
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
							window: limits.window,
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

	async close(sessionId: string) {
		await this.db
			.update(inboundCalls)
			.set({ state: "CLOSED", activeSlot: null })
			.where(
				and(
					eq(inboundCalls.sessionId, sessionId),
					isNotNull(inboundCalls.activeSlot),
				),
			);
	}
}
