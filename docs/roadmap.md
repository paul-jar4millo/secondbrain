# Roadmap

Status: **Accepted** · Last review: 2026-12-16 · Next review: at every
version close, and at least monthly.

SecondBrain is a model of its owner that every agent can consult
([ADR-0008](adr/0008-model-of-you.md)). This roadmap is **outcome-based**:
each version is named after what the owner can do once it ships. It uses
**Now / Next / Later** horizons instead of dates: "Now" is being built, "Next"
is planned, "Later" is directional. Live status lives in the GitHub milestone
of each version, not in this file.

## 1. Vision

> A model of you that every AI agent can ask, and only you can change.

1. **A model of you, not a log of sessions.** Decisions and their reasons,
   principles, goals and priorities. Session memory is left to tools built
   for it.
2. **Inside the agents you already use.** Any agent that speaks MCP, with no
   provider first ([ADR-0010](adr/0010-provider-neutral-agents.md)). A session
   starts with a short brief about the owner; a search tool gives more on demand.
3. **Only you change it.** Agents propose decisions and principles; the owner
   approves them. Ordinary notes are saved directly. Each agent sees only the
   domains its task needs.

### Principles

| Principle | In practice |
| --- | --- |
| Daily use is the only measure of success | Every version has an adoption exit criterion. |
| The owner stays in control | No decision or principle becomes active without the owner's approval, and neither does any change in the folders the operator lists in `notesPropose` (`01-core` is recommended). Agents save ordinary notes directly; Git keeps every version. |
| Each agent sees only what its task needs | Notes carry domain tags; health and finance stay out of a coding session unless asked. |
| Don't rebuild a commodity | Session memory comes from tools built for it, note editing from any Markdown editor, chat from apps that already speak MCP. |
| Runs where you are | A local install (one command on your own computer) and a server install (Docker) are both supported; the local install ships in v1.0. |
| One home per datum | Notes in Git are the source; the search index is derived and can be rebuilt; structured data in SQLite. |
| Boring technology where possible | New dependencies need a reason in the pull request. |

### How we know it works

- **Success measure:** days per week with a memory search or an approved
  memory, plus a weekly 1–5 answer to "did my agents decide my way?"
  (`sb checkin`). A served brief alone does not count, because a hook can
  serve one on every session.
- **Guardrails** (must not get worse):
  - zero active decisions or principles, and zero changes in `notesPropose` folders, written by an agent without the owner's approval;
  - zero lost or corrupted notes (Git sync conflicts stop sync and show on `/status`);
  - no memory outside an agent's domains reaches its prompt (from v0.2);
  - restore from backup verified at least once per quarter.

## 2. Where we start

Released as **v0.0.1** and running on a home server since 2026-11-24:

- MCP server over Streamable HTTP with scoped bearer tokens (notes, projects,
  tasks, status, finance).
- Notes in a private Git repository with per-write commits and conflict-safe
  sync; tasks, projects and a double-entry finance ledger in SQLite.
- `sb` CLI, `/status`, Compose deployment, GHCR
  images, CI with secret scanning.
