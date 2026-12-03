# 0016. Add domains as in-process modules enabled in configuration

- Status: Accepted
- Date: 2026-12-03
- Edited: 2026-12-03 (examples from one installation replaced with general wording; the decision is unchanged)

## Context and problem

Finance, tasks and projects make up most of the MCP tools, but the product is
a model of the owner ([ADR-0008](0008-model-of-you.md)). Every tool definition
costs context in every agent session, and an instance that does not track
finances should not expose finance tools. Two ways to separate domains exist:
modules inside one server, or one MCP server per domain, since MCP clients can
connect to several servers.

## Decision drivers

- An instance exposes only the domains it uses.
- Modules share one credential roster, one enforcement point, one `/status`
  and the audit log.
- One deployable for a single maintainer.

## Considered options

1. In-process modules behind one `Module` interface, enabled in config.
2. One MCP server per domain, each with its own tokens and deploy.
3. In-process modules now, plus a public plugin API at v1.0.

## Decision

Option 1.

- A module contributes tools, scopes, tables and status components through
  one interface (#68). Disabled modules register nothing.
- Notes, the brief and proposals are the core, not modules.
- Things outside the model of the owner are separate MCP servers, not
  modules.
- What the owner is learning belongs to the knowledge map (v0.3), not to new
  modules.

## Consequences

- Good: fewer tools in sessions that do not need them; one auth and audit
  path for every domain.
- Bad: a fault in one module can affect the whole process; modules share
  the SQLite file and its migrations.
- Revisit if: someone outside the project needs to write modules (then a
  versioned plugin contract and a supply-chain review), or a module needs
  isolation from the notes.
