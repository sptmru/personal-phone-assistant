# Outbound LiveKit runbook

Start with `ENABLE_OUTBOUND=false` and `ENABLE_INBOUND=false`. Use this runbook to provision the self-hosted voice plane, reconcile unresolved attempts and prepare a controlled test window. [Architecture](architecture.md), [pinned upstream behavior](livekit-feasibility.md), [Retell implementation history](retell-vertical-slice-history.md).

## Before cutover

1. Back up PostgreSQL and `codex_state`. Keep the Compose project name and the `postgres_data` and `codex_state` volumes. Apply migration `003_livekit.sql` through normal startup. Existing OAuth grants, MCP clients, old Task Policy snapshots and their data remain in the same database.
2. With execution disabled, inspect old tasks. A task whose snapshot omits `runtimeProvider` belongs to Retell. Cancel each obsolete queued task using `cancel_call_task`. If the owner still wants that objective, submit a new task after cutover using a new idempotency key and review its LiveKit policy. Existing keys still return their original tasks. Keep the existing Retell API key for active legacy reconciliation and cancel through MCP when needed. A live or uncertain Retell attempt continues to reserve the global slot. Resolve it in Retell before opening LiveKit dialing. Do not rewrite `policy` or reassign a Call Attempt.
3. Generate an internal LiveKit API key, LiveKit API secret and a separate `LIVEKIT_AGENT_TOKEN_SECRET`. `openssl rand -hex 32` produces a suitable secret. Place the values in the private `.env` used by Compose. Select `VOICE_RUNTIME=livekit` and `REASONING_PROVIDER=codex`.
4. Set `AZURE_SPEECH_KEY`, `AZURE_SPEECH_REGION`, `VOICE_OPENROUTER_API_KEY` and `VOICE_OPENROUTER_MODEL` for the agent. For the first pilot, `google/gemini-3.1-flash-lite` is a candidate with tool calling in the OpenRouter catalog. Verify the selected account and actual tool calls before acceptance. It has its own credentials and does not use the Codex account. Keep profile versions immutable and add a new version for a different voice, provider, or model. The checked-in `azure-openrouter@1` uses the requested locales and accepts combinations configured in `LIVEKIT_VOICE_PROFILES`. Keys use the preferred language followed by alphabetically sorted alternate codes. For example, add `"en-US,ru-RU":{"id":"azure-openrouter","version":1}` for that combination. The TypeScript API snapshots `VOICE_OPENROUTER_MODEL` into new tasks. An operator-provided profile can additionally pin `llmModel` and reject snapshots with a different model. [Agents docs](https://docs.livekit.io/agents/), [OpenRouter voice LLM](https://docs.livekit.io/agents/models/llm/openrouter/), [candidate model](https://openrouter.ai/google/gemini-3.1-flash-lite/).
5. Check the Azure regional voices list for the selected resource and verify live recognition for its region. The language matrix lists `hy-AM` real-time STT and `hy-AM-AnahitNeural` and `hy-AM-HaykNeural` standard TTS. The default profile picks Anahit. Continuous language identification is limited to the configured candidate languages and does not establish reliable within-sentence switching. Record local and native speaker test results for each locale and approved language combination. [Azure Speech matrix](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/language-support), [regional voices list API](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/rest-text-to-speech#list-voices), [language identification](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/language-identification).

## Network and provider setup

- Use `docker compose --profile voice up --build --wait`. LiveKit ports `7880`, `7881`, `7882/udp`, SIP health `8090`, Agents health `8082` and private app port `8081` remain internal. PostgreSQL and Redis have no host port. Keep the Cloudflare Tunnel pointed at the existing loopback `HTTP_PORT` for `/mcp` and OAuth. Webhooks go to `http://api:8081/webhooks/livekit` on the `voice` network. The LiveKit `GET /`, private worker registration and SIP health checks are distinct from AI credential readiness.
- Use a reachable SIP host public IP or a static port-preserving one-to-one NAT. Set `SIP_BIND_ADDRESS` to the intended host interface. Configure `SIP_ADVERTISED_IP` and, for separate media routing, `SIP_ADVERTISED_MEDIA_IP`. Alternatively set `SIP_USE_EXTERNAL_IP=true` for autodiscovery and leave `SIP_ADVERTISED_IP` empty. For a carrier test, allow the selected carrier signaling CIDRs and media CIDRs at the firewall. Forward the configured local SIP signaling ports and UDP `20000–20063` for RTP. Inspect the advertised SIP Via/Contact and SDP addresses and ports from the carrier side. Allow outbound TCP/UDP `5060` or TLS `5061` as selected, and the carrier's media port range. SIP and RTP bypass the HTTP tunnel. When the carrier opens new TLS connections to this endpoint, configure SIP `tls` cert/key and `5061/tcp` in an owner-provided Compose override. [LiveKit SIP self-hosting](https://docs.livekit.io/transport/self-hosting/sip-server/), [Twilio networking](https://help.twilio.com/articles/55716446799643).
- In Twilio use the existing Elastic SIP trunk's **Termination** hostname. Confirm the attached credential list or IP ACL, E.164 caller ID association or verification, permitted destination countries and disabled recording. Enable matching TLS/SRTP on both ends when using Secure Trunking. The outbound TCP/UDP choice and credentials for another carrier belong to another stored trunk. Provision that trunk, then select its `ST_…` ID and caller ID for newly accepted tasks. SIP REGISTER-based providers need a separately provisioned registration-capable SBC/B2BUA if they cannot accept direct trunk authentication. [Twilio Elastic SIP](https://www.twilio.com/docs/sip-trunking), [secure trunking](https://docs.livekit.io/telephony/features/secure-trunking/).
- From the private network, create a LiveKit outbound trunk with the official `lk sip outbound create /secure/path/trunk.json` command and the self-hosted `LIVEKIT_URL` and API credentials. Copy the `ST_…` ID into `LIVEKIT_OUTBOUND_TRUNK_ID` and the caller ID into `SIP_FROM_NUMBER`. Keep the provisioning file outside Git with `0600` permissions. The example uses TLS and requires SRTP. Match the configured carrier. [Trunk API](https://docs.livekit.io/telephony/making-calls/outbound-trunk/), [CLI reference](https://docs.livekit.io/reference/developer-tools/livekit-cli/telephony/).

```json
{
  "trunk": {
    "name": "Controlled outbound",
    "address": "YOUR_TRUNK.pstn.twilio.com",
    "numbers": ["+12025550133"],
    "auth_username": "YOUR_TRUNK_USERNAME",
    "auth_password": "YOUR_TRUNK_PASSWORD",
    "transport": "SIP_TRANSPORT_TLS",
    "media_encryption": "SIP_MEDIA_ENCRYPT_REQUIRE",
    "headers_to_attributes": {"X-Twilio-CallSid": "ppa.carrierCallId"}
  }
}
```

From the deployment host, check the selected TLS termination hostname before enabling outbound. This verifies TCP, TLS and hostname validation without sending SIP or PSTN traffic. Trunk authentication and caller ID permissions require the controlled SIP acceptance call.

```bash
openssl s_client -connect YOUR_TRUNK.pstn.twilio.com:5061 \
  -servername YOUR_TRUNK.pstn.twilio.com -verify_hostname YOUR_TRUNK.pstn.twilio.com \
  -verify_return_error -brief </dev/null
```

Provision the isolated Codex profile if the existing volume is empty. Run `docker compose exec -T worker node dist/codex/probe.js --refresh` for a read-only account/context probe. See the [historical runbook](retell-vertical-slice-history.md#provider-and-client-checks-without-calling-a-phone) for device login and model quota details. Existing ChatGPT and Codex MCP clients keep the same resource URL and credentials.

## Reconcile a held slot

The journal and `livekit_attempts` contain the attempt, room SID, dispatch, SIP identity, SIP call ID and available carrier IDs. Capture the failure time and match the attempt to the actual SIP leg using these IDs and the route. Query current LiveKit room/participant state. Check the SIP process evidence and confirm terminal state with a matched SIP exchange or completed carrier record if the application lacks terminal evidence. A carrier record may appear only after the call completes. Empty room, absent carrier search results, a timeout and a successful room kick are insufficient to release the slot.

After an operator independently verifies terminal evidence, record its reference from the deployment host. Use an opaque record identifier with no phone number, credentials or conversation text. The command journals the correlation and moves the attempt to finalizing. Use `unknown` when the end is verified and the disposition remains unknown.

```bash
docker compose exec -T worker node dist/reconcile-livekit.js \
  ATTEMPT_UUID answered carrier_cdr CARRIER_EVIDENCE_ID
```

Check that the result has finished and the live slot has cleared. An unresolved call keeps the slot reserved. The worker never reissues a potentially submitted `CreateSIPParticipant` request.

## Local acceptance evidence

| Check | Observed |
| --- | --- |
| Compose and SDK compatibility | An isolated Compose project started PostgreSQL, API, worker, Redis, LiveKit Server `v1.14.1`, SIP `v1.29.0`, and Agents `1.9.5`. The private agents and SIP health checks passed. |
| End-to-end local busy call | The TypeScript worker committed one dial request after the real Python job attached and reported readiness. The real SIP bridge sent an INVITE to a local fixture. The fixture returned `486 Busy Here` and observed the ACK. The application journal held the signed dialing and departure events and the correlated SIP failure. PostgreSQL recorded `busy` and sealed the empty transcript. |
| Local IVR | A separate local fixture answered a real SIP INVITE and received a digit `2` as RTP `telephone-event`. It observed BYE and sent `200 OK`. The room RPC reply channel closed during teardown. The SIP signaling exchange confirmed the local result. |
| Upgrade from `001`–`002` | An isolated database with pre-existing Retell and OAuth records was upgraded twice. The original access token could still read the historical result and transcript through MCP. The migration preserved the Retell provider call ID, original policy, consultation and Codex thread. |
| Application regressions | `npm test` with `TEST_DATABASE_URL` pointed at a fresh PostgreSQL 17 database exercises MCP, OAuth, the historical Retell adapter and LiveKit application behavior. All 19 passed on Node 22.24.0. The tests run serially because worker exclusivity is database-wide. |
| Voice runtime tests | Python tests cover exact tool inventory, constructing the direct plugins for the three locales, evidence deduplication and interrupted speech exclusion, deferred guidance and expiry, and DTMF and RPC in a real local WebRTC room. All four passed in the Agents container. |

To run the room tests in a local Compose deployment with the `voice` profile enabled, execute the following command. The synthetic participants join an independent room and use no SIP trunk or paid STT/TTS/LLM credentials.

```bash
docker compose --profile voice exec -T -w /app \
  -e LIVEKIT_ROOM_TEST_URL=ws://livekit:7880 voice-agent \
  python -c 'import sys, unittest; exec(sys.stdin.read()); unittest.main(verbosity=2)' \
  < voice-agent/tests/test_agent.py
```

### Repeat the answered-call smoke test

```bash
bash test/livekit-smoke/run.sh
```

The script creates and removes a uniquely named Compose project with its own PostgreSQL, Redis and internal-only networks. It submits a task through the real MCP endpoint and runs the normal worker, Python AgentSession, Silero VAD, LiveKit Server and SIP. The local SIP peer sends offline synthesized speech and checks decoded RTP tones, DTMF digit `2`, two seconds of silence while on hold, and a matched `BYE` / `200 OK`. Synthetic recognition, voice generation and reasoning providers drive both consultations. The MCP client verifies a completed result with schema-validated data, stable transcript evidence, and exclusion of the interrupted assistant response. The agent suppresses further generation after the backend accepts `end_call`, while the SIP runtime independently confirms teardown.

See the [Russian voice quality runbook](ru-voice-quality.md) for the provider-backed local SIP comparison, the per-turn latency fields and the proposed one-attempt Russian PSTN scenario. Live human acceptance remains open for all locales and approved language switching combinations.

## Controlled PSTN acceptance

1. Obtain owner approval for the exact destination, call count, window, test objective and duration cap. Verify the destination is owned or the recipient expects the test. Review queued and uncertain attempts, trunk credentials, caller ID and private health checks. Verify prior callbacks and results are still available through the existing authenticated `/mcp` clients.
2. Set `OUTBOUND_ALLOWED_NUMBERS` to the reviewed destinations and `OUTBOUND_MAX_DURATION_SECONDS` to the planned cap. Enable outbound and recreate API and worker during the approved window. Leave inbound disabled. Start exactly one controlled task and note its `taskId`, attempt ID, local SIP call ID and carrier record reference. Confirm the dial once and verify two-way audible speech at the receiver.
3. Exercise English and Russian separately and Armenian with a native speaker. Run a separately planned multilingual call for each approved switching combination. Verify voice, language policy and independent STT quality. Exercise a controlled IVR with `send_dtmf` or `send_dtmf:<digits>` explicitly permitted in `authority.permittedActions`. Verify the IVR receives the exact digits. Ask the agent to hold, resume and respond to interruption, then compare what the receiver heard with transcript evidence. [DTMF documentation](https://docs.livekit.io/telephony/features/dtmf/).
4. Use a harmless reference marker accessible only through `get_task_context`. Confirm blocking returns guidance within its budget. Confirm background returns `queued`, receives an acknowledgment tied to its consultation ID and affects a later turn without interrupting ongoing speech. End a separate approved call before the answer is available and verify guidance stays unavailable or expires.
5. Test busy, no answer, rejected, cancellation while ringing, cancellation while active and max duration under the approved plan. Compare with carrier disposition and connection timestamps. Poll `get_call_result` and `get_call_transcript` through MCP, validate `dataStatus` and evidence references, confirm no audio URL or recording, and reconcile carrier and AI charges separately. Unknown cost remains `null` in the existing MCP envelope.
6. Disable outbound and recreate API and worker at the end of the window. Any duplicate dial, unexplained disconnect, incomplete transcript or ambiguous attempt blocks further pilot calls pending reconciliation. Keep acceptance evidence free of secrets and transcript content unrelated to the test.

Inbound and an OpenRouter Reasoning Provider remain separate milestones after outbound acceptance.
