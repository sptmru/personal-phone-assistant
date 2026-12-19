# Legacy MCP compatibility baseline

Source `sptmru/personal-phone-assistant` at `ad54e0f95ca7d8190fea111e241f17fbda13d58e`. [The wire fixture](fixtures.json) comes from an isolated legacy API and disposable database using the installed MCP SDK. [Verification procedure](../../runbooks/legacy-contract.md)

## Transport and authorization

- `/mcp` supports stateless Streamable HTTP through the MCP SDK with JSON responses. It registers POST, GET and DELETE, applies a 64,000-byte body limit, validates Origin when supplied, and challenges unauthorized requests with HTTP 401. Wrong Origin returns HTTP 403.
- OAuth metadata is available at `/.well-known/oauth-protected-resource/mcp` and `/.well-known/oauth-protected-resource` when configured. The HTTP resource is the canonical public URL including `/mcp`. The built-in issuer publishes `/.well-known/oauth-authorization-server` and handles `/register`, `/authorize`, `/oauth/approve`, `/token` and `/revoke`. Preserve ChatGPT callback restrictions, PKCE S256, owner approval, resource binding, refresh rotation and persisted revocation.
- Static bearer clients carry per-client scopes. External JWTs validate issuer, audience, owner subject, expiration and an allowed client ID through configured JWKS. The built-in issuer and the external JWT configuration are alternate issuer modes. Tool scope checks preserve `calls:read` and `calls:write`.

## Tools and results

| Tool | Scope | Semantics |
|---|---|---|
| `create_call_task` | `calls:write` | Validates the strict legacy input and returns `taskId` and `state` after durable admission. Same client and idempotency key with equivalent normalized input returns the existing task. Changed input returns a conflict error. Preserve the legacy outbound allowlist, language policy and optional result schema contract. |
| `get_call_task` | `calls:read` | Takes UUID `taskId`, returns status and timestamped attempts. |
| `get_call_result` | `calls:read` | Adds `attemptCount` and nullable `result`, with evidence scoped by attempt and segment IDs. |
| `get_call_transcript` | `calls:read` | Returns attempts and nullable transcript segment arrays. Preserve untrusted content as text and retain segment identifiers. |
| `list_call_tasks` | `calls:read` | Takes an empty object and returns at most 50 recent tasks in descending creation order. |
| `cancel_call_task` | `calls:write` | Queued cancellation completes immediately; a running task exposes `cancellationRequested` while the worker settles the current attempt. Repeating the request does not initiate a new effect. |

Statuses are `queued`, `running`, `finalizing` and `finished`. Semantic outcomes are `succeeded`, `partially_succeeded`, `failed`, `inconclusive` and `cancelled`. Attempt state and outcome are distinct. The captured tool definitions preserve SDK validation, annotations and security metadata. Accepted operations and domain errors use JSON text in `content`, matching `structuredContent`, and `isError`. Input schema failures use the SDK error shape shown in the fixture.

The fixture normalizes a generated UUID to a fixed synthetic value and seeds representative completed records to freeze the response shape. Durable create, replay and queued cancellation run through the original handler and store. The legacy suite supplies independent OAuth, worker and observation lifecycle evidence.
