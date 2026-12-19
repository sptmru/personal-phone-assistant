export type Observation = { id: string } & (
	| { kind: "ringing" | "answered" | "failed" }
	| {
			kind: "transcript";
			speaker: "recipient" | "agent";
			delta: string;
			startMs?: number;
			endMs?: number;
	  }
	| { kind: "delegation"; delegationId: string }
	| { kind: "closed"; seconds: number; reason: string }
);

export type Submission =
	| { status: "accepted"; sessionId: string }
	| { status: "rejected" | "unknown" };

export interface OutboundTelephony {
	create(number: string, instructions: string): Promise<Submission>;
	observe(
		sessionId: string,
		signal: AbortSignal,
		event: (observation: Observation) => Promise<boolean>,
	): Promise<void>;
	hangup(sessionId: string): Promise<boolean>;
}
