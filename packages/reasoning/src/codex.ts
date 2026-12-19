import {
	lstat,
	mkdtemp,
	readFile,
	readdir,
	realpath,
	rm,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { z } from "zod";
import { CodexRpc, CodexRpcError } from "./codex-rpc.js";
import {
	consultationPrompt,
	verifiedAnswer,
	outputSchema,
	reasoningInstructions,
	type Consultation,
	type ReasoningBackend,
} from "./reasoning.js";

const version = "0.179.0";
const id = z.string().min(1).max(128);
const thread = z.object({
	thread: z.object({ id }),
	cwd: z.string(),
	approvalPolicy: z.literal("never"),
	sandbox: z.object({
		type: z.literal("readOnly"),
		networkAccess: z.literal(false),
	}),
	instructionSources: z.array(z.string()).length(0),
});
const itemNotice = z.object({
	threadId: id,
	turnId: id,
	item: z.object({
		type: z.string(),
		text: z.string().optional(),
		phase: z.string().nullish(),
	}),
});
const completeNotice = z.object({
	threadId: id,
	turn: z.object({ id, status: z.string() }),
});
const allowedItems = new Set([
	"userMessage",
	"agentMessage",
	"reasoning",
	"plan",
	"contextCompaction",
]);

export type CodexSettings = {
	binary: string;
	home: string;
	auth: "chatgpt" | "api";
	model?: string;
};

const disabledFeatures = [
	"shell_tool",
	"apps",
	"plugins",
	"browser_use",
	"multi_agent",
	"multi_agent_v2",
	"view_image",
	"goals",
	"skill_mcp_dependency_install",
	"memories",
	"hooks",
	"exec_permission_approvals",
	"runtime_agent_instances",
	"code_mode",
];

async function isolatedHome(settings: CodexSettings) {
	if (!isAbsolute(settings.home) || !isAbsolute(settings.binary))
		throw new Error(
			"Codex binary and dedicated profile must use absolute paths",
		);
	const home = await realpath(settings.home);
	const info = await lstat(settings.home);
	const uid = process.getuid?.();
	const forbidden = [
		join(homedir(), ".codex"),
		"/root/.codex",
		process.env.CODEX_HOME,
	]
		.filter((path): path is string => !!path)
		.map(async (path) => realpath(path).catch(() => path));
	if (
		!info.isDirectory() ||
		info.mode & 0o077 ||
		info.uid !== uid ||
		(await Promise.all(forbidden)).some((path) => {
			const child = relative(path, home);
			return !child || (!child.startsWith("..") && !isAbsolute(child));
		})
	)
		throw new Error("A dedicated private Codex home is required");

	const forbiddenEntries = new Set([
		"agents.md",
		"agents.override.md",
		"rules",
		"plugins",
		"hooks",
		"worktrees",
		"memories",
		"config",
	]);
	for (const entry of await readdir(home, { withFileTypes: true })) {
		if (
			entry.isSymbolicLink() ||
			forbiddenEntries.has(entry.name.toLowerCase())
		)
			throw new Error("Unexpected content in dedicated Codex home");
	}
	// Codex populates skills/.system even in a credential-only profile.
	// Bundled skills are disabled below. Refuse any additional profile skills.
	const skills = join(home, "skills");
	const generated = await readdir(skills, { withFileTypes: true }).catch(
		(error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
			return [];
		},
	);
	if (
		generated.some((entry) => entry.name !== ".system" || !entry.isDirectory())
	)
		throw new Error(
			"Custom skills are unavailable in the dedicated Codex profile",
		);

	const config = join(home, "config.toml");
	const configInfo = await lstat(config).catch(
		(error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
		},
	);
	if (
		configInfo &&
		(!configInfo.isFile() ||
			configInfo.uid !== uid ||
			(await readFile(config, "utf8")).trim() !==
				'cli_auth_credentials_store = "file"')
	)
		throw new Error("Codex profile must have no tool configuration");
	const credential = await lstat(join(home, "auth.json"));
	if (!credential.isFile() || credential.uid !== uid || credential.mode & 0o077)
		throw new Error("Private sign-in is missing from dedicated Codex profile");
	return home;
}

export class CodexBackend implements ReasoningBackend {
	private connection?: {
		rpc: CodexRpc;
		cwd: string;
		taskId?: string;
		threadId?: string;
	};
	private running = false;

	constructor(private readonly settings: CodexSettings) {}

	private async connect(signal: AbortSignal) {
		const home = await isolatedHome(this.settings);
		const cwd = await realpath(await mkdtemp(join(tmpdir(), "ppa-v2-codex-")));
		const flags = [
			'cli_auth_credentials_store="file"',
			`forced_login_method="${this.settings.auth}"`,
			'approval_policy="never"',
			'sandbox_mode="read-only"',
			'web_search="disabled"',
			"mcp_servers={}",
			"skills.bundled.enabled=false",
			"skills.include_instructions=false",
			"sandbox_workspace_write.network_access=false",
			'shell_environment_policy.inherit="none"',
			...disabledFeatures.map((feature) => `features.${feature}=false`),
		].flatMap((flag) => ["-c", flag]);
		const rpc = new CodexRpc(this.settings.binary, flags, cwd, {
			PATH: "/usr/local/bin:/usr/bin:/bin",
			HOME: cwd,
			CODEX_HOME: home,
			XDG_CONFIG_HOME: join(cwd, ".config"),
		});
		const connection: NonNullable<typeof this.connection> = { rpc, cwd };
		this.connection = connection;
		const meta = z
			.object({ codexHome: z.literal(home), userAgent: z.string() })
			.parse(await rpc.initialize(signal));
		if (meta.userAgent.split(" ")[0] !== `ppa_v2/${version}`)
			throw new Error("Unexpected Codex App Server version");
		const account = z
			.object({ account: z.object({ type: z.string() }).nullable() })
			.parse(
				await rpc.request("account/read", { refreshToken: false }, signal),
			);
		if (
			account.account?.type !==
			(this.settings.auth === "api" ? "apiKey" : "chatgpt")
		)
			throw new Error("Unexpected dedicated Codex authentication mode");
		await this.checkMcp(rpc, {}, signal);
		return connection;
	}

	private async checkMcp(rpc: CodexRpc, options: object, signal: AbortSignal) {
		z.object({
			data: z.array(z.unknown()).length(0),
			nextCursor: z.null(),
		}).parse(
			await rpc.request(
				"mcpServerStatus/list",
				{ ...options, limit: 1 },
				signal,
			),
		);
	}

	async checkReady() {
		try {
			await this.connect(AbortSignal.timeout(15_000));
		} finally {
			await this.close();
		}
	}

	async close() {
		const connection = this.connection;
		this.connection = undefined;
		if (connection) {
			await connection.rpc.close();
			await rm(connection.cwd, { recursive: true, force: true });
		}
	}

	async run(
		input: Consultation,
		checkpoint: string | null,
		signal: AbortSignal,
	) {
		const turn = await this.runTurn(
			input.taskId,
			consultationPrompt(input),
			outputSchema,
			reasoningInstructions,
			checkpoint,
			signal,
		);
		const verified = verifiedAnswer(input, turn.raw);
		return {
			checkpoint: turn.checkpoint,
			content: verified?.content,
			evidenceId: verified?.evidenceId,
		};
	}

	async answerOwnerQuestion(
		taskId: string,
		objective: string,
		signal: AbortSignal,
	) {
		const turn = await this.runTurn(
			taskId,
			objective,
			{
				type: "object",
				properties: { answer: { type: "string" } },
				required: ["answer"],
				additionalProperties: false,
			},
			"Answer the authenticated owner's reasoning question without tools. Do not claim to have executed any action. Reply in the owner's language. If more information is required, say what is missing.",
			null,
			signal,
			true,
		);
		return z
			.strictObject({ answer: z.string().trim().min(1).max(4000) })
			.parse(JSON.parse(turn.raw)).answer;
	}

	private async runTurn(
		taskId: string,
		message: string,
		schema: object,
		instructions: string,
		checkpoint: string | null,
		signal: AbortSignal,
		ephemeral = false,
	) {
		if (this.running)
			throw new Error("Codex executor is already running a turn");
		this.running = true;
		try {
			if (
				this.connection &&
				(this.connection.rpc.signal.aborted ||
					this.connection.taskId !== taskId ||
					this.connection.threadId !== checkpoint)
			)
				await this.close();
			const current = this.connection ?? (await this.connect(signal));
			const { rpc, cwd } = current;
			if (!current.threadId) {
				const options = {
					cwd,
					model: this.settings.model,
					approvalPolicy: "never",
					sandbox: "read-only",
					developerInstructions: instructions,
				};
				let ref: string | undefined;
				if (checkpoint) {
					try {
						const resumed = thread.parse(
							await rpc.request(
								"thread/resume",
								{
									...options,
									threadId: id.parse(checkpoint),
									excludeTurns: true,
								},
								signal,
							),
						);
						if (resumed.thread.id !== checkpoint || resumed.cwd !== cwd)
							throw new Error("Unexpected resumed Codex thread");
						ref = resumed.thread.id;
					} catch (error) {
						// The CLI uses InvalidParams for missing saved rollouts. No turn has run.
						if (!(error instanceof CodexRpcError) || error.code !== -32600)
							throw error;
					}
				}
				if (!ref) {
					const started = thread.parse(
						await rpc.request(
							"thread/start",
							{ ...options, ephemeral },
							signal,
						),
					);
					if (started.cwd !== cwd)
						throw new Error("Unexpected Codex workspace");
					ref = started.thread.id;
				}
				await this.checkMcp(rpc, { threadId: ref }, signal);
				current.threadId = ref;
				current.taskId = taskId;
			}
			const raw = await this.turn(
				rpc,
				current.threadId,
				message,
				schema,
				signal,
			);
			return { raw, checkpoint: current.threadId };
		} catch (error) {
			await this.close();
			throw error;
		} finally {
			this.running = false;
		}
	}

	private async turn(
		rpc: CodexRpc,
		threadId: string,
		message: string,
		schema: object,
		signal: AbortSignal,
	) {
		const stop = AbortSignal.any([signal, rpc.signal]);
		const updates = new Map<string, { answer?: string; status?: string }>();
		let resolveTurn: () => void = () => undefined;
		let rejectTurn: (error: unknown) => void = () => undefined;
		const ready = new Promise<void>((resolve, reject) => {
			resolveTurn = resolve;
			rejectTurn = reject;
		});
		// Notifications can precede the turn/start JSON-RPC response.
		void ready.catch(() => undefined);
		let turnId: string | undefined;
		const update = (
			key: string,
			value: { answer?: string; status?: string },
		) => {
			updates.set(key, { ...updates.get(key), ...value });
			if (key === turnId && updates.get(key)?.status) resolveTurn();
		};
		const onItem = (payload: unknown, completed: boolean) => {
			const notice = itemNotice.safeParse(payload);
			if (!notice.success || notice.data.threadId !== threadId) return;
			const { item, turnId: source } = notice.data;
			if (!allowedItems.has(item.type)) {
				rejectTurn(new Error("Unexpected Codex tool activity"));
				void rpc.close();
			} else if (
				completed &&
				item.type === "agentMessage" &&
				(item.phase === "final_answer" || item.phase == null) &&
				item.text
			)
				update(source, { answer: item.text });
		};
		const complete = (payload: unknown) => {
			const notice = completeNotice.safeParse(payload);
			if (notice.success && notice.data.threadId === threadId)
				update(notice.data.turn.id, { status: notice.data.turn.status });
		};
		const abort = () => rejectTurn(stop.reason);
		stop.addEventListener("abort", abort, { once: true });
		const startedItem = (payload: unknown) => onItem(payload, false);
		const completedItem = (payload: unknown) => onItem(payload, true);
		rpc.events.on("item/started", startedItem);
		rpc.events.on("item/completed", completedItem);
		rpc.events.on("turn/completed", complete);
		try {
			const turn = z.object({ turn: z.object({ id }) }).parse(
				await rpc.request(
					"turn/start",
					{
						threadId,
						input: [
							{
								type: "text",
								text: message,
								text_elements: [],
							},
						],
						outputSchema: schema,
					},
					stop,
				),
			);
			turnId = turn.turn.id;
			if (updates.get(turnId)?.status) resolveTurn();
			await ready;
			stop.throwIfAborted();
			const result = updates.get(turnId);
			if (result?.status !== "completed" || !result.answer)
				throw new Error("Codex turn failed to return a structured answer");
			return result.answer;
		} catch (error) {
			if (turnId && !rpc.signal.aborted)
				await rpc
					.request(
						"turn/interrupt",
						{ threadId, turnId },
						AbortSignal.timeout(300),
					)
					.catch(() => undefined);
			throw error;
		} finally {
			stop.removeEventListener("abort", abort);
			rpc.events.off("item/started", startedItem);
			rpc.events.off("item/completed", completedItem);
			rpc.events.off("turn/completed", complete);
		}
	}
}
