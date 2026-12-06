# 0019. Reach hosted MCP clients through a public HTTPS edge with a static role token

- Status: Proposed
- Date: 2026-12-05

## Context and problem

The owner wants to use the model from Claude on the phone and on the web,
away from home and without starting a coding agent. These hosted clients do
not run on the owner's devices: a custom connector reaches the MCP server from
the provider's cloud (Anthropic publishes its egress range, `160.79.104.0/21`).
An SSH tunnel, a VPN or a private tailnet cannot carry that traffic, so the
server needs an HTTPS address on the public internet.

[ADR-0003](0003-private-pwa-over-tailnet.md) kept the data off the public
internet; [ADR-0009](0009-localhost-first-exposure.md) replaced it, binds to
`127.0.0.1` and leaves exposure to the deployer, and makes every request carry
a bearer token so that authentication does not depend on the network.
[ADR-0017](0017-harden-credential-roster.md) chose bearer tokens over OAuth
until "a needed client accepts only OAuth". Claude's custom connectors now
accept a static `Authorization` header on personal plans, so that trigger is
not met. The roadmap's condition for remote access, "a client that cannot use
a token or an SSH bridge", is met.

## Decision drivers

- Reach the model from the phone at any hour, with apps that already speak MCP.
- No new authentication code: reuse role tokens and path rules.
- No inbound port on the home network, and no third party that can read the
  traffic in clear text.
- Expose as little as possible: only the MCP endpoint, only to a token that
  sees what the hosted client needs.
- Keep the project vendor-neutral ([ADR-0009](0009-localhost-first-exposure.md)):
  the server ships no edge configuration.

## Considered options

1. **Tailscale Funnel** on the Docker host: a public `*.ts.net` HTTPS name,
   TLS terminated on the host, no router change.
2. **Cloudflare Tunnel** with the owner's domain: outbound tunnel, and a WAF
   rule can allow only the provider's egress range; Cloudflare terminates TLS
   and sees the traffic.
3. **Port forward and a reverse proxy** (Caddy) with dynamic DNS: full control,
   but an open port on the home router and more to maintain.
4. **A small VPS** as the edge, with WireGuard back home: a monthly cost and a
   second machine to patch.
5. **OAuth 2.1** instead of a static token: per-user sign-in and short-lived
   tokens, but an authorization server to build and run (ADR-0017 option 2).

## Decision

Option 1 for the owner's deployment, with a static role token. Option 5 is
not taken.

- **Edge.** Tailscale Funnel on the Docker host publishes only the `/mcp`
  path to `http://127.0.0.1:8787/mcp`. `/healthz`, `/status` and the inbox
  routes stay unpublished. The server is unchanged and still binds to
  `127.0.0.1`.
- **Token.** Hosted clients get their own role, `hosted-chat`, with its own
  token: `notes:read` with a `notesInclude` allowlist that leaves out
  finance and health, and never `notes:write`, `memory:approve`,
  `checkin:write` or finance scopes. From v0.1.1 it also gets
  `memory:propose` with `notesPropose` on the model folders; v0.1.0 has no
  such scope and refuses to start if a roster lists it. The token is entered
  once in the connector's header settings and in nothing else.
- **Host and Origin.** `SB_ALLOWED_HOSTS` replaces the default list, so it
  keeps `localhost,127.0.0.1` and adds the Funnel hostname. If the connector
  sends an `Origin`, it is added to `SB_MCP_ALLOWED_ORIGINS`.
- **Docs stay generic.** `docs/deploy.md` states what any public edge must
  do for hosted clients and gives Funnel as one example.

## Consequences

- Good: Claude on the phone and on the web uses the model with no new server
  code; TLS ends on the owner's host; no inbound port at home.
- Good: a leaked hosted-client token reveals only its own notes and cannot
  write or approve; at most it proposes (T2, T3).
- Bad: the MCP endpoint is reachable by anyone on the internet; the token is
  the only barrier, and Funnel cannot filter by source IP.
- Bad: the token is stored by the client provider, which does not document
  how; revocation means editing the roster and restarting until ADR-0017 is
  built.
- Bad: the edge depends on Tailscale being up on the Docker host.
- Revisit if: the provider drops static headers, a needed client accepts only
  OAuth, the token leaks, or the endpoint draws abusive traffic (then move to
  option 2 for IP filtering).

## Verify before relying on it

- Which `Host` Funnel forwards (the public name or the backend address); the
  allowlist holds both.
- `--set-path /mcp` with a `/mcp` target reaches `/mcp`, not `/mcp/mcp`.
- The connector sends no `Origin`, or a stable one.
- The connector does not try OAuth discovery on the server's bare `401`.
- Funnel works in the host's container (an unprivileged LXC needs `/dev/net/tun`
  or userspace networking).
