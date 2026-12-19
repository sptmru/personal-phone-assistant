# GPT-Live SIP feasibility spike

This Phase 0 tool runs a single approved synthetic scenario through OpenAI Live and an isolated Twilio Elastic SIP Trunk. See [feasibility and legacy inventory](FEASIBILITY.md) and the [Phase 0 acceptance criteria](../../docs/moving-to-gpt-live/IMPLEMENTATION_PLAN.md#phase-0--technical-feasibility-stopgo).

## Local verification

Use Node.js 24 LTS. From this directory run:

```sh
npm ci
npm run check
npm test
```

The tests use synthetic requests, sideband fixtures and a loopback webhook. They never call OpenAI, Codex or Twilio.

## Approved live window

1. Use a disposable OpenAI project key and owner-approved test trunk. Verify Secure Trunking, the termination hostname, Digest credentials, allowed destination country, caller ID and disabled carrier recording. Keep the approved recipient available throughout the outbound test, with several minutes of buffer after the runner deadline if needed to identify a delayed ring. Arrange for the owner to hang up at the deadline independently of the runner. Avoid forwarding and voicemail for this scenario. Confirm the account tariff and independent spending and termination controls before starting.
2. Provide the required values from [env.example](env.example) through a private, absolute env file outside the repository. Set `SPIKE_STATE_DIR` to an existing owner-only directory (`0700`). Use the same state directory for the entire approval and preserve it across restarts. Set one UTC ISO deadline in `SPIKE_WINDOW_END` for the whole approved window, no more than ten minutes ahead at launch. Set `SPIKE_APPROVED_USD` from the owner approval and `SPIKE_ESTIMATED_WINDOW_USD` from confirmed account rates and the full approved scenario list. The runner refuses a higher estimate. It consumes each of four named scenarios at most once per state directory and holds a single active lock. It starts hangup by 80 seconds after the call attempt and allows up to nine seconds for finalization. A local deadline cannot terminate an unknown provider call if OpenAI is unavailable.
3. Before inbound scenarios, use a test DID routed to the test OpenAI project. The Twilio Origination URI is `sip:<project-id>@sip.api.openai.com;transport=tls` or the supported regional equivalent. Route the test HTTPS endpoint to `127.0.0.1:8787/openai/webhook` (or `SPIKE_WEBHOOK_PORT`). Subscribe to `live.transport.incoming` and provide its signing secret. Confirm the exact approved inbound caller and DID. This runner accepts the strict controlled fixture, either a matching DID in `To` or a matching `Diversion` when `To` points to the project. Real carrier header mapping is one of the measurements.
4. For the Codex scenario, sign in with ChatGPT to a dedicated private Codex home outside the system temporary directory. For example, create a private `.codex-auth.*` directory under the spike, which is covered by its Git ignore rules. Use `env CODEX_HOME=/absolute/private/test-profile codex login --device-auth` on the server and complete the browser confirmation. Set `SPIKE_CODEX_HOME` to that profile and `SPIKE_CODEX_BIN` to the absolute path to the host's supported Codex CLI when it is outside the runner's default PATH. The runner checks local sign-in before accepting a call and uses an empty workspace, a restricted child environment, disabled shell and apps/plugins, read-only sandbox, no sandbox network, no approval prompts and no configured project MCP servers. The only task is a synthetic fixed lookup triggered by the expected test transcript phrase. `OPENAI_API_KEY` continues to authenticate the Live telephony API. [Codex authentication](https://learn.chatgpt.com/docs/auth?surface=cli) · [ChatGPT-managed auth in non-interactive mode](https://learn.chatgpt.com/docs/non-interactive-mode#use-chatgpt-managed-auth-in-cicd-advanced)

```sh
node --env-file=/absolute/private/phase0.env spike.ts model-check
node --env-file=/absolute/private/phase0.env spike.ts codex-check
node --env-file=/absolute/private/phase0.env spike.ts outbound --owner-approved-live
node --env-file=/absolute/private/phase0.env spike.ts inbound-reject --owner-approved-live
node --env-file=/absolute/private/phase0.env spike.ts inbound-stub --owner-approved-live
node --env-file=/absolute/private/phase0.env spike.ts inbound-codex --owner-approved-live
```

Run calls individually after the corresponding approval. The inbound commands wait for their own new signed event before making a decision. The spike uses caller transcript activity to observe inbound media and `transport.answered` to observe outbound pickup. For the accepted calls, confirm intelligible two-way audio at the handset, speak first if the line is quiet, and say “Check the test order.” Use `confirm-inbound-audio` for an independent handset confirmation if caller media has not been observed on sideband. Ask a benign follow-up while the backend works and note when the spoken result is heard. Evidence includes timestamps, transcript fragment offsets and fixture-match status. Operator commands can be entered in a terminal or supplied through an explicit stdin pipe.

- Type `dtmf` once after answer to send the test digit `5`. Verify reception at the controlled remote endpoint independently of `transport.dtmf.sent`.
- For the dummy keypad check type `mute-for-dummy-keypad`, wait for `dummy_keypad_probe_ready` and have the caller press the dummy digit `5`. Note the received event and any transcript activity during the mute window. Type `unmute` to finish the observation. Use dummy data only. This check grants no capabilities.
- Type `refer` only with separate authorization for the exact target and extra call leg. Set `SPIKE_APPROVED_REFER_TARGET` beforehand. A successful response proves submission. Confirm target pickup and parent/child legs independently.
- Type `hangup` and record `session.closed` and final usage. Also verify the actual handset disconnected.

Terminate the caller side if finalization is uncertain. Check the carrier CDR and matching endpoint observations before any further calls. The spike preserves an opaque session reference in the private state directory and holds the active lock after an uncertain operation. There is intentionally no automatic unlock or redial path for an uncertain run. Share only redacted evidence: event types, relative or UTC times, outcome, duration, observed codec and language, fixture matches and cost. Keep numbers, session references, transcripts, headers, raw provider output and secret files private.
