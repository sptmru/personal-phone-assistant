# Architecture and requirement references

The Knowledge Base holds the approved decisions. Use project `personal-phone-assistant` and load records by ID through `kb_get_record`.

| Record | ID |
| --- | --- |
| Design session | `89d3fc4d-3a35-5675-a2c9-fe63ddb376ae` |
| Consolidated implementation specification | `2972e935-d8a0-54e4-8fb0-01a7dc602756` |
| Outbound vertical slice | `d38dd3de-2b41-5f4e-98ff-2707075efde6` |

## Decisions used by the slice

| Implementation | Decision |
| --- | --- |
| `src/domain.ts` and `migrations/001_initial.sql` | Separate task and attempt lifecycles, independent semantic outcomes and PostgreSQL state |
| `src/store.ts` and `src/worker.ts` | Asynchronous execution, idempotency, confirmation of termination and bounded consultations |
| `src/adapters/livekit.ts` and `voice-agent/` | [Self-hosted voice plane](0002-self-hosted-livekit-voice-plane.md) and [carrier-neutral LiveKit SIP](0003-livekit-outbound-sip-runtime.md) |
| `src/codex/provider.ts` | Reasoning provider boundary, isolated task context and Codex App Server |
| `src/adapters/mcp.ts` | Authenticated Remote MCP, single-owner client scopes and durable polling |
| `compose.yaml` | TypeScript modular monolith, separate worker process and owner-managed HTTPS |

## LiveKit decisions

| ADR | Knowledge Base record |
| --- | --- |
| [Self-host LiveKit Server, SIP and Agents](0002-self-hosted-livekit-voice-plane.md) | `3fac2738-1e20-5062-a2c0-eec2536c460d` |
| [Dial through a stored LiveKit outbound SIP trunk](0003-livekit-outbound-sip-runtime.md) | `66445dbb-ecf4-566a-9775-1c70325696be` |

## Accepted ADRs

| Decision | Knowledge Base record |
| --- | --- |
| Application database owns task state | `26cc51ee-9953-5049-add3-bcf888eee82c` |
| Asynchronous task execution | `f8b5db11-7a49-5c85-8ad8-aa22d8e0efa8` |
| Blocking and background consultations | `784c0358-24c4-59bd-a10e-ac27e17fd1f8` |
| Bounded technical retries | `445ae807-05ca-565b-ba1a-fd203e219c75` |
| Configurable call data retention | `fe69584c-9c65-5dec-aa1f-8b68e3f5c8d4` |
| Conservative budget reservation and actual cost reconciliation | `fd229944-e7ea-5959-a00e-fb631674afba` |
| Durable idempotent call execution and reconciliation | `5e3a3047-6e8f-5e69-aa04-2e6d27b95642` |
| Durable results independent of initiating client | `33f2b7a5-2ab8-5eea-b590-c205b95d12f5` |
| Explicitly selected Codex or OpenRouter reasoning adapter | `fad63426-a75c-5fcd-9c3f-5d8d232e2b00` |
| Independent approval notification adapter | `16085b91-b45b-5330-b45c-4ba2e8312cd1` |
| Isolated reasoning context per task | `e2c4cefa-5337-5fe9-a3ac-1e8a94c1ece4` |
| Live and deferred approvals | `fa653804-1ef2-51cb-8d1b-207b9696af1d` |
| Reasoning provider boundary | `b9dc8875-a168-5e8a-aa15-4704761be91b` |
| Remote MCP as primary public interface | `a60efe05-f5e3-5bdb-9c64-7d807915befd` |
| Retell voice runtime with carrier-neutral SIP, superseded by ADR 0003 | `20e5fb74-ac08-5f71-8e8a-9854ab1001b5` |
| Self-hosted control plane with managed voice plane, superseded by ADR 0002 | `fa125d02-5b5e-5524-9e86-20eeff22677b` |
| Separate principal and agent authority | `40559953-19f9-580c-9cc0-353146236670` |
| Separate task and attempt lifecycles | `c11bd16f-d86b-571a-bd1d-2d45ac9780be` |
| Separate task execution state and outcome | `b4a91e20-c98f-5e16-87e0-f4806a294b9c` |
| Single-target tasks and immutable task configuration | `85c7706f-639f-50ac-a506-9c2607c348d3` |
| Single-user multi-client authorization | `3817e01a-50e7-530c-ba38-ba9f7a187a55` |
| TypeScript modular monolith and Compose deployment | `f4ef3f68-a7bd-5f8f-b07a-5cc0c0bd4dbe` |

## Accepted requirements

| Requirement | Knowledge Base record |
| --- | --- |
| Carrier-independent SIP configuration | `392bbab3-cdd5-5beb-8c97-28d847182ccf` |
| Configurable call identity | `b4f7b713-b4d8-5ad6-bf8b-3a07617df1fe` |
| Configurable execution and budget guardrails | `2a630a36-e9ac-58e1-ae4c-0c672209dd5a` |
| Independent semantic task outcomes | `3eabb683-f43b-5fc5-8588-152529852023` |
| Outbound language support | `8c747b28-16bc-5458-840b-80f98493cbf8` |
| Outbound-first, inbound later | `1fadba89-488d-56fb-ab71-5e5174b28334` |
| Remote MCP access from ChatGPT and Codex | `9a11d781-4f2b-59a3-9b61-1fc839800789` |
| Structured delegated authority | `0f0a263f-54a5-5b54-923b-f54dbe3019d3` |
| Structured extensible task result | `0afac32e-336a-5ac3-940c-61c51f67cc0a` |
| Task-scoped authority | `afc1a280-cdd5-51db-a397-26f80f886166` |
| Universal phone tool for agents | `07cb06fd-c652-5340-8579-fe763b1b4371` |

## Integration evidence

See the [LiveKit runbook](../vertical-slice.md) and the [Retell acceptance history](../retell-vertical-slice-history.md). The remaining integration questions are linked to the vertical slice task in the Knowledge Base.

| Question | Knowledge Base record |
| --- | --- |
| Cloud +374 carrier route and Viva SIP compatibility | `e858cfd9-7b8d-5280-88be-df8109dee77e` |
| Codex runtime and client integration proof | `d04cfa09-44cb-5442-97ac-1a959680f8ab` |
| Managed voice runtime acceptance spike | `d08a9b20-9257-5284-aa4d-dfb590296830` |
| Provider audio handling boundary | `6d70eeb3-5978-5802-93af-3ea888735407` |

