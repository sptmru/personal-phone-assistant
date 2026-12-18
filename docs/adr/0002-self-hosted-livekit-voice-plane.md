# Self-host LiveKit Server, SIP and Agents

Retell's outbound Persona KYC requirement blocks the owner's use of its voice runtime. The voice plane runs on the owner's infrastructure as LiveKit Server, LiveKit SIP, Redis and an isolated Python LiveKit Agents process with direct speech and LLM credentials. This supersedes Knowledge Base decision `fa125d02-5b5e-5524-9e86-20eeff22677b`. The existing TypeScript application keeps its API, worker, PostgreSQL and Codex process boundaries.

The Python agent conducts one dispatched session and consumes an attempt-scoped private control interface. Azure STT, Azure TTS, Silero VAD and a separately configured OpenRouter voice LLM make up the initial profile. The Codex/OpenRouter Reasoning Provider decision `fad63426-a75c-5fcd-9c3f-5d8d232e2b00` still applies. OpenRouter reasoning follows the outbound milestone and requires explicit selection.

The operator owns SIP signaling, NAT, media, carrier trust and per-region speech acceptance. LiveKit and the app share a private network for webhooks and agent control. The Cloudflare Tunnel continues to carry the public MCP HTTP traffic. [Feasibility evidence](../livekit-feasibility.md).
