# 0014. Deliver the brief in MCP instructions, with brief_get for detail

- Status: Accepted
- Date: 2026-12-03
- Amends: [ADR-0010](0010-provider-neutral-agents.md) (how the brief reaches an agent)

## Context and problem

v0.1 promises that every agent session starts with a brief about the owner's
decisions and principles. ADR-0010 delivers it through a `brief_get` tool that
the skill and the server instructions ask the model to call. Delivery then
depends on the model choosing to call it, which brief evals (#71) must
measure per agent.

MCP lets a server return `instructions` in the `initialize` response, and
clients that support it place them in the model's context without a tool
call. The server builds an MCP server per request and already knows the
caller's credential, so it can compute instructions per credential.

## Decision drivers

- The brief reaches the agent without depending on the model's choice.
- Works in any MCP client, with no provider-specific hook.
- The brief contains only what the caller's token may read.
- Small enough not to crowd the agent's context.

## Considered options

1. A short brief in `initialize.instructions`, per credential, plus
   `brief_get` for more detail and refresh.
2. `brief_get` only, with optional per-agent session-start hooks.
3. The brief as an MCP prompt or resource that the user or client attaches.

## Decision

Option 1.

- The `initialize` response carries fixed usage instructions followed by a
  short brief built for the calling credential, within a size budget of a few
  hundred tokens.
- The brief is built only through the credential's notes view, so path rules
  apply exactly as they do to tools.
- `brief_get` returns the full brief and is the refresh path inside a long
  session. Optional per-agent hooks may still call it.
- Every hop between client and server must forward the full protocol, which
  is why the stdio proxy is part of the product
  ([ADR-0018](0018-stdio-proxy.md)).

## Consequences

- Good: agents get the brief at connect time in clients that honour
  instructions; no hook is needed.
- Bad: support for `instructions` varies by client, so brief evals still
  measure it per agent; the brief is fixed for the session unless the agent
  calls `brief_get`.
- Bad: building the brief runs on every `initialize`, so it must meet the
  brief latency SLO.
- Revisit if: a cross-agent standard for session context appears.
