#!/usr/bin/env bash
set -euo pipefail

scratch=$(mktemp -d)
project="secondbrain-smoke-${GITHUB_RUN_ID:-$$}"
cp compose.yml "$scratch/compose.yml"
cd "$scratch"

compose() {
  docker compose -p "$project" "$@"
}

cleanup() {
  status=$?
  if ((status != 0)); then compose logs server >&2 || true; fi
  compose down --volumes >/dev/null || true
  rm -rf -- "$scratch"
  exit "$status"
}
trap cleanup EXIT

token="$(openssl rand -hex 32)"
export SB_IMAGE=secondbrain-mcp:ci
export SB_BIND_ADDR=127.0.0.1
touch .env git-credentials
printf '[{"roleId":"smoke","token":"%s","scopes":["notes:read","notes:write","tasks:read","tasks:write","status:read"],"gitAuthor":{"name":"Compose Smoke","email":"smoke@example.invalid"}}]\n' "$token" >credentials.json
# The fixtures are disposable. The non-root container needs read access
# to file-backed Compose secrets on a rootful GitHub runner.
chmod 444 credentials.json git-credentials

compose config --quiet
compose up -d --no-build
wait_for_health() {
  for _ in {1..30}; do
    if curl --silent --fail --max-time 2 http://127.0.0.1:8787/healthz >/dev/null; then
      return
    fi
    sleep 1
  done
  return 1
}
wait_for_health
test "$(curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:8787/status)" = 401
test "$(compose exec -T server id -u)" = 1000

configure_client() {
  printf '%s\n' "$token" |
    compose exec -T server sh -c 'umask 077; cat > /tmp/sb-smoke.token'
}

sb() {
  compose exec -T -e SB_MCP_URL=http://127.0.0.1:8787/mcp \
    -e SB_MCP_TOKEN_FILE=/tmp/sb-smoke.token server \
    node dist/cli/main.js --json "$@"
}

# Calls one MCP tool over HTTP, as an agent does, and prints its result.
# Fails on a transport error and on a tool error.
mcp() {
  jq -cn --arg name "$1" --argjson arguments "$2" \
    '{jsonrpc: "2.0", id: 1, method: "tools/call", params: {name: $name, arguments: $arguments}}' |
    curl --silent --show-error --fail --max-time 30 http://127.0.0.1:8787/mcp \
      -H "authorization: Bearer $token" \
      -H "content-type: application/json" \
      -H "accept: application/json, text/event-stream" \
      -H "mcp-protocol-version: 2025-06-18" \
      --data-binary @- |
    jq -e '.result | select(.isError != true) | .structuredContent'
}

configure_client
sb status | jq -e '.overall == "ok" and .components.sqlite.state == "ok"'
mcp notes_write '{"path":"smoke.md","markdown":"A synthetic note\n","expectedHash":null}' | jq -e '.commitOid | length > 0'
mcp tasks_create '{"title":"Synthetic Compose task"}' | jq -e '.id > 0'

compose restart server
wait_for_health
configure_client
sb status | jq -e '.overall == "ok"'
mcp notes_read '{"path":"smoke.md"}' | jq -e '.markdown == "A synthetic note\n"'
mcp tasks_list '{}' | jq -e 'any(.items[]; .title == "Synthetic Compose task")'
