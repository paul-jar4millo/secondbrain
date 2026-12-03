# Roadmap

Status: **Accepted** · Owner: project owner · Last review: 2026-12-03 · Next
review: at every milestone close, and at least monthly.

This roadmap re-plans the one from 2026-11-25 around
[ADR-0008](adr/0008-model-of-you.md): SecondBrain is a model of its owner that
every agent can consult, not an office of agents. It is **outcome-based**: each
version is named after what the owner can do once it ships, not after the
components it contains. Decisions behind it are in [`docs/adr/`](adr/README.md),
the architecture in [`docs/architecture/`](architecture/README.md), and the way
the work is done in [`docs/engineering-practices.md`](engineering-practices.md).

## 1. Product vision

> A model of you that every AI agent can ask, and only you can change.

Three ideas carry the vision:

1. **A model of you, not a log of sessions.** SecondBrain holds the owner's
   decisions and the reasons behind them, their principles, goals and
   priorities, and what they know and do not know. Session memory (what an
   agent did in a repository) is left to tools built for it, such as
   [agentmemory](https://github.com/rohitg00/agentmemory).
2. **Inside the agents you already use.** Claude Code first, then Codex,
   Gemini CLI and Copilot, read the model over MCP. A session starts with a
   short brief about the owner; a search tool gives more on demand.
3. **Only you change it.** Agents propose memories; the owner approves them
   in the session or later in a batch. What an agent may read is scoped to its
   task by policy ([ADR-0004](adr/0004-policy-engine.md)).

### Product principles

| Principle | In practice |
| --- | --- |
| Daily use is the only measure of success | Every version has an adoption exit criterion. |
| The owner stays in control | Nothing enters the model without the owner's approval, until a policy says otherwise. |
| Each agent sees only what its task needs | One life-wide memory; health and finance stay out of a coding session unless asked. |
| Don't rebuild a commodity | Session memory comes from agentmemory; note editing from any Markdown editor ([ADR-0006](adr/0006-governance-layer-not-notes-app.md), [ADR-0008](adr/0008-model-of-you.md)). |
| One home per datum | Notes in Git are the source; the decision graph is derived and can be rebuilt; structured data in SQLite. |
| Laptop first | One command runs it on the developer's machine; a homelab server is optional. |
| Boring technology where possible | New dependencies need a reason in the pull request. |

### North-star metric and guardrails

- **North star: days per week an agent used the memory.** A day counts when
  an agent received a session brief or called a memory search tool. Measured
  from SQLite, shown on `/status`.
- **Guardrails** (must not get worse while chasing the north star):
  - zero memories written without the owner's approval or a policy allowing it;
  - zero lost or corrupted notes (Git sync conflicts stop sync and alert);
  - no memory outside an agent's scope reaches its prompt (from v0.2);
  - restore from backup verified at least once per quarter.

## 2. Where we start (baseline)

Production has run on Proxmox CT 205 since 2026-11-24, released as **v0.0.1**:

- MCP server over Streamable HTTP with scoped bearer tokens (notes, projects,
  tasks, status, finance).
- Notes in a private Git repository with per-write commits and
  fetch-and-rebase sync; structured data in SQLite.
- Finance ledger with idempotent writes, active records and legacy import.
- `sb` CLI, `/status` and alerts (ntfy, Discord), Compose deployment, GHCR
  images, CI with gitleaks secret scanning.

Merged since the release: the agent runtime stack, which runs one ACP agent
inside an isolated sandbox container (#2, #7, #10), CLI `task run`, `task log`
and recurrence flags (#8, #54), and an Agent Skills skill with a Claude Code
plugin (#58). ADR-0007 records the chat-session spike for when the chat
returns in the web app (v0.4).

## 3. Roadmap at a glance

```mermaid
flowchart LR
  B["v0.0.1<br/>Baseline<br/><i>in production</i>"] --> V1
  V1["v0.1<br/>My agents know how I decide<br/><b>NOW</b>"] --> V2
  V2["v0.2<br/>Agents weigh trade-offs my way<br/><b>NEXT</b>"] --> V3
  V3["v0.3<br/>It knows what I know<br/><b>LATER</b>"] --> V4
  V4["v0.4<br/>The web app<br/><b>LATER</b>"] --> V10
  V10["v1.0<br/>Public release<br/><b>LATER</b>"] --> P["After 1.0<br/>office of agents · collaboration<br/>re-evaluated at v0.4 close"]
  classDef now fill:#1f6feb,color:#fff,stroke:#1f6feb
  classDef next fill:#8250df,color:#fff,stroke:#8250df
  classDef later fill:#6e7781,color:#fff,stroke:#6e7781
  classDef done fill:#1a7f37,color:#fff,stroke:#1a7f37
  class B done
  class V1 now
  class V2 next
  class V3,V4,V10,P later
```

| Version | Outcome for the owner | Horizon | Size | Indicative window* |
| --- | --- | --- | --- | --- |
| v0.1 | Every coding session starts with my decisions and principles, and agents propose new ones that I approve. | Now | M (~40–50 h) | Dec 2026 – Jan 2027 |
| v0.2 | Agents know my goals and priorities, see only what their task needs, and every read and write is audited. | Next | M (~40–50 h) | Feb – Mar 2027 |
| v0.3 | The model knows what I understand and what I am still learning, checked with short questions. | Later | M (~35–45 h) | Apr – May 2027 |
| v0.4 | I talk to an agent that knows me in a web app on any device, at any hour, with themes I pick. | Later | L (~50–60 h) | Jun – Jul 2027 |
| v1.0 | Anyone can run it in minutes, read why it is built this way, and trust it. | Later | M (~30–40 h) | Aug – Sep 2027 |

\* Windows assume **8 focused hours a week** with the allocation in §5. They
are forecasts, not commitments: "Now" is committed, "Next" is planned, "Later"
is directional. Dates are re-forecast at each milestone close, never stretched
silently.

## 4. Versions in detail

Each version lists: outcome, scope by MoSCoW priority, epics broken into
pull-request-sized issues, exit criteria, the practices it introduces, and its
risks. An issue is one pull request. Live status is tracked in the GitHub
milestone of each version (single source of truth), not in checkboxes here.

### v0.1: My agents know how I decide (NOW)

**Outcome.** When the owner starts a coding session in Claude Code, the agent
already knows the decisions and principles that apply to the task. When the
owner makes a new decision in a session, the agent proposes it as a memory,
and the owner approves it on the spot or later with `sb inbox`.

**Why first.** The data already exists (the owner's ADRs, `CLAUDE.md` rules
and agent memory files), so the brief is useful in week one, and the
starting moment, a coding session, happens many times a day.

**Scope (MoSCoW).**

| Must | Should | Could | Won't (this version) |
| --- | --- | --- | --- |
| Built-in modules enabled in config (#68). Decision and principle notes with a schema (what, why, rejected options, date, source). Import from the owner's ADRs, `CLAUDE.md` files and memory files, as proposals. Proposals table and `memory_propose`. Approve and reject in the session and with `sb inbox`, with revision checks. Session-start brief through the Claude Code plugin, plus MCP search. Laptop-first run with one command. Days-used metric on `/status`. | A minimal derived graph: decisions linked to the principles and projects they touch, rebuilt from notes. Measurements table, read-only for agents. | Brief tuned per project (repository path → relevant decisions). | Goals, the knowledge map, scoping policies, other agents than Claude Code, the web app, external plugins, background runs. |

**Epics and issues.**

- **E0 · Modules** (first, so new domains are built on it)
  - `refactor(server)` (#68): built-in `Module` interface (MCP tools, CLI commands, migrations, policy actions); notes, finance, tasks and projects move behind it; `SB_MODULES` enables them. External plugins wait for v1.0.
- **E1 · Decisions and principles model**
  - `feat(data)` (#61): note schema for decisions and principles in front matter, validated with Zod; the vault stays plain Markdown.
  - `feat(cli)` (#64): `sb import decisions` reads ADRs, `CLAUDE.md` and memory files from paths the owner passes and creates proposals, never direct writes.
  - `feat(runner)` (#65): derived decision graph, rebuilt from notes on start and on write (Should).
- **E2 · Proposals and approval**
  - `feat(data)` (#62, replaces #33–#35): `proposals` table (kind, target, payload or diff, base revision, status, actor, source).
  - `feat(mcp)` (#62): `memory_propose`; agent credentials have no direct write to decision, principle or profile notes.
  - `feat(server)` (#62): approve and reject with a revision check, so a stale proposal fails with `CONFLICT`.
  - `feat(cli)` (#63): `sb inbox` lists pending proposals with a diff; approve, reject, or edit and approve.
- **E3 · Recall in the session**
  - `feat(runner)` (#66, replaces #32): brief assembly: principles plus the decisions most relevant to the current repository, with a size budget and truncation that are tested.
  - `feat(mcp)` (#66): `brief_get` and `memory_search` tools (SQLite FTS5).
  - `feat(plugin)` (#66): the Claude Code plugin (#58) adds a `SessionStart` hook that injects the brief.
  - Owner task (#30): write the initial profile note.
  - `feat(data)` (#31): `measurements` table and MCP tools (Should; owner-only writes).
- **E4 · Laptop first**
  - `feat(server)` (#67): one command runs the server on a laptop (`npx` or one Docker command) with a local vault and SQLite; Proxmox stays a supported deployment.
  - `docs`: quickstart from a clean machine to a briefed Claude Code session.
- **E5 · Operability**
  - `feat(server)` (#67, replaces #42): days-used metric (last 14 days) on `/status`.
  - `fix(server)` (#53): surface unexpected MCP and SQLite failures and conflict paths on `/status`.
  - `docs` (#43): runbook, backup scope including the new tables, and a restore drill.
  - `docs` (#44, re-scoped): threat model update for proposals and the session brief.

**Moved to v0.4 (web app):** #27 (conversations and messages), #28
(chat session manager), #29 (chat API with SSE), #36–#40 (PWA scaffold,
chat screen, proposal card, Tailscale Serve access, Playwright smoke test),
and #41 (worker and session status). They are not dropped: the chat returns
once the model is worth talking to.

**Exit criteria (Definition of Done for the version).**

- Functional: every Must is shipped and runs on the owner's laptop and on CT 205 from a tagged image.
- Quality: CI green; tests for proposal conflicts, brief size limits and import idempotency.
- Operational: a restore drill that includes the new tables passes; the runbook exists.
- Adoption (flexible): an agent used the memory on **at least 7 of 14 consecutive days**. If not met, fix what blocks use before adding scope.

**Practices introduced.** Schemas for notes, a derived index that can be
rebuilt, end-to-end quickstart tests from a clean machine.

**Risks.**

| Risk | Likelihood | Impact | Mitigation |
| --- | --- | --- | --- |
| The brief is too long or irrelevant, so it gets ignored | Medium | High | Size budget; relevance by repository first; the owner reviews briefs in the first week. |
| Approval fatigue from imported decisions | High | Medium | Import in batches by source; `sb inbox` approves a batch after review. |
| Life data in prompts leaves the machine | Certain | Medium | Accepted and documented: the model provider processes prompts. v0.1 briefs carry only decisions and principles. |
| The owner does not use it | Medium | High | Adoption exit criterion; the metric is visible on `/status`. |

---

### v0.2: Agents weigh trade-offs my way (NEXT)

**Outcome.** Agents know the owner's goals and priorities, see only the
memory their task needs, and every read and write is recorded. Decisions the
owner made in past sessions arrive as proposals without the owner writing
them down.

**Scope.**

| Must | Should | Could | Won't |
| --- | --- | --- | --- |
| Goals and priorities notes (year, quarter, week) in the brief. Task-relevant scoping: a policy decision point per agent and task ([ADR-0004](adr/0004-policy-engine.md)) applied to reads as well as writes. Append-only audit log. agentmemory feed: scan session memory and propose decisions. | Plugins for Codex, Gemini CLI and Copilot. Policy dry-run ("what would this agent see?"). | Contradiction warnings ("this conflicts with a decision from March"). | Multiple users; external policy services. |

**Epics.**

- **E1 · Goals and priorities**: schema, brief section, a weekly prompt to review them.
- **E2 · Scoping by policy**: action and resource catalog; a pure policy decision point (actor, role, task, resource → effect) and one enforcement point in every MCP tool; an ADR comparing an in-house evaluator with [Cedar](https://www.cedarpolicy.com) before building.
- **E3 · Audit log**: who (agent, credential), what (read or write, resource, diff), why (session or task), decision (policy or owner), when. Readable with `sb audit`.
- **E4 · agentmemory feed**: read agentmemory's API or export, detect decisions, and create proposals with links back to the source session.
- **E5 · More agents**: plugins or extensions for Codex, Gemini CLI and Copilot that bundle the MCP config, the session-start brief and the skill.

**Exit criteria.** Zero out-of-scope reads or unapproved writes in the eval
suite and in two weeks of real use; every decision is visible in the audit
log; prompt-injection evals pass (a note telling the agent to write elsewhere
is blocked by policy, not by the prompt); the v0.1 adoption criterion holds.

**Practices introduced.** Policy as code, agent evals in CI, threat modeling
(STRIDE plus the OWASP Top 10 for Agentic Applications).

**Risks.** Over-scoping hides useful context (mitigation: dry-run shows what
an agent would see); a change in agentmemory's format breaks the feed
(mitigation: the feed is an adapter with contract tests and can be disabled).

---

### v0.3: It knows what I know (LATER)

**Outcome.** The model holds what the owner understands and what they are
still learning, measured with short checks in the style of
[LearnHarness](https://github.com/amosblomqvist/learnharness), so agents
explain at the right level and skip what the owner already knows.

- **Must:** a knowledge map (topics and claims, each with a level and the evidence behind it); short checks an agent can ask at a natural moment; answers proposed as level changes the owner approves; the map in the brief.
- **Should:** checks scheduled with spaced repetition; links from topics to the decisions and notes that use them.
- **Could:** import from course notes and study material.
- **Exit:** the map covers the owner's active study and work topics, and checks are answered at least weekly for two consecutive weeks.

---

### v0.4: The web app (LATER)

**Outcome.** In a web app that works on any device (desktop browser or
phone, installable as a PWA), at any hour, the owner chats with a general
agent that already knows them and approves its proposals there. This is the
postponed v0.1 of the 2026-11-25 roadmap.

- **Must:** conversations and messages with full-text search (#27); chat session manager (#28, [ADR-0007](adr/0007-chat-session-lifecycle.md)); chat API with Server-Sent Events (#29); Vite and React PWA (#36, [ADR-0005](adr/0005-web-stack.md)); chat screen (#37); proposal card with a diff (#38); web access through Tailscale Serve with owner identity (#39, [ADR-0003](adr/0003-private-pwa-over-tailnet.md)); Playwright smoke test (#40); worker and session status and alerts (#41).
- **Should:** theme picker with JSON themes, the four Catppuccin flavors built in and user theme files (#69); resume a conversation after a server restart; voice input through the browser.
- **Exit:** the web app is used on at least 7 of 14 consecutive days, from the phone at least once a week.

---

### v1.0: Public release (LATER)

**Outcome.** The repository is public under MIT, and a stranger can run it in
under 15 minutes and understand why it is built this way.

- **Must:** security review and threat model refresh; README with architecture, quickstart and demo; complete ADR set; SBOM and build provenance attestations for images; OpenSSF Scorecard in CI; data export.
- **Should:** release automation from Conventional Commits; a short demo video of a briefed session and an approval.
- **Exit:** a clean machine reaches a briefed agent session by following the quickstart; no open High security findings.

### After 1.0 (re-evaluated at v0.4 close)

The 2026-11-25 roadmap planned two more versions: **the office** (finance,
dev and content role agents running in the background on schedules, with a
board of runs) and **collaboration and events** (agents delegating and handing
work to each other, reacting to events). They no longer serve the vision
directly: ADR-0008 makes SecondBrain the model the agents consult, not the
place where they run. They stay here, not deleted, because the sandboxed ACP
runner already exists and a model of the owner is what would make background
agents trustworthy. At the v0.4 close the owner decides to plan them, hand
them to another tool, or drop them.

Also not planned: 3D refuge, Bun runtime trial, remote MCP with OAuth 2.1
(only if a client outside the tailnet becomes necessary).

## 5. Capacity and allocation

With about 8 focused hours a week:

| Share | Hours | For |
| --- | --- | --- |
| 70 % | ~5.5 h | Roadmap issues of the current version |
| 20 % | ~1.5 h | Technical health: dependency updates, flaky tests, refactors the roadmap needs |
| 10 % | ~1 h | Unplanned: incidents, production fixes |

Work in progress is one issue at a time and at most two open pull requests.
When something is added to a version, something else moves to the next one.

## 6. Service levels (draft, measured from v0.2)

| SLI | SLO | Why this number |
| --- | --- | --- |
| Session brief delivered at session start | 99 % of sessions per 30 days | A missing brief is the failure the owner notices first. |
| Brief and search latency, p95 | under 500 ms | It runs before the agent's first turn; slower feels broken. |
| Server availability where it runs (laptop or homelab) | 99 % per 30 days | A single host; honest, not aspirational. |
| Backup restore | Verified quarterly; RPO 24 h, RTO 2 h | Notes and finance are irreplaceable. |

## 7. Cadence

- **Weekly (30 min):** move issues on the project board, check the days-used metric, review pending proposals, pick the next issue.
- **At each version close:** release notes, a short retrospective in the milestone (what worked, what did not, one change), a re-forecast of this roadmap, and a 30-minute search for new tools that make planned work a commodity.
- **Monthly:** roadmap review: what changed, what comes off.

## 8. Risk register (cross-version)

| Risk | Signal to watch | Response |
| --- | --- | --- |
| Rework pattern (three earlier rewrites did not reach daily use) | Days used below 7 of 14 for two reviews in a row | Stop adding scope; fix what blocks use. Never restart the repository. |
| Building a commodity (Obsidian connectors, then agentmemory, already cover planned work) | A planned feature exists in a free, maintained tool | Integrate or drop it and record why; spend the time on the model of the owner. |
| Scope creep | A version's issue count grows by more than 30 % | Move issues to the next version in the same review. |
| Provider lock-in or quota limits | A provider changes terms or quotas | MCP and per-agent plugins keep agents swappable; memory stays in the owner's systems. |
| Long-lived pull requests | A pull request open longer than two weeks | Merge or close it; never stack more than two. |
| Memory poisoning through prompt injection | An eval or audit entry shows an unexpected proposal or read | Proposals need approval; policy denies by default; fix the policy, not the prompt. |
