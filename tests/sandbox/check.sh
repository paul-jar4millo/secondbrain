#!/usr/bin/env bash
set -euo pipefail

COMPOSE_FILE="${COMPOSE_FILE:-compose.agents.yml}"
SERVICE="${AGENT_SERVICE:-agents}"

PASS=0
FAIL=0

pass() {
  printf 'PASS: %s\n' "$1"
  PASS=$((PASS + 1))
}

fail() {
  printf 'FAIL: %s\n' "$1" >&2
  FAIL=$((FAIL + 1))
}

container_id="$(docker compose -f "$COMPOSE_FILE" ps -q "$SERVICE")"
if [ -z "$container_id" ]; then
  printf 'ERROR: service "%s" is not running (compose file: %s)\n' "$SERVICE" "$COMPOSE_FILE" >&2
  exit 1
fi

running="$(docker inspect -f '{{.State.Running}}' "$container_id")"
if [ "$running" != "true" ]; then
  printf 'ERROR: container %s is not running (state: %s)\n' "$container_id" "$running" >&2
  exit 1
fi

# 1. Non-root execution
uid="$(docker exec "$container_id" id -u)"
uname="$(docker exec "$container_id" id -un)"
if [ "$uid" != "0" ] && [ "$uname" = "agent" ]; then
  pass "runs as non-root user ($uname, uid=$uid)"
else
  fail "expected non-root user 'agent', got $uname (uid=$uid)"
fi

# 2. CPU, RAM, and PID limits via docker inspect
nano_cpus="$(docker inspect -f '{{.HostConfig.NanoCpus}}' "$container_id")"
memory="$(docker inspect -f '{{.HostConfig.Memory}}' "$container_id")"
pids_limit="$(docker inspect -f '{{.HostConfig.PidsLimit}}' "$container_id")"

if [ "${nano_cpus:-0}" -gt 0 ]; then
  pass "CPU limit set (NanoCpus=$nano_cpus)"
else
  fail "CPU limit not set (NanoCpus=${nano_cpus:-unset})"
fi

if [ "${memory:-0}" -gt 0 ]; then
  pass "RAM limit set (Memory=$memory bytes)"
else
  fail "RAM limit not set (Memory=${memory:-unset})"
fi

if [ "${pids_limit:-0}" -gt 0 ]; then
  pass "PIDs limit set (PidsLimit=$pids_limit)"
else
  fail "PIDs limit not set (PidsLimit=${pids_limit:-unset})"
fi

# 3. Rootfs, capabilities, privileges, mounts, and internal-only network
readonly_rootfs="$(docker inspect -f '{{.HostConfig.ReadonlyRootfs}}' "$container_id")"
if [ "$readonly_rootfs" = "true" ]; then
  pass "root filesystem is read-only"
else
  fail "root filesystem is not read-only (ReadonlyRootfs=$readonly_rootfs)"
fi

cap_drop="$(docker inspect -f '{{json .HostConfig.CapDrop}}' "$container_id")"
if printf '%s' "$cap_drop" | grep -q '"ALL"'; then
  pass "all Linux capabilities dropped (CapDrop=$cap_drop)"
else
  fail "expected CapDrop to include ALL, got $cap_drop"
fi

sec_opt="$(docker inspect -f '{{json .HostConfig.SecurityOpt}}' "$container_id")"
if printf '%s' "$sec_opt" | grep -q 'no-new-privileges:true'; then
  pass "no-new-privileges enabled"
else
  fail "expected no-new-privileges:true, got $sec_opt"
fi

network_mode="$(docker inspect -f '{{.HostConfig.NetworkMode}}' "$container_id")"
if [ "$network_mode" != "host" ]; then
  pass "not using host network (NetworkMode=$network_mode)"
else
  fail "container must not use host network"
fi

mounts="$(docker inspect -f '{{range .Mounts}}{{.Source}} {{.Destination}}{{"\n"}}{{end}}' "$container_id")"
if printf '%s' "$mounts" | grep -q 'docker.sock'; then
  fail "Docker socket is mounted into agents container"
else
  pass "no Docker socket mounted"
fi

attached_nets="$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{"\n"}}{{end}}' "$container_id")"
all_internal="true"
net_count=0
while IFS= read -r net_name; do
  [ -z "$net_name" ] && continue
  net_count=$((net_count + 1))
  is_internal="$(docker network inspect -f '{{.Internal}}' "$net_name")"
  if [ "$is_internal" != "true" ]; then
    all_internal="false"
    fail "attached network '$net_name' is not internal (Internal=$is_internal)"
  fi
done <<< "$attached_nets"

if [ "$net_count" -gt 0 ] && [ "$all_internal" = "true" ]; then
  pass "attached only to internal network(s) (count=$net_count)"
elif [ "$net_count" -eq 0 ]; then
  fail "no networks attached to agents container"
fi

# 4. Allowed domain reachable via proxy
allowed_code="$(docker exec "$container_id" curl -sS -o /dev/null -w '%{http_code}' --max-time 15 https://registry.npmjs.org/-/ping || true)"
if [ "$allowed_code" = "200" ]; then
  pass "allowed domain reachable via proxy (https://registry.npmjs.org/-/ping -> HTTP 200)"
else
  fail "allowed domain failed via proxy (https://registry.npmjs.org/-/ping -> HTTP ${allowed_code:-err})"
fi

