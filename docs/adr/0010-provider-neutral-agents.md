# 0010. Keep the core provider-neutral, with optional per-agent adapters

- Status: Accepted; the sandbox part is superseded by [ADR-0011](0011-remove-server-run-agents.md); brief delivery amended by [ADR-0014](0014-brief-in-mcp-instructions.md)
- Date: 2026-12-03
- Supersedes: the "Claude Code first" part of [ADR-0002](0002-agents-over-acp.md)

## Context and problem

ADR-0002 chose the Agent Client Protocol (ACP) for server-run agents and
named one provider as the first and, until v0.2, the only one. That choice
leaked into the rest of the system: the v0.1 outcome was written for one
agent, the session brief depended on one agent's hook system, and the
sandbox image installs one provider's adapter, mounts its login volume and
allows only its hosts.

The project is meant for anyone who downloads it, with whatever agent they
use. A core that assumes one provider makes every other agent a second-class
port, and moves that provider's terms, quotas and release cadence onto the
critical path of every user.

What each layer actually needs:

- **Desktop agents** reach the server over MCP, an open protocol that is not
  tied to one provider. MCP also lets a server send `instructions` at
  connection time, which a client may pass to the model.
- **The skill** uses the open Agent Skills format; agents that support it
  read it from a skills folder.
- **Session-start hooks** exist in some agents and not others, each with its
  own format. They are the only provider-specific piece of the brief.
- **Server-run agents** need an ACP adapter, a login or API key, and egress to
  that provider's hosts. All three are per provider.

## Decision drivers

- A new user can connect any MCP agent without a provider-specific step.
- No provider is installed, logged in or allowed through the egress proxy
  unless the deployer enables it.
- Provider-specific code stays at the edge, so adding or dropping a provider
  touches one adapter and no core module.
- Keep the quality of each agent's own harness (from ADR-0002).

## Considered options

1. **One provider first, others later** (ADR-0002 as written).
2. **Neutral core, optional per-agent adapters.** The brief is an MCP tool
   (`brief_get`) plus server instructions and the skill; hooks are optional
   extras per agent. The sandbox has a base image with no provider and one
   overlay per provider.
3. **Lowest common denominator only.** MCP and the skill, no hooks and no
   provider overlays at all.

## Decision

Option 2.

- The v0.1 outcome holds for any MCP agent. The brief is delivered by
  `brief_get`; the MCP server instructions and the skill tell the agent to
  call it at the start of a session.
- A per-agent hook that calls `brief_get` automatically is an optional
  adapter. Each one lives under its own folder and is not required for any
  exit criterion.
- The sandbox image contains the ACP runner, the egress proxy client and the
  tools every agent needs, and no provider. Each provider is a Compose overlay
  that brings its adapter, login volume, environment and egress allowlist.
  There is no default provider; a deployer enables one per deployment.
  Several providers in one sandbox waits until a second provider is needed.

## Consequences

- Good: every MCP agent gets the same brief and tools; the core has no
  provider dependency; a deployer who uses one provider exposes only that
  provider's hosts.
- Good: providers can be added by contributors without touching the core.
- Bad: without a hook, the brief depends on the agent following the skill or
  the server instructions. Brief evals (#71) measure how often that happens
  per agent.
- Bad: a server-run agent needs one extra step, choosing an overlay.
- Revisit if: a cross-agent standard for session-start context appears, which
  would replace the per-agent hooks.
