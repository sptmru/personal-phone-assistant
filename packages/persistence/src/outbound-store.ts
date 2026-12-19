import { randomUUID } from "node:crypto";
import { and, eq, inArray, lt, sql } from "drizzle-orm";
import { z } from "zod";
import {
	result,
	terminal,
	type CallAttempt,
	type Task,
	type TaskResult,
} from "../../task-management/src/task.js";
import type {
	Backend,
	Consultation,
	ReasoningResult,
} from "../../reasoning/src/reasoning.js";
import type { Observation } from "../../telephony/src/outbound.js";
import type { Database, Transaction } from "./db.js";
import type { TaskJob } from "./queue.js";
import {
	callAttempts,
	delegations,
	inbox,
	operations,
	reasoningSessions,
	tasks,
} from "./schema.js";
import { recordState } from "./task-store.js";

type Operation = typeof operations.$inferSelect;
export type LiveClaim = {
	taskId: string;
	key: string;
	attemptId: string;
	owner: string;
	stopAt: Date;
};
type NewCall = {
	claim: LiveClaim;
	number: string;
	objective: string;
	backend?: Backend;
};
export type LiveLimits = {
	number: string;
	durationSeconds: number;
	budgetCents: number;
	reservationCents: number;
};

const duration = z.object({
	executionConstraints: z
		.object({ maxDurationSeconds: z.number().positive().optional() })
		.optional(),
	constraints: z
		.object({ max_call_duration_seconds: z.number().positive().optional() })
		.optional(),
});
const lease = () => new Date(Date.now() + 20_000);
const persistedTypes = ["IN_FLIGHT", "OPEN"] as const;
const liveType = "OUTBOUND_CREATE";

function claimOf(op: Operation, owner: string): LiveClaim {
	if (!op.stopAt || !op.attemptId)
		throw new Error("Missing live operation state");
	return {
		taskId: op.taskId,
		key: op.key,
		attemptId: op.attemptId,
		stopAt: op.stopAt,
		owner,
	};
}

async function updateTask(
	tx: Transaction,
	task: Task,
	state: Task["state"],
	reason: string,
	value?: TaskResult,
) {
	const [updated] = await tx
		.update(tasks)
		.set({
			state,
			revision: task.revision + 1,
			...(value && { result: value }),
		})
		.where(eq(tasks.id, task.id))
		.returning();
	await recordState(tx, updated, reason);
}

function selectedBackend(task: Task) {
	const backend = task.request.reasoning_backend;
	return backend === "codex" || backend === "openrouter" ? backend : undefined;
}

function mayDelegate(task: Task, op: Operation, session: string) {
	return (
		task.state === "RUNNING" &&
		!task.cancellationRequested &&
		op.state === "OPEN" &&
		op.sessionRef === session &&
		!!op.stopAt &&
		op.stopAt.getTime() > Date.now() + 8_000
	);
}

export class OutboundStore {
	constructor(private readonly db: Database) {}

