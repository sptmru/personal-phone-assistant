import { addAbortListener } from "node:events";
import { OwnerKeypad } from "../../../packages/authorization/src/owner-keypad.js";
import { LiveKeypad } from "../../../packages/telephony/src/live-keypad.js";
import type { InboundOwner } from "./inbound-owner-config.js";
import type { Logger } from "pino";
import type { TaskJob } from "../../../packages/persistence/src/queue.js";
import type { OwnerReasoningTasks } from "../../../packages/persistence/src/task-store.js";
import type { CodexBackend } from "../../../packages/reasoning/src/codex.js";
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
		private readonly owner?: InboundOwner,
		private readonly reasoning?: {
			tasks: OwnerReasoningTasks;
			backend: Pick<CodexBackend, "answerOwnerQuestion" | "close">;
		},
	) {}

	get ownerEnabled() {
		return this.enabled && !!this.owner;
	}

	get ownerReasoningEnabled() {
		return this.ownerEnabled && !!this.reasoning;
	}

	async runOwner(job: TaskJob) {
		if (
			!this.reasoning ||
			this.stopping.signal.aborted ||
			job.operationKey !== `task:${job.taskId}:owner-reasoning`
		)
			return;
		const task = await this.reasoning.tasks.claim(job.taskId);
		if (!task) return;
		const signal = AbortSignal.any([
			this.stopping.signal,
			AbortSignal.timeout(
				Math.max(0, Math.min(120_000, task.deadline.getTime() - Date.now())),
			),
		]);
		let answer: string | undefined;
		try {
			answer = await this.reasoning.backend.answerOwnerQuestion(
				task.id,
				task.request.objective,
				signal,
			);
			signal.throwIfAborted();
		} catch {
			answer = undefined;
		}
		await this.reasoning.tasks.finish(task.id, answer);
	}

	async recover() {
		for (const { sessionId } of await this.store.expired(new Date())) {
			await this.cleanup(sessionId);
		}
		if (!this.enabled || this.active || this.stopping.signal.aborted) return;
		const call = await this.store.claim(new Date(), this.ownerEnabled);
		if (call?.stopAt) {
			this.active = this.observe(
				call.sessionId,
				call.stopAt,
				call.mode === "owner",
			)
				.catch(() => this.logger.warn("Inbound observation failed"))
				.finally(() => {
					this.active = undefined;
				});
		}
	}

	async stop() {
		this.stopping.abort();
		await this.active;
		await this.reasoning?.backend.close();
	}

	private async observe(id: string, stopAt: Date, ownerCall: boolean) {
		if (ownerCall && !this.owner) return;
		const pin =
			ownerCall && this.owner ? new OwnerKeypad(this.owner.pin) : undefined;
		let pinVerified = false;
		let authorized = false;
		let authTimer: ReturnType<typeof setTimeout> | undefined;
		const keypad =
			pin && this.owner
				? new LiveKeypad(
						this.owner.prompt,
						(id, digit) => pin.press(id, digit),
						this.ownerReasoningEnabled,
						() => {
							pinVerified = true;
						},
						() => {
							authorized = true;
							clearTimeout(authTimer);
						},
					)
				: undefined;
		if (keypad) authTimer = setTimeout(() => keypad.stop(), 20_000);
		let question = "";
		const segments = new Set<string>();
		let requested = false;
		const observed = new AbortController();
		const closeRequested = AbortSignal.any([
			this.stopping.signal,
			AbortSignal.timeout(Math.max(0, stopAt.getTime() - Date.now())),
			...(keypad ? [keypad.closed.signal] : []),
		]);
		let cleanup: Promise<void> | undefined;
		let drainTimer: ReturnType<typeof setTimeout> | undefined;
		const requestClose = addAbortListener(closeRequested, () => {
			cleanup = this.cleanup(id).catch(() =>
				this.logger.warn("Inbound hangup state unavailable"),
			);
			drainTimer = setTimeout(() => observed.abort(), 3500);
		});
		let closed: Extract<Observation, { kind: "closed" }> | undefined;
		try {
			await this.provider.observe(
				id,
				observed.signal,
				async (event, sideband) => {
					if (event.kind === "closed") {
						closed = event;
						observed.abort();
						return true;
					}
					if (closeRequested.aborted) return false;
					if (ownerCall && authorized && !requested) {
						if (
							event.kind === "transcript" &&
							event.speaker === "recipient" &&
							!segments.has(event.id) &&
							segments.size < 64
						) {
							segments.add(event.id);
							question = (question + event.delta).slice(0, 1000);
						} else if (event.kind === "delegation" && question.trim()) {
							requested = true;
							// The only allowed capability is one durable tool-free question after the unmute acknowledgment.
							await this.store.markOwnerVerified(id);
							const taskId = await this.store.createOwnerTask(
								id,
								question.trim(),
							);
							if (taskId)
								sideband.append(
									event.delegationId,
									"The reasoning request was saved. Its result will be available from the assistant's task history.",
								);
						}
					} else if (!ownerCall) {
						if (event.kind === "transcript")
							await this.store.capture(id, event);
						if (event.kind === "delegation")
							sideband.append(
								event.delegationId,
								"Continue taking the caller’s message. There is no private information or external action available.",
							);
					}
					return true;
				},
				keypad,
			);
		} finally {
			requestClose[Symbol.dispose]();
			clearTimeout(drainTimer);
			clearTimeout(authTimer);
			pin?.clear();
			if (pinVerified) await this.store.markOwnerVerified(id);
			if (closed)
				await this.store.close(
					id,
					closed.reason === "connection_lost",
					closed.seconds,
				);
			else if (!cleanup) await this.cleanup(id);
			await cleanup;
		}
	}
	private async cleanup(sessionId: string) {
		if (!(await this.store.claimCleanup(sessionId, new Date()))) return;
		if (await this.provider.hangup(sessionId))
			await this.store.acknowledgeCleanup(sessionId);
	}
}
