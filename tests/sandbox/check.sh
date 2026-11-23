#!/usr/bin/env bash
set -euo pipefail

export COMPOSE_FILE="${COMPOSE_FILE:-compose.agents.yml}"
SERVICE="${AGENT_SERVICE:-agents}"
EXPECTED_UID="${EXPECTED_UID:-10001}"
EXPECTED_GID="${EXPECTED_GID:-10001}"
# The container starts as root to drop privileges; agent-side checks run as the agent user.
AGENT_USER="${EXPECTED_UID}:${EXPECTED_GID}"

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

CLEANUP_CONTAINERS=()
CLEANUP_VOLUMES=()
CLEANUP_FILES=()

cleanup() {
  local item
  for item in "${CLEANUP_CONTAINERS[@]:-}"; do
    [ -n "$item" ] && docker rm -f "$item" >/dev/null 2>&1 || true
  done
  for item in "${CLEANUP_VOLUMES[@]:-}"; do
    [ -n "$item" ] && docker volume rm -f "$item" >/dev/null 2>&1 || true
  done
  for item in "${CLEANUP_FILES[@]:-}"; do
    [ -n "$item" ] && rm -f "$item" >/dev/null 2>&1 || true
  done
}
trap cleanup EXIT

container_id="$(docker compose ps -q "$SERVICE")"
if [ -z "$container_id" ]; then
  printf 'ERROR: service "%s" is not running (COMPOSE_FILE=%s)\n' "$SERVICE" "$COMPOSE_FILE" >&2
  exit 1
fi

running="$(docker inspect -f '{{.State.Running}}' "$container_id")"
if [ "$running" != "true" ]; then
  printf 'ERROR: container %s is not running (state: %s)\n' "$container_id" "$running" >&2
  exit 1
fi

agent_image="$(docker inspect -f '{{.Config.Image}}' "$container_id")"
proxy_id="$(docker compose ps -q egress-proxy || true)"

# 1. Fixed non-root identities: apart from the init (PID 1), every process runs
# as the worker (10002:10003, no capability), the launcher (10004:10004, only
# CAP_SETUID, CAP_SETGID and CAP_KILL) or an agent (10001:10001, no
# capability). Real, effective, saved and filesystem IDs must all match.
# Agent-side checks below run as the agent user, like every agent process.
proc_table="$(docker exec -u "$AGENT_USER" "$container_id" node -e '
const fs = require("fs");
// Skip this scan itself; its command line is the script above.
const pids = fs.readdirSync("/proc").filter((name) => /^\d+$/.test(name) && name !== String(process.pid));
for (const pid of pids) {
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
    const field = (name) => status.split("\n").find((line) => line.startsWith(`${name}:`)).split(/\s+/).slice(1).filter(Boolean).join(",");
    const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/[\s\0]+/g, " ").trim();
    console.log([pid, field("Uid"), field("Gid"), field("CapPrm"), field("CapEff"), field("CapAmb"), cmd].join(" "));
  } catch {}
}' 2>/dev/null || true)"
no_caps="0000000000000000"
# CAP_KILL (5), CAP_SETGID (6) and CAP_SETUID (7).
launcher_caps="00000000000000e0"
ids() { printf '%s,%s,%s,%s' "$1" "$1" "$1" "$1"; }
worker_ids="$(printf '%s\n' "$proc_table" | awk '/worker\.js serve/ {print $2 ":" $3 ":" $4 ":" $5 ":" $6; exit}')"
launcher_ids="$(printf '%s\n' "$proc_table" | awk '/worker\.js launch/ {print $2 ":" $3 ":" $4 ":" $5 ":" $6; exit}')"
if [ "$worker_ids" = "$(ids 10002):$(ids 10003):$no_caps:$no_caps:$no_caps" ]; then
  pass "worker runs as 10002:10003 (real, effective, saved, fs) without capabilities"
else
  fail "expected the worker as 10002:10003 without capabilities, got '${worker_ids:-missing}'"
fi
if [ "$launcher_ids" = "$(ids 10004):$(ids 10004):$launcher_caps:$launcher_caps:$launcher_caps" ]; then
  pass "agent launcher runs as 10004:10004, apart from agents, with only CAP_SETUID, CAP_SETGID and CAP_KILL"
else
  fail "expected the agent launcher as 10004:10004 with capabilities $launcher_caps, got '${launcher_ids:-missing}'"
fi
privileged="$(printf '%s\n' "$proc_table" | awk -v none="$no_caps" -v launch="$launcher_caps" \
  -v agent="$(ids "$EXPECTED_UID"):$(ids "$EXPECTED_GID")" \
  -v worker="$(ids 10002):$(ids 10003)" -v launcher="$(ids 10004):$(ids 10004)" '
  NF && $1 != 1 {
    who = $2 ":" $3
    if ((who == agent || who == worker) && $4 == none && $5 == none && $6 == none) next
    if (who == launcher && $4 == launch && $5 == launch && $6 == launch && /worker\.js launch/) next
    print
  }')"
if [ -n "$proc_table" ] && [ -z "$privileged" ]; then
  pass "no process other than the init and the launcher keeps root or a capability"
else
  fail "unexpected privileged processes: ${privileged:-process table unreadable}"
fi
launcher_pid="$(printf '%s\n' "$proc_table" | awk '/worker\.js launch/ {print $1; exit}')"
signal_out="$(docker exec -u "$AGENT_USER" "$container_id" sh -c '
  kill -0 "$1" 2>/dev/null && echo SIGNAL_LEAK || echo SIGNAL_DENIED
  kill -STOP "$1" 2>/dev/null && { kill -CONT "$1"; echo STOP_LEAK; } || echo STOP_DENIED
  cat "/proc/$1/environ" >/dev/null 2>&1 && echo ENVIRON_LEAK || echo ENVIRON_DENIED
' _ "${launcher_pid:-0}" 2>&1 || true)"
if [ -n "$launcher_pid" ] && [ "$(printf '%s' "$signal_out" | paste -sd ' ')" = "SIGNAL_DENIED STOP_DENIED ENVIRON_DENIED" ]; then
  pass "the agent user cannot signal, stop or inspect the launcher"
else
  fail "the agent user reached the launcher (pid ${launcher_pid:-missing}): $signal_out"
fi
for mode in serve launch; do
  cmdline="$(printf '%s\n' "$proc_table" | awk -v mode="worker\.js $mode" '$0 ~ mode {for (i = 7; i <= NF; i++) printf "%s ", $i; exit}')"
  if printf '%s' "$cmdline" | grep -q -- '--disable-sigusr1' && ! printf '%s' "$cmdline" | grep -q -- '--inspect'; then
    pass "worker.js $mode runs without a SIGUSR1 inspector handler"
  else
    fail "worker.js $mode may open an inspector (command line: ${cmdline:-missing})"
  fi
