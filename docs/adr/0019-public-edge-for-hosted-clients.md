# 0019. Support hosted MCP clients through a public HTTPS edge with a narrow static token

- Status: Proposed
- Date: 2026-12-05

## Context and problem

Owners want to use the model from chat apps on the phone and the web, away
from their computer and without starting a coding agent. These hosted clients
do not run on the owner's devices: a custom connector reaches the MCP server
from the provider's cloud (Anthropic publishes its egress range,
`160.79.104.0/21`). An SSH tunnel, a VPN or a private network cannot carry
that traffic, so the server needs an HTTPS address on the public internet.

[ADR-0003](0003-private-pwa-over-tailnet.md) kept the data off the public
internet; [ADR-0009](0009-localhost-first-exposure.md) replaced it, binds to
`127.0.0.1`, leaves the edge to the deployer, and makes every request carry a
bearer token so that authentication does not depend on the network.
[ADR-0017](0017-harden-credential-roster.md) chose bearer tokens over OAuth
until "a needed client accepts only OAuth". Claude's custom connectors accept
a static `Authorization` header on personal plans, so that trigger is not
met. The roadmap's condition for remote access, "a client that cannot use a
token or an SSH bridge", is met.

Which edge product to use (a tunnel service, a reverse proxy, a VPS) stays
the deployer's choice under ADR-0009 and is not decided here.

## Decision drivers

- Reach the model from the phone at any hour, with apps that already speak MCP.
- No new authentication code: reuse role tokens and path rules.
- Expose as little as possible: only the MCP endpoint, only to a token that
  sees what the hosted client needs.
- Keep the project vendor-neutral ([ADR-0009](0009-localhost-first-exposure.md)).

## Considered options

1. **Static role token over a public edge**: a dedicated, narrow role whose
   token the client sends as an `Authorization` header.
2. **OAuth 2.1**: per-user sign-in and short-lived tokens, but an
   authorization server to build and run (ADR-0017 option 2).
3. **No hosted clients**: keep the server private; the owner reaches it only
   from their own agents.

## Decision

Option 1.

- **Edge requirements.** Any edge the deployer picks must serve HTTPS on a
  public name and publish only `/mcp`. `/healthz`, `/status` and the inbox
  routes stay unpublished. The server is unchanged and still binds to
  `127.0.0.1`. If the edge can filter by source IP, it allows only the
  provider's published egress range.
- **Token.** Hosted clients get their own role (for example `hosted-chat`)
  with its own token: `notes:read` with a `notesInclude` allowlist that
  leaves out finance and health, and never `notes:write`, `memory:approve`,
  `checkin:write` or finance scopes. From v0.1.1 it may also get
  `memory:propose` with `notesPropose` on the model folders; v0.1.0 has no
  such scope and refuses to start if a roster lists it. The token is entered
  once in the connector's header settings and used nowhere else.
- **Host and Origin.** `SB_ALLOWED_HOSTS` replaces the default list, so it
  keeps `localhost,127.0.0.1` and adds the public name. If the connector
  sends an `Origin`, it is added to `SB_MCP_ALLOWED_ORIGINS`.
- **Docs.** `docs/deploy.md` states these requirements and names no edge
  product.

## Consequences

- Good: chat apps on the phone and the web use the model with no new server
  code.
- Good: a leaked hosted-client token reveals only its own notes and cannot
  write or approve; at most it proposes (T2, T3).
- Bad: the MCP endpoint is reachable by anyone on the internet; unless the
  edge filters by source IP, the token is the only barrier (T26).
- Bad: the token is stored by the client provider, which does not document
  how; revocation means editing the roster and restarting until ADR-0017 is
  built (T25).
- Revisit if: the provider drops static headers, a needed client accepts only
  OAuth, the token leaks, or the endpoint draws abusive traffic.

## Verify on each deployment

- `https://<public-host>/mcp` answers `401` without a token, and `/healthz`
  is not reachable from outside.
- The `Host` the edge forwards is in `SB_ALLOWED_HOSTS`.
- The connector sends no `Origin`, or one listed in `SB_MCP_ALLOWED_ORIGINS`.
- The connector does not try OAuth discovery on the server's bare `401`.
