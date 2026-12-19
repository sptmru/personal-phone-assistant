# Phase 1 contract baseline

The owner accepted the Phase 0 feasibility gate on 2026-12-19 with the [recorded follow-up checks](../spikes/openai-live-sip/FEASIBILITY.md#real-codex-delegation-and-dummy-keypad-flow). The legacy tree is anchored by local `legacy/v1` and signed `legacy-v1` on `ad54e0f95ca7d8190fea111e241f17fbda13d58e`. The independent `v2` worktree starts an orphan history. All six supplied files compare byte-for-byte with the archived [original bundle](moving-to-gpt-live/CODEX_PROMPT.md).

## Contract evidence

| Scope | Evidence |
|---|---|
| R05, R41, R51 | [Legacy fixture](contracts/legacy-mcp/fixtures.json) captured through `/mcp` on loopback with synthetic clients and a disposable PostgreSQL 16 database. It records `tools/list`, tool scopes, request schemas, responses, errors and OAuth metadata. |
| R49 | [OpenAPI](contracts/openapi.json) and [application boundary](contracts/v2.md) define additive MCP and REST contracts. They describe the target for the walking skeleton. |
| R68–R72 | [Domain context](../CONTEXT.md), [architecture](architecture/ARCHITECTURE.md), [ADRs](adr/0001-native-openai-live-sip.md), [configuration](contracts/configuration.schema.json) and [Live observation](contracts/live-observations.schema.json) schemas fix the Phase 1 design. |
| R76 | Local v1 refs preserve the legacy commit. v2 contains the specification, evidence and contract fixtures in its own history. |
| R01–R78 | [Requirement trace](contracts/requirements.md) records the producing phase and expected evidence for every agreed requirement. |

## Verification

- Built the legacy archive with the installed dependency tree and Node.js 24.24.0, generated [wire fixtures](contracts/legacy-mcp/fixtures.json) from a fresh database and ran the unmodified legacy suite on a separate disposable PostgreSQL database. All 19 tests passed, including OAuth discovery and grant persistence, recovery, migration and cancellation. [Reproduction](runbooks/legacy-contract.md)
- Ran `node --test tests/contract/baseline.test.mjs` in v2. Three tests passed and confirmed the preserved bundle, wire baseline, REST operation identities and schema references.
- Validated `openapi.json` against the [OpenAPI 3.1 metaschema](https://spec.openapis.org/oas/3.1/schema/2022-10-07) and the two standalone schemas against JSON Schema 2020-12.
- Ran `npm run check` and `npm test` in the preserved spike. Strict typecheck and nine offline tests passed.
- All provider inputs used for Phase 1 were synthetic. The test database, its container and legacy source archive were disposable. The production endpoint and existing checkout stayed outside the Phase 1 changes.

The next implementation gate is the walking skeleton with persisted tasks, durable queue handling, authorization, compatibility projection and an isolated Compose database.
