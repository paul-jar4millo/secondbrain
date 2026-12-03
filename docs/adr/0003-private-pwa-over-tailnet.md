# 0003. Use an own PWA on the tailnet instead of remote MCP connectors

- Status: Superseded by [ADR-0009](0009-localhost-first-exposure.md). Originally superseded the "OAuth 2.1 for remote MCP connectors" step of the previous plan.
- Date: 2026-11-25
- Edited: 2026-12-03 (the chat bot's platform and release removed from the decision; context and drivers restated as criteria; messaging vendors removed; the decision is unchanged)

## Context and problem

The memory is only reachable from desktop agents, so it cannot be used from
a phone. Mobile chat apps can use remote MCP servers only through a public
HTTPS endpoint with OAuth. Provider-hosted skills were used for this before;
they worked, but were tied to one provider and had to be updated by hand.

## Decision drivers

- Reach the system from the phone at any hour.
- Keep personal, health, and finance data off the public internet.
- Not depend on one provider's chat app.
- Smallest attack surface that one maintainer can keep patched.

## Considered options

1. Own web app (PWA) served on the tailnet through Tailscale Serve.
2. Public remote MCP endpoint with OAuth 2.1, used from provider chat apps.
3. Claude Code Remote Control on the server.
4. Chat bot on a messaging platform, on the server.

## Decision

Option 1. Remote MCP with OAuth moves to "after 1.0, only if needed".
Remote Control was rejected: it works with one provider only, which fails the
provider-independence driver. A chat bot may serve as a
notification and quick-approval channel, not as the main interface; none is
planned now.

## Consequences

- Good: no public endpoint and no authorization server; identity comes from
  the tailnet; the interface works with any ACP provider.
- Bad: a frontend to maintain; the experience must be good enough on
  a phone to compete with official apps; Tailscale must be running on the
  phone.
- Revisit if: the memory is needed from a client that cannot join the
  tailnet.
