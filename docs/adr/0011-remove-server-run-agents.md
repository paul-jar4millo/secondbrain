# 0011. Remove server-run agents

- Status: Accepted
- Date: 2026-12-03
- Edited: 2026-12-03 (drivers restated as product requirements after the design review; the decision is unchanged)
- Supersedes: [ADR-0002](0002-agents-over-acp.md), [ADR-0007](0007-chat-session-lifecycle.md), and the sandbox part of [ADR-0010](0010-provider-neutral-agents.md)

## Context and problem

ADR-0002 made the server start agents itself, through ACP, inside a sandboxed
container, so the system could become an office of agents working on
schedules and handing work to each other. ADR-0007 planned long-lived chat
sessions on top of that runner.

[ADR-0008](0008-model-of-you.md) changed the product: SecondBrain is a model of
the owner that the agents the owner already uses ask over MCP. Those agents
run on the owner's machines, in their own harnesses. In the roadmap, no Must
from v0.1 to v0.4 needs the server to run an agent: the office is parked, and
web chat is a v0.4 Could that MCP chat apps already cover.

The runner still cost about 6,500 lines (source, tests, the agents image,
Compose overlays, seccomp and AppArmor profiles, the egress proxy), one
dependency, a CI job, and a security surface of its own: agents shared one
workspace and one user ID, and the egress allowlist reached GitHub and npm.
It never ran in production.

## Decision drivers

- Spend a single maintainer's budget (a few hours a week) only on what the
  current outcome needs.
- Agent safety must not depend on the prompt (ADR-0004); code that is not
  used cannot be kept safe by testing alone.
- Keep the work recoverable if background agents come back.

## Considered options

1. Remove the runner, the sandbox and the run tools; keep the code on a tag.
2. Keep it frozen: no new features, CI kept green, decide at the v0.4 close.
3. Keep developing it next to the model of the owner.

## Decision

Option 1. The server no longer starts agents. Removed: `src/runner/`, the
agents image and Compose files under `deploy/agents/`, the MCP tools
`delegate`, `run_get` and `run_events` with their scopes, `sb task run` and
`sb task log`, and the `agent_runs` and `run_events` tables (migration 0009).
The last code with the runner is the Git tag `archive/server-runner`.

Rosters that still list `delegate:run` or `runs:read` load for one more
release; those scopes grant nothing and the server logs a warning. They are
rejected from v0.1.0.

## Consequences

- Good: about 6,500 fewer lines to test and patch; no agents container,
  egress proxy or shared workspace to secure; refactors such as domain
  scoping no longer have to keep the runner working.
- Good: the only way an agent reaches the owner's data is MCP with a scoped
  token, which is one boundary to review.
- Bad: background agents, if they return, start from the tag with an ACP
  adapter that will be out of date, so they need a new ADR and real work.
- Revisit if: the parked office is planned at the v0.4 close, or an agent
  must act while no owner session is open.
