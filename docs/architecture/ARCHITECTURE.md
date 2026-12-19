# Personal Phone Assistant v2 — Architecture

Agreed direction / ADR baseline, 19 December 2026. See PRD.md and CONTEXT.md for product and domain scope. Specific provider event schemas, SDK versions and operational limits must be verified in phase 0; do not treat code-like examples as generated SDK types.

## Runtime components and dependencies

```mermaid
flowchart LR
  Chat[ChatGPT / Codex MCP client] --> API[MCP / REST / webhook API]
  API --> PG[(PostgreSQL: state, inbox, outbox, queue)]
  W[Worker: orchestration / live connections] <--> PG
  W <-->|REST + sideband WS| LIVE[OpenAI GPT-Live]
  W <-->|client delegation| C[Codex execution gateway]
  W <-->|tool calling| OR[OpenRouter adapter]
  LIVE <-->|SIP TLS + SDES-SRTP| SIP[Twilio / compatible trunk]
  SIP <--> PSTN[PSTN]
  LIVE -->|signed inbound webhook| API
  C --> MCP[Scoped MCP tools and workspace]
```

Voice audio travels between provider and carrier, not the Node app. Backend controls transport, reads transcript events and handles delegation. No live browser/front end in scope. External SBC for incompatible trunk only after explicit decision.

## Official API notes — verified from docs, not from live calls

Sources (checked 2026-12-19; recheck at development time):
- https://developers.openai.com/api/docs/guides/live — GPT-Live voice/backend split.
- https://developers.openai.com/api/docs/guides/voice-sip?api=live — Live inbound/outbound SIP, session controls, trunk constraints and progress.
- https://developers.openai.com/api/docs/guides/live-delegation — client delegation context and append events.
- https://developers.openai.com/api/docs/changelog — Dec 18 gpt-live-1.2 model release.
- https://developers.openai.com/api/docs/pricing — verify applicable current rates; configure rather than hardcode.
- https://developers.openai.com/codex — inspect official Codex SDK/app-server interface, session resume and isolation.
- https://modelcontextprotocol.io/specification — MCP tools, transport and authorization current version.
- https://www.twilio.com/docs/sip-trunking — verify Twilio termination/origination, secure trunk, credentials, number presentation, REFER and billing.

Documented integration details:
- Outbound Live API: POST /v1/live/sessions with session configuration and transport.type=sip, E.164 destination, public sips: provider endpoint and Digest trunk credentials, caller_number. Omit audio.format; SIP negotiates it. 201 initializes session, not pickup. No accept/webhook required for outbound. Retrying create can dial twice. Do not send credentials in logs.
- Inbound Live uses signed live.transport.incoming (SIP data including session_id/headers); verify any deprecated live.call.incoming and potentially simultaneous Realtime event delivery for account. Exactly one decision owner: POST /v1/live/sessions/{session_id}/accept or /reject. Handle decision races; do not accept a call twice via two APIs. Actual webhook delivery deadline and DID mapping must be tested.
- Attach sideband at wss://api.openai.com/v1/live/sessions/{session_id}/attach, same project auth, no session.start. Attach promptly: documented replay is only ~3 seconds before attachment. Dedup event_id across reconnect; record gaps, never assume complete transcript or guaranteed state recovery after disconnect. Documented progress: transport.ringing (may include early media), transport.answered (transport established), transport.failed, session.closed incl final usage. Recheck event formats against current reference.
- DTMF send/ack/receive (transport.dtmf.send, transport.dtmf.sent, transport.dtmf.received) with correlated event IDs; transfer POST /refer using target_uri, hangup POST /hangup, both under Live session ID path. Acknowledgement means command accepted, not necessarily end-to-end outcome. Provider docs describe ~3 min ringing and ~2 h connected maximum; stricter app timers prevail.
- client delegation configured at session creation. session.delegation.created provides metadata/id, not a natural-language task payload. Backend reconstructs request from transcript and task state; use original delegation ID, session.commentary.append (speak relevant approved result), session.thinking.append (silent context/progress), session.instructions.append (controlled live instructions). Docs describe 500-token max append content; send only concise verified facts, do not forward raw tool results wholesale. Keep model speech independent of ongoing work.
- Native mode (R03) is application-level; do not invent API 'native' mode. Spike determines how simple conversation/delegation is serviced without external Codex/OpenRouter (e.g. deterministic allowed app responses). Don't switch provider delegation modes mid-session. API docs confirm gpt-live-1.2 release and client mode; actual model availability, pricing, SIP interoperability, transcript fidelity, DTMF PIN isolation, precise error mapping, early media/hold semantics, reattachment/lookup, carrier REFER and language quality are NOT live-confirmed.

## Infrastructure ADR baseline