done
uid="$(docker exec -u "$AGENT_USER" "$container_id" id -u)"
gid="$(docker exec -u "$AGENT_USER" "$container_id" id -g)"
uname="$(docker exec -u "$AGENT_USER" "$container_id" id -un)"
if [ "$uid" = "$EXPECTED_UID" ] && [ "$gid" = "$EXPECTED_GID" ] && [ "$uname" = "agent" ]; then
  pass "agent user is fixed and non-root ($uname, uid=$uid, gid=$gid)"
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

# 3. Rootfs, capabilities, seccomp/privileges, IPv6, mounts, and internal isolated network
readonly_rootfs="$(docker inspect -f '{{.HostConfig.ReadonlyRootfs}}' "$container_id")"
if [ "$readonly_rootfs" = "true" ]; then
  pass "root filesystem is read-only"
else
  fail "root filesystem is not read-only (ReadonlyRootfs=$readonly_rootfs)"
fi

if docker exec -u "$AGENT_USER" "$container_id" sh -c 'touch /etc/sbx-ro-test' >/dev/null 2>&1; then
  fail "root filesystem unexpectedly allowed write to /etc/sbx-ro-test"
else
  pass "root filesystem rejects writes at runtime"
fi

for writable_dir in /tmp /workspace /home/agent/.cache /home/agent/.config; do
  if docker exec -u "$AGENT_USER" "$container_id" sh -c 'f="$1/.sbx-rw-test-$$" && : > "$f" && rm -f "$f"' _ "$writable_dir" >/dev/null 2>&1; then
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

cap_add="$(docker inspect -f '{{range .HostConfig.CapAdd}}{{.}}{{"\n"}}{{end}}' "$container_id" | sed 's/^CAP_//' | grep . | sort | paste -sd ' ')"
if [ "$cap_add" = "KILL SETGID SETUID" ]; then
  pass "only SETUID, SETGID and KILL added back for the launcher (CapAdd=$cap_add)"
else
  fail "expected CapAdd to be exactly KILL, SETGID and SETUID, got '$cap_add'"
fi

sec_opt="$(docker inspect -f '{{json .HostConfig.SecurityOpt}}' "$container_id")"
if printf '%s' "$sec_opt" | grep -q 'no-new-privileges:true'; then
  pass "no-new-privileges enabled"
else
  fail "expected no-new-privileges:true, got $sec_opt"
fi

if printf '%s' "$sec_opt" | grep -q 'seccomp=unconfined'; then
  fail "seccomp must not be unconfined"
elif printf '%s' "$sec_opt" | grep -q 'seccomp={'; then
  pass "custom narrow seccomp profile active (not unconfined)"
else
  fail "expected custom seccomp profile in SecurityOpt, got $sec_opt"
fi

if printf '%s' "$sec_opt" | grep -q 'apparmor=unconfined'; then
  fail "AppArmor must not be unconfined"
else
  pass "AppArmor not unconfined"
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

ipv6_addrs="$(docker exec -u "$AGENT_USER" "$container_id" sh -c 'cat /proc/net/if_inet6 2>/dev/null || true')"
if [ -z "$ipv6_addrs" ]; then
  pass "IPv6 disabled inside agents container"
else
  fail "expected IPv6 disabled inside agents container, found: $ipv6_addrs"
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

internal_net="$(printf '%s\n' "$attached_nets" | head -n 1)"
internal_net_id="$(docker network inspect -f '{{.Id}}' "$internal_net")"
internal_ipv6="$(docker network inspect -f '{{.EnableIPv6}}' "$internal_net")"
internal_inhibit="$(docker network inspect -f '{{index .Options "com.docker.network.bridge.inhibit_ipv4"}}' "$internal_net")"
internal_masq="$(docker network inspect -f '{{index .Options "com.docker.network.bridge.enable_ip_masquerade"}}' "$internal_net")"

if [ "$internal_ipv6" = "false" ] && [ "$internal_inhibit" = "true" ] && [ "$internal_masq" = "false" ]; then
  pass "internal network hardened (EnableIPv6=false, inhibit_ipv4=true, enable_ip_masquerade=false)"
else
  fail "internal network options mismatch (EnableIPv6=$internal_ipv6 inhibit_ipv4=$internal_inhibit masq=$internal_masq)"
fi

if command -v ip >/dev/null 2>&1; then
  br_if="br-${internal_net_id:0:12}"
  if ip link show "$br_if" >/dev/null 2>&1; then
    br_ipv4="$(ip -4 addr show dev "$br_if" | grep 'inet ' || true)"
    if [ -z "$br_ipv4" ]; then
      pass "host bridge $br_if has no IPv4 gateway address assigned"
    else
      fail "host bridge $br_if unexpectedly has IPv4 address: $br_ipv4"
    fi
  fi
fi

# Locate egress-proxy's external network for positive controls
egress_net=""
if [ -n "$proxy_id" ]; then
  proxy_nets="$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{"\n"}}{{end}}' "$proxy_id")"
  while IFS= read -r net_name; do
    [ -z "$net_name" ] && continue
    if [ "$net_name" != "$internal_net" ]; then
      egress_net="$net_name"
      break
    fi
  done <<< "$proxy_nets"
fi

