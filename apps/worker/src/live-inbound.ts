import type { Logger } from "pino";
import type { InboundStore } from "../../../packages/persistence/src/inbound-store.js";
import type { LiveCallControl } from "../../../packages/telephony/src/openai-live.js";
import type { Observation } from "../../../packages/telephony/src/outbound.js";

export class LiveInboundWorker {
	private readonly stopping = new AbortController();
	private active?: Promise<void>;

	constructor(
		private readonly store: InboundStore,
		private readonly provider: LiveCallControl,
		readonly enabled: boolean,
		private readonly logger: Logger,
	) {}

	async recover() {
		for (const { sessionId } of await this.store.expired(new Date())) {
			if (await this.provider.hangup(sessionId))
				await this.store.close(sessionId);
		}
		if (!this.enabled || this.active || this.stopping.signal.aborted) return;
		const call = await this.store.claim(new Date());
		if (call?.stopAt) {
			this.active = this.observe(call.sessionId, call.stopAt)
				.catch(() => this.logger.warn("Inbound observation failed"))
				.finally(() => {
					this.active = undefined;
				});
		}
	}

	async stop() {
		this.stopping.abort();
		await this.active;
	}

	private async observe(id: string, stopAt: Date) {
		const observed = new AbortController();
		const signal = AbortSignal.any([
			this.stopping.signal,
			observed.signal,
			AbortSignal.timeout(Math.max(0, stopAt.getTime() - Date.now())),
		]);
		let closed: Extract<Observation, { kind: "closed" }> | undefined;
		try {
			await this.provider.observe(id, signal, async (event, sideband) => {
				if (event.kind === "transcript") await this.store.capture(id, event);
				if (event.kind === "delegation")
					sideband.append(
						event.delegationId,
						"Continue taking the caller’s message. There is no private information or external action available.",
					);
				if (event.kind === "closed") {
					closed = event;
					observed.abort();
				}
				return true;
			});
		} finally {
			if (closed)
				await this.store.close(
					id,
					closed.reason === "connection_lost",
					closed.seconds,
				);
			else if (await this.provider.hangup(id)) await this.store.close(id);
		}
	}
}