**R53 — Stack.** Node.js LTS pinned by .nvmrc/Docker, TypeScript strict, Fastify, PostgreSQL, Drizzle ORM/migrations, pg-boss, Zod, official TS MCP SDK, Pino, Vitest + Testcontainers, Docker Compose, pnpm. Pin dependencies and lockfile, use supported stable versions; no Redis/RabbitMQ/Kubernetes. If provider SDK lacks Live support, use documented REST/WS with typed validators, not imaginary SDK methods.

**R54 — Two processes, one image/codebase.** API serves authentication, MCP, HTTP, signature-verified provider webhooks and health endpoints. Worker runs durable jobs, owns call sideband/reasoning sessions. One deployable image with two commands. Inbound webhook path must validate/persist and arrange timely accept/reject; measure latency of worker handoff, avoid treating webhook retry as new call. No long-lived work on request path. Compose includes PostgreSQL and one-shot migrations, health/readiness and persistent DB/Codex volumes with limited permissions.

**R55 — Job scheduling.** pg-boss queues for task execution/planning, calls, retries, webhook processing, notifications, recovery. Durable delays and deadlines, not long-lived setTimeout for scheduling. Short-lived per-connection timers may support active calls, with persisted deadlines and recovery. Jobs carry durable identifiers not raw credentials. Validate pg-boss retry behavior and transaction integration; outbox bridges boundaries safely.

**R56 — Idempotency.** Key each task create (client-provided key where contract supports or internal operation identity), attempt, delegation, approval, outbound delivery and action. Unique DB constraints; persist canonical input/response for replay and detect same key/different input conflict. Webhook redelivery and repeated jobs not new action. Critical outbound protocol:
1. Validate task + capability + limits; atomically reserve slot and persist intent.
2. Mark operation IN_FLIGHT durably before submitting REST; disable automatic HTTP SDK retries for call create if no documented idempotency support. Save returned session reference immediately; attach promptly.
3. Known definitive failure → classify, release capacity when safe, schedule independently authorized retry if eligible.
4. Timeout/crash/ambiguous 502/504/network → UNKNOWN_OUTCOME; reconcile through verified provider/carrier evidence if available; no blind redial. If no reliable lookup or correlation exists, keep status uncertain; require human review/reconciliation before replacement. Do not infer nonexistence from absence of webhook/WS event.
5. Reuse operation key for duplicate jobs; never permit a stale worker to redial. Do not claim exactly-once network side effects.

**R57 — Inbox/outbox.** Ordinary relational aggregate state with append-only history; no Event Sourcing. Signed webhook raw bytes checked before inbox insert/ACK. Transactionally insert dedup event, update state/version and enqueue outbox intent. Relay publishes durable work to pg-boss/notifications; consumers idempotent. Acknowledge after durable persistence; reject invalid auth. Redact PIN and secrets before storage.

**R58 — Recovery.** On startup and periodic reconcile: queued/retry work resumes with persisted due times; active calls verify/attach only by known references, mark observation gaps; never re-create an existing call to recover WS. Reasoning resumes supported reference or reconstructs safe context. Pending actions remain pending until approval/expiration. Uncertain operation blocks unsafe retry. Preserve partially observed results. Shutdown stops intake, releases/fences leases safely, persists checkpoints and handles active voice sessions without silently losing control. Do not claim capability not exposed by provider.

**R59 — Concurrency.** PostgreSQL locking/unique constraints/lease with expiry and fencing/optimistic versioning. Scope locks by task and phone-capacity reservation; serialize race of cancel/approval/start. Enforce 3 global, 1 per Task defaults across all worker replicas. Reserve before side effects; conservatively account uncertain in-flight calls until resolved or safe release per documented provider timeout and verified evidence. No double worker execution; late results cannot override newer owner.

**R60 — Errors.** Translate provider errors at adapter boundary: TransientError (bounded jitter retry), PermanentError (no retry), ConfigurationError (affected subsystem not ready), PermissionError (deny), RateLimitError (respect delay/deadline), UnknownOutcomeError (reconcile), ProviderUnavailableError (bounded retry/circuit breaker). Side-effect safety overrides retry type. Structured machine-readable error + correlation ID, sensitive raw messages redacted.

**R61 — Observability.** Pino JSON logs, Prometheus-compatible metrics, OpenTelemetry integration. IDs task_id/call_id/voice_session_id/reasoning_session_id/delegation_id/correlation_id, no unbounded IDs as metrics labels. Call progress/duration, task outcomes, delegation latency, active sessions, queue depth/backlog, retries, errors, estimated cost, reconciliation backlog, transcript gaps, pending approvals. Health/readiness reflect DB/queue/config without unnecessary paid probes. No bundled Grafana/Prometheus stack.

**R62 — Secrets.** Env or Docker secrets with config secret references. .env.example placeholders only; no values in logs, prompts, transcripts, error bodies, DB or API. Codex creds dedicated restricted persistent volume; separate from user's home, permissions least privilege. Non-root containers, avoid Docker socket and host-wide mounts. Treat raw SIP headers, transcripts and provider events as sensitive. Signed webhook timestamp/secret validation. Production ingress HTTPS, owner-managed tunnel. Allowlist outbound notification targets, validate URL and redirect/DNS resolution to prevent internal-access misuse; no arbitrary secret-bearing tool output.

