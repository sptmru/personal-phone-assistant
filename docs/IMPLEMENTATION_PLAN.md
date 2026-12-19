# Personal Phone Assistant v2 — Implementation and Acceptance Plan

R73: eight sequential gates. User approved the architecture and all 78 decisions. This plan is intended for an autonomous coding agent but does not authorize production/live side effects. Keep an execution log with phase, requirement IDs, commit, commands, test evidence and open issues.

## Phase 0 — Technical feasibility, STOP/GO

No full product implementation before successful live feasibility of the core path. Inspect current official API reference and installed SDK support; confirm account/project access. Prepare isolated spike under spikes/openai-live-sip/ or outside legacy checkout. Preserve legacy and avoid changing existing deployment. Spike is intentionally tiny, not reusable production infrastructure.

### 0A. Preconditions and setup

- Inspect legacy read-only to discover repo/ref and MCP contract/config surface; confirm user-controlled Twilio secure trunk and authorized E.164 caller ID/DID. Verify documented secure trunk termination (OpenAI dials provider) and origination (carrier forwards DID to OpenAI). Confirm digest credentials, TLS/SRTP codec negotiation, inbound route and webhook/public HTTPS requirements, call policies and regional limitations.
- Provide requested environment names (proposed names; adapt to existing configuration but no secrets): OPENAI_API_KEY, OPENAI_WEBHOOK_SECRET, SIP_PROVIDER_URL, SIP_USERNAME, SIP_PASSWORD, SIP_CALLER_NUMBER, TEST_DESTINATION, OPENAI_LIVE_MODEL=gpt-live-1.2. Confirm necessary Codex and OpenRouter credentials/permissions later (or earlier if testing interface); Codex API authentication must be supported, not guessed.
- Authorize real tests explicitly: exact owner-controlled test destination and trunk, max attempts/time/cost. Do not mutate Twilio/OpenAI settings, call another number or spend without approval. A public documentation lookup does not prove account access.

### 0B. Minimum real SIP and delegation spike

1. Create an outbound Live SIP session with client delegation using documented JSON fields and actual model. Use a minimal bounded prompt; verify session ID; disable blind retry. Attach authenticated sideband immediately. Record sanitized setup latency, progress, actual pickup and intelligible two-way voice. Request one test number only.
2. Observe transcript for caller and model, final/interim semantics, identifiers/timestamps, dedup and replay; record gaps. Receive client delegation event, collect relevant transcript + context, invoke deterministic stub backend for first experiment and return safe commentary with matching delegation ID. A stub proves protocol only; then demonstrate actual Codex-backed delegation and voice continues while backend works, within latency budget. Test actual OpenRouter adapter in phase 4.
3. Send and receive DTMF to/from controlled endpoint; verify actual reception and correlation. Assess safe owner PIN capture before access and exclusion from transcript, prompts, logs, raw events. Test transfer with owner-approved target and confirm practical result when carrier supports. Verify hangup and final session.closed usage.
4. Inbound: configure/verify carrier origination to OpenAI (authorized configuration only); receive signed webhook, verify DID/Caller ID mapping, reject one test (if authorized), accept designated test, attach sideband and repeat conversation/hangup. Check timing and duplicate webhook handling; test forwarding headers if possible. Do not rely on caller ID alone.
5. Exercise safe simulator/mock for no-answer, ringing/early-media ambiguity, disconnect, provider errors, duplicate delivery, late attach/reconnect, unknown create outcome. Real controlled tests only if authorized. Explore whether carrier/API affords safe reconciliation when create response lost and session unknown (record if no lookup), actual call-progress detail, voicemail/IVR/hold/silence quality, exact supported codec/regions, language RU/EN/HY. Distinguish lack of observability from failure; derived outcomes may be UNKNOWN.
6. Determine documented transfer, DTMF, transcript, recovery and session mode constraints; establish source links, versions, feature status and app fallback (no media stack). Verify Codex programmatic session/resume, tool access and enforcement isolation feasibility, OpenRouter tool-calling option. Check current pricing and native application mode.
7. Write feasibility report and runnable spike README with exact sanitized requests/events, actual test observations, evidence for every critical feature, constraints, status (DOCUMENTED / LIVE_VERIFIED / SIMULATED / UNSUPPORTED / BLOCKED / UNKNOWN), and cost estimates. Never log auth or PIN.

