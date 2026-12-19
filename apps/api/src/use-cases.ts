import type { z } from "zod";
import {
	AppError,
	type Actor,
} from "../../../packages/shared-kernel/src/errors.js";
import type { Tasks } from "../../../packages/task-management/src/service.js";
import {
	checkResultSchema,
	type createTask,
	cursorFor,
	type legacyCreate,
	parseCursor,
	taskView,
} from "./contracts.js";

export async function legacyCreateTask(
	tasks: Tasks,
	actor: Actor,
	input: z.output<typeof legacyCreate>,
) {
	checkResultSchema(input.resultSchema);
	const { idempotencyKey, ...fields } = input;
	const window = input.executionConstraints;
	return tasks.create(
		actor,
		{ objective: input.objective, legacyTarget: input.targetNumber, fields },
		{
			idempotencyKey,
			notBefore: window?.notBefore ? new Date(window.notBefore) : undefined,
			deadline: window?.deadline ? new Date(window.deadline) : undefined,
		},
	);
}

export async function createCanonicalTask(
	tasks: Tasks,
	actor: Actor,
	input: z.output<typeof createTask>,
	idempotencyKey?: string,
) {
	checkResultSchema(input.expected_result_schema);
	return tasks.create(
		actor,
		{
			objective: input.objective,
			contacts: input.contacts,
			profile: input.profile,
			trunk: input.trunk,
			reasoning_backend: input.reasoning_backend,
			autonomy: input.autonomy,
			fields: input,
		},
		{
			idempotencyKey,
			notBefore: input.constraints?.not_before
				? new Date(input.constraints.not_before)
				: undefined,
			deadline: input.constraints?.deadline
				? new Date(input.constraints.deadline)
				: undefined,
		},
	);
}

export async function listCanonicalTasks(
	tasks: Tasks,
	actor: Actor,
	limit: number,
	cursor?: string,
) {
	const rows = await tasks.list(
		actor,
		limit + 1,
		parseCursor(cursor, actor.id),
	);
	const page = rows.slice(0, limit);
	const items = await Promise.all(
		page.map(async (task) => {
			const { attempts } = await tasks.inspect(actor, task.id);
			return taskView(task, attempts);
		}),
	);
	return {
		items,
		next_cursor:
			rows.length > limit ? cursorFor(page[page.length - 1], actor.id) : null,
	};
}

export async function inspectCall(
	tasks: Tasks,
	actor: Actor,
	taskId: string,
	callId: string,
) {
	const { task, attempts } = await tasks.inspect(actor, taskId);
	const call = attempts.find((attempt) => attempt.id === callId);
	if (!call) throw new AppError("CALL_NOT_FOUND", 404, "Call not found.");
	return { task, call };
}
