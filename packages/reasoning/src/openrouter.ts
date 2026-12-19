import { z } from "zod";
import {
	consultationPrompt,
	outputSchema,
	verifiedAnswer,
	reasoningInstructions,
	type Consultation,
	type ReasoningBackend,
	type ReasoningResult,
} from "./reasoning.js";

const tool = {
	type: "function",
	function: {
		name: "get_previous_call_context",
		description:
			"Read the bounded, redacted history of previous calls in this task, with no external I/O.",
		strict: true,
		parameters: {
			type: "object",
			properties: {},
			required: [],
			additionalProperties: false,
		},
	},
};
const call = z.object({
	id: z.string().min(1).max(128),
	type: z.literal("function"),
	function: z.object({
		name: z.string().max(128),
		arguments: z.string().max(256),
	}),
});
const completion = z.object({
	choices: z
		.array(
			z.object({
				finish_reason: z.enum(["stop", "tool_calls"]),
				message: z.object({
					role: z.literal("assistant"),
					content: z.string().max(4096).nullable().optional(),
					tool_calls: z.array(call).max(1).nullish(),
					reasoning: z.string().nullish(),
					reasoning_details: z.array(z.json()).nullish(),
				}),
			}),
		)
		.length(1),
	usage: z.object({
		prompt_tokens: z.number().int().nonnegative(),
		completion_tokens: z.number().int().nonnegative(),
		cost: z.number().nonnegative().optional(),
	}),
});

const previousSelection = z.string().max(400);
const emptyArgs = z.strictObject({});
const answerFormat = {
	type: "json_schema",
	json_schema: {
		name: "current_call_evidence",
		strict: true,
		schema: outputSchema,
	},
};

export type OpenRouterSettings = {
	apiKey: string;
	baseUrl: string;
	model: string;
	maxPromptPrice: number;
	maxCompletionPrice: number;
};

export class OpenRouterBackend implements ReasoningBackend {
	private readonly url: URL;

	constructor(
		private readonly settings: OpenRouterSettings,
		private readonly fetcher: typeof fetch = fetch,
	) {
		this.url = new URL(settings.baseUrl);
		if (
			this.url.protocol !== "https:" ||
			this.url.username ||
			this.url.password ||
			this.url.search ||
			this.url.hash
		)
			throw new Error(
				"OpenRouter requires an operator-configured HTTPS base URL",
			);
		this.url.pathname = `${this.url.pathname.replace(/\/$/, "")}/chat/completions`;
	}

	async run(
		input: Consultation,
		checkpoint: string | null,
		signal: AbortSignal,
	): Promise<ReasoningResult> {
		const history = input.priorCalls ?? [];
		const previous = previousSelection.safeParse(checkpoint);
		const tools = history.length ? [tool] : [];
		const messages: object[] = [
			{
				role: "system",
				content: `${reasoningInstructions} Previous-call context is for reasoning only. Use evidence from the current call for any spoken quote.`,
			},
			{
				role: "user",
				content: consultationPrompt(
					{ ...input, priorCalls: undefined },
					previous.success ? previous.data : undefined,
				),
			},
		];
		const usage: NonNullable<ReasoningResult["usage"]> & {
			requests: number;
			historyToolCalls: number;
		} = {
			inputTokens: 0,
			outputTokens: 0,
			requests: 0,
			historyToolCalls: 0,
		};
		let totalCost = 0;
		let costKnown = true;
		// At most one tool round and one final completion. Cancellation and failure never replay a request.
		for (let round = 0; round < 2; round++) {
			signal.throwIfAborted();
			if (Buffer.byteLength(JSON.stringify(messages)) > 32_000)
				throw new Error(
					"OpenRouter context exceeds the configured request bound",
				);
			usage.requests++;
			const response = await this.fetcher(this.url, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${this.settings.apiKey}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					model: this.settings.model,
					messages,
					stream: false,
					session_id: input.taskId,
					max_completion_tokens: 512,
					response_format: answerFormat,
					...(tools.length
						? {
								tools,
								tool_choice: round === 0 ? "auto" : "none",
							}
						: {}),
					provider: {
						allow_fallbacks: false,
						require_parameters: true,
						data_collection: "deny",
						zdr: true,
						max_price: {
							prompt: this.settings.maxPromptPrice,
							completion: this.settings.maxCompletionPrice,
							request: 0,
						},
					},
				}),
				signal,
				redirect: "error",
			});
			if (!response.ok) {
				await response.body?.cancel();
				throw new Error("OpenRouter request failed");
			}
			const body = await readResponse(response);
			signal.throwIfAborted();
			const data = completion.parse(body);
			usage.inputTokens += data.usage.prompt_tokens;
			usage.outputTokens += data.usage.completion_tokens;
			totalCost += data.usage.cost ?? 0;
			costKnown &&= data.usage.cost !== undefined;
			if (costKnown) usage.cost = totalCost;
			else delete usage.cost;

			const [{ finish_reason, message }] = data.choices;
			const [requested] = message.tool_calls ?? [];
			if (finish_reason === "stop" && !requested && message.content) {
				const verified = verifiedAnswer(input, message.content);
				return {
					content: verified?.content,
					evidenceId: verified?.evidenceId,
					checkpoint: verified?.quote,
					usage,
				};
			}
			if (
				finish_reason !== "tool_calls" ||
				!requested ||
				!tools.length ||
				round !== 0 ||
				requested.function.name !== tool.function.name ||
				!validToolArguments(requested.function.arguments)
			)
				return { usage };
			usage.historyToolCalls++;
			messages.push(message, {
				role: "tool",
				tool_call_id: requested.id,
				content: JSON.stringify(history),
			});
		}
		return { usage };
	}
}

function validToolArguments(args: string) {
	try {
		return emptyArgs.safeParse(JSON.parse(args)).success;
	} catch {
		return false;
	}
}

async function readResponse(response: Response) {
	const reader = response.body?.getReader();
	if (!reader) throw new Error("OpenRouter response body is missing");
	const decoder = new TextDecoder();
	let bytes = 0;
	let body = "";
	try {
		for (;;) {
			const { value, done } = await reader.read();
			if (done) return JSON.parse(body + decoder.decode()) as unknown;
			bytes += value.byteLength;
			if (bytes > 128 * 1024)
				throw new Error("OpenRouter response exceeds limit");
			body += decoder.decode(value, { stream: true });
		}
	} finally {
		await reader.cancel().catch(() => undefined);
		reader.releaseLock();
	}
}