	prepare(job: TaskJob, owner: string, limits: LiveLimits) {
		if (job.operationKey !== `task:${job.taskId}:execute`)
			throw new Error("Invalid task execution operation");
		return this.db.transaction(async (tx): Promise<NewCall | undefined> => {
			await tx.execute(
				sql`select pg_advisory_xact_lock(hashtext('ppa-outbound-admission'))`,
			);
			const [task] = await tx
				.select()
				.from(tasks)
				.where(eq(tasks.id, job.taskId))
				.for("update");
			if (
				task?.mode !== "live-test" ||
				task.state !== "QUEUED" ||
				task.cancellationRequested
			)
				return;
			const now = new Date();
			if (task.notBefore > now)
				throw new Error("Live job arrived before its execution window");
			const number =
				task.request.legacyTarget ?? task.request.contacts?.[0]?.phone;
			const allowed = number === limits.number;
			const [budget] = (
				await tx.execute<{ allocated: number; active: boolean }>(sql`
				select coalesce(sum(estimate_cents), 0)::float8 as allocated,
					coalesce(bool_or(active_slot is not null), false) as active
					from operations where type = ${liveType}
			`)
			).rows;
			const remaining = task.deadline.getTime() - now.getTime();
			const reason =
				remaining <= 8_000
					? "DEADLINE_EXPIRED"
					: !allowed
						? "DESTINATION_FORBIDDEN"
						: budget.active
							? "OUTBOUND_CAPACITY_HELD"
							: budget.allocated + limits.reservationCents > limits.budgetCents
								? "OUTBOUND_BUDGET_EXHAUSTED"
								: undefined;
			if (reason) {
				await updateTask(
					tx,
					task,
					"FAILED",
					reason,
					result("UNKNOWN", "No call was placed.", [reason]),
				);
				return;
			}
			const options = duration.parse(task.request.fields);
			const stopAt = new Date(
				Math.min(
					task.deadline.getTime(),
					now.getTime() +
						1000 *
							Math.min(
								limits.durationSeconds,
								options.constraints?.max_call_duration_seconds ?? Infinity,
								options.executionConstraints?.maxDurationSeconds ?? Infinity,
							),
				),
			);
			if (stopAt.getTime() - now.getTime() <= 8_000) {
				await updateTask(
					tx,
					task,
					"FAILED",
					"DURATION_TOO_SHORT",
					result("UNKNOWN", "No call was placed.", ["DURATION_TOO_SHORT"]),
				);
				return;
			}
			const [attempt] = await tx
				.insert(callAttempts)
				.values({ taskId: task.id, state: "starting" })
				.returning();
			const [op] = await tx
				.insert(operations)
				.values({
					key: `task:${task.id}:outbound-create`,
					taskId: task.id,
					type: liveType,
					attemptId: attempt.id,
					state: "IN_FLIGHT",
					activeSlot: 1,
					estimateCents: limits.reservationCents,
					leaseOwner: owner,
					leaseUntil: lease(),
					stopAt,
				})
				.returning();
			await updateTask(tx, task, "RUNNING", "OUTBOUND_OPERATION_CLAIMED");
			return {
				claim: claimOf(op, owner),
				number: limits.number,
				objective: task.request.objective,
				backend: selectedBackend(task),
			};
		});
	}

	private locked<T>(
		claim: LiveClaim,
		apply: (tx: Transaction, task: Task, op: Operation) => Promise<T>,
	) {
		return this.db.transaction(async (tx) => {
			const [task] = await tx
				.select()
				.from(tasks)
				.where(eq(tasks.id, claim.taskId))
				.for("update");
			const [op] = await tx
				.select()
				.from(operations)
				.where(eq(operations.key, claim.key))
				.for("update");
			if (
				!task ||
				!op ||
				op.leaseOwner !== claim.owner ||
				!op.leaseUntil ||
				op.leaseUntil.getTime() <= Date.now() ||
				!persistedTypes.some((state) => state === op.state)
			)
				return;
			return apply(tx, task, op);
		});
	}

	open(claim: LiveClaim, sessionId: string) {
		return this.locked(claim, async (tx, _task, op) => {
			if (op.state !== "IN_FLIGHT") return false;
			await tx
				.update(operations)
				.set({ state: "OPEN", sessionRef: sessionId, leaseUntil: lease() })
				.where(eq(operations.key, op.key));
			await tx
				.update(callAttempts)
				.set({ state: "dialing" })
				.where(eq(callAttempts.id, claim.attemptId));
			return true;
		});
	}

	async rememberLateSession(claim: LiveClaim, sessionId: string) {
		await this.db
			.update(operations)
			.set({ sessionRef: sessionId })
			.where(
				and(
					eq(operations.key, claim.key),
					eq(operations.state, "UNKNOWN_OUTCOME"),
					sql`${operations.sessionRef} is null`,
				),
			);
	}

	renew(claim: LiveClaim) {
		return this.locked(claim, async (tx, task, op) => {
			await tx
				.update(operations)
				.set({ leaseUntil: lease() })
				.where(eq(operations.key, op.key));
			return { cancelled: task.cancellationRequested };
		});
	}

	gap(claim: LiveClaim) {
		return this.locked(claim, async (tx) => {
			await tx
				.update(callAttempts)
				.set({ observationGap: true })
				.where(eq(callAttempts.id, claim.attemptId));
		});
	}