# Helper: assert Squid denies an HTTPS CONNECT target with proxy status 403.
# Pass --noproxy '' so even loopback targets are forced through the proxy.
assert_proxy_denied() {
  local label="$1"
  local url="$2"
  local proxy="${3:-http://egress-proxy:3128}"
  local connect_code
  connect_code="$(docker exec "$container_id" curl -sg --proxy "$proxy" --noproxy '' -o /dev/null -w '%{http_connect}' --max-time 10 "$url" || true)"
  if [ "$connect_code" = "403" ]; then
    pass "$label denied by proxy ($url -> proxy HTTP 403)"
  else
    fail "$label not denied with HTTP 403 ($url -> proxy HTTP ${connect_code:-none})"
  fi
}

# 5. Non-allowlisted domain denied via proxy
assert_proxy_denied "non-allowlisted domain" "https://example.com/"

# 6. Direct egress without proxy fails
if docker exec "$container_id" curl -sS --noproxy '*' --connect-timeout 5 --max-time 10 -o /dev/null https://registry.npmjs.org/-/ping 2>/dev/null; then
  fail "direct egress without proxy unexpectedly succeeded (hostname)"
else
  pass "direct egress without proxy fails (hostname)"
fi

if docker exec "$container_id" curl -sS --noproxy '*' --connect-timeout 5 --max-time 10 -o /dev/null https://1.1.1.1/ 2>/dev/null; then
  fail "direct egress without proxy unexpectedly succeeded (direct IP)"
else
  pass "direct egress without proxy fails (direct IP)"
fi

# 7. Synthetic private / LAN / CGNAT (Tailscale) / loopback / IPv6 ULA & link-local IPs denied via proxy
assert_proxy_denied "synthetic RFC1918 10/8" "https://10.255.255.1/"
assert_proxy_denied "synthetic RFC1918 192.168/16" "https://192.168.0.1/"
assert_proxy_denied "synthetic RFC1918 172.16/12" "https://172.16.0.1/"
assert_proxy_denied "synthetic CGNAT/Tailscale 100.64/10" "https://100.64.0.1/"
assert_proxy_denied "loopback 127/8" "https://127.0.0.1/"
assert_proxy_denied "IPv6 loopback ::1" "https://[::1]/"
assert_proxy_denied "link-local 169.254/16" "https://169.254.169.254/"
assert_proxy_denied "synthetic IPv6 ULA fc00::/7" "https://[fd00::1]/"
assert_proxy_denied "synthetic IPv6 link-local fe80::/10" "https://[fe80::1]/"

# 8. Post-DNS resolution blocking: allowlisted domains resolving to private IPs are denied
proxy_id="$(docker compose -f "$COMPOSE_FILE" ps -q egress-proxy || true)"
if [ -n "$proxy_id" ]; then
  proxy_image="$(docker inspect -f '{{.Config.Image}}' "$proxy_id")"
  squid_conf_src="$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/etc/squid/squid.conf"}}{{.Source}}{{end}}{{end}}' "$proxy_id")"
  allowlist_src="$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/etc/squid/allowlist.txt"}}{{.Source}}{{end}}{{end}}' "$proxy_id")"
  internal_net="$(printf '%s\n' "$attached_nets" | head -n 1)"

  dns_probe_name="sbx-dns-probe-$$"
  cleanup_dns_probe() {
    docker rm -f "$dns_probe_name" >/dev/null 2>&1 || true
  }
  trap cleanup_dns_probe EXIT

  docker run -d --name "$dns_probe_name" \
    --network "$internal_net" \
    --user proxy \
    --entrypoint /usr/sbin/squid \
    --read-only \
    --cap-drop ALL \
    --security-opt no-new-privileges:true \
    --tmpfs /tmp:rw,noexec,nosuid,nodev,mode=1777,size=64m \
    --tmpfs /run:rw,noexec,nosuid,nodev,mode=1777,size=16m \
    --tmpfs /var/spool/squid:rw,noexec,nosuid,nodev,mode=1777,size=16m \
    --tmpfs /var/log/squid:rw,noexec,nosuid,nodev,mode=1777,size=16m \
    -v "${squid_conf_src}:/etc/squid/squid.conf:ro" \
    -v "${allowlist_src}:/etc/squid/allowlist.txt:ro" \
    --add-host api.anthropic.com:10.255.255.1 \
    --add-host api.openai.com:100.64.0.1 \
    --add-host claude.ai:fd00::1 \
    "$proxy_image" -f /etc/squid/squid.conf -NYC >/dev/null

  for _ in 1 2 3 4 5 6 7 8 9 10; do
    if docker exec "$dns_probe_name" /usr/sbin/squid -k check -f /etc/squid/squid.conf >/dev/null 2>&1; then
      break
    fi
    sleep 0.5
  done

  assert_proxy_denied "post-DNS allowlisted -> RFC1918 10/8" "https://api.anthropic.com/" "http://${dns_probe_name}:3128"
  assert_proxy_denied "post-DNS allowlisted -> CGNAT 100.64/10" "https://api.openai.com/" "http://${dns_probe_name}:3128"
  assert_proxy_denied "post-DNS allowlisted -> IPv6 ULA fc00::/7" "https://claude.ai/" "http://${dns_probe_name}:3128"
  cleanup_dns_probe
  trap - EXIT
else
  fail "egress-proxy container not found for post-DNS check"
fi

# 9. Bubblewrap and pinned ACP CLIs available
if bwrap_ver="$(docker exec "$container_id" bwrap --version 2>&1)"; then
  pass "bwrap available ($bwrap_ver)"
else
  fail "bwrap unavailable ($bwrap_ver)"
fi

for bin in claude-agent-acp codex-acp codex; do
  if bin_path="$(docker exec "$container_id" sh -c "command -v $bin" 2>&1)"; then
    pass "$bin available ($bin_path)"
  else
    fail "$bin missing from PATH"
  fi
done

printf '\nSummary: %d passed, %d failed\n' "$PASS" "$FAIL"
if [ "$FAIL" -ne 0 ]; then
  exit 1
fi
