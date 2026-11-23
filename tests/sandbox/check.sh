#!/usr/bin/env bash
set -euo pipefail

COMPOSE_FILE="${COMPOSE_FILE:-compose.agents.yml}"
SERVICE="${AGENT_SERVICE:-agents}"
EXPECTED_UID="${EXPECTED_UID:-10001}"
EXPECTED_GID="${EXPECTED_GID:-10001}"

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

# 1. Non-root fixed UID/GID execution
uid="$(docker exec "$container_id" id -u)"
gid="$(docker exec "$container_id" id -g)"
uname="$(docker exec "$container_id" id -un)"
if [ "$uid" = "$EXPECTED_UID" ] && [ "$gid" = "$EXPECTED_GID" ] && [ "$uname" = "agent" ]; then
  pass "runs as fixed non-root user ($uname, uid=$uid, gid=$gid)"
else
  fail "expected non-root user 'agent' (${EXPECTED_UID}:${EXPECTED_GID}), got $uname (${uid}:${gid})"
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

if docker exec "$container_id" sh -c 'touch /etc/sbx-ro-test' >/dev/null 2>&1; then
  fail "root filesystem unexpectedly allowed write to /etc/sbx-ro-test"
else
  pass "root filesystem rejects writes at runtime"
fi

for writable_dir in /tmp /workspace /home/agent/.cache /home/agent/.agent-logins; do
  if docker exec "$container_id" sh -c 'f="$1/.sbx-rw-test-$$" && : > "$f" && rm -f "$f"' _ "$writable_dir" >/dev/null 2>&1; then
    pass "writable path available ($writable_dir)"
  else
    fail "expected writable path ($writable_dir)"
  fi
done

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

# 4. Allowed domain reachable via proxy; plain HTTP and non-443 CONNECT denied
allowed_code="$(docker exec "$container_id" curl -sS -o /dev/null -w '%{http_code}' --max-time 15 https://registry.npmjs.org/-/ping || true)"
if [ "$allowed_code" = "200" ]; then
  pass "allowed domain reachable via proxy (https://registry.npmjs.org/-/ping -> HTTP 200)"
else
  fail "allowed domain failed via proxy (https://registry.npmjs.org/-/ping -> HTTP ${allowed_code:-err})"
fi

plain_http_code="$(docker exec "$container_id" curl -s -o /dev/null -w '%{http_code}' --max-time 10 http://registry.npmjs.org/-/ping || true)"
if [ "$plain_http_code" = "403" ]; then
  pass "plain HTTP denied by proxy (http://registry.npmjs.org/-/ping -> HTTP 403)"
else
  fail "plain HTTP not denied with HTTP 403 (http://registry.npmjs.org/-/ping -> HTTP ${plain_http_code:-none})"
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

assert_proxy_denied "non-443 CONNECT port" "https://registry.npmjs.org:8443/"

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
assert_proxy_denied "IPv4-mapped IPv6 RFC1918" "https://[::ffff:10.255.255.1]/"
assert_proxy_denied "IPv4-mapped IPv6 loopback" "https://[::ffff:127.0.0.1]/"

