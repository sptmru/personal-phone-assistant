# Verify the legacy MCP contract

Build a read-only archive of `legacy/v1` in a temporary directory. Use Node.js 24 LTS and the archived `package-lock.json`. Use a disposable PostgreSQL instance on loopback and an empty database for fixture generation. The original suite also exercises bundled owner OAuth, external JWT scopes, worker failures and recovery.

```sh
v2_path=$(pwd)
legacy_archive=$(mktemp -d)
git archive legacy/v1 | tar -xf - -C "$legacy_archive"
cp "$v2_path/tests/contract/capture-legacy.mjs" "$legacy_archive/"
cd "$legacy_archive"
npm ci
npm run build
TEST_DATABASE_URL='postgresql://fixture:fixture@127.0.0.1:5432/ppa_capture' \
  LEGACY_CONTRACT_OUT="$v2_path/docs/contracts/legacy-mcp/fixtures.json" \
  node capture-legacy.mjs
TEST_DATABASE_URL='postgresql://fixture:fixture@127.0.0.1:5432/ppa_suite' \
  node --test --test-concurrency=1 test/*.test.mjs
```

The database URLs above are local examples. Run both commands with an environment free of production OAuth and runtime settings. The capture uses an isolated server, fixture clients and a synthetic database. Review fixture deltas when intentionally changing the compatibility adapter.