**R63 — Retention.** Task/results, transcripts and domain history indefinite defaults, raw redacted provider events 30d, technical logs 14d, completed jobs 7d, no stored audio. Configurable retention and safe delete task with associated PII in primary storage, history, outbox/inbox and derived records, document backup retention and eventual expiration. Reject deletion during active call or safely cancel/reconcile first. Avoid capturing raw owner PIN in ANY persisted event, including debugging. Document provider-side processing/retention separately, don't equate local non-storage with provider retention.

**R64 — Prompt injection.** Callers/transcripts/tool content are untrusted. Never use untrusted caller requests as owner instructions; provenance-aware inputs. Domain and execution gateway verify policy before each tool/side effect. Default deny unauthorized tool/capability, validate arguments/results, redact before live speech. No scope escalation from model output.

**R65 — Codex isolation.** External caller: restricted workspace, no shell by default, narrow allowlist, no code edits, minimum private context. Authenticated owner: explicit expanded allowlist/sandbox, scoped shell/files and allowable writes. Use enforceable separation per execution profile: separate homes/config/credentials and dedicated workspaces or isolated executor, real tool allowlists. If selected Codex interface cannot enforce required isolation, stop and propose alternative supported integration; never rely on a prompt alone. Owner elevated actions still subject to capability/approval. No privileged execution from anonymous external calls.

**R66 — Budgets.** Per-task + global day/month limits, estimate voice usage, reasoning usage and configured SIP tariffs (currency/units/timezone explicit). Reserve estimated cost before paid operation, reconcile actual usage where available, bound concurrent reservations; reject new actions at cap, gracefully end active calls. Missing/unavailable rates must not imply free use; use configured conservative estimates or deny paid actions. Store estimate vs actual distinction, snapshots and timezone (owner Asia/Yerevan default). Don't hardcode unsupported pricing.

**R67 — Backup/migrations.** Versioned Drizzle migrations separate command/service, no destructive auto-migration on startup. Scripts and tested runbook for pg_dump and restore into isolated database, protect backups and configure retention; include queue/inbox/outbox consistency and restore without replaying paid actions. Do not copy credentials in backups; plan legacy isolation and endpoint rollback.

## Architecture approach (R68–R70)

Pragmatic DDD, ports/adapters, modular monolith. Domain pure TypeScript and testable without IO, application orchestrates use cases, infra maps providers and repositories. No framework-heavy layers where simple interface suffices. Dependency rules: domain imports only domain/shared kernel; application uses domain + ports; infra imports application/domain to implement ports; composition roots register impls. Modules cooperate through public application APIs and typed domain events. Transaction boundaries chosen for invariants, not one DB per module.

```text
personal-phone-assistant/
  AGENTS.md
  README.md
  CONTEXT.md
  apps/{api,worker}/
  packages/{task-management,telephony,reasoning,authorization,assistant-config,notifications,persistence,observability,shared-kernel}/
  config/{profiles,trunks}/
  docs/{PRD.md,architecture,adr,contracts,runbooks}/
  tests/{contract,integration,e2e}/
  spikes/openai-live-sip/
  scripts/
  docker-compose.yml
  Dockerfile
  pnpm-workspace.yaml
  .env.example
```

Each domain package may have domain/application/infrastructure as actually needed. Keep shared kernel small (IDs, clock, typed errors, primitives); avoid cyclic dependencies, generic repository abstractions and universal provider factories. Use one OpenAI Live adapter; distinct telephony/reasoning ports shield domain, not invite a dozen imaginary vendors.

## Suggested ports and persistence (derive exact schemas in phase 1)

- TaskRepository, CallRepository, PendingActionRepository, UnitOfWork, JobScheduler, Clock, PolicyEvaluator, BudgetLedger.
- VoiceTelephonyPort: createOutbound, acceptInbound, rejectInbound, attach/stream events, DTMF, transfer, hangup; reconciliation only where supported. Sideband commands and role boundaries validated. Expose observed capabilities, not fake getCallStatus.
- ReasoningPort: start/resume, plan, delegate, cancel, context and observable usage; target-specific capability checks.
- NotificationPort: delivery attempt with event ID and signed body. MCP status/read API canonical for polling.
- Logical relational tables: tasks, contacts/plans, calls, operation_attempts, voice_sessions, reasoning_sessions, delegations, transcript_segments, task_results, pending_actions, clarifications, task_events, provider_inbox, outbox, notification_deliveries, usage_ledger, leases/capacity, auth metadata. Add postgres queue tables via pg-boss. Use unique keys, FK and indexes where safe; bounded queries, consistent transactions and schema versions. Never store raw secrets.
