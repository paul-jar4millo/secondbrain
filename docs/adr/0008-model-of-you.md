# 0008. Position SecondBrain as a model of the owner that every agent can ask

- Status: Accepted; refined by [ADR-0013](0013-single-tenant-product.md)
- Date: 2026-12-03
- Edited: 2026-12-03 (product comparisons and roadmap-level choices removed; drivers restated as criteria; the decision is unchanged; 2026-12-03: drivers restated as product requirements after the design review)
- Supersedes: [ADR-0006](0006-governance-layer-not-notes-app.md)

## Context and problem

ADR-0006 moved the project from a notes app to an agent governance layer,
because vault connectors already give agents shared notes. The governance
layer is sound but hard to explain: the value is invisible until something
goes wrong.

Agents also forget the person between sessions. Session-memory tools already
record what agents did in a repository and recall it later, across several
agents. Building that here would repeat existing work.

What no tool provides is a model of the person: their decisions and the
reasons behind them, their principles, goals, and what they know and do not
know, kept in files they own and changed only with their approval.

## Decision drivers

- Proven daily use by a real user is the test before any public release.
- Limited maintenance time: build only where no free tool already does the job.
- Reuse the existing code (MCP server, Git notes, SQLite domains, ACP
  sandbox); no restart.
- Agent safety must not depend on the prompt (ADR-0004).

## Considered options

1. Keep the governance positioning from ADR-0006.
2. Build cross-agent session memory as well, and differentiate on approvals.
3. Contribute approvals or a model of the person to an existing
   session-memory tool.
4. A model of the owner that every agent can ask, and only the owner can
   change.

## Decision

Option 4: **"A model of you that every AI agent can ask, and only you can
change."**

- **What it models.** The owner's decisions and their reasons, principles,
  goals and priorities, and what they know, across their whole life.
- **Notes are the source.** Markdown notes stay the source of truth
  (ADR-0001). Any graph or index is derived from them and can be rebuilt.
- **Only the owner changes it.** Agents propose memories; nothing enters the
  model without the owner's approval.
- **Agents ask over MCP.** The agents the owner already uses read the model
  through the server, and each one sees only the parts its task needs. The
  server enforces that scope, not the prompt.
- **Session memory is out of scope.** What an agent did in a repository is
  left to tools built for it.

The order of the work, the success measure, hosting, integrations and the
future of the web app are planned in the [roadmap](../roadmap.md), where they
can change without a new ADR.

## Consequences

- Good: the project can say in one line what it does that session-memory
  tools and vault connectors do not.
- Good: the proposals and policy work already planned becomes the "only you
  can change" half of the product.
- Bad: the roadmap and its milestones must be re-planned.
- Bad: a life-wide model sent to model providers in briefs is sensitive, so
  scoping must be enforced by the server.
- Revisit if: another tool adds an owner-approved model of the person, or
  agents do not use the model on most days once the first slice ships.