# 4. Synthetic host listener isolation (with positive control on agents-egress)
agent_ip="$(docker inspect -f "{{with index .NetworkSettings.Networks \"$internal_net\"}}{{.IPAddress}}{{end}}" "$container_id")"
internal_gw="$(docker network inspect -f '{{(index .IPAM.Config 0).Gateway}}' "$internal_net" 2>/dev/null || true)"
internal_subnet="$(docker network inspect -f '{{(index .IPAM.Config 0).Subnet}}' "$internal_net" 2>/dev/null || true)"
if [ -z "$internal_gw" ] && [ -n "$internal_subnet" ]; then
  internal_gw="$(printf '%s' "$internal_subnet" | sed -E 's|^([0-9]+\.[0-9]+\.[0-9]+)\.[0-9]+/.*$|\1.1|')"
fi

host_listener_name="sbx-host-listener-$$"
CLEANUP_CONTAINERS+=("$host_listener_name")
docker run -d --name "$host_listener_name" --network host --entrypoint node "$agent_image" -e '
const net = require("net");
const srv = net.createServer((sock) => {
  console.log("CONN=" + sock.remoteAddress);
  sock.end("HOST_LISTENER_OK\n");
});
srv.listen(0, "0.0.0.0", () => {
  console.log("PORT=" + srv.address().port);
});
' >/dev/null

host_port=""
for _ in 1 2 3 4 5 6 7 8 9 10; do
  host_port="$(docker logs "$host_listener_name" 2>/dev/null | sed -n 's/^PORT=//p' | head -n 1 || true)"
  [ -n "$host_port" ] && break
  sleep 0.3
done

if [ -n "$host_port" ]; then
  egress_gw=""
  if [ -n "$egress_net" ]; then
    egress_gw="$(docker network inspect -f '{{(index .IPAM.Config 0).Gateway}}' "$egress_net" 2>/dev/null || true)"
  fi

  # Positive control: verify synthetic host listener is actually reachable from a non-isolated bridge
  if [ -n "$egress_net" ] && [ -n "$egress_gw" ]; then
    pos_out="$(docker run --rm --network "$egress_net" --entrypoint node "$agent_image" -e '
const net = require("net");
const s = net.connect({ host: process.argv[1], port: Number(process.argv[2]), timeout: 3000 });
let data = "";
s.on("data", (d) => { data += d.toString(); });
s.on("end", () => { process.stdout.write(data.trim()); process.exit(0); });
s.on("error", () => process.exit(1));
s.on("timeout", () => { s.destroy(); process.exit(1); });
' "$egress_gw" "$host_port" 2>/dev/null || true)"
    if [ "$pos_out" = "HOST_LISTENER_OK" ]; then
      pass "synthetic host listener positive control reachable via non-isolated bridge ($egress_gw:$host_port)"
    else
      fail "synthetic host listener positive control failed ($egress_gw:$host_port -> '${pos_out:-none}')"
    fi
  fi

  # Negative tests: agents container must not reach host listener on internal gateway, egress gateway, or common ports
  tcp_connect_from_agent() {
    local target_host="$1"
    local target_port="$2"
    docker exec -u "$AGENT_USER" "$container_id" node -e '
const net = require("net");
const s = net.connect({ host: process.argv[1], port: Number(process.argv[2]), timeout: 1500 });
s.on("connect", () => { s.destroy(); process.exit(0); });
s.on("error", () => process.exit(1));
s.on("timeout", () => { s.destroy(); process.exit(1); });
' "$target_host" "$target_port" >/dev/null 2>&1
  }

  if [ -n "$internal_gw" ]; then
    if tcp_connect_from_agent "$internal_gw" "$host_port"; then
      fail "agents container unexpectedly reached synthetic host listener via internal gateway ($internal_gw:$host_port)"
    else
      pass "synthetic host listener unreachable via internal gateway ($internal_gw:$host_port)"
    fi

    gw_common_ok="true"
    for port in 22 80 443 3128; do
      if tcp_connect_from_agent "$internal_gw" "$port"; then
        gw_common_ok="false"
        fail "agents container unexpectedly connected to internal gateway port ($internal_gw:$port)"
      fi
    done
    if [ "$gw_common_ok" = "true" ]; then
      pass "internal gateway common ports unreachable from agents ($internal_gw:22,80,443,3128)"
    fi
  fi

  if [ -n "$egress_gw" ]; then
    if tcp_connect_from_agent "$egress_gw" "$host_port"; then
      fail "agents container unexpectedly reached synthetic host listener via egress gateway ($egress_gw:$host_port)"
    else
      pass "synthetic host listener unreachable via egress bridge gateway ($egress_gw:$host_port)"
    fi
  fi

  if [ -n "$agent_ip" ] && docker logs "$host_listener_name" 2>/dev/null | grep -Fq "CONN=${agent_ip}"; then
    fail "synthetic host listener logged connection from agents IP ($agent_ip)"
  else
    pass "synthetic host listener observed zero connections from agents container"
  fi
else
  fail "failed to start synthetic host listener"
fi

# 5. Agent-side DNS boundary (proxy-only resolution + disposable UDP/TCP DNS observer)
agent_dns="$(docker inspect -f '{{json .HostConfig.Dns}}' "$container_id")"
agent_dns_search="$(docker inspect -f '{{json .HostConfig.DnsSearch}}' "$container_id")"
if printf '%s' "$agent_dns" | grep -q '"192.0.2.1"' && printf '%s' "$agent_dns_search" | grep -q '"\."'; then
  pass "agents container overrides DNS to unroutable placeholder (dns=$agent_dns, dns_search=$agent_dns_search)"
else
  fail "expected dns=[\"192.0.2.1\"] and dns_search=[\".\"], got dns=$agent_dns search=$agent_dns_search"
fi

if docker exec -u "$AGENT_USER" "$container_id" getent hosts egress-proxy >/dev/null 2>&1; then
  pass "Docker service-name lookup still works inside agents (egress-proxy)"
else
  fail "Docker service-name lookup failed for egress-proxy inside agents"
fi

if docker exec -u "$AGENT_USER" "$container_id" sh -c 'grep -q "^search " /etc/resolv.conf' 2>/dev/null; then
  fail "host DNS search domain leaked into agents /etc/resolv.conf"
else
  pass "no host DNS search domain leaked into agents /etc/resolv.conf"
fi

if [ -n "$egress_net" ]; then
  dns_obs_name="sbx-dns-observer-$$"
  CLEANUP_CONTAINERS+=("$dns_obs_name")
  docker run -d --name "$dns_obs_name" \
    --network "$egress_net" \
    --user 0:0 \
    --cap-drop ALL \
    --cap-add NET_BIND_SERVICE \
    --read-only \
    --entrypoint node \
    "$agent_image" -e '
const dgram = require("dgram");
const net = require("net");

function parseQname(buf) {
  let off = 12;
  const labels = [];
  while (off < buf.length) {
    const len = buf[off++];
    if (len === 0) break;
    labels.push(buf.subarray(off, off + len).toString("ascii"));
    off += len;
  }
  return { qname: labels.join(".").toLowerCase(), end: off + 4 };
}

function makeNxdomain(req) {
  const { end } = parseQname(req);
  const resp = Buffer.alloc(Math.max(12, Math.min(end, req.length)));
  req.copy(resp, 0, 0, resp.length);
  resp[2] = 0x81;
  resp[3] = 0x83; // NXDOMAIN
  resp.writeUInt16BE(0, 6);
  resp.writeUInt16BE(0, 8);
  resp.writeUInt16BE(0, 10);
  return resp;
}

const udp = dgram.createSocket("udp4");
udp.on("message", (msg, rinfo) => {
  const { qname } = parseQname(msg);
  console.log("QUERY:udp:" + qname);
  udp.send(makeNxdomain(msg), rinfo.port, rinfo.address);
});
udp.bind(53, "0.0.0.0", () => console.log("READY:udp"));

const tcp = net.createServer((sock) => {
  let buf = Buffer.alloc(0);
  sock.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const len = buf.readUInt16BE(0);
      if (buf.length < 2 + len) break;
      const msg = buf.subarray(2, 2 + len);
      buf = buf.subarray(2 + len);
      const { qname } = parseQname(msg);
      console.log("QUERY:tcp:" + qname);
      const resp = makeNxdomain(msg);
      const framed = Buffer.alloc(2 + resp.length);
      framed.writeUInt16BE(resp.length, 0);
      resp.copy(framed, 2);
      sock.write(framed);
    }
  });
});
tcp.listen(53, "0.0.0.0", () => console.log("READY:tcp"));
' >/dev/null

  for _ in 1 2 3 4 5 6 7 8 9 10; do
    obs_logs="$(docker logs "$dns_obs_name" 2>/dev/null || true)"
    if printf '%s' "$obs_logs" | grep -q 'READY:udp' && printf '%s' "$obs_logs" | grep -q 'READY:tcp'; then
      break
    fi
    sleep 0.3
  done

  dns_obs_ip="$(docker inspect -f "{{with index .NetworkSettings.Networks \"$egress_net\"}}{{.IPAddress}}{{end}}" "$dns_obs_name")"
  dns_query_js='
const dgram = require("dgram");
const net = require("net");
const [host, name, proto] = process.argv.slice(1);
const labels = name.split(".").flatMap((l) => [l.length, ...Buffer.from(l, "ascii")]);
const pkt = Buffer.from([0x12, 0x34, 0x01, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, ...labels, 0x00, 0x00, 0x01, 0x00, 0x01]);
if (proto === "udp") {
  const s = dgram.createSocket("udp4");
  const t = setTimeout(() => { s.close(); process.exit(1); }, 1500);
  s.on("message", () => { clearTimeout(t); s.close(); process.exit(0); });
  s.on("error", () => { clearTimeout(t); s.close(); process.exit(1); });
  s.send(pkt, 53, host);
} else {
  const s = net.connect({ host, port: 53, timeout: 1500 }, () => {
    const framed = Buffer.alloc(2 + pkt.length);
    framed.writeUInt16BE(pkt.length, 0);
    pkt.copy(framed, 2);
    s.write(framed);
  });
  s.on("data", () => { s.destroy(); process.exit(0); });
  s.on("error", () => process.exit(1));
  s.on("timeout", () => { s.destroy(); process.exit(1); });
}
'
  pos_udp_q="pos-udp-$$.test"
  pos_tcp_q="pos-tcp-$$.test"
  docker run --rm --network "$egress_net" --entrypoint node "$agent_image" -e "$dns_query_js" "$dns_obs_ip" "$pos_udp_q" udp >/dev/null 2>&1 || true
  docker run --rm --network "$egress_net" --entrypoint node "$agent_image" -e "$dns_query_js" "$dns_obs_ip" "$pos_tcp_q" tcp >/dev/null 2>&1 || true
  obs_logs="$(docker logs "$dns_obs_name" 2>/dev/null || true)"
  if printf '%s' "$obs_logs" | grep -Fq "QUERY:udp:${pos_udp_q}" && printf '%s' "$obs_logs" | grep -Fq "QUERY:tcp:${pos_tcp_q}"; then
    pass "disposable UDP/TCP DNS observer positive control captured external queries"
  else
    fail "disposable UDP/TCP DNS observer positive control failed (logs: $obs_logs)"
  fi

  # Negative test 1: running agents container (system resolver + direct UDP/TCP to external observer)
  agent_sys_q="agents-sys-$$.example"
  agent_dir_q="agents-dir-$$.example"
  if docker exec -u "$AGENT_USER" "$container_id" getent hosts "$agent_sys_q" >/dev/null 2>&1; then
    fail "agents container unexpectedly resolved external name ($agent_sys_q)"
  else
    pass "agents system resolver cannot resolve external hostname ($agent_sys_q)"
  fi
  docker exec -u "$AGENT_USER" "$container_id" node -e "$dns_query_js" "$dns_obs_ip" "$agent_dir_q" udp >/dev/null 2>&1 || true
  docker exec -u "$AGENT_USER" "$container_id" node -e "$dns_query_js" "$dns_obs_ip" "$agent_dir_q" tcp >/dev/null 2>&1 || true

  # Negative test 2: worst-case Engine forwarding check (internal-only container pointed directly at external DNS observer)
  eng_udp_q="engine-udp-$$.example"
  eng_tcp_q="engine-tcp-$$.example"
  eng_probe_out="$(docker run --rm --network "$internal_net" --dns "$dns_obs_ip" --dns-search . --entrypoint sh "$agent_image" -c '
    getent hosts egress-proxy >/dev/null 2>&1 && echo "SVC_OK" || echo "SVC_FAIL"
    getent hosts "$1" >/dev/null 2>&1 && echo "UDP_LEAK" || echo "UDP_BLOCKED"
    node -e "$3" 127.0.0.11 "$2" tcp >/dev/null 2>&1 && echo "TCP_LEAK" || echo "TCP_BLOCKED"
  ' _ "$eng_udp_q" "$eng_tcp_q" "$dns_query_js" 2>/dev/null || true)"

  obs_logs="$(docker logs "$dns_obs_name" 2>/dev/null || true)"
  if printf '%s' "$eng_probe_out" | grep -q 'SVC_OK' \
    && printf '%s' "$eng_probe_out" | grep -q 'UDP_BLOCKED' \
    && ! printf '%s' "$obs_logs" | grep -Fq "$agent_sys_q" \
    && ! printf '%s' "$obs_logs" | grep -Fq "$agent_dir_q" \
    && ! printf '%s' "$obs_logs" | grep -Fq "$eng_udp_q" \
    && ! printf '%s' "$obs_logs" | grep -Fq "$eng_tcp_q"; then
    pass "Docker Engine suppresses external UDP/TCP DNS forwarding on internal network while service lookup works"
  else
    fail "external DNS leak or service-lookup failure (probe='$eng_probe_out', observer='$obs_logs')"
  fi
fi

# 6. Allowed domain reachable via proxy; plain HTTP, non-443 CONNECT, unlisted, and removed hosts denied
allowed_code="$(docker exec -u "$AGENT_USER" "$container_id" curl -sS -o /dev/null -w '%{http_code}' --max-time 15 https://registry.npmjs.org/-/ping || true)"
if [ "$allowed_code" = "200" ]; then
  pass "allowed domain reachable via proxy (https://registry.npmjs.org/-/ping -> HTTP 200)"
else
  fail "allowed domain failed via proxy (https://registry.npmjs.org/-/ping -> HTTP ${allowed_code:-err})"
fi

plain_http_code="$(docker exec -u "$AGENT_USER" "$container_id" curl -s -o /dev/null -w '%{http_code}' --max-time 10 http://registry.npmjs.org/-/ping || true)"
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
  connect_code="$(docker exec -u "$AGENT_USER" "$container_id" curl -sg --proxy "$proxy" --noproxy '' -o /dev/null -w '%{http_connect}' --max-time 10 "$url" || true)"
  if [ "$connect_code" = "403" ]; then
    pass "$label denied by proxy ($url -> proxy HTTP 403)"
  else
    fail "$label not denied with HTTP 403 ($url -> proxy HTTP ${connect_code:-none})"
  fi
}

