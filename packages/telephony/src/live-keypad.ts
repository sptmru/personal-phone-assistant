import { randomUUID } from "node:crypto";
import { z } from "zod";

const keypadEvent = z.object({
	type: z.string(),
	event_id: z.string().min(1).max(256),
	client_event_id: z.string().optional(),
	event: z
		.string()
		.regex(/^[0-9A-D*#]$/)
		.optional(),
});
type Send = (command: Record<string, unknown>) => void;
type Gate =
	| "idle"
	| "muting"
	| "prompting"
	| "keypad"
	| "unmuting"
	| "verified"
	| "closed";

export class LiveKeypad {
	private state: Gate = "idle";
	private command?: string;
	readonly closed = new AbortController();

	constructor(
		private readonly prompt: string,
		private readonly verify: (
			id: string,
			key: string,
		) => "waiting" | "verified" | "denied",
		private readonly allowConversation: boolean,
		private readonly onVerified: () => void,
		private readonly onUnmuted: () => void,
	) {}

	private issue(state: Gate, send: Send, type: string, payload = {}) {
		this.command = randomUUID();
		this.state = state;
		send({ type, event_id: this.command, ...payload });
	}

	start(send: Send) {
		this.issue("muting", send, "session.input_audio.mute");
	}

	// Consumed input events never enter transcript capture or delegation handlers.
	consume(value: unknown, send: Send) {
		const event = keypadEvent.safeParse(value);
		if (!event.success) return true;
		const {
			type,
			event_id: id,
			client_event_id: replyTo,
			event: key,
		} = event.data;
		const matches = this.command !== undefined && replyTo === this.command;
		if (
			matches &&
			this.state === "muting" &&
			type === "session.input_audio.muted"
		) {
			this.issue("prompting", send, "session.output_audio.fixture.play", {
				audio: this.prompt,
			});
		} else if (
			matches &&
			this.state === "prompting" &&
			type === "session.output_audio.fixture.played"
		) {
			this.state = "keypad";
		} else if (type === "transport.dtmf.received") {
			if (this.state === "keypad" && key) {
				const status = this.verify(id, key);
				if (status === "verified") {
					this.onVerified();
					if (this.allowConversation)
						this.issue("unmuting", send, "session.input_audio.unmute");
					else this.stop();
				} else if (status === "denied") this.stop();
			}
			return true;
		} else if (
			matches &&
			this.state === "unmuting" &&
			type === "session.input_audio.unmuted"
		) {
			this.state = "verified";
			this.onUnmuted();
			send({
				type: "session.instructions.append",
				event_id: randomUUID(),
				delegation_id: null,
				content:
					"The owner is authenticated for this call. Invite a short reasoning question, then delegate it once to the isolated reasoning application. Never request credentials or promise an external action.",
			});
		} else if (
			(matches && type === "error") ||
			((this.state === "keypad" || this.state === "prompting") &&
				type === "session.input_transcript.delta")
		) {
			this.stop();
		}
		return (
			this.state !== "verified" &&
			type !== "session.closed" &&
			type !== "transport.failed"
		);
	}

	stop() {
		this.state = "closed";
		this.closed.abort();
	}
}
