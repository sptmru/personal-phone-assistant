# Owner-approved early v2 release

The owner approved an early replacement of the legacy control plane following Phase 4 outbound acceptance. The public MCP URL stays on the current hostname and the v2 API takes the existing loopback origin on port 5497. The dedicated Compose project is `personal-phone-assistant-v2` and uses its own PostgreSQL volume.

## Approved exceptions

- Telephony starts disabled. Inbound handling, owner PIN and callbacks still require Phase 5. Production telephony, broader permissions and operations acceptance still require Phases 6–7.
- The four legacy tasks and their transcripts stay in the legacy database and backup. The v2 endpoint starts with empty task history. Historical work is never replayed into v2.
- Preserve the existing public OAuth client's registration and active bearer/refresh digests for the same resource URL. Existing confidential registrations are outside this migration, and a client can need fresh OAuth authorization if its grant expires or rotates during rollback.
- The cutover validates the existing connected MCP client with read operations. Paid calls and paid backend inference remain separately authorized.

## Rollout and rollback

Use the tested v2 image and an isolated Compose project. Verify a PostgreSQL restore of the legacy data and retain the original legacy containers, database volume and image IDs through the cutover. The unchanged legacy reference `legacy/v1` and tag `legacy-v1` retain the legacy baseline. The first parent of the release merge is the rollback source commit `3d3e4e7`.

Stage the API on a different loopback port with outbound disabled. Verify migrations, readiness, OAuth metadata, authenticated history reads and the disabled outbound guard. On cutover, stop the legacy API and worker, migrate the approved public OAuth client and valid grants to the new database, then bind the v2 API to 127.0.0.1:5497. Check the existing public URL and connected MCP client before retiring the legacy voice containers. Keep the existing ingress mapping.

For operational rollback, stop the v2 API and worker first. Start the retained legacy API and confirm its public MCP metadata and access to a known legacy task. Restore the legacy voice containers and worker as needed with their existing disabled telephony settings. Use the private legacy database snapshot only if the existing legacy database is unavailable. Reauthorize the MCP client if an OAuth refresh rotated after the cutover.
