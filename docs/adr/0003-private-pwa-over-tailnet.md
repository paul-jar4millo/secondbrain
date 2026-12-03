# 0003. Use an own PWA on the tailnet instead of remote MCP connectors

- Status: Accepted. Supersedes the "OAuth 2.1 for remote MCP connectors" step of the previous plan.
- Date: 2026-11-25
- Edited: 2026-12-03 (the chat bot's platform and release removed from the decision; the decision is unchanged)

## Context and problem

On 2026-11-25 the owner wanted to talk, from the phone, with an AI that
knows them, and could not: the memory is only reachable from desktop agents.
Chat apps such as Claude on mobile can use remote MCP servers only through a
public HTTPS endpoint with OAuth. Earlier the owner used claude.ai skills for
this; they worked, but were tied to one provider and had to be updated by
hand.

## Decision drivers

- Reach the system from the phone at any hour.
- Keep personal, health, and finance data off the public internet.
- Not depend on one provider's chat app.
- Smallest attack surface the owner can maintain alone.

## Considered options

1. Own web app (PWA) served on the tailnet through Tailscale Serve.
2. Public remote MCP endpoint with OAuth 2.1, used from provider chat apps.
3. Claude Code Remote Control on the server.
4. Chat bot (Telegram or Discord) on the server.

## Decision

Option 1. Remote MCP with OAuth moves to "after 1.0, only if needed".
Remote Control was rejected by the owner after use. A chat bot may serve as a
notification and quick-approval channel, not as the main interface; none is
planned now.

## Consequences

- Good: no public endpoint and no authorization server; identity comes from
  the tailnet; the interface works with any ACP provider; the owner builds
  and shows a full product (CV).
- Bad: the owner maintains a frontend; the experience must be good enough on
  a phone to compete with official apps; Tailscale must be running on the
  phone.
- Revisit if: the owner needs the memory from a client that cannot join the
  tailnet.
