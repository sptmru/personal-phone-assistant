# Dial through a stored LiveKit outbound SIP trunk

LiveKit SIP originates the call through a configured carrier trunk, initially Twilio Elastic SIP Trunking. The TypeScript worker alone dispatches the agent and requests a dial. This supersedes Knowledge Base decision `20e5fb74-ac08-5f71-8e8a-9854ab1001b5`. Twilio credentials and SIP settings belong to trunk configuration. E.164 admission and the Call Task policy snapshot remain application concerns.

The pinned self-hosted API can dial again on a repeated `CreateSIPParticipant`. A one-way PostgreSQL `dial_requested` marker grants one invocation. Room, participant and SIP IDs correlate observations. When neither runtime observations nor verified carrier records establish termination, the unresolved attempt retains the dialing slot. Read-only Retell history and legacy in-flight reconciliation stay bound to Retell. [Feasibility evidence](../livekit-feasibility.md).
