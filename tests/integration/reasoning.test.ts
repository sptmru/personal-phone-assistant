import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { CodexBackend } from "../../packages/reasoning/src/codex.js";
import { evidenceCommentary } from "../../packages/reasoning/src/reasoning.js";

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
		evidenceCommentary(input, JSON.stringify({ evidence_id, quote }));
	expect(choose("old-id", "Thursday is open.")).toBeUndefined();
	expect(choose("evidence-fixture", "Thursday is closed.")).toBeUndefined();
	expect(choose("evidence-fixture", "Thursday is open.")).toContain(
		"Thursday is open.",
	);
});
