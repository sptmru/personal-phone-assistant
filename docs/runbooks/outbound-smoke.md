# First outbound SIP smoke

This Phase 3 procedure authorizes one direct OpenAI Live SIP call per task on a dedicated test trunk. For multi-call and backend tests, see the [Phase 4 reasoning runbook](reasoning-smoke.md). Use an isolated Compose project and database. Obtain owner approval for the exact destination, caller ID, trunk, call count, duration and spend before submitting the smoke task. Use a simple informational objective and synthetic conversation content. The OpenAI client opens a single session using the approved SIP trunk, observes the sideband and requests hangup before the local deadline. [SIP outbound call](https://developers.openai.com/api/docs/guides/voice-sip?api=live#create-the-session) · [Sideband finalization](https://developers.openai.com/api/reference/resources/live/sideband-websocket#session.closed)

Set `APP_MODE=live-test`, `ENABLE_OUTBOUND=true` and `OUTBOUND_ALLOWED_NUMBERS` to a JSON array with the single approved E.164 number. Set `OUTBOUND_MAX_DURATION_SECONDS` between 60 and 90. Set `OUTBOUND_LIVE_BUDGET_CENTS` and `OUTBOUND_LIVE_RESERVATION_CENTS` to the approved estimated ceiling, up to 500 cents. Using equal values permits one accepted or uncertain submission over the lifetime of the test database. Capacity is limited to one slot and the budget tracks reservations. Provider audio seconds and carrier billing are separate observations.

Provide `OPENAI_API_KEY`, optional `OPENAI_PROJECT_ID`, `SIP_PROVIDER_URL`, `SIP_CALLER_NUMBER`, `SIP_USERNAME` and `SIP_PASSWORD` through the worker environment. Use the termination address of the test Twilio Elastic SIP Trunk with `sips:`. Keep the credentials in private deployment configuration. Configure a scoped MCP client as in the [local setup](../../README.md#run-the-local-task-worker).

1. Build and start the isolated project. Wait for `/readyz` to return 200. Startup verifies the configured worker, migration and queue using local checks.
2. Submit exactly one task through `create_call_task` with the approved number, an idempotency key, a deadline within the approved window and synthetic instructions. Live test tasks expire at most ten minutes after submission. Answer the phone, exchange a short phrase and hang up.
3. Check `get_call_task`, `get_call_result` and `get_call_transcript`. Check the matching `get_call_details` for `usage_seconds` and `observation_gap`. Record audible speech in both directions, redacted conversational evidence, provider-side finalization and the terminal MCP status. A connected transport alone leaves the human or automated pickup classification unknown. The native slice reports the objective as unverified, with transcript references for review.
4. Stop the isolated project after the call closes. Keep its database until the smoke evidence has been reviewed and any uncertain operation has been reconciled.

## Reconcile a lost submission or close response

A lost or invalid create response can leave the phone ringing. An unconfirmed termination leaves the operation visible and holds capacity. The worker reattaches to known sessions after an expired lease. A missing session ID requires operator verification.

```bash
docker compose -p ppa-v2-live-smoke run --rm --no-deps migrate \
  node dist/apps/worker/src/reconcile-outbound.js list
```

Match a definitive final provider event or a final carrier CDR to the affected call. Use its opaque reference with the appropriate evidence source. A missing call record, elapsed timer or closed WebSocket is insufficient evidence.

```bash
docker compose -p ppa-v2-live-smoke run --rm --no-deps migrate \
  node dist/apps/worker/src/reconcile-outbound.js confirm-ended \
  "$TASK_ID" carrier-cdr "$FINAL_CDR_REFERENCE"
```

Reconciliation releases capacity and preserves the reserved budget, transcript and original task outcome. It records the evidence reference and never submits a call.

## Verification scope

The repository integration tests exercise the legacy MCP tool path, PostgreSQL, pg-boss and the OpenAI Live HTTP and WebSocket contract against local doubles. Coverage includes duplicate events and jobs, ambiguous create, definitive rejection, budget, cancellation during submission, known-session recovery and missing configuration.

## Phase 3 live acceptance

On 2026-12-19, the owner authorized one call through the designated Twilio test trunk. A legacy MCP client submitted one task to the isolated Compose deployment of runtime commit `940200455c50f8b3ab0e0be1073d4822d3be6b3c`. The client observed the task move from `queued` to `running` to `finished` with one answered and ended attempt. The owner confirmed hearing and understanding the assistant on the handset.

The worker recorded `session.closed` at 01:00:43 UTC with `remote_hangup` and 26 seconds of provider-reported audio usage. MCP returned 13 recipient fragments and 42 assistant fragments with no observation gap. The recipient transcript contained the expected word “ready”. The task result was `inconclusive` by design, with transcript references for manual review of the conversational objective.

This evidence passes the Phase 3 outbound gate. The isolated services were removed and the private test database volume was retained for evidence review. Actual carrier charges, DTMF automation, IVR detection, voicemail and hold classification, and outcome-driven retries remain follow-ups.