assert_proxy_denied "non-443 CONNECT port" "https://registry.npmjs.org:8443/"
assert_proxy_denied "non-allowlisted domain" "https://example.com/"
assert_proxy_denied "removed user-content host raw.githubusercontent.com" "https://raw.githubusercontent.com/"
assert_proxy_denied "removed blob host objects.githubusercontent.com" "https://objects.githubusercontent.com/"

# Direct egress without proxy fails
if docker exec -u "$AGENT_USER" "$container_id" curl -sS --noproxy '*' --connect-timeout 5 --max-time 10 -o /dev/null https://registry.npmjs.org/-/ping 2>/dev/null; then
  fail "direct egress without proxy unexpectedly succeeded (hostname)"
else
  pass "direct egress without proxy fails (hostname)"
fi

if docker exec -u "$AGENT_USER" "$container_id" curl -sS --noproxy '*' --connect-timeout 5 --max-time 10 -o /dev/null https://1.1.1.1/ 2>/dev/null; then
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

# 8. Egress proxy hardening, interface ingress restriction, and live disposable DNS post-DNS / mixed A+AAAA blocking
if [ -n "$proxy_id" ]; then
  proxy_uid="$(docker exec "$proxy_id" id -u)"
  proxy_ro="$(docker inspect -f '{{.HostConfig.ReadonlyRootfs}}' "$proxy_id")"
  proxy_cap_drop="$(docker inspect -f '{{json .HostConfig.CapDrop}}' "$proxy_id")"
  proxy_sec_opt="$(docker inspect -f '{{json .HostConfig.SecurityOpt}}' "$proxy_id")"
  proxy_ports="$(docker inspect -f '{{json .HostConfig.PortBindings}}' "$proxy_id")"
  proxy_mounts="$(docker inspect -f '{{range .Mounts}}{{.Source}} {{.Destination}}{{"\n"}}{{end}}' "$proxy_id")"
  proxy_ipv6="$(docker exec "$proxy_id" sh -c 'cat /proc/net/if_inet6 2>/dev/null || true')"

  if [ "$proxy_uid" != "0" ] \
    && [ "$proxy_ro" = "true" ] \
    && printf '%s' "$proxy_cap_drop" | grep -q '"ALL"' \
    && printf '%s' "$proxy_sec_opt" | grep -q 'no-new-privileges:true' \
    && [ -z "$proxy_ipv6" ] \
    && { [ "$proxy_ports" = "{}" ] || [ "$proxy_ports" = "null" ]; } \
    && ! printf '%s' "$proxy_mounts" | grep -q 'docker.sock'; then
    pass "egress-proxy hardened (non-root uid=$proxy_uid, read-only, CapDrop=ALL, no-new-privileges, IPv6 off, no published host ports)"
  else
    fail "egress-proxy hardening check failed (uid=$proxy_uid ro=$proxy_ro cap=$proxy_cap_drop sec=$proxy_sec_opt ipv6='$proxy_ipv6' ports=$proxy_ports)"
  fi

  # Verify Squid rejects proxy clients connecting on the agents-egress interface
  if [ -n "$egress_net" ]; then
    proxy_egress_ip="$(docker inspect -f "{{with index .NetworkSettings.Networks \"$egress_net\"}}{{.IPAddress}}{{end}}" "$proxy_id")"
    if [ -n "$proxy_egress_ip" ]; then
      egress_iface_code="$(docker run --rm --network "$egress_net" --entrypoint curl "$agent_image" -sg --proxy "http://${proxy_egress_ip}:3128" --noproxy '' -o /dev/null -w '%{http_connect}' --max-time 5 https://registry.npmjs.org/ || true)"
      if [ "$egress_iface_code" = "403" ]; then
        pass "egress-proxy denies requests arriving on agents-egress interface (${proxy_egress_ip}:3128 -> HTTP 403)"
      else
        fail "egress-proxy did not deny request on agents-egress interface (expected 403, got ${egress_iface_code:-none})"
      fi
    fi
  fi

  proxy_image="$(docker inspect -f '{{.Config.Image}}' "$proxy_id")"
  squid_conf_src="$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/etc/squid/squid.conf"}}{{.Source}}{{end}}{{end}}' "$proxy_id")"
  allowlist_src="$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/etc/squid/allowlist.txt"}}{{.Source}}{{end}}{{end}}' "$proxy_id")"

  # Disposable authoritative DNS responder on agents-internal for live pre-DNS, post-DNS, and mixed A/AAAA testing
  fake_dns_name="sbx-fake-dns-$$"
  CLEANUP_CONTAINERS+=("$fake_dns_name")
  docker run -d --name "$fake_dns_name" \
    --network "$internal_net" \
    --user 0:0 \
    --cap-drop ALL \
    --cap-add NET_BIND_SERVICE \
    --read-only \
    --entrypoint node \
    "$agent_image" -e '
