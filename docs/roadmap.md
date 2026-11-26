# Roadmap

Status: **Accepted** · Owner: project owner · Last review: 2026-11-25 · Next
review: at every milestone close, and at least monthly.

This roadmap replaces the stage plan (1a, 1b, 1.x, 2, 3). It is
**outcome-based**: each version is named after what the owner can do once it
ships, not after the components it contains. Decisions behind it are recorded
in [`docs/adr/`](adr/README.md), the architecture is in
[`docs/architecture/`](architecture/README.md), and the way the work is done
is in [`docs/engineering-practices.md`](engineering-practices.md).

## 1. Product vision

> A private office of AI agents that runs on my own cloud, knows me, and does
> work for me under rules I set, which I can reach from my phone at 4 a.m.

Three ideas carry the vision:

1. **Memory**: the agents share one memory, the owner's notes and structured
   data, so the owner never repeats context.
2. **Agents**: real agent harnesses (Claude Code first, any
   [ACP](https://agentclientprotocol.com) agent later) run in a sandbox on the
   homelab, with a general agent and role agents.
3. **Control**: every action an agent takes is governed by a per-role policy
   (`auto`, `propose`, `deny`), approved by the owner when needed, and audited.

### Product principles

| Principle | In practice |
| --- | --- |
| Daily use is the only measure of success | Every version has an adoption exit criterion. |
| The owner stays in control | Anything that changes the owner's truth or leaves the system is proposed first, until a policy says otherwise. |
| Private by default | Reachable only on the owner's tailnet. No public endpoint unless an ADR says so. |
| Reuse harnesses, build the control plane | Never write an agent harness over raw model APIs. |
| Govern memory, do not rebuild the notebook | Notes stay a plain vault any Markdown editor (Obsidian included) can open; no note editing, rendering or graph features ([ADR-0006](adr/0006-governance-layer-not-notes-app.md)). |
| One home per datum | Notes in Git, structured data in SQLite, no mirrors. |
| Boring technology where possible | New dependencies need a reason in the pull request. |

### North-star metric and guardrails

- **North star: active days per week.** A day counts when the owner sends
  at least one message or approves at least one proposal. Measured from
  SQLite, shown on `/status`.
- **Guardrails** (must not get worse while chasing the north star):
  - zero agent writes outside policy (from v0.2);
  - zero lost or corrupted notes (Git sync conflicts stop sync and alert);
  - restore from backup verified at least once per quarter.

## 2. Where we start (baseline)

Production has run on Proxmox CT 205 since 2026-11-24, built from `main`:

- MCP server over Streamable HTTP with scoped bearer tokens (notes, projects,
  tasks, status, finance).
- Notes in a private Git repository with per-write commits and
  fetch-and-rebase sync, structured data in SQLite.
- Finance ledger with idempotent writes, active records, and legacy import.
- `sb` CLI, `/status` and alerts (ntfy, Discord), Compose deployment, GHCR
  images, CI.

Open and unmerged (agent runtime foundation): sandbox (#2), ACP runner (#7),
CLI run and finance commands (#8), runner in the sandbox (#10), and
follow-ups #11 to #14.

The baseline was released as **v0.0.1** (first tag), so every later change has
a version to compare against.

## 3. Roadmap at a glance

```mermaid
flowchart LR
  B["v0.0.1<br/>Baseline<br/><i>in production</i>"] --> V1
  V1["v0.1<br/>Talk to my second brain<br/><b>NOW</b>"] --> V2
  V2["v0.2<br/>Policies and audit<br/><b>NEXT</b>"] --> V3
  V3["v0.3<br/>The office<br/><b>LATER</b>"] --> V4
  V4["v0.4<br/>Collaboration and events<br/><b>LATER</b>"] --> V10
  V10["v1.0<br/>Public release<br/><b>LATER</b>"] --> P["After 1.0<br/>3D refuge · Bun trial<br/>remote MCP if needed"]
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
| v0.1 | I talk from my phone with an agent that knows me, and it keeps my profile up to date with my approval. | Now | L (~50–70 h) | Dec 2026 – Jan 2027 |
| v0.2 | Every agent action follows a rule I can read, and I can see who did what. | Next | M (~35–45 h) | Feb – Mar 2027 |
| v0.3 | Role agents (finance, dev, content) work in the background on schedules, and I review their work on a board. | Later | L (~60–80 h) | Apr – May 2027 |
| v0.4 | Agents hand work to each other and react to events, and I only step in when asked. | Later | M (~40–50 h) | Jun – Jul 2027 |
| v1.0 | Anyone can run it, read why it is built this way, and trust it. | Later | M (~30–40 h) | Aug 2027 |

\* Windows assume **8 focused hours a week** (the owner's stated capacity is
under 10) with the allocation in §5. They are forecasts, not commitments:
"Now" is committed, "Next" is planned, "Later" is directional. Dates are
re-forecast at each milestone close, never stretched silently.

## 4. Versions in detail

Each version lists: outcome, scope by MoSCoW priority, epics broken into
pull-request-sized issues, exit criteria, the practices it introduces, the
skills to use, and its risks. An issue is one pull request.

### v0.1: Talk to my second brain (NOW)

**Outcome.** From the phone, at any hour, the owner opens a private web app,
chats with a **general agent** that already knows them (profile, goals,
measurements, notes), and approves the updates it proposes to their profile.

**Why first.** It is the use case that failed at 4 a.m. on 2026-11-25, it
proves the whole pipeline end to end (web → server → sandboxed ACP agent →
memory), and it is something the owner can use every day from week one.

**Scope (MoSCoW).**

| Must | Should | Could | Won't (this version) |
| --- | --- | --- | --- |
| Merge the agent runtime stack. Multi-turn chat with the general agent. Profile note loaded into every chat. Measurements table. Proposals approved in the chat. PWA over HTTPS on the tailnet. Chat history in SQLite. | Search past conversations (SQLite FTS5). Resume a conversation after a server restart. Adoption metric on `/status`. | Voice input via the browser. Dark mode polish. Attachments (images). | Roles other than the general agent, background runs, schedules, policy engine, push notifications, other providers, a note editor or viewer in the web app. |

**Epics and issues.** Live status is tracked in the GitHub `v0.1` milestone
(single source of truth), not in manual checkboxes here.

- **E0 · Release process and production baseline** (small, first)
  - `chore(release)` (#20): version `0.0.1`, tag, GitHub Release, GHCR image tag by version; create `CHANGELOG.md` with Keep a Changelog sections; production pins the version tag instead of `main`.
  - `ci` (#45): secret scanning with gitleaks on every pull request.
  - `ops` (#48): align production on CT 205 with the documented deployment and enable alerts.
- **E1 · Agent runtime foundation** (review the open stack against this roadmap, then merge)
  - Owner decisions (#21): `@agentclientprotocol/sdk` pin, Squid egress proxy, worker supervisor over a Unix socket.
  - Rebase and merge in order (#22–#25): #7 → #2 → #10 → #8 and #11–#14. Close any PR whose scope no longer fits and say why in the PR.
  - **Spike (timebox 4 h)** (#26): multi-turn sessions and `session/resume` or `session/load` with `claude-agent-acp`. Outcome recorded in an ADR, even if negative.
- **E2 · Conversations**
  - `feat(data)` (#27): `conversations` and `messages` tables, FTS5 index, migration.
  - `feat(runner)` (#28): session manager: one long-lived ACP session per active conversation, idle timeout, cancel, and resume or replay after restart.
  - `feat(server)` (#29): chat API: create a conversation, send a message (Server-Sent Events stream), list and read history, cancel.
- **E3 · Personal context**
  - Owner task (#30): write the initial profile note in the vault.
  - `feat(data)` (#31): `measurements` table (kind, value, unit, measured_at, source, note) and MCP tools `measurements_list` and `measurements_record` (owner-only write in v0.1).
  - `feat(runner)` (#32): context assembly: the profile note path from config plus a summary of recent measurements, injected at session start; size budget and truncation are tested.
- **E4 · Memory proposals** (the first slice of the v0.2 policy engine)
  - `feat(data)` (#33): `proposals` table (kind, target, payload or diff, base revision, status, actor, conversation).
  - `feat(mcp)` (#34): `memory_propose` tool. The general agent's credential has no direct write to the profile or measurements.
  - `feat(server)` (#35): approve and reject endpoints. Approval applies with a revision check, so a stale proposal fails with `CONFLICT` instead of overwriting.
- **E5 · Web app (PWA)**
  - `feat(web)` (#36): `src/web` with Vite and React, served by Fastify; `vite-plugin-pwa` manifest and offline shell.
  - `feat(web)` (#37): chat screen with assistant-ui over the SSE API; conversation list; markdown rendering.
  - `feat(web)` (#38): proposal card with a diff and Approve and Reject buttons.
  - `feat(server)` (#39): web access through **Tailscale Serve** (HTTPS on the tailnet, which a PWA service worker requires) with owner identity from Tailscale headers checked against an allowlist.
  - `test(web)` (#40): Playwright smoke test of the chat journey.
- **E6 · Operability**
  - `feat(server)` (#41): `/status` reports the agent worker and active sessions; a failed session raises an alert.
  - `feat(server)` (#42): adoption metric (active days, last 14 days) on `/status`.
  - `docs` (#43): runbook for "the agent does not answer", backup scope including the new tables, and restore drill.
  - `docs` (#44): threat model update for the chat surface (see [threat model](threat-model.md)).

**Exit criteria (Definition of Done for the version).**

- Functional: every Must is shipped and deployed on CT 205 from a tagged image.
- Quality: CI green; tests for session lifecycle, proposal conflicts, and the SSE contract; one Playwright smoke test of send-message → streamed answer → approve proposal.
- Operational: a restore drill that includes the new tables passes; the runbook exists.
- Adoption (flexible): used from the phone on **at least 7 of 14 consecutive days**. If it is not met, fix what blocks use before adding scope. v0.2 may start in parallel only when a specific blocker is written down.

**Practices introduced.** Semantic Versioning and releases, the first time-boxed
spike with an ADR, SLO draft (see §6), Playwright end-to-end smoke tests.

**Skills.** `spec-driven-development` (one short spec per epic),
`incremental-implementation`, `api-and-interface-design` (chat API and SSE
contract), `frontend-ui-engineering`, `browser-testing-with-devtools`,
`security-and-hardening`, `documentation-and-adrs`, `c4-architecture`,
`/code-review` before each merge, `shipping-and-launch` for the tag.

**Risks.**

| Risk | Likelihood | Impact | Mitigation |
| --- | --- | --- | --- |
| `claude-agent-acp` cannot resume sessions | Medium | Medium | Spike first; fallback replays the last N messages from SQLite into a new session. |
| The 8-PR open stack takes longer to review than to rewrite | Medium | High | Timebox review per PR; close and re-scope instead of patching endlessly. |
| Health data in prompts leaves the homelab | Certain | Medium | Accepted and documented: the model provider processes prompts. Keep the profile concise; nothing beyond what the owner wrote. |
| The owner does not use it | Medium | High | Adoption exit criterion; the metric is visible on `/status`. |

---

### v0.2: Policies and audit (NEXT)

**Outcome.** Every action any agent can take is named, governed by a rule the
owner can read in the role's configuration, and recorded. Pending actions
gather in one inbox.

**Scope.**

| Must | Should | Could | Won't |
| --- | --- | --- | --- |
| Role configuration (prompt, provider, model, tools, policy) validated with Zod and versioned in Git. Action catalog. Policy engine with `auto`, `propose`, `deny`. Enforcement in the MCP layer. Unified approval inbox. Append-only audit log. First full threat model. Prompt-injection evals. | Policy dry-run ("what would happen if…"). Audit view in the web. | Hash-chained audit log for tamper evidence. Conditions on policies (amount limits, paths). | Multiple users; external policy services. |

**Epics and issues.**

- **E1 · Roles as configuration**: role schema, loader with validation and clear errors, the general agent rewritten as a role.
- **E2 · Policy engine**: action catalog (`notes.write`, `profile.update`, `measurement.record`, `finance.write`, `task.write`, and others); a **policy decision point** (pure function: actor, role, action, resource → effect) and a **policy enforcement point** in every MCP tool call; ADR comparing an in-house evaluator with [Cedar](https://www.cedarpolicy.com) before building.
- **E3 · Inbox**: proposals from every source in one list; approve, reject, or edit and approve; notifications in the web.
- **E4 · Audit log**: who (agent, role, credential), what (action, resource, diff), why (conversation or run), decision (policy or owner), and when. Append-only table, readable in the web.
- **E5 · Security**: full threat model with `threat-model-analyst`; evals for indirect prompt injection (a note that tells the agent to write elsewhere must be blocked by policy, not by the prompt).

**Exit criteria.** Zero writes outside policy in the eval suite and in two
weeks of real use; every decision is visible in the audit log; the threat
model's High findings are fixed or accepted in writing; the adoption
criterion from v0.1 still holds.

**Practices introduced.** Threat modeling (STRIDE plus the OWASP Top 10 for
Agentic Applications), agent evals in CI, policy as code.

**Skills.** `threat-model-analyst`, `security-and-hardening`,
`api-and-interface-design`, `test-driven-development`, `documentation-and-adrs`.

**Risks.** Approval fatigue (mitigation: policy dry-run shows how many
approvals a rule would cause; move safe actions to `auto` deliberately);
policy logic spread across tools (mitigation: one enforcement point, tested
with a table of cases).

---

### v0.3: The office (LATER)

**Outcome.** Finance, dev, and content agents work in the background, on
demand or on schedules, and the owner reviews their runs on a board and
approves their output.

- **Must:** three roles; background runs with the queue (limit 3); a board of runs (queued, running, waiting for owner, done, failed); schedules persisted in SQLite with missed-run handling; Web Push notifications for approvals; the system can **propose** a new role.
- **Should:** Codex through `codex-acp` as a second provider; per-role workspaces; usage and quota per run.
- **Could:** templates for routine runs (morning brief, weekly finance review, weekly weight check-in).
- **Exit:** three roles used every week for two consecutive weeks; no run stuck without an alert.
- **Practices:** SLOs measured (run success rate, time to first token); OpenTelemetry traces for runs following the GenAI semantic conventions.
- **Skills:** `observability-and-instrumentation`, `performance-optimization`, `frontend-ui-engineering`, `roadmap-update` at close.

---

### v0.4: Collaboration and events (LATER)

**Outcome.** Agents delegate and hand work to each other, ask the owner only
when they must, and react to events.

- **Must:** `delegate`, `handoff`, and `ask_owner` tools; run lineage (which run started which); loop guards (maximum depth, run budget, deduplication), which address OWASP ASI08 cascading failures; internal events (finance record due, task overdue).
- **Should:** GitHub events. Because the system is tailnet-only, prefer polling the GitHub API; exposing a single webhook route through Tailscale Funnel with HMAC verification needs its own ADR.
- **Could:** Discord bot for notifications and quick approvals (outbound only, filtered to the owner).
- **Exit:** one multi-agent flow used for real at least weekly for two weeks; loop guards proven by tests.
- **Skills:** `api-and-interface-design`, `security-and-hardening`, `test-driven-development`.

---

### v1.0: Public release (LATER)

**Outcome.** The repository is public under MIT with a new name, and a
stranger can run it in under 15 minutes and understand why it is built this
way.

- **Must:** new name (repository, image, CLI, docs); security review and threat model refresh; README with architecture, quickstart, and demo; complete ADR set; SBOM and build provenance attestations for images; OpenSSF Scorecard in CI; data export.
- **Should:** release automation (release-please or equivalent) from Conventional Commits; a short demo video (use the `studio-script` skill for the script).
- **Exit:** a clean machine reaches a working chat by following the quickstart; no open High security findings.
- **Skills:** `shipping-and-launch`, `ci-cd-and-automation`, `documentation-and-adrs`, `threat-model-analyst` (incremental mode).

### After 1.0 (not planned)

3D refuge (procedural, optional route), Bun runtime trial, remote MCP with
OAuth 2.1 (only if a client outside the tailnet becomes necessary, see
[ADR-0003](adr/0003-private-pwa-over-tailnet.md)), voice conversations.

## 5. Capacity and allocation

With about 8 focused hours a week:

| Share | Hours | For |
| --- | --- | --- |
| 70 % | ~5.5 h | Roadmap issues of the current version |
| 20 % | ~1.5 h | Technical health: dependency updates, flaky tests, refactors the roadmap needs |
| 10 % | ~1 h | Unplanned: incidents, production fixes |

Rule of thumb from the stack that is still open: **work in progress is one
issue at a time and at most two open pull requests.** When something is
added to a version, something else moves to the next one.

## 6. Service levels (draft, measured from v0.3)

| SLI | SLO | Why this number |
| --- | --- | --- |
| Web and API availability, measured by an external probe on the tailnet | 99 % per 30 days (about 7 h of downtime allowed) | A single homelab host; honest, not aspirational. |
| Time to first streamed token in chat, p95 | under 6 s | Most of it is the model provider; above this it feels broken on a phone. |
| Background run success rate | 95 % per 7 days | Failures must be rare enough to trust schedules. |
| Backup restore | Verified quarterly; RPO 24 h, RTO 2 h | Notes and finance are irreplaceable. |

## 7. Cadence

- **Weekly (30 min):** move issues on the project board, check the adoption metric, pick the next issue.
- **At each version close:** release notes, a short retrospective in the milestone (what worked, what did not, one change), and a re-forecast of this roadmap.
- **Monthly:** roadmap review with the `roadmap-update` skill: what changed, what comes off.

## 8. Risk register (cross-version)

| Risk | Signal to watch | Response |
| --- | --- | --- |
| Rework pattern (three earlier rewrites did not reach daily use) | Adoption below 7/14 days for two reviews in a row | Stop adding scope; fix what blocks use. Never restart the repository. |
| Scope creep | A version's issue count grows by more than 30 % | Move issues to the next version in the same review. |
| Provider lock-in or quota limits | A provider changes terms or quotas | ACP keeps providers swappable; memory stays in the owner's systems. |
| Long-lived stacked pull requests | A pull request open longer than two weeks | Merge or close it; never stack more than two. |
| Building a commodity (vault connectors such as Obsidian's already give agents shared notes) | An issue adds a note feature a free editor or connector already has | Drop it and point to ADR-0006; spend the time on policies, approvals and audit. |
| Agent misuse of tools (prompt injection) | An eval or audit entry shows an unexpected write | Policy denies by default; fix the policy, not the prompt. |
