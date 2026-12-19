# AGENTS.md — Personal Phone Assistant v2

## Mission and authority

Develop the greenfield v2 of this personal phone assistant as a software engineer. Do not refactor v1 or turn it into a hybrid fallback system. The agreed product requirements, constraints, and architecture are in PRD.md, CONTEXT.md, ARCHITECTURE.md and IMPLEMENTATION_PLAN.md in the supplied specification bundle; after phase 1 install canonical copies in the repository per document map below. Treat user intent and agreed decisions as the source of truth. This file defines development rules; it does not grant runtime authorization for paid calls, personal data disclosure, tool actions, or production changes.

## R68–R72: engineering approach

- Implement a pragmatic TypeScript modular monolith with DDD/hexagonal boundaries described in ARCHITECTURE.md. Use clear ubiquitous language; prefer small concrete functions/ports over excessive indirection. Persist business invariants, not provider-specific structures, in core.
- Respect app/package dependency rules, separation of Task and Call aggregates, runtime capability checks and testable clock/network/storage boundaries. No direct cross-context table access.
- Use current official documentation for OpenAI Live, Twilio, MCP, Codex SDK/app-server, OpenRouter and dependencies. Verify versions and exact event schemas; do not invent APIs. Link official source/version in ADR or contract notes. Distinguish documented, tested, unsupported, unknown.
- Read all agreed spec files before planning. If installed and applicable, use grill-with-docs / specification-driven skills to resolve real ambiguities; do not re-interview about already agreed decisions. Read repository instructions too; resolve conflicting workflow rules explicitly.
- Inspect legacy repo read-only to extract contracts, requirements, useful tests and operational/config constraints. Do not copy implementation automatically; do not migrate old state by default. No secret values in docs/fixtures.
- Vertical increments: domain behavior, adapters, integrated tests and docs together. Each phase leaves runnable code (phase 0 is spike). Avoid huge untested scaffold, parallel half-implementations, speculative abstraction or nonfunctional stubs. Mocks/fakes only in tests or explicitly labelled local test mode.
- Track requirements R01–R78 in docs/contracts or an implementation checklist. Link every requirement to an implementation/test or to an explicit blocking reason. Update relevant documents before changing an agreed decision, and request approval first for consequential changes.
- Test behavior, not private implementation. Validate negative cases, strict type check, lint, test, Compose config, container non-root execution and startup. CI does not call live paid APIs; dedicated gated live tests.
- No unrelated edits, destructive Git operations, production deployment, credential printing, unrestricted agent privileges, external calls or live spending without user approval.

## R71: repository documentation

Place supplied docs consistently:
- Root AGENTS.md and CONTEXT.md, README.md for setup/env/commands.
- docs/PRD.md and docs/architecture/ARCHITECTURE.md; preserve requirement IDs.
- docs/IMPLEMENTATION_PLAN.md and docs/adr/ (separate ADRs for verified decisions, feasibility limits, state and operations, permissions and isolation).
- docs/contracts/legacy-mcp/ snapshot/fixtures and new typed MCP/REST/event contracts, OpenAPI.
- docs/runbooks/ setup (OpenAI + Twilio + Codex + OpenRouter + tunnel), backup/restore, testing, incident/reconciliation, security and cutover.
- Keep CODEX_PROMPT.md as initial task reference if useful. Do not duplicate competing canonical specs.
- Maintain changelog of deviations, links to tests and evidence; no silently changed requirements.

## R76: Git workflow (preserve legacy)

1. Identify target repository personal-phone-assistant and its actual current branch/commit; inspect status, remotes and uncommitted changes. If dirty changes could be affected, stop and ask. Do not hard-reset or delete working files in existing checkout.
2. Preserve verified v1 commit with legacy/v1 branch and a distinct legacy-v1 tag (choose noncolliding safe name if existing names refer to different commits; ask before changing any refs). Do not overwrite existing refs. No remote publication until permitted.
3. Start clean v2 tree in a separate worktree or orphan branch v2; use a safe approach that never removes user's uncommitted work. Legacy stays accessible for read-only contract extraction. If repo is already v2, inspect and confirm before destructive reset.
4. Commit small tested increments with meaningful messages. Do not push forcefully, merge into production branch, alter running deployment or switch existing MCP endpoint. Cutover/rollback requires owner approval and passed acceptance checks.

## R77: Definition of Done

For each completed requirement: implemented/integrated working path; tests and typecheck/lint pass; documented config and limitations; negative cases verified; no hidden stubs, unresolved critical defect or fabricated external behavior. Test-only fake provider cannot count as live proof. Missing credentials/real test = not verified, not "done". Include exact commands, results and changed files in phase report. Track nonblocking known limitations honestly and ask where acceptance requires a missing feature.

## R78: mandatory stop/go gates

Autonomously execute normal technical work, not confirmation after every commit. Stop and report (evidence, affected requirements, options, recommended decision) when:
- GPT-Live SIP/model unavailable for actual account or spike critical path fails.
- A required feature cannot be implemented safely with documented API (incl. PIN isolation, actual DTMF, critical call progress or resume).
- Existing MCP contract cannot be honored, or a breaking change becomes necessary.
- Agreed architecture or product scope needs alteration.
- Required credentials/permissions are missing or paid external test/action is not expressly authorized.
- Production endpoint, live carrier configuration or deployment must change; destructive operation/remote ref publication not authorized.
- Isolation policy can't be enforced with actual Codex/OpenRouter execution environment.

Do not replace provider, loosen access, bypass auth, fake live smoke tests or proceed past blocked phase 0 with full product implementation. Ask with concise concrete choices and costs. While waiting, only non-conflicting planning/documentation/test-fixture work is allowed. When blocked by permissions, never attempt workaround using another credential or service without user authorization.

## Operational discipline

- Before calling a number in development, get explicit permission for exact test destination, allowed trunk, count/duration and spend; use owner-controlled test target. Never call arbitrary public/business numbers merely to validate features.
- Before reading legacy credentials, restrict to variable names and configuration contracts; don't include real values or copy to v2. Request secret provision through environment/secret mount, not by asking user to paste tokens into a shared prompt.
- Distinguish provider-specific SIP states from domain outcome and report uncertainty.
- Respect application capability and execution isolation requirements even when model offers an apparently convenient shortcut.