	event(claim: LiveClaim, session: string, event: Observation) {
		return this.locked(claim, async (tx, task, op) => {
			if (op.sessionRef !== session) return false;
			const [inserted] = await tx
				.insert(inbox)
				.values({
					provider: "openai-live",
					eventKey: JSON.stringify([session, event.id]),
					observation: { attemptId: claim.attemptId, kind: event.kind },
				})
				.onConflictDoNothing()
				.returning();
			if (!inserted) return false;
			const [attempt] = await tx
				.select()
				.from(callAttempts)
				.where(eq(callAttempts.id, claim.attemptId));
			switch (event.kind) {
				case "ringing":
					if (attempt.state === "dialing") {
						await tx
							.update(callAttempts)
							.set({ state: "ringing" })
							.where(eq(callAttempts.id, claim.attemptId));
					}
					break;
				case "answered":
					await tx
						.update(callAttempts)
						.set({ state: "active", outcome: "answered" })
						.where(eq(callAttempts.id, claim.attemptId));
					break;
				case "transcript": {
					if (task.cancellationRequested) break;
					const segments = attempt.segments ?? [];
					const length = segments.reduce(
						(total, segment) => total + segment.text.length,
						0,
					);
					if (length + event.delta.length > 12_000 || segments.length >= 500) {
						await tx
							.update(callAttempts)
							.set({ observationGap: true })
							.where(eq(callAttempts.id, claim.attemptId));
						break;
					}
					segments.push({
						id: randomUUID(),
						speaker: event.speaker,
						text: event.delta.replace(/\p{N}/gu, "•"),
						observedAt: new Date().toISOString(),
						startMs: event.startMs,
						endMs: event.endMs,
					});
					await tx
						.update(callAttempts)
						.set({ segments })
						.where(eq(callAttempts.id, claim.attemptId));
					break;
				}
				case "failed":
					await tx
						.update(callAttempts)
						.set({ outcome: attempt.outcome ?? "error" })
						.where(eq(callAttempts.id, claim.attemptId));
					break;
				case "closed":
					await this.finish(tx, claim, task, "confirmed", attempt, event);
					return "closed" as const;
			}
			return task.cancellationRequested ? false : ("accepted" as const);
		});
	}

	beginDelegation(
		claim: LiveClaim,
		session: string,
		event: Extract<Observation, { kind: "delegation" }>,
		backend: Backend,
	) {
		return this.locked(claim, async (tx, task, op) => {
			if (!mayDelegate(task, op, session) || selectedBackend(task) !== backend)
				return;
			const [count] = await tx
				.select({ total: sql<number>`count(*)::int` })
				.from(delegations)
				.where(eq(delegations.taskId, task.id));
			if (count.total >= 4) return;
			const [attempt] = await tx
				.select()
				.from(callAttempts)
				.where(eq(callAttempts.id, claim.attemptId));
			if (attempt.state !== "active" || attempt.observationGap) return;
			await this.cancelDelegations(tx, task.id);
			const [entry] = await tx
				.insert(delegations)
				.values({
					taskId: task.id,
					attemptId: claim.attemptId,
					sessionId: session,
					providerId: event.delegationId,
					offsetMs: event.offsetMs,
					state: "RUNNING",
				})
				.onConflictDoNothing()
				.returning();
			if (!entry) return;
			const [saved] = await tx
				.select()
				.from(reasoningSessions)
				.where(eq(reasoningSessions.taskId, task.id));
			const evidence: Consultation["evidence"] = [];
			for (const segment of (attempt.segments ?? []).slice(-120)) {
				if (
					segment.speaker === "unknown" ||
					(event.offsetMs !== undefined &&
						(segment.endMs ?? segment.startMs ?? 0) > event.offsetMs)
				)
					continue;
				const last = evidence.at(-1);
				if (
					last?.speaker === segment.speaker &&
					last.text.length + segment.text.length <= 1200
				)
					last.text += segment.text;
				else
					evidence.push({
						id: segment.id,
						speaker: segment.speaker,
						text: segment.text,
					});
			}
			return {
				id: entry.id,
				checkpoint: saved?.backend === backend ? saved.checkpoint : null,
				input: {
					taskId: task.id,
					delegationId: event.delegationId,
					objective: task.request.objective,
					evidence: evidence.slice(-24).map((item) => ({
						...item,
						text: item.text.replace(
							/\S*@\S*|(?:https?:\/\/|www\.)\S+/giu,
							"[redacted]",
						),
					})),
				} satisfies Consultation,
			};
		});
	}

