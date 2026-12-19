# Restore and rollback rehearsal

## Restore into an isolated PostgreSQL database

Use an isolated Compose project and a private dump directory. Keep the restore target worker stopped. This preserves queued work for inspection and prevents restored jobs from starting.

```bash
umask 077
docker compose -p ppa-v2-backup-source stop worker
docker compose -p ppa-v2-backup-source exec -T postgres \
  pg_dump -U ppa -Fc ppa > ppa-v2.dump

docker compose -p ppa-v2-backup-restore up -d --wait postgres
docker compose -p ppa-v2-backup-restore exec -T postgres \
  createdb -U ppa ppa_restore
docker compose -p ppa-v2-backup-restore exec -T postgres \
  pg_restore -U ppa -d ppa_restore --exit-on-error --single-transaction < ppa-v2.dump
```

Connect an API-only deployment of the same v2 image to `ppa_restore` with `APP_MODE=disabled` and an isolated read credential. Use `list_call_tasks` and `get_call_task` to verify known finished and queued history, plus `get_call_result` and `get_call_transcript` for representative completed calls. Before any worker reactivation, reconcile restored in-flight and unknown call operations against provider evidence and check pending outbox and pg-boss jobs. Keep the dump under the same access controls as the source database.

## Return the MCP endpoint to legacy

The currently identified production source commit is `3d3e4e736f5ffad0f2afeb178b935394c459975e`. The preserved baseline `legacy/v1` and `legacy-v1` both resolve to `ad54e0f95ca7d8190fea111e241f17fbda13d58e`. Use the previously deployed legacy release and its own database at actual rollback. Keep the v2 database for audit and reconciliation.

1. Disable new v2 submissions and stop worker intake. Confirm active and uncertain carrier operations are ended or reconcile them before resuming telephony.
2. With the owner, restore the previous MCP ingress mapping and authentication configuration to the legacy API. Start the legacy worker only after checking its queue and provider capacity.
3. From the existing MCP client, read the legacy task list and a known task by ID. Verify result and transcript access where present. Check that the v2 worker is still fenced and no duplicate call was scheduled.

## Evidence

On 2026-12-19, the isolated v2 stack built, migrated and reached readiness with worker UID 1000. A custom PostgreSQL dump containing a completed synthetic task and a pending dispatch restored into a separate database. The restored API read both records, and the pending dispatch created zero outbound operations with the worker off.

The legacy API was built from exact commit `3d3e4e7`, started under UID 1000 with outbound and inbound disabled, and used a separate disposable database. One MCP client configuration read restored v2 history and then read a legacy fixture through `list_call_tasks` and `get_call_task` after switching its loopback endpoint. Separately, the currently connected production MCP returned four historical tasks and returned one finished task by ID. The rehearsal covered API and history compatibility. Production ingress, credentials, actual database recovery, LiveKit worker activation and carrier rollback remain release-gate checks.

## Retention and deletion

The worker prunes redacted provider inbox receipts hourly, with 30 days by default (`PROVIDER_EVENT_RETENTION_DAYS`, minimum seven days). Completed pg-boss jobs age out after seven days. Tasks and transcripts remain until explicitly removed. Keep access to technical logs restricted and configure the host log store to expire them after 14 days. The application stores no call audio. OpenAI and Codex process approved inputs under their own account data settings.

An operator may use `node dist/apps/worker/src/delete-task-content.js --confirm-delete TASK_ID` against the intended database after the owner has authorized deletion. It rejects nonterminal tasks, active jobs and occupied call slots. It removes the task, associated transcript, reasoning pointers, event and dispatch rows, and outbound provider evidence. For inbound calls it clears linked personal data and keeps the opaque SIP decision key to fence replay. Job payloads contain identifiers only. Existing backups and external provider copies follow their own retention. Apply an approved deletion to any restored data before reactivation.
