# Personal Phone Assistant

A remote MCP server for controlled telephone tasks. The API accepts a Call Task and returns its ID after PostgreSQL commits it. The TypeScript worker dispatches a Python voice agent into one self-hosted LiveKit room per Call Attempt, then dials through LiveKit SIP. The voice agent can consult the dedicated Codex App Server during the call. The API exposes progress, transcripts and the structured Task Outcome by task ID.

## Run locally

Requires Docker Compose. The API and worker use Node.js 22, Fastify, the TypeScript MCP SDK and PostgreSQL 17.

```bash
cp .env.example .env
docker compose up --build --wait
curl -fsS http://127.0.0.1:8080/healthz
```

`HTTP_PORT` sets both the listen and published port. `HTTP_BIND_ADDRESS` defaults to loopback. `ENABLE_OUTBOUND=false` and `ENABLE_INBOUND=false` are the defaults. The base Compose stack serves MCP and OAuth. Use the `voice` Compose profile and the [outbound setup runbook](docs/vertical-slice.md) to add LiveKit Server, SIP, Redis and Agents. The Postgres and Codex volumes persist across restarts. Generate a separate high-entropy token for each static client and complete PostgreSQL credential configuration before exposing the service. When changing PostgreSQL credentials, update `DATABASE_URL` and URL-encode its password. Keep the provider dashboard, HTTPS routing and identity provider under the owner's control.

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

## Connect ChatGPT

The built-in OAuth server uses ChatGPT dynamic client registration, S256 PKCE and an explicit owner approval page. Set `MCP_PUBLIC_URL` to the canonical public HTTPS `/mcp` URL. Generate a separate high-entropy approval password on the host. Store its SHA-256 digest in `MCP_OAUTH_APPROVAL_HASH` and keep the password itself in a private local file. On the existing deployment, the password is in `.env.oauth-owner` with mode `0600`.

1. In ChatGPT Plugins, select **Add custom MCP server** and enter `https://personal-phone-assistant.sptm.online/mcp`.
2. Select **OAuth** and **Dynamic client registration** if asked. On the authorization page served by `personal-phone-assistant.sptm.online`, enter the owner approval password from the server (`cat .env.oauth-owner`). Enter it only on the approval page.
3. Use `list_call_tasks` for the first check. The OAuth flow discovers the resource at `/.well-known/oauth-protected-resource/mcp` and finds the issuer metadata at `/.well-known/oauth-authorization-server`. See the [ChatGPT connection guide](https://developers.openai.com/api/docs/guides/custom-mcp-server).

PostgreSQL persists registered clients and grants. Access tokens last one hour and refresh tokens rotate with a 30-day lifetime. Revocation ends the selected grant. The OAuth connection does not change `ENABLE_OUTBOUND` or the destination allowlist.

The API also supports an external authorization server. To select that mode, configure `MCP_OAUTH_ISSUER`, `MCP_OAUTH_JWKS_URL`, `MCP_OAUTH_OWNER_SUB` and `MCP_OAUTH_CLIENT_IDS` with the public MCP URL. That issuer must support S256 PKCE and sign access tokens for the exact MCP URL as `aud`, with the configured owner in `sub`, the allowlisted `client_id` or `azp`, an expiration and the requested call scopes. The two issuer modes share the protected resource metadata URL. See the [OpenAI OAuth requirements](https://developers.openai.com/plugins/build/auth).

## Verification

```bash
npm ci
npm run typecheck
npm test
```

Set `TEST_DATABASE_URL` to a **fresh disposable PostgreSQL database** to include the full integration test. The tests use local LiveKit and historical Retell API fixtures. They place no PSTN calls. The [architecture](docs/architecture.md) describes the runtime and recovery guarantees. `npm run probe:codex` uses an actual Codex App Server and a dedicated `CODEX_HOME`. See the [vertical slice runbook](docs/vertical-slice.md) for provider setup, real-client probes and the acceptance record. The [glossary](GLOSSARY.md) and [decision index](docs/adr/README.md) link the implementation to the Knowledge Base.
