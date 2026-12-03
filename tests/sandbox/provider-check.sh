#!/usr/bin/env bash
# Checks one provider overlay: builds its image stage and verifies the
# adapter, the providers.json entry, login volume isolation and that the
# egress proxy accepts its allowlist. Uses synthetic data only.
# Usage: bash tests/sandbox/provider-check.sh <provider>
set -euo pipefail

provider="${1:?usage: provider-check.sh <provider>}"
overlay="deploy/agents/providers/${provider}/compose.yml"
[ -f "$overlay" ] || { printf 'ERROR: no overlay at %s\n' "$overlay" >&2; exit 1; }

export COMPOSE_PROJECT_NAME="${COMPOSE_PROJECT_NAME:-sbprovider}"
export COMPOSE_FILE="compose.agents.yml:${overlay}"
AGENT_USER="10001:10001"
login_dir="/home/agent/.agent-logins/${provider}"

PASS=0
FAIL=0
pass() { printf 'PASS: %s\n' "$1"; PASS=$((PASS + 1)); }
fail() { printf 'FAIL: %s\n' "$1" >&2; FAIL=$((FAIL + 1)); }

volume="sbx-synth-${provider}-$$"
trap 'docker volume rm -f "$volume" >/dev/null 2>&1 || true' EXIT

docker compose build --quiet agents
config="$(docker compose config --format json)"
image="$(printf '%s' "$config" | jq -r '.services.agents.image')"
proxy_image="$(printf '%s' "$config" | jq -r '.services["egress-proxy"].image')"

# The adapter named by the providers.json entry runs as the agent user.
entry="$(docker run --rm --entrypoint node "$image" -e '
const providers = require("/etc/secondbrain/providers.json");
const entry = providers[process.argv[1]];
if (!entry) process.exit(1);
const words = [entry.command, ...(entry.args ?? [])];
console.log(words[0] === "env" ? words.find((w) => !w.includes("=") && w !== "env") : words[0]);
' "$provider" 2>/dev/null || true)"
if [ -n "$entry" ]; then
  pass "providers.json has an entry for $provider (adapter: $entry)"
  if version="$(docker run --rm --user "$AGENT_USER" --read-only --tmpfs /tmp \
    --tmpfs /home/agent/.cache:uid=10001,gid=10001,mode=0700 \
    --tmpfs /home/agent/.config:uid=10001,gid=10001,mode=0700 \
    --entrypoint "$entry" "$image" --version 2>&1)"; then
    pass "$entry runs as the agent user ($version)"
  else
    fail "$entry failed --version ($version)"
  fi
else
  fail "providers.json has no entry for $provider"
fi

# The login mountpoint is private to the agent user, writable only through
# the provider's volume, and empty when no volume is mounted.
docker volume create "$volume" >/dev/null
mounted="$(docker run --rm --user "$AGENT_USER" --read-only --cap-drop ALL \
  --security-opt no-new-privileges:true \
  -v "${volume}:${login_dir}" --entrypoint sh "$image" -c '
    stat -c "MODE=%u:%g %a" "$1"
    printf "{\"token\":\"synthetic\"}\n" > "$1/synth.json" && echo "RW_OK"
    touch /home/agent/.agent-logins/escape 2>/dev/null && echo "PARENT_WRITE_LEAK" || echo "PARENT_RO_OK"
  ' _ "$login_dir" 2>&1 || true)"
unmounted="$(docker run --rm --user "$AGENT_USER" --read-only --cap-drop ALL \
  --security-opt no-new-privileges:true --entrypoint sh "$image" -c '
    touch "$1/escape" 2>/dev/null && echo "WRITE_LEAK" || echo "RO_OK"
    [ -z "$(ls -A "$1")" ] && echo "EMPTY_OK" || echo "READ_LEAK"
  ' _ "$login_dir" 2>&1 || true)"
if printf '%s' "$mounted" | grep -q 'MODE=10001:10001 700' \
  && printf '%s' "$mounted" | grep -q 'RW_OK' \
  && printf '%s' "$mounted" | grep -q 'PARENT_RO_OK' \
  && printf '%s' "$unmounted" | grep -q 'RO_OK' \
  && printf '%s' "$unmounted" | grep -q 'EMPTY_OK'; then
  pass "login volume isolated ($login_dir: private and writable when mounted, empty and read-only otherwise)"
else
  fail "login volume isolation failed (mounted='$mounted', unmounted='$unmounted')"
fi

# The egress proxy accepts the base allowlist plus this provider's list.
allowlist="deploy/agents/providers/${provider}/allowlist.txt"
if docker run --rm --read-only --user proxy --tmpfs /tmp --tmpfs /run \
  --tmpfs /var/log/squid --tmpfs /var/spool/squid --entrypoint /usr/sbin/squid \
  -v "$PWD/deploy/agents/squid.conf:/etc/squid/squid.conf:ro" \
  -v "$PWD/deploy/agents/allowlist.txt:/etc/squid/allowlist.txt:ro" \
  -v "$PWD/${allowlist}:/etc/squid/provider-allowlist.txt:ro" \
  "$proxy_image" -k parse -f /etc/squid/squid.conf >/dev/null 2>&1; then
  pass "egress proxy parses the base allowlist plus $allowlist"
else
  fail "egress proxy rejects the configuration with $allowlist"
fi

printf '\n%d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
