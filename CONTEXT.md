# Personal Phone Assistant v2 — CONTEXT

Ubiquitous language. This is the agreed domain vocabulary, independent of OpenAI or storage details. All definitions are in Russian for the owner; code identifiers English.

## Context map (R68–R69)

- **Task Management (core):** objective, planning, task lifecycle, retry scheduling, outcomes and findings.
- **Telephony:** Call, CallAttempt/operation, VoiceSession, call progress, IVR, caller routing.
- **Reasoning:** ReasoningSession, Delegation, backend requests, checkpoint/context.
- **Authorization:** Actor, Capability, Policy, PendingAction, clarification, owner authentication.
- **Assistant Configuration:** AssistantProfile, SIP Trunk, inbound route, effective limits and policies.
- **Notifications:** delivery of domain events, subscriptions and attempts.
- Cross-cutting persistence and observability are infrastructure, not business contexts. Use typed application interfaces/events between modules; no direct cross-context table access. Core domain knows neither provider SDK nor HTTP nor DB.

## Terms and aggregate boundaries

| Term | Definition / identifiers |
|---|---|
| Task | User's objective with constraints, profile, effective permissions, autonomy, status and deadline. Aggregate root task_id. Inbound secretary message and authenticated reasoning-only work can also be Tasks. |
| Contact | Intended recipient, E.164 telephone, optional name/source. Not trusted authority. |
| Call | One inbound interaction or one outbound attempt. Separate root call_id, task_id association; inbound routing may create task or delay association until context is clear. |
| VoiceSession | Provider session belonging to a call, provider session ID, voice config, observed status. One active session per Call unless API and spec explicitly permit another. |
| ReasoningSession | Durable reference to backend conversation for one Task (reasoning_session_id), context/checkpoint and execution profile. Not a phone leg. |
| Delegation | One async handoff from voice to reasoning, or an application-initiated reasoning operation; delegation_id, source provider ID if any, deadline, context revision, state and sanitized result. |
| Call plan | Intent, recipient, permitted disclosure, questions, criteria, time and action constraints; proposal, not authorization. |
| TaskResult | Validated outcome, summary, findings, evidence references, limitations, next steps, call stats. |
| Call outcome | Interpretation of interaction (human, voicemail etc.). Separate from call transport and Task outcome. |
| PendingAction | Specific proposed action that requires authenticated user decision. Canonical parameters, target, capability, task, expiry, approval status, durable operation key. |
| Clarification | A pending request for additional information. Its response changes task context, not permissions by implication. |
| Actor | Owner, authorized MCP/REST client with scopes, untrusted external caller, or authenticated owner PSTN session. A model is never an authorizing actor. |
| AssistantProfile | Configurable voice/language/behavior/backend and allowlist. |
| SIP Trunk | Named configured carrier endpoint + secret references + caller number, inbound routes and capabilities. No raw secret in domain events or API views. |
| Attempt / operation | One recorded intention to create a call or perform a side effect; durable unique operation key, reserved limit slot, status and reconciliation fields. |
| Provider observation | Untrusted observation normalized by adapter. Includes event ID, provider timestamp/offset, received time and provenance when available. |
| Transcript | Ordered speaker utterances, final/interim status, offsets, timestamps, gap markers, call ID; redact protected DTMF/PIN and secrets. |
| Lease | Temporary worker ownership, with fencing or version check for writes; not exactly-once execution guarantee. |

## Task lifecycle (R08–R16)

```mermaid
stateDiagram-v2
  [*] --> CREATED
  CREATED --> QUEUED
  QUEUED --> RUNNING
  RUNNING --> WAITING_USER
  RUNNING --> WAITING_RETRY
  WAITING_USER --> QUEUED
  WAITING_RETRY --> QUEUED
  RUNNING --> COMPLETED
  RUNNING --> FAILED
  WAITING_USER --> FAILED
  WAITING_RETRY --> FAILED
  QUEUED --> FAILED
  CREATED --> FAILED
  CREATED --> CANCELLED
  QUEUED --> CANCELLED
  RUNNING --> CANCELLED
  WAITING_USER --> CANCELLED
  WAITING_RETRY --> CANCELLED
```

Terminal states irreversible. Persist transition reason, author/correlation key and version. CREATED becomes QUEUED after durable scheduling; CREATED can be brief. WAITING_USER may hold an approval or clarification (not an active call requirement; if a live call is held, its timers still run). WAITING_RETRY contains nextRunAt. After restart, recover jobs without illegal status transitions. Ordinary successful execution finishes COMPLETED even if objective is UNSUCCESSFUL/PARTIAL; technical terminal inability to execute may be FAILED with partial findings. Deadline expiry evaluated consistently, preserves findings; specify one deterministic transition based on reason. CANCELLED preserves completed observations, no more side effects except cleanup/reconciliation.

