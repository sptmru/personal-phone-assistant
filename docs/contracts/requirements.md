# Requirements and verification

Phase 0 passed its core live feasibility checks with owner-approved follow-ups. Phase 1 freezes contracts and design decisions. Phase 2 passed the PostgreSQL, MCP and Compose gate. Phase 3 passed the product-runtime outbound gate through Twilio. The tables track the remaining acceptance evidence.

- [Phase 0 live and offline evidence](../../spikes/openai-live-sip/FEASIBILITY.md)
- [Legacy MCP runtime fixture](legacy-mcp/fixtures.json)
- [Canonical application and REST boundary](v2.md)
- [OpenAPI](openapi.json) and [normalized Live observations](live-observations.schema.json)
- [Phase 2 queue, contract and authorization tests](../../tests/integration/walking.test.ts)
- [Phase 5–7 staging verification and outstanding gates](../runbooks/staging-readiness.md)
- [Phase 5 inbound ingress and tests](../runbooks/inbound-smoke.md)
- [Phase 4 reasoning controls and evidence](../runbooks/reasoning-smoke.md)
- [Database restore and legacy MCP rehearsal](../runbooks/restore-and-rollback.md)
- [Phase 3 outbound integration tests](../../tests/integration/outbound.test.ts), [live smoke procedure](../runbooks/outbound-smoke.md) and [live acceptance evidence](../runbooks/outbound-smoke.md#phase-3-live-acceptance)

## Product scope

| Requirement | Evidence phase | Acceptance evidence |
|---|---|---|
| [R01](../../docs/PRD.md) | 0 and 3 | Live SIP, observed voice, paid outbound slice |
| [R02](../../docs/PRD.md) | 0 and 5 | secure Twilio termination and origination, DID routing |
| [R03](../../docs/PRD.md) | 3 and 4 | native, Codex and OpenRouter mode selection |
| [R04](../../docs/PRD.md) | 4 | real OpenRouter task retained the verified checkpoint between two calls; real Codex thread resume verified |
| [R05](../../docs/PRD.md) | 1 and 2 | legacy wire fixture and compatibility tests |
| [R06](../../docs/PRD.md) | 2 and 7 | TypeScript stack, Compose, MCP, REST and HTTPS ingress |
| [R07](../../docs/PRD.md) | 0 | owner-approved live feasibility and evidence |
| [R08](../../docs/PRD.md) | 2 | separate Task and Call aggregates |
| [R09](../../docs/PRD.md) | 4 | two ordered authorized calls in one live task; distinct approved contacts tested locally |
| [R10](../../docs/PRD.md) | 2 and 6 | state transitions, cancellation and terminal invariants |
| [R11](../../docs/PRD.md) | 3 | task objective outcome independent of answered call |
| [R12](../../docs/PRD.md) | 2 | persisted async task and worker restart |
| [R13](../../docs/PRD.md) | 4 and 6 | supervised grants consumed per attempt, including the second call. Autonomous and single-call are covered in [outbound integration](../../tests/integration/outbound.test.ts) |
| [R14](../../docs/PRD.md) | 6 | time, attempt and concurrency limits |
| [R15](../../docs/PRD.md) | 3 | validate partial and unknown outcomes |
| [R16](../../docs/PRD.md) | 3 and 6 | audit and redacted timestamped transcripts |
| [R17](../../docs/PRD.md) | 3 and 4 | explicit E.164 or approved contact discovery |
| [R18](../../docs/PRD.md) | 0 and 5 | signed admission tested across concurrent deliveries in [inbound integration](../../tests/integration/inbound.test.ts). Application live smoke is pending |
| [R19](../../docs/PRD.md) | 0 and 5 | acknowledged mute, session PIN, denial and durable owner task verified with [fixtures](../../tests/integration/inbound.test.ts). Full live PIN isolation is pending |
| [R20](../../docs/PRD.md) | 5 | message with evidence, fixture sideband and private delegation denial in [inbound integration](../../tests/integration/inbound.test.ts). Live acceptance is pending |
| [R21](../../docs/PRD.md) | 5 | verified outbound destination, explicit reference, and ambiguity fallback in [inbound integration](../../tests/integration/inbound.test.ts). Live recognition is pending |
| [R22](../../docs/PRD.md) | 0 and 3 | live DTMF evidence and bounded IVR logic |
| [R23](../../docs/PRD.md) | 3 | separate transport evidence and call classification |
| [R24](../../docs/PRD.md) | 3 | voicemail decision policy, controlled fixture |
| [R25](../../docs/PRD.md) | 3 and 6 | retry classification and uncertain-create fencing |
| [R26](../../docs/PRD.md) | 3 and 6 | pickup, hold, silence and duration deadline tests |
| [R27](../../docs/PRD.md) | 5 | conditional carrier REFER with actual target confirmation |
| [R28](../../docs/PRD.md) | 2 and 6 | cross-worker global and per-task capacity |
| [R29](../../docs/PRD.md) | 3 and 4 | voice and reasoning responsibilities and action gateway |
| [R30](../../docs/PRD.md) | 0 and 4 | live Codex and OpenRouter inference verified; real Codex resume and real OpenRouter tool exchange verified separately |
| [R31](../../docs/PRD.md) | 4 | validated plans and permitted disclosure |
| [R32](../../docs/PRD.md) | 0 and 4 | correlated commentary verified locally and heard on the handset for Codex and OpenRouter |
| [R33](../../docs/PRD.md) | 4 | soft progress, hard deadline, cancellation, close and supersession tested |
| [R34](../../docs/PRD.md) | 4 and 6 | live cross-call checkpoint verified for OpenRouter; missing Codex rollout recovery tested locally |
| [R35](../../docs/PRD.md) | 4 and 5 | restricted caller executor and empty MCP list verified locally; expanded scoped tools pending |
| [R36](../../docs/PRD.md) | 5 | protected owner task survives hangup and returns a fixture Codex result through REST. Live acceptance is pending |
| [R37](../../docs/PRD.md) | 4 and 5 | profile schema, policies and overrides |
| [R38](../../docs/PRD.md) | 0 and 5 | language switching and EN/RU/HY quality |
| [R39](../../docs/PRD.md) | 4 | scoped external knowledge access |
| [R40](../../docs/PRD.md) | 4 | explicit backend selection and fail-closed routing verified; configured cross-backend fallback pending |
| [R41](../../docs/PRD.md) | 1 and 2 | exact legacy MCP fixture and additive v2 tools |
| [R42](../../docs/PRD.md) | 1 and 4 | canonical objective-only create and plan schema |
| [R43](../../docs/PRD.md) | 1 and 6 | configuration narrowing and durable policy |
| [R44](../../docs/PRD.md) | 4 and 6 | permission checks with least privilege |
| [R45](../../docs/PRD.md) | 4 and 6 | exact dial approval, wrong client, concurrent approval, decline, expiry, cancellation and changed policy verified in [outbound integration](../../tests/integration/outbound.test.ts) |
| [R46](../../docs/PRD.md) | 6 | signed status-only notifications, concurrent claims and stable-ID retries verified locally. MCP and REST serve canonical polling |
| [R47](../../docs/PRD.md) | 3 and 6 | active cancel, hangup and reconciliation |
| [R48](../../docs/PRD.md) | 3 and 4 | validated result and provenance |
| [R49](../../docs/PRD.md) | 1 and 2 | OpenAPI and shared application operations |
| [R50](../../docs/PRD.md) | 2 and 7 | health, readiness and deployment surface |
| [R51](../../docs/PRD.md) | 1 and 5 | legacy OAuth and REST bearer. Raw signed ingress, stale and altered deliveries tested in [inbound integration](../../tests/integration/inbound.test.ts) |
| [R52](../../docs/PRD.md) | 2 and 7 | single-owner configuration and scoped identities |

## Architecture

| Requirement | Evidence phase | Acceptance evidence |
|---|---|---|
| [R53](../../docs/architecture/ARCHITECTURE.md) | 2 | pinned stack, build and DB queue integration |
| [R54](../../docs/architecture/ARCHITECTURE.md) | 2 | API and worker composition roots, one image |
| [R55](../../docs/architecture/ARCHITECTURE.md) | 2 and 6 | durable queue and deadline jobs |
| [R56](../../docs/architecture/ARCHITECTURE.md) | 2 and 6 | intent, idempotency and single external submission |
| [R57](../../docs/architecture/ARCHITECTURE.md) | 2 and 6 | signed inbox and transaction outbox |
| [R58](../../docs/architecture/ARCHITECTURE.md) | 3 and 6 | bounded inbound cleanup, operator evidence, outbound restart and observation gaps covered by integration tests |
| [R59](../../docs/architecture/ARCHITECTURE.md) | 2 and 6 | capacity race and lock ownership |
| [R60](../../docs/architecture/ARCHITECTURE.md) | 3 and 6 | typed failure classification and retry decisions |
| [R61](../../docs/architecture/ARCHITECTURE.md) | 2 and 6 | health, trace identifiers and bounded telemetry |
| [R62](../../docs/architecture/ARCHITECTURE.md) | 2 and 6 | secret references, ingress and redaction |
| [R63](../../docs/architecture/ARCHITECTURE.md) | 6 | 30-day provider receipt retention, bounded queue cleanup and terminal-task deletion with SIP replay tombstones. [Restore procedure](../runbooks/restore-and-rollback.md) |
| [R64](../../docs/architecture/ARCHITECTURE.md) | 4 and 5 | caller input provenance and runtime guards |
| [R65](../../docs/architecture/ARCHITECTURE.md) | 0, 4 and 5 | real isolated App Server, audible Codex result and empty allowlist on resumed thread verified; broader owner scope pending |
| [R66](../../docs/architecture/ARCHITECTURE.md) | 2 and 6 | reserve estimated cost, reconcile usage |
| [R67](../../docs/architecture/ARCHITECTURE.md) | 2 and 6 | migration commands and isolated backup restore |
| [R68](../../docs/architecture/ARCHITECTURE.md) | 1 and 2 | domain context map and dependency rules |
| [R69](../../docs/architecture/ARCHITECTURE.md) | 1 and 2 | module and aggregate boundaries |
| [R70](../../docs/architecture/ARCHITECTURE.md) | 1 and 2 | case-specific ports and composition |

## Engineering

| Requirement | Evidence phase | Acceptance evidence |
|---|---|---|
| [R71](../../AGENTS.md) | 1 and 7 | preserved specification and canonical repository docs |
| [R72](../../AGENTS.md) | 1–7 | phase-sized changes, negative evidence and traceability |

## Gates

| Requirement | Evidence phase | Acceptance evidence |
|---|---|---|
| [R73](../../docs/IMPLEMENTATION_PLAN.md) | 0–7 | sequential feasibility and delivery gates |
| [R74](../../docs/IMPLEMENTATION_PLAN.md) | 1–7 | provider, authorization, database and recovery test matrix |
| [R75](../../docs/IMPLEMENTATION_PLAN.md) | 7 | recorded acceptance checklist |
| [R76](../../docs/IMPLEMENTATION_PLAN.md) | 1 and 7 | legacy refs, isolated branch and authorized cutover |
| [R77](../../docs/IMPLEMENTATION_PLAN.md) | 1–7 | per-requirement definition of done |
| [R78](../../docs/IMPLEMENTATION_PLAN.md) | 0–7 | stop conditions and honest live evidence |
