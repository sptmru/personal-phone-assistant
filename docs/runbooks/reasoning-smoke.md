# Phase 4 outbound reasoning

## Codex

The outbound worker uses the pinned **Codex CLI 0.179.0 App Server** over stdio. One App Server can handle successive turns for the same task. The database checkpoints the completed thread ID. A later turn resumes that thread after a worker restart. If the saved rollout is missing, a new thread uses the current application context without replaying the interrupted turn.

The caller-facing profile has an empty MCP allowlist. The worker starts with a private Codex home, an empty workspace, a minimal child environment, shell and external tools disabled, no approval prompts, and no shell sandbox network access. It checks the App Server version, auth mode, resolved sandbox, instruction sources and enabled MCP servers. The application rejects unexpected tool activity and only allows bounded quotes from attributed, current-call recipient transcript. Private context, raw model output and generated actions are excluded from commentary.

Set `ENABLE_CODEX_REASONING=true` on both API and worker in the isolated live-test stack. Use `compose.yaml` and `compose.codex.yaml` together. Set `PPA_CODEX_BINARY_PATH` to an official standalone 0.179.0 binary for the container architecture and `PPA_CODEX_PROFILE_PATH` to a separate private writable directory owned by the worker UID (1000 in the image). Provision credentials there with the official Codex login flow before worker startup. Use `PPA_CODEX_AUTH=chatgpt` for a dedicated ChatGPT login or `PPA_CODEX_AUTH=api` for a dedicated API-key login via `codex login --with-api-key`. The app does a local auth-mode check without refreshing credentials during readiness. `PPA_CODEX_MODEL` optionally pins the model. The isolated profile must not contain custom tools, skills, hooks, instructions, or links to a developer profile.

Select `reasoning_backend: "codex"` when creating a task via the additive API. Legacy tasks retain native behavior. There are at most four persisted consultations per task. The worker sends quiet progress after five seconds, times out after 30 seconds or earlier at the call's hangup boundary, and interrupts the Codex turn. The sideband adapter fences disconnected, superseded and closed sessions. The database rechecks the task state and worker lease before submission. `SUBMITTED` means the WebSocket queued the frame locally. A submitted frame is never replayed after reconnect.

[Codex App Server](https://learn.chatgpt.com/docs/app-server) · [Codex configuration](https://developers.openai.com/codex/config-reference) · [GPT-Live delegation](https://developers.openai.com/api/docs/guides/live-delegation)

## Evidence

Loopback sideband and PostgreSQL tests cover nonblocking transcript processing, matching delegation IDs, supersession, task cancellation and call close. The App Server fixture covers stale turn events, resume, missing checkpoints, interruption and rejection of an unscoped profile. The real 0.179.0 binary initialized under UID 1000 in a network-disabled container with a synthetic saved credential and reported an empty MCP server list. An additional network-disabled probe timed out at thread startup. Actual inference, persistent runtime resume and handset audio remain live acceptance checks.

A new live call requires owner approval for the test trunk, destination, attempt count, maximum duration and spend. Any separately billed backend test also requires approval. Use synthetic dialogue, verify that the handset hears the correlated answer, and check transcript, backend usage and carrier evidence for the approved attempt.

## OpenRouter and multiple outbound calls

Set `ENABLE_OPENROUTER_REASONING=true` on API and worker, and provide `OPENROUTER_API_KEY` to the worker. Use a dedicated test key with a provider-side spend cap. Set a specific `OPENROUTER_MODEL` and both `OPENROUTER_MAX_PROMPT_PRICE` and `OPENROUTER_MAX_COMPLETION_PRICE` in USD per million tokens. `OPENROUTER_BASE_URL` defaults to `https://openrouter.ai/api/v1`. The worker posts to `/chat/completions` on this operator-configured HTTPS base, with redirects and provider fallback disabled and routing constrained to endpoints with declared parameter support and zero data retention.

Select `reasoning_backend: "openrouter"`. It uses the current transcript and last verified selection, and counts tokens and cost from returned usage. In a later call it can request `get_previous_call_context` once with an empty JSON object. The tool reads bounded, redacted history already loaded for the same task and cannot access another task or perform side effects. Recent prior-call context also accompanies Codex consultations. The delivery gate only accepts attributed quotes from the current call. A timeout or disconnect can leave provider charges unobserved, so reconcile the dedicated key's usage separately.

Set `OUTBOUND_LIVE_MAX_CALLS_PER_TASK` to the approved number between one and three and set `OUTBOUND_ALLOWED_NUMBERS` to the approved test destinations. Submit an ordered `contacts` array through `create_task` or `POST /v2/tasks`. Set `constraints.max_calls` to narrow the plan. The same approved test number can appear in more than one explicit contact entry. The worker commits the next outbox step with the preceding call's confirmed termination. Each step reserves the shared budget and slot independently and is fenced by task cancellation and deadline. A lost create result halts the plan and holds capacity for reconciliation.

The loopback suite verifies two calls in one task, evidence and usage continuity, tool-argument denial, per-call correlation, real 5-second progress and 30-second timeout, budget rejection before the second call, and a first-call unknown outcome that stops the plan. Rich contact discovery, broader tool profiles, separately executable owner reasoning and live acceptance remain open.

[OpenRouter Chat Completions](https://openrouter.ai/docs/api/api-reference/chat/create-a-chat-completion) · [Tool calling](https://openrouter.ai/docs/guides/features/tool-calling) · [Provider routing](https://openrouter.ai/docs/guides/routing/provider-selection)
