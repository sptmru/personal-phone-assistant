# Personal Phone Assistant v2

The `v2` branch contains the independent API and worker, the contract baseline and the runnable feasibility spike. The legacy system is preserved at `ad54e0f95ca7d8190fea111e241f17fbda13d58e` by `legacy/v1` and `legacy-v1`.

- [Product requirements](docs/PRD.md), [domain context](CONTEXT.md), [architecture](docs/architecture/ARCHITECTURE.md) and [implementation gates](docs/IMPLEMENTATION_PLAN.md) are the working specifications.
- [The original six-file package](docs/moving-to-gpt-live/CODEX_PROMPT.md) preserves the approved input.
- [Phase 0 evidence](spikes/openai-live-sip/FEASIBILITY.md) and [spike commands](spikes/openai-live-sip/README.md) cover the direct OpenAI Live and Twilio path.
- [Legacy MCP wire fixtures](docs/contracts/legacy-mcp/README.md), [v2 contracts](docs/contracts/v2.md), [OpenAPI](docs/contracts/openapi.json) and [requirement traceability](docs/contracts/requirements.md) define the compatibility target.
- [Contract verification](docs/runbooks/legacy-contract.md) runs against a disposable PostgreSQL instance and a read-only legacy archive.

- [Inbound SIP and owner test setup](docs/runbooks/inbound-smoke.md) documents signed ingress, secretary, callback references and keypad isolation.
- [Early release and rollback](docs/runbooks/early-cutover.md) records the current endpoint and legacy database boundaries.
- [Staging verification and release gates](docs/runbooks/staging-readiness.md) maps Phase 5–7 acceptance to evidence.

## Run the local task worker

Use Docker Compose with a distinct project name and a free loopback port. The local worker records a simulated `UNKNOWN` result for each task. The configuration below uses a reserved fictional number and example credentials for a disposable database.

```bash
export POSTGRES_PASSWORD=local-disposable-database
export APP_MODE=local-test ENABLE_OUTBOUND=true
export OUTBOUND_ALLOWED_NUMBERS='["+12025550144"]'
export MCP_CLIENTS='[{"id":"local","token":"local-example-token-replace-before-use","scopes":["calls:read","calls:write"]}]'
docker compose -p ppa-v2-check up --build -d
curl -fsS http://127.0.0.1:18080/readyz
curl -fsS http://127.0.0.1:18080/v2/tasks \
  -H 'Authorization: Bearer local-example-token-replace-before-use' \
  -H 'Content-Type: application/json' \
  -d '{"objective":"Verify the local queue","contacts":[{"phone":"+12025550144"}]}'
```

Read the returned task ID through `GET /v2/tasks/{taskId}` or the legacy MCP tools at `/mcp`. The open API contract is available at `/openapi.json`. Keep `/healthz`, `/readyz` and `/metrics` on the private operational interface when configuring ingress.

Run `docker compose -p ppa-v2-check down -v` to remove this disposable project and its database. For development, run `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint` and `pnpm test` with Node 22.24 or newer in the supported range and Docker available for Testcontainers.

The [outbound SIP smoke runbook](docs/runbooks/outbound-smoke.md) covers the dedicated live-test configuration, MCP evidence and uncertain-call reconciliation.

The optional outbound Codex backend uses a dedicated App Server profile. See [Phase 4 reasoning](docs/runbooks/reasoning-smoke.md) for setup and acceptance evidence.