**Gate:** actual outbound, actual inbound, actual voice and transcripts, tested DTMF and client delegation including Codex; verify required capabilities and collect API limitations (reconciliation, early media, transfer, PIN, etc.). If any required feature is unverified because of credentials/test permission, unsupported, or unavailable, stop and obtain user decision on viability and acceptance criteria. Transfer marked conditional on carrier in R27; noncritical observation gaps may stay explicit UNKNOWN only as approved. No silent substitution Retell/LiveKit/Azure. User must agree changes to accepted scope. Phase 0 cannot be passed solely with mocked responses. Safe documentation work may continue while awaiting approval.

## Phase 1 — Specification and legacy contracts (R05, R41, R49, R51, R68–R72, R76)

- Record legacy commit, preserve branch/tag per AGENTS.md; use isolated clean v2.
- Read legacy MCP implementation/config/tests and if authorized tools/list of working server. Extract exact tool names, input/output JSON Schemas, result envelopes, IDs, error codes/semantics, pagination/status, transport/path, auth and config dependencies. No secrets. Set fixtures for existing clients; separate verified contract from proposed expansions. Do not use assumptions from PRD sample as legacy reality.
- Resolve use-case/state/permissions and config schemas, persistence/migration, provider adapter contracts and protocol evidence, REST/OpenAPI routes. Document ADRs including model and limits, retry/cancellation, sideband event mapping, budget and auth; stick to agreed decisions. Include explicit unsupported/unknown capability policy.
- Define acceptance tests for old MCP client and new tool extensions. Contract freeze before implementation. If backward compatibility impossible, pause for approval.

**Gate:** docs in repo, requirement traceability and baseline legacy tests/fixtures for shape and semantic compatibility. Existing production endpoint unchanged.

## Phase 2 — Walking skeleton (R06, R12, R50–R62, R67–R70)

- pnpm workspace, TypeScript strict, package boundaries, lint/format/test configuration, one Docker image, Compose API/worker/PostgreSQL/one-shot migration, env schema and local/production distinction.
- Drizzle migration baseline, pg-boss jobs, transactional state/outbox/inbox, lease/capacity reservation, operation keys, domain Task lifecycle, API and worker composition roots, health/readiness, logging/metrics.
- Minimal legacy-compatible MCP task create/get/list/cancel backed by durable Task state; REST use cases and OpenAPI. Auth from start: deny by default, implement required production mechanisms; no exposure of unauthenticated paid actions.
- Test durable creation across MCP disconnect and worker restart without provider, schema compatibility, double job and basic cancellation; test Compose builds/runs and DB migrations.

**Gate:** local runnable stack, persistent tasks, real queue worker and shared application layer. Any simulated voice clearly test-only.

## Phase 3 — First outbound vertical slice (R01–R04, R08–R17, R22–R28)

- Implement typed OpenAI Live telephony adapter from spike, trunk config with secret refs, E.164 validation, sideband event processing, media-independent orchestration. Persist call/operation/session lifecycle, transcript, timer deadlines, outcome, result.
- Minimal single-call task in native application mode with simple allowed voice interaction; calls end cleanly and Task reaches appropriate outcome. Implement explicit unknown-create reconciliation, cancellation, budget slot before real calls. Add DTMF, IVR, retry/no-answer/voicemail/hold behavior incrementally according to verified capabilities.
- Execute real Twilio outbound smoke test only with authorized number/limits; verify user-facing MCP task result, transcript, usage and logs. Test duplicate events, provider fail, missing secrets, limits and cancellation without paid API in CI.

**Gate:** full MCP→task→worker→Live SIP→PSTN→result path; true smoke proof, no production change.

## Phase 4 — Reasoning integration and multi-call (R03–R04, R09, R29–R40)

