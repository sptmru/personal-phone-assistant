import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";

export class CodexRpcError extends Error {
	constructor(readonly code?: number) {
		super("Codex rejected an App Server request");
	}
}

const frame = z.object({
	id: z.union([z.number(), z.string()]).optional(),
	method: z.string().optional(),
	params: z.unknown().optional(),
	result: z.unknown().optional(),
	error: z.object({ code: z.number() }).optional(),
});

export class CodexRpc {
	private sequence = 0;
	private readonly child: ChildProcessWithoutNullStreams;
	private readonly pending = new Map<
		number,
		(raw: z.infer<typeof frame>) => void
	>();
	private readonly exited = new AbortController();
	readonly events = new EventEmitter();
	readonly signal = this.exited.signal;
	private shutdown?: Promise<void>;

	constructor(
		binary: string,
		args: string[],
		cwd: string,
		env: NodeJS.ProcessEnv,
	) {
		this.child = spawn(
			binary,
			["app-server", "--listen", "stdio://", "--strict-config", ...args],
			{ cwd, env, detached: true, stdio: ["pipe", "pipe", "pipe"] },
		);
		const lines = createInterface({ input: this.child.stdout });
		lines.on("line", (line) => {
			try {
				if (line.length > 1024 * 1024)
					throw new Error("App Server frame exceeds limit");
				const msg = frame.parse(JSON.parse(line));
				if (msg.method) {
					if (msg.id !== undefined) {
						// No server-initiated approval, authentication or tool request is authorized.
						this.write({
							id: msg.id,
							error: { code: -32601, message: "Unavailable" },
						});
						void this.close();
					} else this.events.emit(msg.method, msg.params);
				} else if (typeof msg.id === "number") this.pending.get(msg.id)?.(msg);
			} catch {
				void this.close();
			}
		});
		this.child.stderr.resume();
		const exited = () => this.exited.abort();
		this.child.on("error", exited);
		this.child.on("exit", exited);
		this.child.stdin.on("error", exited);
	}

	private write(value: object) {
		if (!this.signal.aborted)
			this.child.stdin.write(`${JSON.stringify(value)}\n`);
	}

	request(method: string, params: object, signal: AbortSignal) {
		const stop = AbortSignal.any([signal, this.signal]);
		stop.throwIfAborted();
		const id = ++this.sequence;
		return new Promise<unknown>((resolve, reject) => {
			const finish = (msg?: z.infer<typeof frame>) => {
				stop.removeEventListener("abort", abort);
				this.pending.delete(id);
				if (!msg) reject(stop.reason);
				else if (msg.error) reject(new CodexRpcError(msg.error.code));
				else resolve(msg.result);
			};
			const abort = () => finish();
			stop.addEventListener("abort", abort, { once: true });
			this.pending.set(id, finish);
			this.write({ id, method, params });
		});
	}

	async initialize(signal: AbortSignal) {
		const meta = await this.request(
			"initialize",
			{
				clientInfo: {
					name: "ppa_v2",
					title: "Personal Phone Assistant v2",
					version: "2.0.0",
				},
				capabilities: {
					optOutNotificationMethods: [
						"item/agentMessage/delta",
						"item/reasoning/textDelta",
					],
				},
			},
			signal,
		);
		this.write({ method: "initialized" });
		return meta;
	}

	close() {
		this.shutdown ??= (async () => {
			this.exited.abort();
			this.child.stdin.end();
			if (
				this.child.pid &&
				this.child.exitCode === null &&
				this.child.signalCode === null
			) {
				try {
					process.kill(-this.child.pid, "SIGKILL");
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
				}
				await delay(10);
			}
		})();
		return this.shutdown;
	}
}
