# Agents sandbox

Files in this directory configure container isolation, outbound egress, and per-provider credential separation for the `agents` container defined in [compose.agents.yml](../../compose.agents.yml) and built from [Dockerfile.agents](../../Dockerfile.agents).

## Three isolation layers

Each layer has a distinct job, explicit assumptions, and a runtime verification check in [tests/sandbox/check.sh](../../tests/sandbox/check.sh):

1. **Docker container and network boundary (`compose.agents.yml` + `Dockerfile.agents`)**
   - Limits what the process can reach on the host and LAN.
   - Agent processes run as fixed non-root user `agent` (`10001:10001`) without capabilities; the worker that owns the control socket runs as `sbworker` (`10002:10003`) and the launcher that starts agents as `sblaunch` (`10004:10004`) (see [Worker and control socket](#worker-and-control-socket)). The container has `read_only: true`, bounded `tmpfs` mounts for `/tmp`, `/home/agent/.cache`, and `/home/agent/.config` (`XDG_CONFIG_HOME`), `cpus`/`mem_limit`/`pids_limit`, `cap_drop: [ALL]` plus only `SETUID`/`SETGID`/`KILL` for the identity drop and the launcher, `no-new-privileges:true`, no Docker socket, and no vault notes or SQLite mounts.
   - Attached **only** to `agents-internal` (`172.30.240.0/28`), an `internal: true` bridge network with IPv6 disabled (`enable_ipv6: false` and container `net.ipv6.conf.*.disable_ipv6=1`), IP masquerade disabled, and host bridge IP assignment disabled (`com.docker.network.bridge.inhibit_ipv4=true` on Docker Engine >= 26 plus `com.docker.network.bridge.gateway_mode_ipv4=isolated` on Docker Engine >= 28).
   - Proxy-only DNS resolution: `agents` overrides host nameservers and search domains with `dns: [192.0.2.1]` (RFC 5737 TEST-NET-1 unroutable placeholder) and `dns_search: ["."]`. Docker's embedded resolver (`127.0.0.11`) resolves only container service names (`egress-proxy`) and suppresses external forwarding on `internal: true` networks (verified with a disposable UDP/TCP DNS observer in `check.sh`).
   - **Proved by:** `tests/sandbox/check.sh` sections 1–5 (container inspection, synthetic host listener reachability positive/negative control, and disposable UDP/TCP DNS observer).

2. **Explicit HTTPS egress proxy (`squid.conf` + `allowlist.txt`)**
   - Limits where approved outbound connections go.
   - `egress-proxy` (digest-pinned `ubuntu/squid:6.6-24.04_edge`) runs non-root, read-only, `cap_drop: [ALL]`, `no-new-privileges:true`, IPv6 disabled, with no published host ports, bridging `agents-internal` and `agents-egress`.
   - Ingress is restricted by both `localip 172.30.240.0/28` and `src 172.30.240.0/28`, rejecting proxy requests arriving on the `agents-egress` interface or outside the agents subnet.
   - Only `CONNECT` tunnels on port `443` to exact hostnames in [allowlist.txt](allowlist.txt) are permitted (`ssl_bump` / TLS MITM is intentionally not used).
   - Non-allowlisted hostnames are rejected **before** DNS resolution (`dstdomain -n`). Allowlisted hostnames are resolved by Squid and rejected by `blocked_dst` if **any** A or AAAA answer in `ipcache` lands in RFC 1918, CGNAT/Tailscale (`100.64/10`), loopback (`127/8`, `::1`), link-local (`169.254/16`, `fe80::/10`), documentation/benchmark ranges, IPv6 ULA (`fc00::/7`), NAT64, multicast, or reserved space.
   - **Proved by:** `tests/sandbox/check.sh` sections 6–8 (allowed HTTPS, plain HTTP and non-443 denial, private IP literals, `agents-egress` ingress denial, and a live disposable DNS server testing pre-DNS rejection plus post-DNS single and mixed A/AAAA answers).

3. **Native agent sandboxes (`seccomp-bwrap.json` + optional `apparmor-bwrap`)**
   - Limits what commands executed by the agent can see and modify inside the container.
   - The `base` stage of `Dockerfile.agents` installs `bubblewrap` (`bwrap`) and `socat`, which agent harnesses with a native Linux sandbox use. It installs no agent provider (see [Providers](#providers)).
   - [seccomp-bwrap.json](seccomp-bwrap.json) is derived from Moby's default seccomp profile and adds only the five syscalls strictly required by `bwrap 0.8.0` under `cap_drop: ALL` and `no-new-privileges:true`:
     - `clone` (with `CLONE_NEWTIME` still blocked, and `clone3` kept at `ENOSYS` so callers use arg-filtered `clone`)
     - `unshare` (bitmask-restricted exclusively to `CLONE_NEWNS|NEWCGROUP|NEWUTS|NEWIPC|NEWUSER|NEWPID|NEWNET`)
     - `mount`, `umount2`, `pivot_root` (rejected by the kernel outside an unprivileged child user namespace while `cap_drop: ALL` is active)
     - All other privileged syscalls (`sethostname`, `chroot`, `setns`, `bpf`, `ptrace`, `perf_event_open`, `mount_setattr`, `fsmount`, `fsopen`, `move_mount`, `open_tree`, etc.) remain denied.
   - **Nested `/proc` constraint:** Docker masks sensitive `/proc/*` subpaths inside containers, so the Linux kernel intentionally rejects mounting a fresh `proc` filesystem (`bwrap --proc /proc`) from an unprivileged user namespace. Nested `bwrap` therefore reuses the already-masked `/proc` via `--ro-bind /proc /proc` (for example Claude Code's `enableWeakerNestedSandbox: true`) while still isolating mount, user, PID, network, IPC, and UTS namespaces and enforcing read-only filesystem views.
   - **AppArmor-enforcing hosts (e.g. Ubuntu 24.04):** Stock `docker-default` denies `mount` and Ubuntu 24.04 restricts unprivileged `userns`. Load [apparmor-bwrap](apparmor-bwrap) (derived from `docker-default`, preserving all `/proc`, `/sys`, `ptrace`, and socket denials while adding `userns`, `mount`, `umount`, `pivot_root`, and `network unix`) and apply [compose.apparmor.yml](compose.apparmor.yml) instead of using `apparmor=unconfined` or lowering `kernel.apparmor_restrict_unprivileged_userns`.
   - **Proved by:** `tests/sandbox/check.sh` section 10 (live `bwrap --ro-bind / / --unshare-all true`, read-only filesystem enforcement inside `bwrap`, and negative tests confirming `unshare --time`, `bwrap --hostname`, and `chroot` remain blocked).

## Providers

The sandbox has no default provider ([ADR-0010](../../docs/adr/0010-provider-neutral-agents.md)). `compose.agents.yml` builds the `base` stage of `Dockerfile.agents`, which holds the worker, `bwrap` and the tools every agent needs, an empty [providers.json](providers.json), no login mountpoint, and no provider hosts in the egress proxy ([no-provider-allowlist.txt](no-provider-allowlist.txt)).

A provider is one folder under [providers/](providers/) and one image stage built `FROM base`. Its Compose overlay, `providers/<name>/compose.yml`, brings everything that provider needs:

| Piece | Where | Claude Code ([providers/claude](providers/claude/)) |
| --- | --- | --- |
| Adapter, pinned | Image stage in `Dockerfile.agents` | `claude` stage, `@agentclientprotocol/claude-agent-acp` |
| Worker entry | `providers/<name>/providers.json`, copied into the stage | `claude` → `env CLAUDE_CONFIG_DIR=… claude-agent-acp` |
| Login volume | Overlay `volumes` | `agent-login-claude` on `/home/agent/.agent-logins/claude` |
| Egress hosts | `providers/<name>/allowlist.txt`, mounted as `/etc/squid/provider-allowlist.txt` | Anthropic API and login hosts |

The launcher passes agents only a fixed set of environment variables, so a provider that needs its own (such as a config directory) sets it in its `providers.json` entry with `env`. One provider overlay runs per deployment; several providers in one sandbox waits until a second provider is needed.

To add a provider: add a stage to `Dockerfile.agents` that pins its ACP adapter, creates `/home/agent/.agent-logins/<name>` (owned by `10001:10001`, mode `0700`) and copies its `providers.json`; then add `providers/<name>/` with `compose.yml`, `providers.json` and `allowlist.txt`. CI runs [tests/sandbox/provider-check.sh](../../tests/sandbox/provider-check.sh) for every folder there.

### Credential separation

The base stack mounts **no** login volume (fail-closed) and does not accept a blanket host-directory bind mount (`SB_AGENT_LOGIN_DIR`). `/home/agent/.agent-logins` is read-only on the root filesystem, and `XDG_CONFIG_HOME` (`/home/agent/.config`) is on ephemeral `tmpfs` so tasks cannot persist configuration across restarts. Each role profile in `SB_RUNNER_PROFILES_FILE` names one `provider`, which the worker maps to its executable through `providers.json`.

- **Proved by:** `tests/sandbox/check.sh` section 9 (at most one login volume is mounted and never written by the check; without a provider overlay the logins folder is read-only and no adapter is installed), and `tests/sandbox/provider-check.sh <name>` (the adapter runs as the agent user, a synthetic login volume is private and writable while an unmounted one stays empty and read-only, and Squid accepts the provider's allowlist).

## Worker and control socket

The server (in its own container) runs the agent runner; agent processes run here. [start.sh](start.sh) starts as root with only `CAP_SETUID`, `CAP_SETGID` and `CAP_KILL` and splits into two processes under UIDs that no agent shares:

| Process | Identity | Job |
| --- | --- | --- |
| `worker.js serve` | `sbworker` `10002:10003` | Owns `/run/sb-worker/worker.sock` (mode `0660`, directory `0750`) on the `agent-control` volume shared with the server. Checks each launch request, maps its provider to the approved executable in `providers.json`, keeps the workspace under `/workspace`, and relays stdio. |
| `worker.js launch` | `sblaunch` `10004:10004` | Starts and stops agent processes (one process group each) on request from `serve`, over a pipe the two inherit from `start.sh`. It keeps only `CAP_SETUID`/`CAP_SETGID` (ambient) to start each agent as `agent` `10001:10001` with no capability, and `CAP_KILL` to stop it. |
| `worker.js agent` | `agent` `10001:10001` | Short-lived step before each agent: creates and enters its workspace, refuses one that resolves outside `/workspace` (for example through a symlink a task planted), then executes the agent in place. |

The server joins group `10003` (`group_add` in [compose.server.yml](compose.server.yml)); the agent user is in neither group, so agent processes cannot open the socket or its directory. Agents also share no UID with `serve` or `launch`, so they cannot signal, stop, trace or read the environment of either; both run Node with `--disable-sigusr1` and no inspector.

The JSON-lines protocol is described in `src/runner/protocol.ts`; every line stays below 1 MiB because stdio is sent in 64 KiB pieces. A connection that closes before its agent exits stops that agent. The launcher runs one agent at a time: it refuses a launch while another agent runs and waits until earlier stops have finished. Stops never wait behind input the agent has not read, and an agent that leaves more than 16 MiB unread is stopped.

The container restarts, ending every agent process, whenever the worker cannot vouch for its agents: when either process dies, when the launcher stops answering `serve`'s pings for 15 s, when a stop is not confirmed within 10 s, or when the launcher cannot stop an agent within 5 s. The healthcheck (`worker.js health`) asks `serve` whether the launcher still answers. On the server, a run whose worker disconnects is finished as failed (`worker_lost`), `/status` shows `agents` as degraded, and the next delegation connects again once the container is back.

Agents reach MCP at `http://server:8787/mcp` on `agents-internal`. `server` is the only name besides loopback in `NO_PROXY`; everything else goes through the egress proxy, which refuses the server. The role's MCP token reaches the agent only inside the ACP `session/new` request, never on disk in this container.

- **Proved by:** `tests/sandbox/check.sh` sections 1 and 11 (process identities with real, effective, saved and filesystem IDs and capabilities, the agent user denied signalling or inspecting the launcher, no SIGUSR1 inspector, socket ownership and modes, `EACCES` for the agent user, the health probe, workspace containment against a planted symlink, server positive control, `NO_PROXY`, direct MCP reachability with a token required, proxy refusal), `tests/sandbox/e2e.sh` (a fake ACP agent delegated over MCP runs as `10001:10001` in this container with the npm cache set and writes a note through MCP), and `tests/runner/worker*.test.ts` (stops, deadlines, framing, worker loss).

## Default allowlist rationale

[allowlist.txt](allowlist.txt) permits only exact hostnames (no wildcards). Provider hosts are not in it; each provider overlay adds its own list.

| Host | Purpose |
| --- | --- |
| `registry.npmjs.org` | npm/pnpm package metadata and tarballs for `/workspace` tasks |
| `github.com` | Git HTTPS clone, fetch, and push |
| `api.github.com` | GitHub REST/GraphQL API for PR and issue workflows |
| `codeload.github.com` | GitHub repository archive/tarball downloads |

`raw.githubusercontent.com` and `objects.githubusercontent.com` are omitted from the default policy because they serve arbitrary user-controlled payloads and release blobs. Roles that do not need GitHub or npm can override `SB_AGENT_EGRESS_ALLOWLIST_FILE` with a narrower role-specific file, and `SB_AGENT_PROVIDER_ALLOWLIST_FILE` replaces a provider's list.

## Host requirements, running, and verifying

Requires Linux with Docker Engine >= 26 (`internal: true` suppresses external DNS forwarding and `com.docker.network.bridge.inhibit_ipv4=true` omits the host bridge IPv4 address; Docker Engine >= 28 also enables native `gateway_mode_ipv4=isolated`) and unprivileged user namespaces enabled.

Start the standalone sandbox stack and run the verification suite:

```sh
docker compose -f compose.agents.yml up -d --build
bash tests/sandbox/check.sh
```

On an AppArmor-enforcing Linux host (such as Ubuntu 24.04):

```sh
sudo apparmor_parser -Kr deploy/agents/apparmor-bwrap
docker compose -f compose.agents.yml -f deploy/agents/compose.apparmor.yml up -d --build
COMPOSE_FILE=compose.agents.yml:deploy/agents/compose.apparmor.yml bash tests/sandbox/check.sh
```

To run with a provider, for example Claude Code, add its overlay and check it:

```sh
docker compose -f compose.agents.yml -f deploy/agents/providers/claude/compose.yml up -d --build
bash tests/sandbox/provider-check.sh claude
```

To run delegated tasks, merge the server, this sandbox and the server wiring (setup in [docs/deploy.md](../../docs/deploy.md#agents-sandbox)):

```sh
docker compose -f compose.yml -f compose.agents.yml -f deploy/agents/compose.server.yml \
  -f deploy/agents/providers/claude/compose.yml up -d
```

End-to-end check of that combined stack with synthetic data and a fake ACP agent (it also runs `check.sh`), on a disposable Docker host:

```sh
bash tests/sandbox/e2e.sh
```

## Updating allowlists and pinned digests

- **Allowlist changes:** Edit [allowlist.txt](allowlist.txt), a provider's `allowlist.txt`, or the files named by `SB_AGENT_EGRESS_ALLOWLIST_FILE` and `SB_AGENT_PROVIDER_ALLOWLIST_FILE`, reload Squid without restarting `agents`, and re-run `tests/sandbox/check.sh`:
  ```sh
  docker compose -f compose.agents.yml exec egress-proxy squid -k reconfigure -f /etc/squid/squid.conf
  ```
- **Image digest updates:** Both `node:24-slim` in [Dockerfile.agents](../../Dockerfile.agents) and `ubuntu/squid:6.6-24.04_edge` in [compose.agents.yml](../../compose.agents.yml) are pinned by multi-arch manifest digest. To update (especially for the dual-homed `egress-proxy`), resolve the new digest with `docker buildx imagetools inspect <image:tag>`, update the pin in a PR, rebuild, and verify with `tests/sandbox/check.sh`.

## Residual risks and deferred items

- **Docker Engine < 26:** Older engines ignore `inhibit_ipv4` and Engine 25 enables external DNS forwarding on internal networks. Running on unsupported engines is caught by `tests/sandbox/check.sh` sections 4–5.
- **Globally routable private/LAN prefixes:** If a host's local LAN uses a globally routable IPv4 prefix (or IPv6 is re-enabled with a GUA prefix) outside the CIDRs in `squid.conf`, Squid's `blocked_dst` will not match it unless that prefix is added or blocked in host firewall rules for `agents-egress`.
- **Squid DNS rebinding window:** Squid 6.14 checks all resolved A/AAAA addresses in `ipcache` at `http_access` evaluation time (`src/acl/DestinationIp.cc`). A compromised allowlisted domain returning `TTL=0` alternating records could still race between `http_access` and connect. Mitigation: keep the allowlist restricted to trusted exact hostnames; full connect-time IP enforcement would require proxy-scoped `nftables` egress rules or a custom Node `CONNECT` proxy.
- **Opaque `CONNECT` tunnels:** Without `ssl_bump`, Squid governs destination `host:443` only, not TLS SNI/Host identity or HTTP request paths inside the tunnel. Allowed GitHub hosts can serve user-controlled repositories and accept writes if credentials are present inside a task.
- **Build-time package drift:** Base and Squid images are pinned by digest and provider adapters are pinned to exact top-level versions with `--ignore-scripts`, while Debian `apt` packages and npm transitive sub-dependencies still resolve from upstream repositories at image build time (no offline apt snapshot or separate CLI lockfile yet).
- **Agents share one UID and the workspace:** every agent runs as `agent` (`10001`), so the processes of one run can signal each other, and all roles of a stack share `/workspace` and the active provider's login volume. One run at a time keeps this within a single task; a role that must not see another role's files or login needs its own stack.
- **The launcher keeps three capabilities:** `CAP_SETUID`, `CAP_SETGID` and `CAP_KILL` stay with `worker.js launch` so it can start and stop agents under another UID. Agents cannot reach it, and it never runs agent code before dropping them; a flaw in the launcher itself could use them inside this container (the bounding set holds no others).
- **Not yet run with real providers:** end-to-end task runs need a real provider login; see the smoke test in `docs/deploy.md`.
- **If nested `bwrap` is ever removed:** Keeping `seccomp-bwrap.json` preserves the two-layer sandbox. Relying on Docker alone removes the inner layer for every provider, so it needs its own decision record.