- Merged since: the Agent Skills skill and an optional plugin for one agent (#58),
  failure reporting on `/status` (#60, part of #53).
- Removed: the sandboxed ACP agent runner and `sb task run/log` (#2, #7, #8,
  #10, #54), which no version needs after ADR-0008
  ([ADR-0011](adr/0011-remove-server-run-agents.md); code on the tag
  `archive/server-runner`).

## 3. At a glance

```mermaid
flowchart LR
  B["v0.0.1<br/>Baseline<br/><i>running</i>"] --> V1
  V1["v0.1<br/>My agents know how I decide<br/><b>NOW</b>"] --> V2
  V2["v0.2<br/>Agents weigh trade-offs my way<br/><b>NEXT</b>"] --> V10
  V10["v1.0<br/>Public release<br/><b>LATER</b>"]
  V4["v0.4<br/>The web app: curate my model<br/><b>PAUSED</b>"]
  classDef now fill:#1f6feb,color:#fff,stroke:#1f6feb
  classDef next fill:#8250df,color:#fff,stroke:#8250df
  classDef later fill:#6e7781,color:#fff,stroke:#6e7781
  classDef done fill:#1a7f37,color:#fff,stroke:#1a7f37
  class B done
  class V1 now
  class V2 next
  class V4,V10 later
```

| Version | Outcome for the owner | Horizon | Size |
| --- | --- | --- | --- |
| v0.1 | Every coding session starts with my decisions and principles, and agents propose new ones that I approve. Ordinary notes are saved without asking me. Ships in slices (v0.1.0–v0.1.6). | Now | L (~40–50 h, plus the closing slices) |
| v0.2 | Agents know my goals and priorities, see only the domains their task needs, and every read and write is recorded. | Next | M (~35–45 h) |
| v0.4 | I see and curate my model from any device. | Paused | M (~40–50 h) |
| v1.0 | Anyone can run it in minutes, read why it is built this way, and trust it. | Later | M (~30–40 h) |

There is no v0.3: its scope was dropped on 2026-12-16 (see
[Dropped](#dropped-on-2026-12-16)), and v0.4 keeps its number.

Sizes are effort estimates, not deadlines. When something is added to a
version, something else moves to the next one.

## 4. Versions

Each version lists its outcome, its scope by MoSCoW priority (Must, Should,
Could), its exit criteria and its main risks. An issue is one pull request.
Issues for "Later" versions are created when the version becomes "Next".

### v0.1 · My agents know how I decide · NOW

**Outcome.** When the owner starts a coding session in any MCP agent, the agent
already knows the decisions and principles that apply. When the owner makes a
new decision in a session, the agent proposes it, and the owner approves it
with `sb inbox` ([ADR-0014](adr/0014-brief-in-mcp-instructions.md)).

**Slices.** v0.1 ships as small releases, ordered by need. The read loop
(agents read the owner's decisions) comes first because it is useful on its
own; the write loop (agents propose, the owner approves) only pays off once
agents read what was approved. Each slice is tagged, deployed and used before
the next one starts.

| Slice | The owner can… | Must | Size |
| --- | --- | --- | --- |
| v0.1.0 · Agents read my decisions | start any MCP session with their decisions and principles already in context | #61, #66, `sb mcp` (#113), usage metric and `sb checkin` (#67), about 15 decisions written by hand | ~15–20 h |
| v0.1.1 · Agents propose, I approve | grow the model without editing files | #62 with the #68 module extraction, #63, threat model for proposals (#44) | ~12–15 h |
| v0.1.2 · Scale and proof | import existing decisions in bulk, and show that the brief changes choices | #64, #71 | ~10–12 h |
| v0.1.3 · Moves | approve a note move as one Git rename | `notes_move` ([ADR-0020](adr/0020-propose-note-moves.md)) | shipped |
| v0.1.4 · Saving without friction | say "note this down" and have it saved at once | agents write ordinary notes directly; approval only for decisions, principles and the folders the owner marks | S |
| v0.1.5 · It knows me from the start | open a session that already has their context | `/status` and `sb status` show an empty session brief; agents search the notes without being told; about 10 principles and decisions approved | S |
| v0.1.6 · A CLI for the owner only | review every pending proposal with one command | `sb inbox review`; commands that duplicate MCP tools are removed (breaking) | M |

v0.1.6 closes v0.1. After it, v0.1.x takes bug fixes only.

**Must**

- v0.1.0: Decision and principle notes with a schema, including a status: active, superseded or revisited (#61).
- v0.1.0: Session brief: a short brief per credential in the MCP `initialize` instructions, plus `brief_get` and memory search for detail (#66, [ADR-0014](adr/0014-brief-in-mcp-instructions.md)).
- v0.1.0: `sb mcp` stdio proxy that forwards the whole protocol, so the brief reaches stdio clients and host-specific bridges go away (#113, [ADR-0018](adr/0018-stdio-proxy.md)). It replaced a host bridge that dropped `initialize`, so the brief did not arrive.
- v0.1.0: Real usage metric and weekly `sb checkin` score (#67), so adoption is measured from the first slice.
- v0.1.1: Proposals, `memory_propose`, and approve or reject with a revision check (#62).
- v0.1.1: `sb inbox` to approve or reject proposals; approval is never an MCP tool (#63).
- v0.1.2: `sb model import` from the owner's ADRs and agent instruction and memory files (`AGENTS.md` and per-agent equivalents), as proposals (#64).
- v0.1.2: Brief evals: 10 fixed tasks with and without the brief, to check that agents choose more like the owner (#71).

**Should**

- Built-in modules enabled in config: finance, tasks and projects move
  behind one `Module` interface; notes, the brief and proposals are the core
  (#68, [ADR-0016](adr/0016-in-process-modules.md)). Extract it inside #62, when proposals
  become the second consumer, rather than designing it ahead with one; it
  serves no v0.1 exit criterion on its own.
- Full-text index of notes (SQLite FTS5), derived and rebuildable, for ranked search and the brief (#114), once search over the hand-written decisions is too slow or ranks badly.

**Could**

- A brief tuned per repository (repository path → relevant decisions).
- Optional session-start hooks for agents that support them, each calling `brief_get`.

**Operations and docs:** failure reporting and conflict paths on `/status`
(#53) and the runbook and restore drill (#43) before v0.1 closes; the threat
model for proposals and the brief (#44) before v0.1.1 ships.

**Won't (this version):** goals, domain scoping, the web app, external plugins, new features for
finance, tasks and projects (they stay as structured memory agents can
read). Moved out: the local install and a quickstart from a clean machine to v1.0.

**Exit criteria**

- Every Must ships and runs on a server from a tagged image.
- CI green; tests for proposal conflicts, brief size limits and import idempotency.
- A restore drill that includes the new tables passes, and the runbook exists (#43).
- Brief evals show a higher match rate with the brief than without it.
- Adoption: memory used on at least 7 of 14 consecutive days, and a weekly score of 3 or more. If not met, fix what blocks use before adding scope.

**Risks**

| Risk | Mitigation |
| --- | --- |
| The brief is too long or irrelevant, so agents ignore it | Size budget, relevance by repository, brief evals. |
| Approval fatigue from imported decisions | Import in batches by source; approve a batch after review. |
| Life data in prompts leaves the machine | Accepted and documented; v0.1 briefs carry only decisions and principles. |

### v0.2 · Agents weigh trade-offs my way · NEXT

**Outcome.** Agents know the owner's goals and priorities, see only the
domains their task needs, and every read and write is recorded.

**Must**

- Goals and priorities notes (year, quarter, week) in the brief, with a weekly review prompt.
- Domain scoping: a note's domain comes from its front-matter label, or else from a configurable folder map whose default follows the default layout; each token gets the domains it needs, and the server filters reads and search by them ([ADR-0012](adr/0012-path-effects.md), [ADR-0015](adr/0015-classify-notes-by-label.md)).
- Credential roster hardening: reload without restart, expiry, an explicit owner flag, `sb token create` and `revoke` ([ADR-0017](adr/0017-harden-credential-roster.md)).
- Append-only audit log of reads, writes and approvals, readable with `sb audit`.

**Should**

- More optional per-agent adapters (hook, packaged MCP config) where an agent supports them.
- `outputSchema` for every MCP tool.
- Measurements table, read-only for agents (#31).
- Dry-run: "what would this agent see?"
- Signed model notes: a decision or principle changed outside the server reaches the brief only when its commit is signed with a key the owner trusts, so a push to the notes remote cannot plant one (threat model T18).

**Could**

- Import from a session-memory tool's export: propose decisions found in past sessions, if such a tool is in use by then. Like `sb model import`, it creates proposals only; the design is decided when the item is planned.
- Contradiction warnings ("this conflicts with a decision from March").

**Exit criteria:** no read outside an agent's domains and no write that its
path rules or the active-model-note rule forbid, in tests and in two weeks of real use; prompt-injection evals pass (a note
that tells the agent to write elsewhere is blocked by the server, not by the
prompt); the v0.1 adoption criterion holds.

**Risks:** folder rules too coarse hide useful context (mitigation: dry-run);
moving a note changes who can read it (mitigation: review folder moves like
permission changes).

### v0.4 · The web app: curate my model · PAUSED

**Paused** until real use justifies it. It keeps its number.

**Outcome.** From any device (desktop browser or phone, installable as a PWA),
the owner sees and shapes their model: pending proposals, decisions,
principles and goals.

- **Must:** web app scaffold served by the server (#36, [ADR-0005](adr/0005-web-stack.md)); inbox with diffs to approve, reject or edit (#38); model browser with search and filters by domain and status; owner login with sessions and an opt-in trusted proxy header (#39, [ADR-0009](adr/0009-localhost-first-exposure.md)); a browser smoke test of the inbox.
- **Exit:** the web app is used for reviews on at least 7 of 14 consecutive days, from the phone at least once a week.

### v1.0 · Public release · LATER

**Outcome.** The repository is public under MIT, and a stranger can run it in
under 15 minutes and understand why it is built this way.

- **Must:** a local install: one command runs it on your own computer as an npm package on Node 24, with Docker staying the server install (#67, moved from v0.1); a quickstart from a clean machine; security review and threat model refresh; README with quickstart and demo; complete ADR set; SBOM and build provenance for images; OpenSSF Scorecard in CI; data export.
- **Should:** release automation from Conventional Commits; a short demo video of a briefed session and an approval.
- **If still needed:** a policy engine beyond path effects (if [ADR-0012](adr/0012-path-effects.md) proves too coarse in the injection evals), preceded by an ADR comparing an in-house evaluator with [Cedar](https://www.cedarpolicy.com); external module plugins (if others ask to write modules).
- **Exit:** a clean machine reaches a briefed agent session by following the quickstart; no open High security findings.

### Parked: decide at the v1.0 close

- **The office:** role agents (finance, dev, content) running in the background on schedules.
- **Collaboration:** agents handing work to each other and reacting to events.

Both come from the 2026-11-25 roadmap. They stay parked, not deleted: a model
of the owner is what would make background agents trustworthy, and the last
runner code is on the tag `archive/server-runner`
([ADR-0011](adr/0011-remove-server-run-agents.md)). At the v1.0 close, decide whether to
plan them, hand them to another tool, or drop them.

### Dropped on 2026-12-16

Closed as not planned, because no use so far asks for them. Reopen one only
with evidence from real use.

| Dropped | Why |
| --- | --- |
| Knowledge map and derived decision graph (the former v0.3, #65) | Notes search and the brief already answer "what did I decide about X". |
| Chat in the web app (#27, #29, #37, #40) | Claude and other apps already chat over MCP. |
| Theme picker (#69) | Decoration for an app that is paused. |
| In-session approval through MCP elicitation (#117) | It needs stateful sessions and trusts each client's UI; fewer proposals (v0.1.4) and `sb inbox review` (v0.1.6) address the same friction. |

Also not planned: a 3D interface (see the [postmortem](previous-version-postmortem.md)), a Bun runtime trial, remote MCP with OAuth 2.1: hosted clients use a
static role token over a public edge ([ADR-0019](adr/0019-public-edge-for-hosted-clients.md)), and OAuth comes only if a needed client accepts nothing else.

## 5. Capacity

About 8 focused hours a week, when available:

| Share | For |
| --- | --- |
| 70 % | Issues of the current version |
| 20 % | Technical health: dependency updates, flaky tests, refactors the roadmap needs |
| 10 % | Unplanned: incidents, production fixes |

Work in progress is one issue at a time and at most two open pull requests.

## 6. Service levels (draft, measured from v0.2)

| SLI | SLO | Why this number |
| --- | --- | --- |
| Session brief delivered at session start | 99 % of sessions per 30 days | A missing brief is the failure the owner notices first. |
| Brief and search latency, p95 | under 500 ms | It runs before the agent's first turn; slower feels broken. |
| Server availability where it runs | 99 % per 30 days | A single host; honest, not aspirational. |
| Backup restore | Verified quarterly; RPO 24 h, RTO 2 h | Notes and finance are irreplaceable. |

## 7. Cadence

- **Weekly (30 min):** answer `sb checkin`, review pending proposals, check the usage metric, pick the next issue.
- **At each version close:** release notes, a short retrospective in the milestone, a re-plan of this roadmap, and a 30-minute search for new tools that make planned work a commodity.
- **Monthly:** roadmap review: what changed, what comes off.

## 8. Risks across versions

| Risk | Signal | Response |
| --- | --- | --- |
| Rework pattern (three earlier rewrites did not reach daily use) | Usage below 7 of 14 days for two reviews in a row | Stop adding scope; fix what blocks use. Never restart the repository. |
| Building a commodity (vault connectors, then session-memory tools) | A planned feature exists in a free, maintained tool | Integrate or drop it and record why. |
| Scope creep | A version's issue count grows by more than 30 % | Move issues to the next version in the same review. |
| Long-lived pull requests | A pull request open longer than two weeks | Merge or close it; never stack more than two. |
| No dates hide a stalled version | A "Now" version has no merged PR for four weeks | Cut its scope or swap it with "Next" in the monthly review. |
| Provider lock-in or quota limits | A provider changes terms or quotas | MCP and per-agent plugins keep agents swappable; memory stays in the owner's systems. |
| Memory poisoning through prompt injection | A test or audit entry shows an unexpected proposal or read | Proposals need approval; domains deny by default; fix the server, not the prompt. |
