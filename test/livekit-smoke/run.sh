#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."

scratch=$(mktemp -d)
project="ppa-sip-smoke-$(openssl rand -hex 5)"
# Keep inherited production values out of the isolated stack.
export POSTGRES_PASSWORD="$(openssl rand -hex 20)"
export DATABASE_URL="postgres://phone_assistant:${POSTGRES_PASSWORD}@db:5432/phone_assistant"
export LIVEKIT_API_KEY="synthetic"
export LIVEKIT_API_SECRET="$(openssl rand -hex 32)"
export LIVEKIT_AGENT_TOKEN_SECRET="$(openssl rand -hex 32)"
export SMOKE_MCP_TOKEN="$(openssl rand -hex 32)"
export ENABLE_OUTBOUND=false ENABLE_INBOUND=false VOICE_RUNTIME=livekit REASONING_PROVIDER=codex
export SIP_USE_EXTERNAL_IP=false SIP_ADVERTISED_IP= SIP_ADVERTISED_MEDIA_IP=
export RETELL_API_KEY=
export MCP_PUBLIC_URL= MCP_OAUTH_APPROVAL_HASH= MCP_OAUTH_ISSUER= MCP_OAUTH_JWKS_URL= MCP_OAUTH_OWNER_SUB= MCP_OAUTH_CLIENT_IDS='[]'
export BUILDX_CONFIG="${BUILDX_CONFIG:-$scratch/buildx}"
: > "$scratch/env"
compose=(docker compose --env-file "$scratch/env" -p "$project" -f compose.yaml -f test/livekit-smoke/compose.yaml --profile voice)
if (( $# == 0 )); then
  unset SMOKE_RU_PROFILE
  export AZURE_SPEECH_KEY= AZURE_SPEECH_REGION= VOICE_OPENROUTER_API_KEY= DEEPGRAM_API_KEY=
elif [[ $# == 3 && $1 == --ru ]]; then
  export SMOKE_RU_PROFILE="$2"
  # Never import trunk, database or admission settings from the provider environment.
  rg --no-filename '^(AZURE_SPEECH_KEY|AZURE_SPEECH_REGION|DEEPGRAM_API_KEY|VOICE_OPENROUTER_API_KEY|VOICE_OPENROUTER_MODEL)=' "$3" > "$scratch/env"
  compose+=(-f test/livekit-smoke/quality.compose.yaml)
else
  echo "Usage: $0 [--ru PROFILE@VERSION PROVIDER_ENV_FILE]" >&2
  exit 2
fi
cleanup() {
  status=$?
  if (( status != 0 )); then
    "${compose[@]}" logs --tail 70 api sip voice-agent peer >&2 || true
  fi
  "${compose[@]}" down --volumes >&2 || true
  rm -rf -- "$scratch"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

"${compose[@]}" up -d --wait --wait-timeout 80 --build db redis livekit sip api voice-agent peer
"${compose[@]}" exec -T api node /app/smoke.mjs call
test "$("${compose[@]}" exec -T db psql -U phone_assistant -Atc "SELECT count(*) FROM call_attempts WHERE state <> 'ended'")" = 0
peer_id=$("${compose[@]}" ps --all --quiet peer)
test "$(timeout 10 docker wait "$peer_id")" = 0
"${compose[@]}" logs peer
if [[ -n ${SMOKE_RU_PROFILE:-} ]]; then
  "${compose[@]}" logs voice-agent | awk '/"message": "voice_timing"/ || /"message":"voice_timing"/'
fi
