import {
	chmod,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { CodexBackend } from "../../packages/reasoning/src/codex.js";
import { verifiedAnswer } from "../../packages/reasoning/src/reasoning.js";

const input = {
	taskId: "task-fixture",
	delegationId: "delegation-fixture",
	objective: "Check availability",
	evidence: [
		{
			id: "evidence-fixture",
			speaker: "recipient" as const,
			text: "Thursday is open.",
		},
	],
};

test("App Server correlates the current turn, resumes after exit, and interrupts cancellation", async () => {
	const home = await mkdtemp(join(tmpdir(), "ppa-codex-test-"));
	const binary = join(home, "wire-binary");
	const fixture = fileURLToPath(
		new URL("./fixtures/codex-app-server.mjs", import.meta.url),
	);
	await writeFile(
		binary,
		`#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`,
	);
	await chmod(binary, 0o700);
	await writeFile(join(home, "auth.json"), "{}", { mode: 0o600 });
	const backend = new CodexBackend({ binary, home, auth: "chatgpt" });
	const wire = () => readFile(join(home, "wire-test"), "utf8");
	try {
		const first = await backend.run(input, null, AbortSignal.timeout(6000));
		expect(first.checkpoint).toBe("fixture-thread");
		expect(first.content).toContain("Thursday is open.");
		expect(first.content).not.toContain("different turn");
		await backend.close();
		const second = await backend.run(
			input,
			first.checkpoint,
			AbortSignal.timeout(6000),
		);
		expect(second).toEqual(first);
		expect(await wire()).toContain("thread/resume");
		const abort = new AbortController();
		const pending = backend.run(
			{ ...input, objective: "wait for interrupt" },
			second.checkpoint,
			abort.signal,
		);
		const observed = expect(pending).rejects.toThrow();
		await expect
			.poll(async () => (await wire()).match(/turn\/start/g)?.length)
			.toBe(3);
		abort.abort();
		await observed;
		expect(await wire()).toContain("turn/interrupt");
		await expect(
			backend.run(input, "missing-thread", AbortSignal.timeout(6000)),
		).resolves.toEqual(first);
		await backend.close();
		await mkdir(join(home, "skills", "custom"));
		await expect(backend.checkReady()).rejects.toThrow("Custom skills");
		await rm(join(home, "skills", "custom"), { recursive: true });
		await writeFile(
			join(home, "config.toml"),
			'[mcp_servers.unscoped]\ncommand="fixture"\n',
		);
		await expect(backend.checkReady()).rejects.toThrow("no tool configuration");
	} finally {
		await backend.close();
		await rm(home, { recursive: true, force: true });
	}
});

test("only bounded, current recipient evidence can enter commentary", () => {
	const choose = (evidence_id: string, quote: string) =>
		verifiedAnswer(input, JSON.stringify({ evidence_id, quote }));
	expect(choose("old-id", "Thursday is open.")).toBeUndefined();
	expect(choose("evidence-fixture", "Thursday is closed.")).toBeUndefined();
	expect(choose("evidence-fixture", "Thursday is open.")?.content).toContain(
		"Thursday is open.",
	);
});

test("OpenRouter receives one scoped tool reply and preserves its reasoning envelope and usage", async () => {
	const { OpenRouterBackend } = await import(
		"../../packages/reasoning/src/openrouter.js"
	);
	const fallback = {
		...input,
		priorCalls: [
			{
				attemptId: "earlier-call",
				outcome: "answered",
				evidence: [
					{
						id: "earlier",
						speaker: "recipient" as const,
						text: "Earlier private call context",
					},
				],
			},
		],
	};
	const calls: Array<{
		url: string;
		options?: RequestInit;
		body: Record<string, unknown>;
	}> = [];
	const reasoning_details = [{ type: "reasoning.encrypted", data: "fixture" }];
	const fetcher: typeof fetch = async (target, options) => {
		calls.push({
			url: String(target),
			options,
			body: JSON.parse(String(options?.body)),
		});
		return Response.json({
			usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.001 },
			choices:
				calls.length === 1
					? [
							{
								finish_reason: "tool_calls",
								message: {
									role: "assistant",
									content: null,
									reasoning_details,
									tool_calls: [
										{
											id: "tool-for-current-turn",
											type: "function",
											function: {
												name: "get_previous_call_context",
												arguments: "{}",
											},
										},
									],
								},
							},
						]
					: [
							{
								finish_reason: "stop",
								message: {
									role: "assistant",
									reasoning: null,
									reasoning_details: null,
									tool_calls: null,
									content: JSON.stringify({
										evidence_id: "evidence-fixture",
										quote: "Thursday is open.",
									}),
								},
							},
						],
		});
	};
	const router = new OpenRouterBackend(
		{
			apiKey: "fixture",
			baseUrl: "https://router.example/api/v1/",
			model: "fixture/selected",
			maxPromptPrice: 1,
			maxCompletionPrice: 2,
		},
		fetcher,
	);
	const result = await router.run(
		fallback,
		"Previously selected quote",
		AbortSignal.timeout(3000),
	);
	expect(result).toMatchObject({
		content: expect.stringContaining("Thursday is open."),
		checkpoint: "Thursday is open.",
		usage: {
			inputTokens: 20,
			outputTokens: 10,
			cost: 0.002,
			requests: 2,
			historyToolCalls: 1,
		},
	});
	expect(calls).toHaveLength(2);
	expect(calls[0]).toMatchObject({
		url: "https://router.example/api/v1/chat/completions",
		options: { redirect: "error" },
		body: {
			model: "fixture/selected",
			session_id: input.taskId,
			max_completion_tokens: 512,
			provider: {
				allow_fallbacks: false,
				require_parameters: true,
				max_price: { prompt: 1, completion: 2 },
			},
		},
	});
	expect(JSON.stringify(calls[0].body.messages)).not.toContain(
		"Earlier private call context",
	);
	expect(calls[1].body).toMatchObject({
		tool_choice: "none",
		messages: [
			expect.anything(),
			expect.anything(),
			{ role: "assistant", reasoning_details },
			{
				role: "tool",
				tool_call_id: "tool-for-current-turn",
				content: expect.stringContaining("earlier-call"),
			},
		],
	});
});

test("OpenRouter rejects unscoped tools or arguments without another request", async () => {
	const { OpenRouterBackend } = await import(
		"../../packages/reasoning/src/openrouter.js"
	);
	for (const [name, args] of [
		["send_mail", "{}"],
		["get_previous_call_context", '{"task_id":"other"}'],
	]) {
		let hits = 0;
		const router = new OpenRouterBackend(
			{
				apiKey: "fixture",
				baseUrl: "https://router.example/api/v1",
				model: "fixture/selected",
				maxPromptPrice: 1,
				maxCompletionPrice: 2,
			},
			async () => {
				hits++;
				return Response.json({
					usage: { prompt_tokens: 10, completion_tokens: 5 },
					choices: [
						{
							finish_reason: "tool_calls",
							message: {
								role: "assistant",
								tool_calls: [
									{
										id: "scope-fixture",
										type: "function",
										function: { name, arguments: args },
									},
								],
							},
						},
					],
				});
			},
		);
		const result = await router.run(
			{
				...input,
				priorCalls: [
					{ attemptId: "earlier", outcome: "answered", evidence: [] },
				],
			},
			null,
			AbortSignal.timeout(3000),
		);
		expect(result.content).toBeUndefined();
		expect(result.usage).toEqual({
			inputTokens: 10,
			outputTokens: 5,
			requests: 1,
			historyToolCalls: 0,
		});
		expect(hits).toBe(1);
	}
});