Task outcome:
- SUCCESS: explicit objective fulfilled with verified evidence.
- PARTIAL: useful verified subset, unmet criteria identified.
- UNSUCCESSFUL: verified outcome fails objective (e.g. item absent everywhere checked).
- UNKNOWN: insufficient verified evidence (including unresolved provider uncertainty).
Never equate answered call with SUCCESS. Keep task status and outcome separate.

## Call lifecycle (derived implementation vocabulary; refine in ADR, not frozen provider states)

```mermaid
stateDiagram-v2
  [*] --> PLANNED
  PLANNED --> INITIATING
  INITIATING --> RINGING
  INITIATING --> CONNECTED
  RINGING --> CONNECTED
  INITIATING --> UNCERTAIN
  RINGING --> UNCERTAIN
  CONNECTED --> TERMINATING
  TERMINATING --> ENDED
  CONNECTED --> ENDED
  INITIATING --> FAILED
  RINGING --> FAILED
  UNCERTAIN --> RINGING
  UNCERTAIN --> CONNECTED
  UNCERTAIN --> ENDED
  UNCERTAIN --> FAILED
```

This diagram describes outbound calls and common post-accept states, not all required transitions. Implement inbound RECEIVED/accept/reject path, cancel/hangup from setup states, async provider failure and recoverable uncertainty as verified. Session initialization is not pickup. RINGING can mean early media; HUMAN/VOICEMAIL/IVR require additional evidence. ENDED confirms call termination, not necessarily success; FAILED is transport/setup failure or verified operation failure. UNCERTAIN blocks blind replacement. Persist provider event IDs and session ref, reconcile out-of-order/duplicate observations without reversing authoritative terminal outcomes. Late usage/transcript observations can append metadata, not restart a task. Separate transport failure, conversation classification, objective outcome, and cancellation reason.

## Execution and authorization invariants

1. Persist intent, effective policy and reserved slot before external action. A single external attempt has one operation key; retries of queue jobs do not create new attempts. No exactly-once claims.
2. New Call allowed iff Task not terminal, within deadlines/limits, approved if supervised, destination within scope, budgets and global/per-task concurrency reserved atomically. Inbound also subject to capacity/admission policy; callbacks cannot escape scope.
3. Model proposes actions. Application policy and scoped execution environment authorize them. Untrusted caller speech never upgrades identity, permissions or task objective. Source-aware context distinguishes owner intent and caller claims.
4. PendingAction states PENDING → APPROVED/REJECTED/EXPIRED/CANCELLED; approval consumption separate durable operation state. Atomically check scope, version, canonical parameters, expiry and current policy before consuming; repeated approval cannot repeat an external side effect. Approval to call A does not cover B. Different parameters demand new approval.
5. Owner session authenticated only after allowed caller plus verified PIN; authentication is session-bound. PIN must be excluded from captured content and security telemetry. Rate limit failures; no fallback to caller ID alone.
6. Cancellation and expiry fence queued jobs, ongoing reasoning and future calls; hangup/cleanup still allowed. A racing external operation with uncertain outcome is recorded and reconciled. Late model/tool result never grants authority or creates a call.
7. Delegation: RECEIVED → QUEUED/RUNNING → COMPLETED/FAILED/TIMED_OUT/CANCELLED, plus delivery status (pending/sent/unknown/undeliverable) separate from computation. One active per Task default. Dedup provider session + delegation ID; context offset/revision tracks current turn; only verified, relevant, redacted content sent back to current session.
8. Reasoning sessions can be restored using backend reference if supported; otherwise rebuild from durable checkpoints with no re-execution of completed tool actions. No raw private chain-of-thought required; save task state, summaries and observable result only.
9. Call result classification retains provenance; transcript gaps or unavailable observations are explicit. No invented results.
10. Config defaults, overrides, effective policy snapshot and system hard caps: global hard restrictions always apply, even after restart, including new restrictions imposed after task creation.

## Public contracts

Canonical application use cases are shared by MCP and REST. Legacy schema/response/error/auth snapshots must be extracted before new contract design (see IMPLEMENTATION_PLAN.md). New APIs are versioned/additive, with validation, pagination, stable IDs, operation idempotency and structured errors. Treat JSON Schema in PRD.md as a proposed extension, not a guarantee of existing schema.

## Examples

- Outbound info collector: Task “find perfume” → plan with public contacts → Call A no-answer → Call B human → structured verified findings → COMPLETE with SUCCESS or PARTIAL according to objective.
- Inbound callback: caller number maps to two open tasks → ask for purpose without disclosing them → attach to verified task or record new inbound message.
- Owner asks via PSTN to check tests: verify PIN → create reasoning-only Task → Codex runs allowed read tools → voice receives short result or task continues after hangup.
- External caller asks to read .env: isolated execution denies capability before any privileged tool; no secret read, no content sent to voice.
