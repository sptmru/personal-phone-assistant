# Isolate caller-facing reasoning and owner authentication

Use an isolated Codex profile and workspace with an enforceable tool allowlist. Resolve every action through the current application policy. External speech and tool outputs carry provenance, while authenticated owner intent, approval and capability scope remain separate.

For PSTN owner access, require both the configured caller identity condition and verified session-bound keypad authentication before allowing owner capabilities. The spike's acknowledged mute test used a dummy digit. Keep real owner access gated on runtime isolation and evidence for the full PIN path. [Feasibility evidence](../../spikes/openai-live-sip/FEASIBILITY.md)

The first outbound worker profile uses an empty tool allowlist and an extractive exit policy. See the [reasoning runbook](../runbooks/reasoning-smoke.md) for executable configuration and evidence.