	private cancelDelegations(tx: Transaction, taskId: string) {
		return tx
			.update(delegations)
			.set({ state: "CANCELLED" })
			.where(
				and(eq(delegations.taskId, taskId), eq(delegations.state, "RUNNING")),
			);
	}

	delegationProgress(
		claim: LiveClaim,
		session: string,
		id: string,
		send: () => void,
	) {
		return this.locked(claim, async (tx, task, op) => {
			if (!mayDelegate(task, op, session)) return;
			const [entry] = await tx
				.select()
				.from(delegations)
				.where(eq(delegations.id, id));
			if (
				entry?.state === "RUNNING" &&
				entry.attemptId === claim.attemptId &&
				entry.sessionId === session
			)
				send();
		});
	}

	finishDelegation(
		claim: LiveClaim,
		session: string,
		id: string,
		backend: Backend,
		state: "COMPLETED" | "FAILED" | "TIMED_OUT" | "CANCELLED",
		value: ReasoningResult | undefined,
		send: () => boolean,
	) {
		return this.locked(claim, async (tx, task, op) => {
			const [entry] = await tx
				.select()
				.from(delegations)
				.where(eq(delegations.id, id));
			if (
				entry?.state !== "RUNNING" ||
				entry.attemptId !== claim.attemptId ||
				entry.sessionId !== session
			)
				return;
			const current = mayDelegate(task, op, session) && state !== "CANCELLED";
			if (current && value?.checkpoint) {
				const checkpoint = value.checkpoint;
				await tx
					.insert(reasoningSessions)
					.values({ taskId: task.id, backend, checkpoint })
					.onConflictDoUpdate({
						target: reasoningSessions.taskId,
						set: { backend, checkpoint },
					});
			}
			// Cancellation and close update the locked Task. The socket guard runs synchronously
			// at submission and independently fences close/supersession already seen on the wire.
			const sent = current && mayDelegate(task, op, session) && send();
			await tx
				.update(delegations)
				.set({
					state: current ? state : "CANCELLED",
					delivery: sent ? "SUBMITTED" : "UNDELIVERABLE",
					usage: value?.usage,
				})
				.where(eq(delegations.id, id));
		});
	}

	settle(claim: LiveClaim, status: "rejected" | "uncertain" | "not-sent") {
		return this.locked(claim, async (tx, task) => {
			const [attempt] = await tx
				.select()
				.from(callAttempts)
				.where(eq(callAttempts.id, claim.attemptId));
			await this.finish(tx, claim, task, status, attempt);
		});
	}

	private async finish(
		tx: Transaction,
		claim: LiveClaim,
		task: Task,
		status: "confirmed" | "rejected" | "uncertain" | "not-sent",
		attempt: CallAttempt,
		event?: Extract<Observation, { kind: "closed" }>,
	) {
		await this.cancelDelegations(tx, task.id);
		const uncertain = status === "uncertain";
		const answered = attempt.outcome === "answered";
		const outcome =
			attempt.outcome ?? (status === "rejected" ? "error" : "unknown");
		await tx
			.update(operations)
			.set({
				state: uncertain ? "UNKNOWN_OUTCOME" : "RESOLVED",
				activeSlot: uncertain ? 1 : null,
				leaseOwner: null,
				leaseUntil: null,
				...(status === "rejected" || status === "not-sent"
					? { estimateCents: 0 }
					: {}),
			})
			.where(eq(operations.key, claim.key));
		await tx
			.update(callAttempts)
			.set({
				state: uncertain ? "uncertain" : "ended",
				outcome,
				endedAt: uncertain ? null : new Date(),
				usageSeconds: event?.seconds ?? null,
				observationGap:
					attempt.observationGap ||
					uncertain ||
					event?.reason === "connection_lost",
			})
			.where(eq(callAttempts.id, claim.attemptId));
		const reason = uncertain
			? "OUTBOUND_RECONCILIATION_REQUIRED"
			: status === "rejected"
				? "OUTBOUND_CREATE_REJECTED"
				: status === "not-sent"
					? "OUTBOUND_NOT_SUBMITTED"
					: answered
						? "OUTBOUND_CALL_FINALIZED"
						: "OUTBOUND_ANSWER_UNCONFIRMED";
		const limitations = [
			...new Set([
				reason,
				"OBJECTIVE_NOT_VERIFIED",
				...(attempt.observationGap ||
				uncertain ||
				event?.reason === "connection_lost"
					? ["TRANSCRIPT_GAP"]
					: []),
			]),
		];
		const taskResult = result(
			"UNKNOWN",
			task.cancellationRequested
				? uncertain
					? "Task cancelled. Call termination remains unconfirmed."
					: "Task cancelled. No active call remains."
				: answered
					? "The call was answered. Review the transcript for the conversation outcome."
					: status === "rejected"
						? "The provider rejected the call request."
						: status === "not-sent"
							? "The call was stopped before submission."
							: "The outcome of the call could not be verified.",
			limitations,
		);
		taskResult.evidence = (attempt.segments ?? [])
			.slice(-20)
			.map(({ id }) => ({ attemptId: attempt.id, segmentId: id }));
		if (task.state === "CANCELLED") {
			await updateTask(tx, task, "CANCELLED", reason, {
				...taskResult,
				legacyOutcome: "cancelled",
			});
		} else if (!terminal(task.state)) {
			await updateTask(
				tx,
				task,
				answered && !uncertain ? "COMPLETED" : "FAILED",
				reason,
				taskResult,
			);
		}
	}

