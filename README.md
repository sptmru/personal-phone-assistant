# Personal Phone Assistant

A remote MCP server for controlled telephone tasks. The API accepts a Call Task and returns its ID after PostgreSQL commits it. A separate worker starts one Call Attempt through Retell using a carrier number imported over external SIP. The Retell agent can consult a dedicated Codex App Server during the call. The API exposes progress, the final transcript and a structured Task Outcome by task ID.

## Run locally

Requires Docker Compose. The API and worker use Node.js 22, Fastify, the TypeScript MCP SDK and PostgreSQL 17.

```bash
cp .env.example .env
docker compose up --build --wait
curl -fsS http://127.0.0.1:8080/healthz
```

`HTTP_PORT` sets both the listen and published port. `HTTP_BIND_ADDRESS` defaults to loopback. `ENABLE_OUTBOUND=false` is the default. The Postgres and Codex volumes persist across restarts. Generate a separate high-entropy token for each static client and complete PostgreSQL credential configuration before exposing the service. When changing PostgreSQL credentials, update `DATABASE_URL` and URL-encode its password. Keep the provider dashboard, HTTPS routing and identity provider under the owner's control.

## MCP tools

Point Streamable HTTP clients at `/mcp`.

| Tool | Scope | Result |
| --- | --- | --- |
| `create_call_task` | `calls:write` | A durable `{ taskId, state }` receipt |
| `get_call_task` | `calls:read` | Task state, cancellation flag and technical attempt status |
| `get_call_result` | `calls:read` | Task Outcome, summary, attempt metadata and evidence references |
| `get_call_transcript` | `calls:read` | Persisted transcript segments by attempt |
| `list_call_tasks` | `calls:read` | Up to 50 recent tasks for the single owner |
| `cancel_call_task` | `calls:write` | A cancellation request and current execution state |

A retry with the same client, key and normalized request returns the existing task. Changing the request with the same key is rejected. Include a target in E.164 format, objective, success criteria, structured `authority` and `idempotencyKey`. Optional fields include `identity`, `languagePolicy`, `referenceContext`, `resultSchema` and `executionConstraints`. `referenceContext` is exposed through the task-scoped reasoning tool. The initiating and reasoning clients use separate configurations. The deadline defaults to 24 hours, with optional `notBefore` and a separate per-attempt duration limit. Optional structured data uses a self-contained Draft 7 JSON Schema and reports `validated`, `invalid` or `unavailable`.

For an authenticated Codex client, configure an environment variable that contains its assigned token and add this entry to that client's `config.toml`.

```toml
[mcp_servers.phone]
url = "http://127.0.0.1:8080/mcp"
bearer_token_env_var = "PHONE_MCP_BEARER"
```

For ChatGPT, use the public HTTPS MCP URL with OAuth and an existing authorization server. Configure `MCP_PUBLIC_URL`, `MCP_OAUTH_ISSUER`, `MCP_OAUTH_JWKS_URL`, `MCP_OAUTH_OWNER_SUB` and `MCP_OAUTH_CLIENT_IDS`. The authorization server must support PKCE S256 and the client registration mode configured in ChatGPT. Issue signed JWT access tokens with the exact MCP URL in `aud`, the owner's `sub`, an allowlisted `client_id` or `azp`, `exp`, and `scope` with `calls:read` and/or `calls:write`. Register ChatGPT's redirect URI using its connection settings. API metadata is at `/.well-known/oauth-protected-resource/mcp`. See the [OpenAI OAuth setup](https://developers.openai.com/plugins/build/auth).

## Verification

```bash
npm ci
npm run typecheck
npm test
```

Set `TEST_DATABASE_URL` to a **fresh disposable PostgreSQL database** to include the full integration test. The tests use a local Retell API fixture and make no phone calls. `npm run probe:codex` uses an actual Codex App Server and a dedicated `CODEX_HOME`. See the [vertical slice runbook](docs/vertical-slice.md) for provider setup, real-client probes and the acceptance record. The [glossary](GLOSSARY.md) and [decision index](docs/adr/README.md) link the implementation to the Knowledge Base.
