# Phase 4 outbound reasoning

## Codex

The outbound worker uses the pinned **Codex CLI 0.179.0 App Server** over stdio. One App Server can handle successive turns for the same task. The database checkpoints the completed thread ID. A later turn resumes that thread after a worker restart. If the saved rollout is missing, a new thread uses the current application context without replaying the interrupted turn.

The caller-facing profile has an empty MCP allowlist. The worker starts with a private Codex home, an empty workspace, a minimal child environment, shell and external tools disabled, no approval prompts, and no shell sandbox network access. It checks the App Server version, auth mode, resolved sandbox, instruction sources and enabled MCP servers. The application rejects unexpected tool activity and only allows bounded quotes from attributed, current-call recipient transcript. Private context, raw model output and generated actions are excluded from commentary.

Set `ENABLE_CODEX_REASONING=true` on both API and worker in the isolated live-test stack. Use `compose.yaml` and `compose.codex.yaml` together. Set `PPA_CODEX_BINARY_PATH` to an official standalone 0.179.0 binary for the container architecture and `PPA_CODEX_PROFILE_PATH` to a separate private writable directory owned by the worker UID (1000 in the image). Provision credentials there with the official Codex login flow before worker startup. Use `PPA_CODEX_AUTH=chatgpt` for a dedicated ChatGPT login or `PPA_CODEX_AUTH=api` for a dedicated API-key login via `codex login --with-api-key`. The app does a local auth-mode check without refreshing credentials during readiness. `PPA_CODEX_MODEL` optionally pins the model. The isolated profile must not contain custom tools, skills, hooks, instructions, or links to a developer profile.

Select `reasoning_backend: "codex"` when creating a task via the additive API. Legacy tasks retain native behavior. There are at most four persisted consultations per task. The worker sends quiet progress after five seconds, times out after 30 seconds or earlier at the call's hangup boundary, and interrupts the Codex turn. The sideband adapter fences disconnected, superseded and closed sessions. The database rechecks the task state and worker lease before submission. `SUBMITTED` means the WebSocket queued the frame locally. A submitted frame is never replayed after reconnect.

[Codex App Server](https://learn.chatgpt.com/docs/app-server) · [Codex configuration](https://developers.openai.com/codex/config-reference) · [GPT-Live delegation](https://developers.openai.com/api/docs/guides/live-delegation)

## Evidence

Loopback sideband and PostgreSQL tests cover nonblocking transcript processing, matching delegation IDs, supersession, task cancellation and call close. The App Server fixture covers stale turn events, resume, missing checkpoints, interruption and rejection of an unscoped profile. The real 0.179.0 binary initialized under UID 1000 in a network-disabled container with a synthetic saved credential and reported an empty MCP server list. These checks cover no inference or handset audio.

A new live call requires owner approval for the test trunk, destination, attempt count, maximum duration and spend. Any separately billed backend test also requires approval. Use synthetic dialogue, verify that the handset hears the correlated answer, and check transcript, backend usage and carrier evidence for the approved attempt.
