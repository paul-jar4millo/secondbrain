# 0008. Position SecondBrain as a model of the owner that every agent can ask

- Status: Accepted
- Date: 2026-12-03
- Supersedes: [ADR-0006](0006-governance-layer-not-notes-app.md)

## Context and problem

ADR-0006 moved the project from a notes app to an agent governance layer,
because Obsidian's connectors already gave agents shared notes. The
governance layer is sound but hard to explain: nobody searches for
"governance", the value is invisible until something goes wrong, and trying
it needs a homelab.

A review on 2026-12-03 found a second overlap.
[agentmemory](https://github.com/rohitg00/agentmemory) (Apache-2.0, about
30.7k stars, maintained since February 2026) already gives Claude Code,
Codex, Gemini CLI, Copilot and other agents a shared, local session memory,
with capture hooks, session-start recall, a knowledge graph and an
`agentmemory connect <agent>` command. Building cross-agent session memory
here would compete with it on its strongest ground.

What neither tool provides is a model of the person: their decisions and the
reasons behind them, their principles, goals, and what they know and do not
know, across their whole life, kept in files they own and changed only with
their approval.

## Decision drivers

- The owner uses it every day before anyone else does; adoption by other
  developers who use several agents comes after.
- Spend the owner's ~8 hours a week only where no free tool already does the job.
- Reuse the existing code (MCP server, Git notes, SQLite domains, ACP
  sandbox); no restart.
- Memory is the core of the product, and it should model how the owner thinks.
- Agent safety must not depend on the prompt (ADR-0004).

## Considered options

1. Keep the governance positioning from ADR-0006.
2. Compete with agentmemory head-on: build session memory too, and win on
   approvals and life scope.
3. Contribute approvals or life memory to agentmemory instead.
4. A model of the owner that every agent can ask, and only the owner can
   change, next to agentmemory.

## Decision

Option 4. One line: **"A model of you that every AI agent can ask, and only
you can change."**

- **Scope.** The memory covers the owner's whole life. Each agent sees only
  the parts relevant to its task and role; health and finance stay out of a
  coding session unless asked for.
- **Order.** Decisions and principles first, then goals and priorities, then
  a knowledge map of what the owner knows and does not know. The knowledge
  map learns through short checks, not only inference.
- **Shape.** Markdown notes stay the source of truth (ADR-0001). A graph of
  decisions, claims and their reasons is derived from them and can be
  rebuilt at any time.
- **Capture.** Agents propose memories and the owner approves them, either in
  the agent session or later in a batch with `sb inbox`. Nothing is
  remembered without approval.
- **Recall.** At session start, a hook gives the agent a short brief about
  the owner for the current task. An MCP search tool gives more on demand.
  The first daily moment is the start of a coding session.
- **agentmemory.** It handles session memory ("what happened in this repo").
  SecondBrain reads it to find decisions worth proposing for the model.
- **Hosting.** Runs on the developer's laptop by default; a server such as
  the owner's homelab is optional.
- **Connecting.** One plugin or extension per agent, starting from the
  Claude Code plugin. agent-toolbox stays a separate repository.
- **Existing domains.** Finance, tasks and projects stay as structured
  memory agents can read. They get no new features for now.
- **Phone chat.** The PWA chat (ADR-0003, ADR-0005, ADR-0007) is postponed
  until after the memory work. Those ADRs stay valid for when it returns.
- **Success metric.** Days per week an agent used the owner's memory,
  replacing "active days" as the north star.

## Consequences

- Good: the README can say in one line what the project does that
  agentmemory and vault connectors do not. The first slice uses data that
  already exists (ADRs, CLAUDE.md rules, memory files), so the session brief
  can be useful in its first week. The proposals and policy work already
  planned becomes the "only you can change" half of the product.
- Good: no work goes into session capture, which agentmemory already does.
- Bad: the roadmap and the v0.1 milestone must be re-planned; phone chat
  issues move to a later version.
- Bad: a dependency on agentmemory's data format for decision mining; if it
  changes, that feed breaks. The model itself does not depend on it.
- Bad: a life-wide model sent to model providers in briefs is sensitive.
  Task-relevant scoping must be enforced by the server, not by the prompt.
- Bad: laptop-first changes the deployment story written for a single
  homelab host; the docs and threat model need a review.
- Revisit if: agentmemory or another tool adds an owner-approved model of
  the user; or the session brief is not used on at least 7 of 14 days once
  it ships.