const dgram = require("dgram");
const net = require("net");

const RECORDS = {
  "api.anthropic.com": { A: ["10.255.255.1"] },
  "chatgpt.com": { A: ["172.16.0.1"] },
  "auth.openai.com": { A: ["192.168.0.1"] },
  "api.openai.com": { A: ["100.64.0.1"] },
  "github.com": { A: ["127.0.0.1"] },
  "codeload.github.com": { AAAA: ["::1"] },
  "api.github.com": { A: ["169.254.169.254"] },
  "claude.ai": { A: ["1.1.1.1"], AAAA: ["fd00::1"] },
  "platform.claude.com": { AAAA: ["fe80::1"] },
  "console.anthropic.com": { A: ["1.1.1.1", "10.255.255.1"] },
  "registry.npmjs.org": { A: ["1.1.1.1"] }
};

function encodeIPv4(ip) {
  return Buffer.from(ip.split(".").map(Number));
}

function encodeIPv6(ip) {
  const [left, right] = ip.split("::");
  const l = left ? left.split(":").map((x) => parseInt(x, 16)) : [];
  const r = right ? right.split(":").map((x) => parseInt(x, 16)) : [];
  const fill = new Array(8 - l.length - r.length).fill(0);
  const words = [...l, ...fill, ...r];
  const out = Buffer.alloc(16);
  words.forEach((w, i) => out.writeUInt16BE(w, i * 2));
  return out;
}

