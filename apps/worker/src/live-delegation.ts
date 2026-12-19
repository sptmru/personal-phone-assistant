import { addAbortListener } from "node:events";
import type { Logger } from "pino";
import type {
	LiveClaim,
	OutboundStore,
} from "../../../packages/persistence/src/outbound-store.js";
import type {
	Backend,
	ReasoningBackend,
	ReasoningResult,
} from "../../../packages/reasoning/src/reasoning.js";
import type {
	Observation,
	Sideband,
} from "../../../packages/telephony/src/outbound.js";

const unavailable =
	"I could not verify an answer to that question. Continue the conversation without claiming a result.";

export class LiveDelegation {
	private active?: AbortController;

	constructor(
		private readonly store: OutboundStore,
		private readonly claim: LiveClaim,
		private readonly session: string,
		private readonly backend: Backend | undefined,
		private readonly reasoning: ReasoningBackend | undefined,
		private readonly signal: AbortSignal,
		private readonly log: Logger,
	) {}

	cancel() {
		this.active?.abort();
	}

	handle(
		event: Extract<Observation, { kind: "delegation" }>,
		sideband: Sideband,
	) {
		if (!sideband.isCurrent(event.delegationId)) return;
		this.cancel();
		const { backend, reasoning } = this;
		if (!backend || !reasoning) {
			sideband.append(event.delegationId, unavailable);
			return;
		}
		const controller = new AbortController();
		this.active = controller;
		const signal = AbortSignal.any([
			controller.signal,
			this.signal,
			sideband.signal,
		]);
		void this.run(
			event,
			sideband,
			backend,
			reasoning,
			signal,
			Date.now(),
		).catch(() => this.log.warn("Live delegation failed"));
	}

	private async run(
		event: Extract<Observation, { kind: "delegation" }>,
		sideband: Sideband,
		backend: Backend,
		reasoning: ReasoningBackend,
		signal: AbortSignal,
		startedAt: number,
	) {
		const append = (content: string, kind?: "thinking") =>
			!signal.aborted && sideband.append(event.delegationId, content, kind);
		if (signal.aborted) return;
		const entry = await this.store.beginDelegation(
			this.claim,
			this.session,
			event,
			backend,
		);
		if (!entry) {
			append(unavailable);
			return;
		}
		const expiresAt = Math.min(
			startedAt + 30_000,
			this.claim.stopAt.getTime() - 8_000,
		);
		const budget = expiresAt - Date.now();
		const timeout = AbortSignal.timeout(Math.max(0, budget));
		const work = AbortSignal.any([signal, timeout]);
		let value: ReasoningResult | undefined;
		let state: "COMPLETED" | "FAILED" | "TIMED_OUT" | "CANCELLED" = "FAILED";
		let dispose: () => void = () => undefined;
		const progress = setTimeout(
			() => {
				void this.store
					.delegationProgress(this.claim, this.session, entry.id, () => {
						if (!work.aborted)
							append("The consultation is still in progress.", "thinking");
					})
					.catch(() =>
						this.log.warn("Live delegation progress could not be recorded"),
					);
			},
			Math.max(0, startedAt + 5_000 - Date.now()),
		);
		try {
			work.throwIfAborted();
			if (
				budget <= 0 ||
				!sideband.isCurrent(event.delegationId) ||
				!entry.input.evidence.some((item) => item.speaker === "recipient")
			)
				throw new Error("No usable consultation context");
			const finished = new Promise<never>((_, reject) => {
				const listener = addAbortListener(work, () => reject(work.reason));
				dispose = () => listener[Symbol.dispose]();
			});
			value = await Promise.race([
				finished,
				reasoning.run(entry.input, entry.checkpoint, work),
			]);
			work.throwIfAborted();
			state = "COMPLETED";
		} catch {
			state = signal.aborted
				? "CANCELLED"
				: timeout.aborted
					? "TIMED_OUT"
					: "FAILED";
		} finally {
			dispose();
			clearTimeout(progress);
			await this.store.finishDelegation(
				this.claim,
				this.session,
				entry.id,
				backend,
				state,
				value,
				() =>
					append(
						state === "COMPLETED" && !work.aborted && Date.now() < expiresAt
							? (value?.content ?? unavailable)
							: unavailable,
					),
			);
		}
	}
}
