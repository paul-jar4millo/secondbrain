#!/usr/bin/env bash
# End-to-end check of a sandboxed agent run on a disposable Docker host.
#
# Builds both images and starts the combined stack (compose.yml,
# compose.agents.yml, deploy/agents/compose.server.yml) with synthetic
# secrets, an empty notes repository and a fake ACP agent. Creates a task over
# MCP, delegates it, and checks that the agent ran as the agent user inside
# the agents container and wrote a note through MCP. Then runs check.sh
# against the same stack and removes it with its volumes.
#
# Never run it against real data. Extra overlays (for example the AppArmor
# one) go in SB_E2E_EXTRA_COMPOSE, colon-separated.
set -euo pipefail
cd "$(dirname "$0")/../.."

if [ -e .env ]; then
  echo "e2e.sh writes its own .env; run it in a checkout without one" >&2
  exit 1
fi

export COMPOSE_PROJECT_NAME="${COMPOSE_PROJECT_NAME:-sbe2e}"
export COMPOSE_FILE="compose.yml:compose.agents.yml:deploy/agents/compose.server.yml:tests/sandbox/compose.e2e.yml${SB_E2E_EXTRA_COMPOSE:+:$SB_E2E_EXTRA_COMPOSE}"
SB_E2E_DIR="$(mktemp -d)"
export SB_E2E_DIR

cleanup() {
  docker compose down -v --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$SB_E2E_DIR" .env
}
trap cleanup EXIT

token() { head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'; }
owner_token="$(token)"
writer_token="$(token)"

mkdir -p "$SB_E2E_DIR/runner"
cat > "$SB_E2E_DIR/credentials.json" <<JSON
[
  {
    "roleId": "owner",
    "token": "$owner_token",
    "scopes": ["notes:read", "notes:write", "tasks:read", "tasks:write",
      "projects:read", "projects:write", "status:read", "notes:sync",
      "finance:read", "finance:write", "delegate:run", "runs:read"],
    "gitAuthor": { "name": "Owner", "email": "owner@example.invalid" }
  },
  {
    "roleId": "e2e-writer",
    "token": "$writer_token",
    "scopes": ["notes:read", "notes:write"],
    "gitAuthor": { "name": "E2E Writer", "email": "e2e-writer@example.invalid" }
  }
]
JSON
: > "$SB_E2E_DIR/git-credentials"
printf '%s\n' "$writer_token" > "$SB_E2E_DIR/runner/e2e-writer.token"
cat > "$SB_E2E_DIR/runner/profiles.json" <<'JSON'
{
  "e2e-writer": {
    "provider": "fake",
    "cwd": "/workspace/e2e-writer",
    "agentRef": "sandbox-fake-agent@1.0.0",
    "tokenFile": "/run/runner/e2e-writer.token",
    "permission": "allow"
  }
}
JSON
cat > "$SB_E2E_DIR/providers.json" <<'JSON'
{ "fake": { "command": "node", "args": ["/opt/fake-agent/agent.mjs"] } }
JSON
# Synthetic files only: the container users need to read them.
chmod 0755 "$SB_E2E_DIR" "$SB_E2E_DIR/runner"
chmod 0644 "$SB_E2E_DIR"/*.json "$SB_E2E_DIR/git-credentials" "$SB_E2E_DIR"/runner/*

cat > .env <<ENV
SB_CREDENTIALS_HOST_FILE=$SB_E2E_DIR/credentials.json
SB_GIT_CREDENTIALS_HOST_FILE=$SB_E2E_DIR/git-credentials
SB_RUNNER_HOST_DIR=$SB_E2E_DIR/runner
SB_E2E_DIR=$SB_E2E_DIR
ENV

echo "== build images"
docker compose build --quiet
echo "== initialize an empty notes repository"
docker compose run --rm --no-deps --entrypoint sh server -c \
  'git init -q -b main /notes && git -C /notes -c user.name=e2e -c user.email=e2e@example.invalid commit -q --allow-empty -m init'
echo "== start the combined stack"
docker compose up -d --wait

agents_host="$(docker compose exec -T agents hostname)"
server_host="$(docker compose exec -T server hostname)"
if [ "$agents_host" = "$server_host" ]; then
  echo "FAIL: agents and server share a hostname" >&2
  exit 1
fi

echo "== delegate a task over MCP"
docker compose exec -T \
  -e SB_E2E_OWNER_TOKEN="$owner_token" \
  -e SB_E2E_EXPECT="uid=10001 gid=10001 hostname=$agents_host cwd=/workspace/e2e-writer npm_cache=/home/agent/.cache/npm" \
  server node --input-type=module - < tests/sandbox/e2e-client.mjs
echo "PASS: the fake agent ran as 10001:10001 with the npm cache in the agents container ($agents_host, server is $server_host) and wrote sandbox-e2e.md through MCP"

echo "== check.sh against the combined stack"
bash tests/sandbox/check.sh