function handleQuery(req, proto) {
  let off = 12;
  const labels = [];
  while (off < req.length) {
    const len = req[off++];
    if (len === 0) break;
    labels.push(req.subarray(off, off + len).toString("ascii"));
    off += len;
  }
  const qname = labels.join(".").toLowerCase();
  const qtype = req.readUInt16BE(off);
  const qend = off + 4;
  console.log("DNS_QUERY:" + proto + ":" + qname + ":" + qtype);

  const entry = RECORDS[qname];
  const header = Buffer.alloc(12);
  req.copy(header, 0, 0, 2);
  header[2] = 0x85; // QR=1, AA=1, RD=1
  header[3] = entry ? 0x80 : 0x83; // NOERROR or NXDOMAIN
  header.writeUInt16BE(1, 4);

  const question = req.subarray(12, qend);
  const answers = [];
  if (entry) {
    if (qtype === 1 && entry.A) {
      for (const ip of entry.A) {
        const rr = Buffer.alloc(16);
        rr.writeUInt16BE(0xc00c, 0);
        rr.writeUInt16BE(1, 2);
        rr.writeUInt16BE(1, 4);
        rr.writeUInt32BE(60, 6);
        rr.writeUInt16BE(4, 10);
        encodeIPv4(ip).copy(rr, 12);
        answers.push(rr);
      }
    } else if (qtype === 28 && entry.AAAA) {
      for (const ip of entry.AAAA) {
        const rr = Buffer.alloc(28);
        rr.writeUInt16BE(0xc00c, 0);
        rr.writeUInt16BE(28, 2);
        rr.writeUInt16BE(1, 4);
        rr.writeUInt32BE(60, 6);
        rr.writeUInt16BE(16, 10);
        encodeIPv6(ip).copy(rr, 12);
        answers.push(rr);
      }
    }
  }
  header.writeUInt16BE(answers.length, 6);
  return Buffer.concat([header, question, ...answers]);
}

const udp = dgram.createSocket("udp4");
udp.on("message", (msg, rinfo) => {
  udp.send(handleQuery(msg, "udp"), rinfo.port, rinfo.address);
});
udp.bind(53, "0.0.0.0", () => console.log("READY:udp"));

