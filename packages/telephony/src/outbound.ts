export type Observation = { id: string } & (
	| { kind: "ringing" | "answered" | "failed" }
	| {
			kind: "transcript";
			speaker: "recipient" | "agent";
			delta: string;
			startMs?: number;
			endMs?: number;
	  }
	| { kind: "delegation"; delegationId: string; offsetMs?: number }
	| { kind: "closed"; seconds: number; reason: string }
);

export type Sideband = {
	signal: AbortSignal;
	isCurrent(delegationId: string): boolean;
	append(
		delegationId: string,
		content: string,
		kind?: "thinking" | "commentary",
	): boolean;
};

export type Submission =
	| { status: "accepted"; sessionId: string }
	| { status: "rejected" | "unknown" };

export interface OutboundTelephony {
	create(number: string, instructions: string): Promise<Submission>;
	observe(
		sessionId: string,
		signal: AbortSignal,
		event: (observation: Observation, sideband?: Sideband) => Promise<boolean>,
	): Promise<void>;
	hangup(sessionId: string): Promise<boolean>;
}