- Codex programmatic adapter, durable session ref/checkpoints, enforceable isolated execution profiles, tool allowlist and runtime policy gateway; OpenRouter adapter with model/base URL/tool calling/usage. Native behavior handles simple work without external agent. No arbitrary provider-mode toggles.
- Planning before call, scoped context, incremental transcript and client delegation correlation; nonblocking event processing, soft/hard timeout, result validation/redaction, no stale speaking. Controlled asynchronous task continuation, backend cancellation and allowed fallback only.
- Multiple calls per objective, search contacts through scoped tools, partial/success based on evidence. Configurable profiles, languages independent and cross-call reasoning session. Test cross-call context and delivery failure; live check actual Codex and OpenRouter with explicit spend authorization.

**Gate:** a real complex question is delegated during a call; model continues speaking/listening; result audible and verified; multi-call and both backends demonstrably work; permissions enforced outside prompts.

**Outbound acceptance passed on 2026-12-19.** The owner heard verified results from Codex and from two sequential OpenRouter calls in one task. The latter preserved the task-level checkpoint across calls. Scoped OpenRouter tool handling was independently verified against the real provider. [Evidence and remaining scope](runbooks/reasoning-smoke.md#corrected-two-call-openrouter-acceptance-on-2026-12-19)

## Phase 5 — Inbound and owner interface (R18–R21, R27, R36–R39, R51)

- Signed webhook/inbox, single accept/reject owner, route by DID/trunk, capacity admission, assistant/task/owner/reject modes, callback correlation with ambiguity resolution.
- Secretary stores inbound summary without private disclosure; owner Caller ID + DTMF PIN with session scope/rate limits and protected capture. Never upgrade caller from spoken claim. A reasoning-only task survives PSTN hangup; result retrieval via MCP/next owner call.
- Conditional transfer to authorized destination, test real carrier behavior and DTMF, simulate invalid caller, forwarding and spoofed Caller ID. Verify RU/EN/HY conversation quality with authorized tests.

**Gate:** inbound secretary, callback and authenticated owner voice-to-Codex, no unauthorized private/tool access.

## Phase 6 — Reliability, permissions and operations (R13–R16, R24–R26, R43–R48, R51–R67)

- Complete autonomous/supervised/single-call, capabilities and PendingAction, respond to clarification, expiry/queue retry, cancel and cleanup, budget estimates and concurrency.
- Failure injection: crash before/after provider create, sideband disconnect and replay gap, webhook redelivery/out-of-order, duplicates/concurrent workers, approval race, lease expiry, backend timeout/late result, shutdown/restart, restoration. Unknown provider create must never redial automatically.
- HMAC webhooks + retries/polling + supported MCP notification mechanism, retention and task PII deletion, secret redaction incl PIN, backups and restore in isolated environment. External caller prompt-injection negative tests; permitted authenticated tool operations. Check first and subsequent call cost/deadlines.
- Ensure protection and operational defaults enforced consistently via MCP/REST/model/worker, not only request handlers.

**Gate:** reliability and permissions tests pass; documented unresolved provider observations and safe handling.

## Phase 7 — Production readiness and authorized cutover (R41–R52, R61–R78)

- Complete MCP compatibility and extensions, REST/OpenAPI equivalence, profiles/trunks docs and production auth; end-to-end verification from existing MCP client with safe test account.
- Build image/Compose and validate migrate/backup/restore, CI, health/readiness, logs/metrics, runbooks. Document account/trunk/tunnel/Codex/OpenRouter configuration and troubleshooting, known limitations, actual language/DTMF/transfer results.
- Requirement traceability R01–R78, checklist below, user-facing summary of tests actually run and gaps; not just unit tests. Demonstrate live smoke only with explicit permission.
- Prepare dedicated v2 endpoint staging smoke, rollback procedure to legacy, old/new database separation and no uncontrolled duplicate scheduled tasks. Explicit owner approval before switching production; no unsolicited deploy/push.

**Gate:** criteria met or owner approves specific documented exceptions. Record release commit/tag and exact commands. If not approved, deliver staging-ready code and report blocker.

## R74: test matrix

| Level | Required behavior |
|---|---|
| Domain unit (Vitest) | Task and call transitions; status/outcome separation; deadline/retries; approvals; policy and limits; unknown outcomes; budgets; cancellation |
| Application | use-case orchestration; multi-call/cross-call context; retries with clock; native/codex/openrouter mode selection; inbound routing/ambiguity |
| Contract | legacy MCP tool inputs/outputs/error semantics; additive extensions; REST parity; documented provider payloads/events via sanitized fixtures and validation; MCP auth |
| Integration (Testcontainers) | real PostgreSQL/migrations, pg-boss schedules, atomic inbox/outbox, duplicates, leases/fencing, concurrency reservations and budget races; resume/retention |
| E2E | MCP through API/worker and test-only fake providers; incomplete results; approve/deny/cancel; inbound secretary/owner/auth; notification retries |
| Failure injection | unknown create incl worker crash after send before persist; no duplicate paid attempt; late events; restart/reconnect with gaps; expired approval; invalid signature; timeout and limited retries |
| Security | actor scopes, caller spoofing, PIN redaction, prompt injection, actual restricted Codex tools/sandbox, no raw secrets, invalid config, revocation/capability checks before effects |
| Live smoke | approved controlled real Twilio outbound/inbound, gpt-live-1.2, transcripts/voice, DTMF/IVR, conditional transfer, reasoning and final usage; RU/EN/HY quality |

CI runs lint/typecheck/unit/contract/integration/E2E with mocked paid services or local controlled test interfaces. Live smoke separate, opt-in, explicit flags/destination allowlist/count/duration/spend guard, actual user authorization, no real numbers/secrets committed. Tests report NOT RUN/BLOCKED if credentials absent.

## R75: acceptance checklist (fill with test evidence, not assumptions)

- [ ] Existing MCP client creates task using unchanged contract; get/list/cancel behave as before.
- [ ] Real outbound Twilio secure SIP call with GPT-Live-1.2, distinct initialization/answer/end.
- [ ] Real inbound SIP call with signature verification and DID routing.
- [ ] Transcript and structured result retrievable, provenance/partial findings/unknowns preserved.
- [x] Complex question delegated to actual Codex during a live conversation with a verified result. [Codex evidence](runbooks/reasoning-smoke.md#phone-and-provider-acceptance-on-2026-12-19)
- [x] Task with actual OpenRouter backend and independently verified real-provider tool handling. [OpenRouter evidence](runbooks/reasoning-smoke.md#corrected-two-call-openrouter-acceptance-on-2026-12-19)
- [x] Multiple calls were verified within one objective, with preserved context and enforced limits. [Multi-call evidence](runbooks/reasoning-smoke.md#corrected-two-call-openrouter-acceptance-on-2026-12-19)
- [ ] DTMF IVR navigation with controlled endpoint, loop limit.
- [ ] Voicemail and no-answer handled (simulation + approved real proof where feasible).
- [ ] Secretary processes inbound message, no unapproved disclosure.
- [ ] Authenticated owner voice-to-Codex, PIN never persisted or disclosed; unauthenticated callers denied.
- [ ] Approve/reject exact pending action, expiry, double approval and parameter change safe.
- [ ] Cancel active task stops new operations and ends voice within allowed grace, retains results.
- [ ] Worker restart recovers queue/session where possible; uncertainty visible without duplicate call.
- [ ] Provider webhook/event redelivery deduped; order/gaps handled safely.
- [ ] Limit/budget/permissions, actor isolation, false Caller ID and prompt injection tested.
- [ ] Docker Compose fresh environment builds, starts, migrates and health works; no frontend/Redis.
- [ ] README/runbooks/API specs/config examples and operational diagnostics complete.

Additional cross-cutting checks: R27 carrier transfer documented/tested if supported; R38 languages tested; status/outcome/approval/cost/retention and recovery traceable. R77 Definition of Done applies to all requirements, not merely these 18 scenarios. No green check without evidence.

## R76–R78 final report

Report branch and preserved legacy refs, exact commands and results, actual live-test evidence with secrets removed, outstanding failures/capability uncertainty, requirement coverage, configuration needed from owner, cutover plan and rollback. Explicitly distinguish code implemented, simulation passed, live verified, and blocked. No production endpoint switch until authorized.