	async recoverable() {
		return this.db
			.select()
			.from(operations)
			.where(
				and(
					eq(operations.type, liveType),
					inArray(operations.state, [...persistedTypes]),
					lt(operations.leaseUntil, new Date()),
				),
			)
			.limit(1);
	}

	reclaim(candidate: Operation, owner: string) {
		return this.db.transaction(async (tx) => {
			await tx
				.select({ id: tasks.id })
				.from(tasks)
				.where(eq(tasks.id, candidate.taskId))
				.for("update");
			const [op] = await tx
				.update(operations)
				.set({ leaseOwner: owner, leaseUntil: lease() })
				.where(
					and(
						eq(operations.key, candidate.key),
						inArray(operations.state, [...persistedTypes]),
						lt(operations.leaseUntil, new Date()),
					),
				)
				.returning();
			if (op) {
				await this.cancelDelegations(tx, candidate.taskId);
				const [task] = await tx
					.select()
					.from(tasks)
					.where(eq(tasks.id, candidate.taskId));
				return {
					claim: claimOf(op, owner),
					session: op.sessionRef,
					backend: selectedBackend(task),
				};
			}
		});
	}

	unresolved() {
		return this.db
			.select({
				taskId: operations.taskId,
				attemptId: operations.attemptId,
				sessionRef: operations.sessionRef,
				submittedAt: operations.createdAt,
				stopAt: operations.stopAt,
			})
			.from(operations)
			.where(
				and(
					eq(operations.type, liveType),
					eq(operations.state, "UNKNOWN_OUTCOME"),
				),
			);
	}

	reconcileEnded(
		taskId: string,
		evidence: {
			source: "provider-finalization" | "carrier-cdr";
			reference: string;
		},
	) {
		return this.db.transaction(async (tx) => {
			const [task] = await tx
				.select()
				.from(tasks)
				.where(eq(tasks.id, taskId))
				.for("update");
			const [op] = await tx
				.update(operations)
				.set({ state: "RECONCILED", activeSlot: null })
				.where(
					and(
						eq(operations.taskId, taskId),
						eq(operations.type, liveType),
						eq(operations.state, "UNKNOWN_OUTCOME"),
					),
				)
				.returning();
			if (!task || !op?.attemptId) return false;
			await tx
				.update(callAttempts)
				.set({ state: "ended" })
				.where(eq(callAttempts.id, op.attemptId));
			await tx.insert(inbox).values({
				provider: "operator",
				eventKey: op.key,
				observation: {
					attemptId: op.attemptId,
					kind: "confirmed_ended",
					...evidence,
				},
			});
			const previous = task.result;
			const value = previous
				? {
						...previous,
						summary:
							"The call is confirmed inactive. The conversation outcome remains unverified.",
						limitations: [
							...previous.limitations.filter(
								(item) => item !== "OUTBOUND_RECONCILIATION_REQUIRED",
							),
							"OUTBOUND_TERMINATION_RECONCILED",
						],
					}
				: undefined;
			await updateTask(
				tx,
				task,
				task.state,
				"OUTBOUND_TERMINATION_RECONCILED",
				value,
			);
			return true;
		});
	}
}
