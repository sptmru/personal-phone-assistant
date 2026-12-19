import { randomUUID } from "node:crypto";
import { and, asc, eq, gte, inArray, isNull, lt, lte, or } from "drizzle-orm";
import type { Database } from "./db.js";
import { notificationDeliveries as deliveries, taskEvents } from "./schema.js";

const retrySeconds = [5, 15, 60, 300];

export class NotificationStore {
	constructor(private readonly db: Database) {}

	claim(start: Date, now: Date) {
		return this.db.transaction(async (tx) => {
			const [selected] = await tx
				.select({ event: taskEvents, previous: deliveries })
				.from(taskEvents)
				.leftJoin(deliveries, eq(deliveries.eventId, taskEvents.id))
				.where(
					and(
						gte(taskEvents.occurredAt, start),
						or(
							inArray(taskEvents.state, ["COMPLETED", "FAILED", "CANCELLED"]),
							inArray(taskEvents.reason, [
								"DIAL_APPROVAL_REQUESTED",
								"INBOUND_CALLBACK_LINKED",
							]),
						),
						isNull(deliveries.deliveredAt),
						or(
							isNull(deliveries.eventId),
							and(
								lte(deliveries.nextAt, now),
								lt(deliveries.attempts, retrySeconds.length + 1),
							),
						),
					),
				)
				.orderBy(asc(taskEvents.occurredAt), asc(taskEvents.id))
				.limit(1)
				.for("update", { skipLocked: true, of: taskEvents });
			if (!selected) return;
			const { event, previous } = selected;
			const claim = {
				eventId: event.id,
				attempts: (previous?.attempts ?? 0) + 1,
				lease: randomUUID(),
				nextAt: new Date(now.getTime() + 10_000),
			};
			await tx
				.insert(deliveries)
				.values(claim)
				.onConflictDoUpdate({ target: deliveries.eventId, set: claim });
			return { event, claim };
		});
	}

	async finish(
		claim: { eventId: string; lease: string; attempts: number },
		success: boolean,
		now: Date,
	) {
		const backoff = retrySeconds[claim.attempts - 1] ?? 0;
		await this.db
			.update(deliveries)
			.set(
				success
					? { deliveredAt: now }
					: { nextAt: new Date(now.getTime() + 1_000 * backoff) },
			)
			.where(
				and(
					eq(deliveries.eventId, claim.eventId),
					eq(deliveries.lease, claim.lease),
					isNull(deliveries.deliveredAt),
				),
			);
	}
}
