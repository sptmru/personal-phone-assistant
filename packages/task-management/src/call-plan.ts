import { z } from "zod";
import type { TaskRequest } from "./task.js";

const limits = z.object({
	constraints: z
		.object({ max_calls: z.number().int().positive().optional() })
		.optional(),
});

export function outboundPlan(request: TaskRequest) {
	const destinations = request.legacyTarget
		? [request.legacyTarget]
		: (request.contacts ?? []).map((contact) => contact.phone);
	const maxCalls =
		request.autonomy === "single_call"
			? 1
			: limits.parse(request.fields).constraints?.max_calls;
	return destinations.slice(0, maxCalls);
}

export function outboundJobKey(taskId: string, index: number) {
	return index === 0
		? `task:${taskId}:execute`
		: `task:${taskId}:execute:${index}`;
}

export function callbackReference(taskId: string) {
	return String(Number.parseInt(taskId.slice(0, 8), 16) % 100_000_000).padStart(
		8,
		"0",
	);
}
