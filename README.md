# Personal Phone Assistant v2

The local `v2` branch contains the greenfield contract baseline and the runnable feasibility spike. The legacy system is preserved at `ad54e0f95ca7d8190fea111e241f17fbda13d58e` by `legacy/v1` and `legacy-v1`.

- [Product requirements](docs/PRD.md), [domain context](CONTEXT.md), [architecture](docs/architecture/ARCHITECTURE.md) and [implementation gates](docs/IMPLEMENTATION_PLAN.md) are the working specifications.
- [The original six-file package](docs/moving-to-gpt-live/CODEX_PROMPT.md) preserves the approved input.
- [Phase 0 evidence](spikes/openai-live-sip/FEASIBILITY.md) and [spike commands](spikes/openai-live-sip/README.md) cover the direct OpenAI Live and Twilio path.
- [Legacy MCP wire fixtures](docs/contracts/legacy-mcp/README.md), [v2 contracts](docs/contracts/v2.md), [OpenAPI](docs/contracts/openapi.json) and [requirement traceability](docs/contracts/requirements.md) define the compatibility target.
- [Contract verification](docs/runbooks/legacy-contract.md) runs against a disposable PostgreSQL instance and a read-only legacy archive.

The production MCP endpoint continues to use the existing deployment. Phase 2 starts the API and worker implementation.
