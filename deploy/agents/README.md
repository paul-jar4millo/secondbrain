# Agents sandbox

Files in this directory configure outbound egress for the `agents` container defined in [compose.agents.yml](../../compose.agents.yml) and built from [Dockerfile.agents](../../Dockerfile.agents).

## Isolation layers

1. **Container hardening (`compose.agents.yml` + `Dockerfile.agents`)**
   - Runs as fixed non-root user `agent` (`10001:10001`).
   - Enforces CPU (`SB_AGENT_CPU_LIMIT`, default `2.0`), RAM (`SB_AGENT_MEMORY_LIMIT`, default `2g`), and PID (`256`) limits.
   - Mounts the root filesystem read-only with bounded `tmpfs` mounts for `/tmp` and `/home/agent/.cache`.
   - Drops all Linux capabilities (`cap_drop: [ALL]`) and enables `no-new-privileges:true`.
   - Never mounts the Docker socket, never uses host networking, and never mounts the vault notes or SQLite database.
   - Isolates mutable state into two dedicated volumes: `/workspace` for task work and `/home/agent/.agent-logins` for agent CLI credentials (`CLAUDE_CONFIG_DIR` and `CODEX_HOME`).

2. **Network isolation and egress proxy (`squid.conf` + `allowlist.txt`)**
   - The `agents` container is attached only to `agents-internal`, an `internal: true` Docker network with no default route to the LAN or internet.
   - `egress-proxy` (Squid) bridges `agents-internal` and `agents-egress` on port `3128` without publishing any port to the host.
   - Only `CONNECT` tunnels on port `443` to hostnames in `allowlist.txt` (Anthropic, OpenAI, npm registry, GitHub) are allowed.
   - Non-allowlisted hostnames are rejected before DNS lookup. Allowlisted hostnames are resolved by Squid and rejected by `blocked_dst` if any DNS answer lands in RFC 1918 (`10/8`, `172.16/12`, `192.168/16`), CGNAT / Tailscale (`100.64/10`), loopback (`127/8`, `::1`), link-local (`169.254/16`, `fe80::/10`), IPv6 ULA (`fc00::/7`), NAT64, multicast, or reserved space.

3. **Native agent sandboxes**
   - `bubblewrap` (`bwrap`) and `socat` are installed in `Dockerfile.agents` for Claude Code's native Linux sandbox, and Codex ships with Landlock support.
   - Note: Docker's default seccomp profile blocks unprivileged `unshare(CLONE_NEWUSER)` inside containers with `cap_drop: ALL`. Enabling nested `bwrap` namespaces at runtime requires either a narrow seccomp profile permitting user/mount namespaces or Claude Code's weaker nested-sandbox mode; this will be finalized when wiring the ACP runner in PR 9.

## Running and verifying

Start the standalone sandbox stack and run the verification script:

```sh
docker compose -f compose.agents.yml up -d --build
bash tests/sandbox/check.sh
```

When the server Compose file is added, the two files can be merged without changing `compose.agents.yml`:

```sh
docker compose -f compose.yml -f compose.agents.yml up -d
```

## Adding or removing a domain

1. Edit [allowlist.txt](allowlist.txt) (or the custom file pointed to by `SB_AGENT_EGRESS_ALLOWLIST_FILE`).
   - Add an exact hostname (`api.example.com`) to allow only that host.
   - Add a leading dot (`.example.com`) to allow that domain and all of its subdomains.
2. Reload Squid without restarting the `agents` container:

```sh
docker compose -f compose.agents.yml exec egress-proxy squid -k reconfigure -f /etc/squid/squid.conf
```

3. Re-run `bash tests/sandbox/check.sh` to confirm allowed and denied paths still behave as expected.
