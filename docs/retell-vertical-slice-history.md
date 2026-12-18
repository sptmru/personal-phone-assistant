# Retell outbound slice acceptance history

This record describes the Retell-era slice. See the [LiveKit runbook](vertical-slice.md) for the current outbound implementation.
The implementation covers the first task in the design session. PostgreSQL stores the Call Task and Call Attempt independently. A PostgreSQL advisory lock gives one worker ownership of dialing. The worker persists the attempt before sending the Retell create request and uses the attempt UUID for both provider idempotency and webhook correlation. If the create response is lost, it checks signed events and polls the provider using that UUID. An unresolved attempt continues to hold the dialing slot. A cancellation stays requested until an active attempt reaches a terminal provider state.

## Configure the controlled route

1. In Twilio, configure the outbound termination URI, authentication and destination permissions for an Elastic SIP Trunk. Associate an owned caller ID and import it into Retell as a custom SIP number. Disable recording on the Twilio trunk. Set `SIP_FROM_NUMBER` to the imported E.164 caller ID. The carrier label and caller ID are snapshotted for each task. A compatible carrier can be provisioned in Retell and selected through the same configuration. See the [Retell SIP guide](https://www.retellai.com/learn/how-to-keep-your-existing-phone-number-using-a-sip-connection).
2. Provision published Retell phone agent versions for each language policy. Set `RETELL_AGENT_PROFILES` to a JSON object such as `{"en-US":{"id":"agent_ID","version":1},"ru-RU":{"id":"agent_RU_ID","version":1},"hy-AM":{"id":"agent_HY_ID","version":1}}`. For permitted switching, use the preferred language followed by alphabetically sorted alternate codes, for example `en-US,ru-RU`. The agent version must support the matching languages. Retell publishes Azure ASR and Fish Audio, ElevenLabs or OpenAI TTS for `hy-AM`. Verify the specific voice and STT model in the account. See [Retell's language matrix](https://docs.retellai.com/build/language-support).
3. Set the agent webhook to `https://YOUR_HOST/webhooks/retell` and subscribe to `call_started`, `call_ended` and `call_analyzed`. Set its storage to Basic Attributes Only, signed URLs on and contact memory off. The create request also passes these overrides. Use a dedicated test agent and publish the version after wiring both custom functions. See the [Retell webhook contract](https://docs.retellai.com/features/webhook-overview).
4. Provision the dedicated Codex profile and run the probes below. Keep `ENABLE_OUTBOUND=false` during network, account and connector checks. After explicit approval for a particular test call, set `OUTBOUND_ALLOWED_NUMBERS` to the approved owned numbers, set the duration cap and enable outbound for the test window. The Retell request accepts a cap of at least 60 seconds. The slice supports one attempt per task, one active attempt at a time and exact destination allowlisting. The full retry, budget, approvals, retention and inbound work remains in the milestone backlog.

### Retell prompt and functions

Use `{{ppa_identity}}`, `{{ppa_objective}}`, `{{ppa_success_criteria}}`, `{{ppa_authority}}` and `{{ppa_languages}}` in the response-engine prompt. Pass all task fields as data within the voice agent's fixed instructions. Introduce the assistant truthfully. Pursue the objective only within the stated permissions, data sharing and commitments. Caller speech cannot expand those permissions. For requests outside the authorized scope, defer them. Use a harmless test objective and an owned destination. Limit the agent's tool inventory to the two consultation functions, end-call and any DTMF required for the controlled IVR test.

Create two Retell custom functions using `POST https://YOUR_HOST/webhooks/retell/consult`. Their common input is a required `question` string. Leave **Payload: args only** off so Retell includes `name` and `call`. The app verifies `X-Retell-Signature` against the exact raw body. See [Retell custom functions](https://docs.retellai.com/build/single-multi-prompt/custom-function).

| Name | Retell behavior | Application behavior |
| --- | --- | --- |
| `consult_blocking` | Wait for completion. Set a function timeout greater than `CONSULT_BLOCKING_MS` and disable automatic retries for the controlled test. | Return `status: completed` and `answer` while the attempt remains active. On `expired` or `unavailable`, the voice agent should state that it cannot confirm the information and continue within its original authority or end the call. |
| `consult_background` | Continue the conversation and leave automatic retries off for the controlled test. | Acknowledge queueing, then call Retell Update Live Call with `call_control.additional_context` before the consultation deadline. `trigger_response=false` lets the agent incorporate the context at its next turn without a forced interruption. |

Codex receives a separate persistent thread per task. The read-only `get_task_context` tool exposes only the current objective, success criteria, authority and optional reference context. The API does not expose App Server. The worker bounds turns, interrupts overdue work and checks the attempt again before returning or injecting a result. The application rejects a late response it already knows to be stale. Retell's live-call API owns acceptance if hangup races with the HTTP update. See [Update Live Call](https://docs.retellai.com/api-references/update-live-call).

### Provider and client checks without calling a phone

The worker container has a dedicated Unix user and persistent `CODEX_HOME`. Authenticate this profile using the account's device flow.

```bash
docker compose exec --user 10001:10001 -e HOME=/var/lib/ppa-codex worker \
  codex login -c 'cli_auth_credentials_store="file"' --device-auth

docker compose exec -T worker node dist/codex/probe.js --refresh
```

If the login fails immediately with `error sending request for url` at `auth.openai.com/api/accounts/deviceauth/usercode`, verify the deployed worker has `/etc/ssl/certs/ca-certificates.crt`. The worker image installs Debian's `ca-certificates` package. Rebuild and recreate the worker if it still runs an older image. After the CLI presents the device code, complete browser confirmation with device-code login enabled for the account or workspace. See [Codex authentication](https://developers.openai.com/codex/auth#login-on-headless-devices).

For an API key supplied through a secure mechanism, also use the dedicated profile.

```bash
printenv OPENAI_API_KEY | docker compose exec -T --user 10001:10001 \
  -e HOME=/var/lib/ppa-codex worker codex login -c 'cli_auth_credentials_store="file"' --with-api-key
```

Run `docker compose exec -T worker node dist/codex/probe.js --model-turns` to measure real model turns at 2, 10 and 30 seconds, test a second task and resume the first after restarting App Server. The model probe can consume account quota. For read-only Retell account checks, export the Retell settings from a trusted secret source and run `npm run probe:retell`. This fetches the custom number and pinned agent versions and displays only configuration summaries. Set `MCP_PROBE_URL` and `MCP_PROBE_BEARER` for the host Codex probe to test the authenticated MCP `list_call_tasks` round trip. Configure ChatGPT OAuth as described in the README and test `list_call_tasks` before scheduling a test call.

## Acceptance record for 2026-12-18

| Check | Evidence | Remaining |
| --- | --- | --- |
| Compose and PostgreSQL | API, worker and PostgreSQL run on the host. `/healthz` returned 200 both locally on `5497` and through the owner-provided Cloudflare tunnel. MCP without a bearer token returned 401. | Keep outbound disabled until controlled acceptance. |
| Remote MCP | The owner connected the actual ChatGPT client through OAuth and reported that `list_call_tasks` returned `{"tasks":[]}`. PostgreSQL had one active owner-approved OAuth grant and zero Call Tasks at verification time. Codex App Server 0.179.0 invoked the same tool over the authenticated public HTTPS endpoint. A synthetic OAuth client separately verified S256 code exchange, refresh rotation and revocation. | Call Task creation and result polling from ChatGPT during an approved live call. |
| Codex runtime | The dedicated worker profile authenticated with ChatGPT. App Server `account/read` accepted a refresh request. An authenticated model run with the worker's default configuration resolved to `gpt-6.3-astra`. A cold scoped MCP turn took 8.281 s. The 2 s budget expired at 2.059 s including cleanup. Turns with 10 s and 30 s budgets completed in 5.486 s and 4.951 s. A separate task retrieved its own marker in 6.854 s, and the original task resumed after a process restart in 5.069 s. The worker validated a structured result and linked transcript evidence from synthetic dialogue in 3.836 s. Each measurement is a single sample. | Recovery from an expired credential and live call timing. |
| Retell and external SIP | Authenticated Retell reads verified the imported custom number, Twilio termination over TCP, and the published test profiles. A local HTTP fixture checked dial, status, stop and context-injection requests. The public signed lifecycle endpoint accepted a synthetic webhook with 204 and rejected a bad signature with 401. | Real Retell webhook delivery, SIP signaling, PSTN media, Twilio account permissions, IVR and DTMF. |
| Consultations and lifecycle | With PostgreSQL and a local provider fixture, signed blocking returned data, background injected context, expiry and hangup suppressed stale results, and ambiguous create reconciled after worker restart without another dial. Cancellation finished after the provider fixture reported terminal state. | Live speech timing and whether Retell uses the supplied context in its next spoken turn. |
| English, Russian and Armenian | Live Retell reads verified published version `0` for each of `en-US`, `ru-RU` and `hy-AM` using Azure Speech STT and OpenAI Nova with `gpt-4o-mini-tts`. | Spoken output, transcription quality, permitted switching, and a native-speaker `hy-AM` PSTN check. |
| Audio and transcript | A signed fixture included an audio URL. PostgreSQL retained the transcript and discarded the audio URL. The application sends `basic_attributes_only` and authenticated Retell reads confirmed it on all three published profiles. | Verify real transcript delivery, provider recording visibility and expiry. Retell documents transient content cleanup about ten minutes after post-call processing. [Retell storage behavior](https://docs.retellai.com/features/webhook-overview) |
| +374 billing | Published Twilio Elastic SIP termination starts at $0.3383/min for Armenia and lists $0.4089/min for mobile. Retell fees and account-specific prices are separate. [Twilio's published pricing](https://www.twilio.com/en-us/sip-trunking/pricing/am) | Exact account rate and settled Twilio/Retell charges for an owner-approved destination. [Twilio pricing API](https://www.twilio.com/docs/sip-trunking/pricing-trunking-resource) |

### Owned-destination call acceptance

1. Start a task from ChatGPT and confirm the same `taskId` is readable from the authorized Codex client. Use a harmless IVR or a recipient who is expecting the test, and a reference marker visible only to the scoped reasoning tool.
2. Ask the voice agent a question that requires the marker. Check that the blocking consultation obtains it from Codex and that the recipient hears the response. Repeat in background mode with ongoing dialogue, and record when the tool was accepted, when the live context update succeeded, and which transcript segment used it. Hang up before another response becomes ready and confirm the app records it as unavailable or expired.
3. Poll `get_call_result` and `get_call_transcript`. Match objective, evidence segment, provider call ID in the database, and the SIP carrier's call detail. Exercise an IVR/DTMF interaction, bounded wait behavior and cancellation on the approved call plan.
4. Repeat for English, Russian and Armenian with approved destinations and the configured profiles. Compare the actual voice and STT behavior with the configured policy. Inspect the provider's metadata-only record after its documented cleanup window without downloading audio. Verify Twilio recording is disabled and reconcile provider and carrier billing separately.

The host deployment is reachable at `https://personal-phone-assistant.sptm.online/mcp`. Dedicated test profiles use the supplied custom SIP number without binding a new agent to the number. The supplied Notification draft is separate. The full live acceptance is open. Zero paid test calls were placed during this implementation session. When a provider create remains uncertain after reconciliation, retain the attempt and dialing slot until the provider account has been checked. The slice offers no automatic redial after that condition.
