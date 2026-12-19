import { randomUUID } from "node:crypto";
import {
	AppError,
	type Actor,
	requireScope,
} from "../../shared-kernel/src/errors.js";
import { outboundPlan } from "./call-plan.js";
import type {
	ExecutionMode,
	TaskCursor,
	TaskRequest,
	TaskStore,
} from "./task.js";

export class Tasks {
	constructor(
		private readonly store: TaskStore,
		private readonly admission: {
			enabled: boolean;
			allowedNumbers: readonly string[];
			mode?: ExecutionMode;
			reasoningBackends?: readonly string[];
			maxCalls?: number;
		},
		private readonly clock: () => Date = () => new Date(),
	) {}

	create(
		actor: Actor,
		request: TaskRequest,
		options: { idempotencyKey?: string; notBefore?: Date; deadline?: Date },
	) {
		requireScope(actor, "calls:write");
		const now = this.clock();
		const notBefore = options.notBefore ?? now;
		const liveWindowEnd = now.getTime() + 600_000;
		const deadline =
			options.deadline ??
			new Date(
				this.admission.mode === "live-test"
					? liveWindowEnd
					: now.getTime() + 86_400_000,
			);
		return this.store.create({
			actorId: actor.id,
			idempotencyKey: options.idempotencyKey ?? randomUUID(),
			request,
			notBefore,
			deadline,
			mode: this.admission.mode ?? "local-test",
			checkAdmission: () => {
				if (
					deadline <= notBefore ||
					deadline <= now ||
					(this.admission.mode === "live-test" &&
						deadline.getTime() > liveWindowEnd)
				)
					throw new AppError(
						"INVALID_WINDOW",
						422,
						"Invalid task execution window.",
					);
				if (!this.admission.enabled)
					throw new AppError(
						"OUTBOUND_DISABLED",
						403,
						"Outbound calling is disabled.",
					);
				const phones = request.legacyTarget
					? [request.legacyTarget]
					: (request.contacts ?? []).map((contact) => contact.phone);
				const callCount = outboundPlan(request).length;
				if (
					this.admission.mode === "live-test" &&
					(callCount < 1 ||
						callCount > (this.admission.maxCalls ?? 1) ||
						(request.reasoning_backend &&
							request.reasoning_backend !== "native" &&
							!this.admission.reasoningBackends?.includes(
								request.reasoning_backend,
							)) ||
						request.autonomy === "supervised" ||
						(request.profile && request.profile !== "default") ||
						(request.trunk && request.trunk !== "default"))
				) {
					throw new AppError(
						"UNSUPPORTED_LIVE_TEST_REQUEST",
						422,
						"The call plan exceeds the live test limits or uses an unavailable backend, profile, or trunk.",
					);
				}
				if (
					phones.some(
						(number) => !this.admission.allowedNumbers.includes(number),
					)
				) {
					throw new AppError(
						"DESTINATION_FORBIDDEN",
						403,
						"The destination is outside the configured test allowlist.",
					);
				}
			},
		});
	}

	async get(actor: Actor, id: string) {
		requireScope(actor, "calls:read");
		const task = await this.store.find(id);
		if (!task)
			throw new AppError("TASK_NOT_FOUND", 404, "Call Task not found.");
		return task;
	}

	async inspect(actor: Actor, id: string) {
		const task = await this.get(actor, id);
		return { task, attempts: await this.store.attempts(id) };
	}

	list(actor: Actor, limit: number, cursor?: TaskCursor) {
		requireScope(actor, "calls:read");
		return this.store.list(limit, cursor);
	}

	async cancel(actor: Actor, id: string) {
		requireScope(actor, "calls:write");
		const task = await this.store.cancel(id);
		if (!task)
			throw new AppError("TASK_NOT_FOUND", 404, "Call Task not found.");
		return task;
	}
}
