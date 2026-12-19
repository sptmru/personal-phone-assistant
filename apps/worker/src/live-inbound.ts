import type { InboundStore } from "../../../packages/persistence/src/inbound-store.js";
import type { LiveCallControl } from "../../../packages/telephony/src/openai-live.js";

export class LiveInboundWorker {
	constructor(
		private readonly store: InboundStore,
		private readonly provider: LiveCallControl,
		readonly enabled: boolean,
	) {}

	async recover() {
		for (const { sessionId } of await this.store.expired(new Date())) {
			if (await this.provider.hangup(sessionId))
				await this.store.close(sessionId);
		}
	}
}