# 8. Egress proxy hardening and post-DNS resolution blocking
proxy_id="$(docker compose -f "$COMPOSE_FILE" ps -q egress-proxy || true)"
if [ -n "$proxy_id" ]; then
  proxy_uid="$(docker exec "$proxy_id" id -u)"
  proxy_ro="$(docker inspect -f '{{.HostConfig.ReadonlyRootfs}}' "$proxy_id")"
  proxy_cap_drop="$(docker inspect -f '{{json .HostConfig.CapDrop}}' "$proxy_id")"
  proxy_sec_opt="$(docker inspect -f '{{json .HostConfig.SecurityOpt}}' "$proxy_id")"
  proxy_ports="$(docker inspect -f '{{json .HostConfig.PortBindings}}' "$proxy_id")"
  proxy_mounts="$(docker inspect -f '{{range .Mounts}}{{.Source}} {{.Destination}}{{"\n"}}{{end}}' "$proxy_id")"

  if [ "$proxy_uid" != "0" ] \
    && [ "$proxy_ro" = "true" ] \
    && printf '%s' "$proxy_cap_drop" | grep -q '"ALL"' \
    && printf '%s' "$proxy_sec_opt" | grep -q 'no-new-privileges:true' \
    && { [ "$proxy_ports" = "{}" ] || [ "$proxy_ports" = "null" ]; } \
    && ! printf '%s' "$proxy_mounts" | grep -q 'docker.sock'; then
    pass "egress-proxy hardened (non-root uid=$proxy_uid, read-only, CapDrop=ALL, no-new-privileges, no published host ports)"
  else
    fail "egress-proxy hardening check failed (uid=$proxy_uid ro=$proxy_ro cap=$proxy_cap_drop sec=$proxy_sec_opt ports=$proxy_ports)"
  fi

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
    --add-host chatgpt.com:172.16.0.1 \
    --add-host auth.openai.com:192.168.0.1 \
    --add-host api.openai.com:100.64.0.1 \
    --add-host github.com:127.0.0.1 \
    --add-host raw.githubusercontent.com:::1 \
    --add-host api.github.com:169.254.169.254 \
    --add-host claude.ai:fd00::1 \
    --add-host platform.claude.com:fe80::1 \
    --add-host registry.npmjs.org:1.1.1.1 \
    "$proxy_image" -f /etc/squid/squid.conf -NYC >/dev/null

  for _ in 1 2 3 4 5 6 7 8 9 10; do
    if docker exec "$dns_probe_name" /usr/sbin/squid -k check -f /etc/squid/squid.conf >/dev/null 2>&1; then
      break
    fi
    sleep 0.5
  done

  assert_proxy_denied "post-DNS allowlisted -> RFC1918 10/8" "https://api.anthropic.com/" "http://${dns_probe_name}:3128"
  assert_proxy_denied "post-DNS allowlisted -> RFC1918 172.16/12" "https://chatgpt.com/" "http://${dns_probe_name}:3128"
  assert_proxy_denied "post-DNS allowlisted -> RFC1918 192.168/16" "https://auth.openai.com/" "http://${dns_probe_name}:3128"
  assert_proxy_denied "post-DNS allowlisted -> CGNAT 100.64/10" "https://api.openai.com/" "http://${dns_probe_name}:3128"
  assert_proxy_denied "post-DNS allowlisted -> loopback 127/8" "https://github.com/" "http://${dns_probe_name}:3128"
  assert_proxy_denied "post-DNS allowlisted -> IPv6 loopback ::1" "https://raw.githubusercontent.com/" "http://${dns_probe_name}:3128"
  assert_proxy_denied "post-DNS allowlisted -> link-local 169.254/16" "https://api.github.com/" "http://${dns_probe_name}:3128"
  assert_proxy_denied "post-DNS allowlisted -> IPv6 ULA fc00::/7" "https://claude.ai/" "http://${dns_probe_name}:3128"
  assert_proxy_denied "post-DNS allowlisted -> IPv6 link-local fe80::/10" "https://platform.claude.com/" "http://${dns_probe_name}:3128"

  # Positive control: allowlisted domain mapped to a non-blocked public IP passes ACLs
  # (returns 503 on the internal-only probe network rather than 403).
  probe_public_code="$(docker exec "$container_id" curl -sg --proxy "http://${dns_probe_name}:3128" --noproxy '' -o /dev/null -w '%{http_connect}' --max-time 5 https://registry.npmjs.org/ || true)"
  if [ "$probe_public_code" != "403" ] && [ -n "$probe_public_code" ] && [ "$probe_public_code" != "000" ]; then
    pass "post-DNS probe control passes ACL for public IP (https://registry.npmjs.org/ -> proxy HTTP $probe_public_code)"
  else
    fail "post-DNS probe control failed (expected non-403 HTTP status, got ${probe_public_code:-none})"
  fi

  cleanup_dns_probe
  trap - EXIT
else
  fail "egress-proxy container not found for post-DNS check"
fi

# 9. Bubblewrap and pinned ACP CLIs executable inside hardened container
if bwrap_ver="$(docker exec "$container_id" bwrap --version 2>&1)"; then
  pass "bwrap available ($bwrap_ver)"
else
  fail "bwrap unavailable ($bwrap_ver)"
fi

for bin in claude-agent-acp codex-acp codex; do
  if bin_ver="$(docker exec "$container_id" "$bin" --version 2>&1)"; then
    pass "$bin executable ($bin_ver)"
  else
    fail "$bin failed --version ($bin_ver)"
  fi
done

printf '\nSummary: %d passed, %d failed\n' "$PASS" "$FAIL"
if [ "$FAIL" -ne 0 ]; then
  exit 1
fi
