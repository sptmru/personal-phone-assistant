import { Webhook } from "standardwebhooks";
import type { NotificationStore } from "../../../packages/persistence/src/notification-store.js";

export class Notifications {
	private readonly webhook: Webhook;

	constructor(
		private readonly store: NotificationStore,
		secret: string,
		private readonly endpoint: string,
		private readonly start: Date,
		private readonly send: typeof fetch = fetch,
		private readonly now: () => Date = () => new Date(),
	) {
		this.webhook = new Webhook(secret);
	}

	async pump() {
		const now = this.now();
		const next = await this.store.claim(this.start, now);
		if (!next) return;
		const { event, claim } = next;
		const type =
			event.reason === "DIAL_APPROVAL_REQUESTED"
				? "approval.requested"
				: event.reason.startsWith("INBOUND_")
					? "inbound.message"
					: "task.finished";
		const payload = JSON.stringify({
			id: event.id,
			type,
			schema_version: 1,
			occurred_at: event.occurredAt.toISOString(),
			data: { task_id: event.taskId, status: event.state },
		});
		let success = false;
		try {
			const response = await this.send(this.endpoint, {
				method: "POST",
				redirect: "error",
				signal: AbortSignal.timeout(3000),
				body: payload,
				headers: {
					"content-type": "application/json",
					"webhook-id": event.id,
					"webhook-timestamp": String(Math.floor(now.getTime() / 1000)),
					"webhook-signature": this.webhook.sign(event.id, now, payload),
				},
			});
			void response.body?.cancel().catch(() => undefined);
			success = response.ok;
		} catch {
			// Network status is ambiguous. Receivers deduplicate by the stable event ID.
		}
		await this.store.finish(claim, success, this.now());
	}
}
