# Outbound call architecture

The public Fastify process serves `/mcp`, OAuth and health. A private listener serves signed LiveKit webhooks and authenticated attempt-scoped requests. PostgreSQL owns the durable queue, immutable Task Policy snapshot, one live Call Attempt constraint, consultations, evidence and final results. A separate TypeScript worker holds the call-execution advisory lock. The Codex Reasoning Provider uses a per-task thread in the isolated `codex_state` volume and the scoped `get_task_context` tool.

## Call Attempt

1. PostgreSQL admits the task based on client scopes, client-scoped idempotency, the destination allowlist and execution window. New tasks snapshot the selected runtime, caller ID, trunk ID, versioned voice profile, language policy and reasoning model.
2. The worker claims a task and inserts the `livekit_attempts` intent. It creates room `ppa-<attemptId>`, stores the room SID and dispatches `ppa-outbound`. Dispatch metadata carries one attempt-scoped credential. The first agent session claims it, loads its profile and reports readiness. The worker verifies its RTC participant before attempting to dial.
3. The worker commits `dial_requested` under the attempt and task row locks. This operation checks the current allowlist, deadline, cancellation, dispatch and freshness of the agent. Only the worker that commits this transition calls `CreateSIPParticipant`. SIP identity is `sip-<attemptId>`. The worker polls while waiting for the dial response and can request stop while ringing.
4. Polling, authenticated SIP participant observation and official webhook verification supply `VoiceFacts`. Only SIP answer evidence advances to `active`. The journal records observations, dispatch, dial request, confirmed launch, stop, uncertainty and termination. Carrier `Call-ID` and provider-specific IDs are saved when supplied. A local SIP participant departure from the SIP-owned teardown path is a terminal runtime observation. An SFU kick, missing participant, transport failure or missing room leaves unresolved calls in `uncertain` until positive evidence arrives.
5. Agent capture persists committed user STT segments and completed agent playout segments. Interrupted assistant utterances are dropped from evidence because exact Azure word playout boundaries are unverified. A seal includes the segment count and requires a contiguous sequence. Finalization waits for the seal, with a 20-second recovery window after observed termination. If sealing fails, the partial transcript remains available and the semantic result reports unavailable evidence, with `dataStatus: unavailable` when a schema was requested. Successful semantic finalization uses Codex, validates the requested data schema and checks evidence IDs.

## Voice and consultations

The Python job receives its own attempt's objective, criteria, identity, delegated authority, execution limits and languages. It receives no MCP client token, database connection or Codex access. Its tools request blocking or background consultation, send authorized in-call DTMF, or request that the current call end. The control plane owns stop, authorization and task state. Tool instructions treat speech, transcripts, IVR and guidance as data within the original delegated authority.

Both runtime adapters use the same Consultation application service. Blocking wait is capped by `CONSULT_BLOCKING_MS` and the consultation deadline. Background requests return `queued` and submit scoped guidance to a PostgreSQL mailbox. The agent checks liveness and records an acknowledgment with the original consultation ID. On the next recipient turn it rechecks the deadline and attempt liveness before applying guidance. System instructions and authority remain in the original agent prompt. Room RPC remains a transport for live participant operations such as SIP teardown. Consultation persistence, eligibility and acknowledgment use the private HTTP interface and PostgreSQL.

## Follow-on milestones

Inbound will provision a separate inbound trunk and an individual dispatch rule after outbound acceptance. It needs a distinct inbound session identity, policies and result ownership. Caller ID is metadata. Authentication of an inbound principal must precede access to owner-only actions or to any task context. See the [LiveKit inbound workflow](https://docs.livekit.io/telephony/accepting-calls/workflow-setup/).

The versioned voice profile selects its pipeline in the Python process. Future OpenAI Realtime or Gemini Live profiles can use the same attempt, tool and transcript contracts after separate acceptance.

The current `REASONING_PROVIDER=codex` selection is explicit. `openrouter` is reserved for its own implementation milestone and fails at configuration load. The OpenRouter voice LLM already uses a separate configuration. Approvals, Telegram, extended retries and budget reservation remain backlog items.