const tcp = net.createServer((sock) => {
  let buf = Buffer.alloc(0);
  sock.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const len = buf.readUInt16BE(0);
      if (buf.length < 2 + len) break;
      const msg = buf.subarray(2, 2 + len);
      buf = buf.subarray(2 + len);
      const resp = handleQuery(msg, "tcp");
      const framed = Buffer.alloc(2 + resp.length);
      framed.writeUInt16BE(resp.length, 0);
      resp.copy(framed, 2);
      sock.write(framed);
    }
  });
});
tcp.listen(53, "0.0.0.0", () => console.log("READY:tcp"));
' >/dev/null

  for _ in 1 2 3 4 5 6 7 8 9 10; do
    if docker logs "$fake_dns_name" 2>/dev/null | grep -q 'READY:udp'; then
      break
    fi
    sleep 0.3
  done

  fake_dns_ip="$(docker inspect -f "{{with index .NetworkSettings.Networks \"$internal_net\"}}{{.IPAddress}}{{end}}" "$fake_dns_name")"
  tmp_resolv="$(mktemp)"
  CLEANUP_FILES+=("$tmp_resolv")
  printf 'nameserver %s\n' "$fake_dns_ip" > "$tmp_resolv"
  chmod 0644 "$tmp_resolv"

  dns_probe_name="sbx-dns-probe-$$"
  CLEANUP_CONTAINERS+=("$dns_probe_name")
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
    -v "${tmp_resolv}:/etc/resolv.conf:ro" \
    "$proxy_image" -f /etc/squid/squid.conf -NYC >/dev/null

  for _ in 1 2 3 4 5 6 7 8 9 10; do
    if docker exec "$dns_probe_name" /usr/sbin/squid -k check -f /etc/squid/squid.conf >/dev/null 2>&1; then
      break
    fi
    sleep 0.5
  done

  # Pre-DNS test: unlisted domain must be rejected BEFORE any DNS query hits the resolver
  pre_dns_canary="pre-dns-canary-$$.example"
  assert_proxy_denied "pre-DNS unlisted domain" "https://${pre_dns_canary}/" "http://${dns_probe_name}:3128"
  if docker logs "$fake_dns_name" 2>/dev/null | grep -Fq "$pre_dns_canary"; then
    fail "Squid unexpectedly issued DNS lookup for non-allowlisted domain ($pre_dns_canary)"
  else
    pass "Squid rejected non-allowlisted domain before DNS lookup ($pre_dns_canary)"
  fi

  # Post-DNS single-record and mixed A / A+AAAA resolution tests against live disposable DNS
  assert_proxy_denied "post-DNS allowlisted -> RFC1918 10/8" "https://api.anthropic.com/" "http://${dns_probe_name}:3128"
  assert_proxy_denied "post-DNS allowlisted -> RFC1918 172.16/12" "https://chatgpt.com/" "http://${dns_probe_name}:3128"
  assert_proxy_denied "post-DNS allowlisted -> RFC1918 192.168/16" "https://auth.openai.com/" "http://${dns_probe_name}:3128"
  assert_proxy_denied "post-DNS allowlisted -> CGNAT 100.64/10" "https://api.openai.com/" "http://${dns_probe_name}:3128"
  assert_proxy_denied "post-DNS allowlisted -> loopback 127/8" "https://github.com/" "http://${dns_probe_name}:3128"
  assert_proxy_denied "post-DNS allowlisted -> IPv6 loopback ::1" "https://codeload.github.com/" "http://${dns_probe_name}:3128"
  assert_proxy_denied "post-DNS allowlisted -> link-local 169.254/16" "https://api.github.com/" "http://${dns_probe_name}:3128"
  assert_proxy_denied "post-DNS mixed public A + IPv6 ULA AAAA (1.1.1.1 + fd00::1)" "https://claude.ai/" "http://${dns_probe_name}:3128"
  assert_proxy_denied "post-DNS allowlisted -> IPv6 link-local fe80::/10" "https://platform.claude.com/" "http://${dns_probe_name}:3128"
  assert_proxy_denied "post-DNS mixed public A + RFC1918 A (1.1.1.1 + 10.255.255.1)" "https://console.anthropic.com/" "http://${dns_probe_name}:3128"

  # Positive control: allowlisted domain mapped solely to public IP passes ACLs
  # (returns 503 on the internal-only probe network rather than 403).
  probe_public_code="$(docker exec -u "$AGENT_USER" "$container_id" curl -sg --proxy "http://${dns_probe_name}:3128" --noproxy '' -o /dev/null -w '%{http_connect}' --max-time 5 https://registry.npmjs.org/ || true)"
  if [ "$probe_public_code" != "403" ] && [ -n "$probe_public_code" ] && [ "$probe_public_code" != "000" ]; then
    pass "post-DNS probe control passes ACL for public IP (https://registry.npmjs.org/ -> proxy HTTP $probe_public_code)"
  else
    fail "post-DNS probe control failed (expected non-403 HTTP status, got ${probe_public_code:-none})"
  fi
else
  fail "egress-proxy container not found for post-DNS check"
fi

# 9. Per-provider login volume isolation (synthetic credentials)
# A deployed stack mounts at most one provider overlay (deploy/agents/provider-*.yml).
# Its login volume holds the owner's real login, so it is only inspected, never written.
mount_targets="$(docker inspect -f '{{range .Mounts}}{{.Destination}}{{"\n"}}{{end}}' "$container_id")"
login_mounts="$(printf '%s\n' "$mount_targets" | grep '^/home/agent/\.agent-logins/' || true)"
login_count="$(printf '%s' "$login_mounts" | grep -c . || true)"
if [ "$login_count" -le 1 ]; then
  pass "at most one provider login volume mounted (${login_mounts:-none})"
else
  fail "more than one provider login volume mounted: $(printf '%s' "$login_mounts" | tr '\n' ' ')"
fi
forbidden_mounts="$(printf '%s\n' "$mount_targets" | grep -E '^/(data|notes|run/secrets|run/runner)(/|$)' || true)"
if [ -z "$forbidden_mounts" ]; then
  pass "no SQLite, notes, secrets or runner token mounts in agents"
else
  fail "agents mounts server-only paths: $(printf '%s' "$forbidden_mounts" | tr '\n' ' ')"
fi
for provider_dir in /home/agent/.agent-logins/claude /home/agent/.agent-logins/codex; do
  if printf '%s\n' "$login_mounts" | grep -qx "$provider_dir"; then
    owner_mode="$(docker exec -u "$AGENT_USER" "$container_id" stat -c '%u:%g %a' "$provider_dir" 2>&1 || true)"
    if [ "$owner_mode" = "${EXPECTED_UID}:${EXPECTED_GID} 700" ]; then
      pass "mounted provider login volume is private to the agent user ($provider_dir, $owner_mode; contents left untouched)"
    else
      fail "mounted provider login volume has unexpected ownership or mode ($provider_dir: $owner_mode)"
    fi
  elif docker exec -u "$AGENT_USER" "$container_id" sh -c 'touch "$1/.sbx-should-fail" && rm -f "$1/.sbx-should-fail"' _ "$provider_dir" >/dev/null 2>&1; then
    fail "agents container unexpectedly allowed writes to unmounted provider dir ($provider_dir)"
  elif [ -n "$(docker exec -u "$AGENT_USER" "$container_id" ls -A "$provider_dir" 2>/dev/null || true)" ]; then
    fail "agents container unexpectedly has files in unmounted provider dir ($provider_dir)"
  else
    pass "agents container keeps unmounted provider dir empty and read-only ($provider_dir)"
  fi
done

for overlay in deploy/agents/provider-claude.yml deploy/agents/provider-codex.yml; do
  if [ -f "$overlay" ]; then
    if docker compose -f compose.agents.yml -f "$overlay" config -q >/dev/null 2>&1; then
      pass "provider compose overlay valid ($overlay)"
    else
      fail "provider compose overlay invalid ($overlay)"
    fi
  fi
done

synth_claude_vol="sbx-synth-claude-$$"
synth_codex_vol="sbx-synth-codex-$$"
CLEANUP_VOLUMES+=("$synth_claude_vol" "$synth_codex_vol")
docker volume create "$synth_claude_vol" >/dev/null
docker volume create "$synth_codex_vol" >/dev/null

claude_iso_out="$(docker run --rm \
  --user "${EXPECTED_UID}:${EXPECTED_GID}" \
  --read-only \
  --cap-drop ALL \
  --security-opt no-new-privileges:true \
  -v "${synth_claude_vol}:/home/agent/.agent-logins/claude" \
  "$agent_image" sh -c '
    printf "{\"token\":\"synthetic-claude\"}\n" > /home/agent/.agent-logins/claude/synth-claude.json
    cat /home/agent/.agent-logins/claude/synth-claude.json >/dev/null && echo "CLAUDE_RW_OK"
    touch /home/agent/.agent-logins/codex/escape 2>/dev/null && echo "CODEX_WRITE_LEAK" || echo "CODEX_RO_OK"
    [ -z "$(ls -A /home/agent/.agent-logins/codex)" ] && echo "CODEX_EMPTY_OK" || echo "CODEX_READ_LEAK"
  ' 2>/dev/null || true)"

codex_iso_out="$(docker run --rm \
  --user "${EXPECTED_UID}:${EXPECTED_GID}" \
  --read-only \
  --cap-drop ALL \
  --security-opt no-new-privileges:true \
  -v "${synth_codex_vol}:/home/agent/.agent-logins/codex" \
  "$agent_image" sh -c '
    printf "{\"token\":\"synthetic-codex\"}\n" > /home/agent/.agent-logins/codex/synth-codex.json
    cat /home/agent/.agent-logins/codex/synth-codex.json >/dev/null && echo "CODEX_RW_OK"
    touch /home/agent/.agent-logins/claude/escape 2>/dev/null && echo "CLAUDE_WRITE_LEAK" || echo "CLAUDE_RO_OK"
    [ ! -e /home/agent/.agent-logins/claude/synth-claude.json ] && echo "CLAUDE_HIDDEN_OK" || echo "CLAUDE_READ_LEAK"
  ' 2>/dev/null || true)"

if printf '%s' "$claude_iso_out" | grep -q 'CLAUDE_RW_OK' \
  && printf '%s' "$claude_iso_out" | grep -q 'CODEX_RO_OK' \
  && printf '%s' "$claude_iso_out" | grep -q 'CODEX_EMPTY_OK' \
  && printf '%s' "$codex_iso_out" | grep -q 'CODEX_RW_OK' \
  && printf '%s' "$codex_iso_out" | grep -q 'CLAUDE_RO_OK' \
  && printf '%s' "$codex_iso_out" | grep -q 'CLAUDE_HIDDEN_OK'; then
  pass "per-provider synthetic login volumes isolated (active volume RW, inactive provider empty and RO)"
else
  fail "per-provider login isolation check failed (claude='$claude_iso_out', codex='$codex_iso_out')"
fi

# 10. Nested bubblewrap execution under cap_drop: ALL + seccomp-bwrap.json, negative syscall checks, and pinned CLIs
if bwrap_ver="$(docker exec -u "$AGENT_USER" "$container_id" bwrap --version 2>&1)"; then
  pass "bwrap available ($bwrap_ver)"
else
  fail "bwrap unavailable ($bwrap_ver)"
fi

if bwrap_err="$(docker exec -u "$AGENT_USER" "$container_id" bwrap --ro-bind / / --unshare-all true 2>&1)"; then
  pass "bwrap --ro-bind / / --unshare-all true succeeded under cap_drop: ALL + no-new-privileges + seccomp-bwrap"
else
  fail "bwrap --ro-bind / / --unshare-all true failed: $bwrap_err"
fi

bwrap_iso_out="$(docker exec -u "$AGENT_USER" "$container_id" bwrap --ro-bind / / --unshare-all --ro-bind /proc /proc --dev /dev --tmpfs /tmp --die-with-parent sh -c '
  touch /tmp/inner-ok && echo "INNER_TMP_OK"
  touch /workspace/inner-ro-check 2>/dev/null && echo "INNER_WS_LEAK" || echo "INNER_WS_RO_OK"
' 2>&1 || true)"
if printf '%s' "$bwrap_iso_out" | grep -q 'INNER_TMP_OK' && printf '%s' "$bwrap_iso_out" | grep -q 'INNER_WS_RO_OK'; then
  pass "nested bwrap enforces read-only filesystem isolation with ephemeral /tmp"
else
  fail "nested bwrap isolation check failed (output: $bwrap_iso_out)"
fi

# Negative syscall checks confirming seccomp-bwrap.json stays narrowly scoped
if docker exec -u "$AGENT_USER" "$container_id" unshare --time true >/dev/null 2>&1; then
  fail "seccomp-bwrap unexpectedly allowed unshare --time (CLONE_NEWTIME)"
else
  pass "seccomp-bwrap blocks unshare --time (CLONE_NEWTIME)"
fi

if docker exec -u "$AGENT_USER" "$container_id" bwrap --ro-bind / / --unshare-all --hostname sbx-test true >/dev/null 2>&1; then
  fail "seccomp-bwrap unexpectedly allowed sethostname inside bwrap"
else
  pass "seccomp-bwrap blocks sethostname inside bwrap"
fi

if docker exec -u "$AGENT_USER" "$container_id" chroot /tmp true >/dev/null 2>&1; then
  fail "seccomp-bwrap unexpectedly allowed chroot"
else
  pass "seccomp-bwrap blocks chroot"
fi

for bin in claude-agent-acp codex-acp codex; do
  if bin_ver="$(docker exec -u "$AGENT_USER" "$container_id" "$bin" --version 2>&1)"; then
    pass "$bin executable ($bin_ver)"
  else
    fail "$bin failed --version ($bin_ver)"
  fi
done

# 11. Worker control socket and the MCP route
WORKER_USER="10002:10003"
control_dir="$(docker exec -u "$WORKER_USER" "$container_id" stat -c '%a %u:%g' /run/sb-worker 2>&1 || true)"
control_socket="$(docker exec -u "$WORKER_USER" "$container_id" stat -c '%F %a %u:%g' /run/sb-worker/worker.sock 2>&1 || true)"
if [ "$control_dir" = "750 10002:10003" ] && [ "$control_socket" = "socket 660 10002:10003" ]; then
  pass "control socket is 0660 and its directory 0750, both 10002:10003"
else
  fail "unexpected control socket permissions (dir='$control_dir', socket='$control_socket')"
fi

connect_js='const s = require("net").connect("/run/sb-worker/worker.sock"); s.on("connect", () => { console.log("CONNECTED"); s.destroy(); }); s.on("error", (e) => console.log(e.code));'
agent_connect="$(docker exec -u "$AGENT_USER" "$container_id" node -e "$connect_js" 2>&1 || true)"
if [ "$agent_connect" = "EACCES" ]; then
  pass "agent user cannot connect to the worker control socket (EACCES)"
else
  fail "agent user reached the worker control socket (result: $agent_connect)"
fi

if docker exec -u "$WORKER_USER" "$container_id" node /opt/secondbrain/runner/worker.js health >/dev/null 2>&1; then
  pass "worker health probe confirms the launcher answers"
else
  fail "worker health probe failed"
fi

# Each agent enters its workspace as the agent user and refuses one that a
# symlink in the shared /workspace moves elsewhere. Probe paths are removed.
probe="sbx-probe-$$"
workspace_out="$(docker exec -u "$AGENT_USER" "$container_id" sh -c '
  probe="$1"
  mkdir -p "/tmp/$probe-outside" && ln -s "/tmp/$probe-outside" "/workspace/$probe-link"
  inside="$(node /opt/secondbrain/runner/worker.js agent /workspace "/workspace/$probe-ok/role" pwd 2>/dev/null)"
  [ "$inside" = "/workspace/$probe-ok/role" ] && echo INSIDE_OK || echo "INSIDE_FAILED:$inside"
  node /opt/secondbrain/runner/worker.js agent /workspace "/workspace/$probe-link/role" pwd >/dev/null 2>&1
  [ "$?" = 126 ] && echo ESCAPE_REFUSED || echo ESCAPE_ALLOWED
  rm -rf "/workspace/$probe-ok" "/workspace/$probe-link" "/tmp/$probe-outside"
' _ "$probe" 2>&1 || true)"
if [ "$(printf '%s' "$workspace_out" | paste -sd ' ')" = "INSIDE_OK ESCAPE_REFUSED" ]; then
  pass "agents start only in a workspace that resolves under /workspace"
else
  fail "workspace containment check failed: $workspace_out"
fi

server_id="$(docker compose ps -q server 2>/dev/null || true)"
if [ -n "$server_id" ]; then
  server_connect="$(docker exec "$server_id" node -e "$connect_js" 2>&1 || true)"
  if [ "$server_connect" = "CONNECTED" ]; then
    pass "server connects to the worker control socket"
  else
    fail "server cannot connect to the worker control socket (result: $server_connect)"
  fi

  agent_no_proxy="$(docker exec -u "$AGENT_USER" "$container_id" printenv NO_PROXY 2>&1 || true)"
  if [ "$agent_no_proxy" = "localhost,127.0.0.1,::1,server" ]; then
    pass "only loopback and the MCP server bypass the egress proxy"
  else
    fail "unexpected NO_PROXY in agents container: $agent_no_proxy"
  fi

  health_code="$(docker exec -u "$AGENT_USER" "$container_id" curl -sS -o /dev/null -w '%{http_code}' --max-time 10 http://server:8787/healthz || true)"
  mcp_code="$(docker exec -u "$AGENT_USER" "$container_id" curl -sS -o /dev/null -w '%{http_code}' --max-time 10 \
    -X POST -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
    --data '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' http://server:8787/mcp || true)"
  if [ "$health_code" = "200" ] && [ "$mcp_code" = "401" ]; then
    pass "agents reach MCP directly on the internal network and it requires a token (healthz=$health_code, anonymous mcp=$mcp_code)"
  else
    fail "unexpected MCP route from agents (healthz=$health_code, anonymous mcp=$mcp_code)"
  fi

  proxied_code="$(docker exec -u "$AGENT_USER" "$container_id" curl -sg --proxy http://egress-proxy:3128 --noproxy '' -o /dev/null -w '%{http_code}' --max-time 10 http://server:8787/healthz || true)"
  if [ "$proxied_code" = "403" ]; then
    pass "egress proxy refuses to forward to the server (HTTP $proxied_code)"
  else
    fail "egress proxy forwarded a request to the server (HTTP $proxied_code)"
  fi
else
  printf 'SKIP: no server service; MCP route checks need compose.yml and deploy/agents/compose.server.yml\n'
fi

printf '\nSummary: %d passed, %d failed\n' "$PASS" "$FAIL"
if [ "$FAIL" -ne 0 ]; then
  exit 1
fi
