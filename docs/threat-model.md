# Threat model

Status: **design-level, refreshed 2026-12-03** for v0.1 under
[ADR-0008](adr/0008-model-of-you.md): the session brief, memory proposals and
the decisions import, on top of what is built today (MCP with scoped tokens,
notes, tasks, projects, finance, `/status`). The web app is v0.4. A full
repository-level analysis with the `threat-model-analyst` skill (STRIDE-A,
data-flow diagrams, CVSS-rated findings) is a v0.2 exit criterion and is
refreshed before v1.0.

Method: [STRIDE](https://learn.microsoft.com/en-us/azure/security/develop/threat-modeling-tool-threats)
per trust boundary, plus the
[OWASP Top 10 for Agentic Applications](https://genai.owasp.org/resource/owasp-top-10-for-agentic-applications/)
(ASI01 to ASI10) for risks specific to agents.

## Assets

| Asset | Sensitivity | Where |
| --- | --- | --- |
| Profile, health measurements, conversations | High (personal, health) | Notes, SQLite |
| Finance ledger | High | SQLite |
| Notes | Medium to high | Git working copy, private Git remote |
| Role tokens and Git credentials | Critical (they grant the above) | Secret files on the host; each agent's MCP config |
| Integrity of the model (profile, decisions, principles) | High: every agent acts on it | `01-core/` and the decision notes; only owner approval changes them |

## Trust boundaries

```mermaid
flowchart LR
  subgraph T0["Owner devices"]
    P["Browser (web app, v0.4)"]
    PC["sb CLI"]
    A["The owner's agents (MCP clients)"]
  end
  subgraph T1["Docker host: server network"]
    E["Deployer's edge (optional)"]
    S["Server"]
    DB[("SQLite")]
    N[("Notes")]
  end
  subgraph T3["Internet"]
    M["Model provider"]
    G["Git remote"]
  end
  P -- "session cookie (HTTPS outside localhost)" --> E --> S
  PC -- "MCP + bearer token" --> E
  S --> DB
  S --> N
  A -- "MCP + role token" --> E
  A -- "prompts with what it read" --> M
  N -- "Git over HTTPS" --> G
```

The two boundaries that matter most: **B1**, between an agent and the server
(the agent is untrusted: it acts on model output that may be steered by
injected content), and **B2**, the data an agent reads and then sends to its
model provider. The server starts no agents
([ADR-0011](adr/0011-remove-server-run-agents.md)), so B1 is the only way in.

## STRIDE for the v0.1 surfaces

Milestone `built` means the control exists and has tests; a version means it
is planned there.

| ID | Threat | Category | Mitigation | Milestone |
| --- | --- | --- | --- | --- |
| T1 | A token meant for reading notes also reads health, finance and identity notes | Information disclosure | Path effects per credential: denied prefixes return `NOT_FOUND` and are left out of lists and search ([ADR-0012](adr/0012-path-effects.md)). Until then, every `notes:read` token reads every note. | v0.1 |
| T2 | An agent holding the owner token approves its own proposal | Elevation of privilege | Approval is never an MCP tool; it lives on the owner's CLI path (#62, #63). The owner no longer gets new scopes implicitly, so an approval scope is never handed to an agent by accident (#98). Keep the owner token out of agents. | built (scopes), v0.1 (approval) |
| T3 | An agent writes the model (profile, decisions) directly | Elevation of privilege | The model folders are `propose` prefixes for agent credentials; their writes become proposals (#62, ADR-0012). | v0.1 |
| T4 | An approval overwrites a note edited after the proposal | Tampering | Base-revision check; a stale approval fails with `CONFLICT`. | v0.1 (#62) |
| T5 | A crash between the Git commit and the SQLite update leaves a proposal applied but shown as pending, or applied twice | Tampering | Commit with a `Proposal-Id` trailer first, then mark the row; reconcile on boot from the trailers (#62). | v0.1 |
| T6 | Sensitive data in logs or `/status` | Information disclosure | Logs redact authorization headers, cookies, tokens and secrets. `/status` carries fixed summaries, commit IDs and counts, never Git output, remote URLs or note paths (tested). | built |
| T7 | An agent floods writes or huge notes, filling the disk or the Git history | Denial of service | 1 MiB request body limit; every write is a revertible commit. No per-role rate limit yet. | built (partial) |
| T8 | The brief sends life data to every agent's model provider | Information disclosure | The brief is built only from what the token may read (T1), so a coding token whose path rules exclude health and finance never receives them; it holds one-line statements only, within a size budget; `brief_get` lists the note behind each line. Domain defaults per token come with v0.2 scoping. | built (#66) |
| T9 | An imported instruction file or ADR carries an injected instruction that becomes a decision | Tampering | `sb import decisions` creates proposals only, each showing its source file; nothing is written without approval. | v0.1 (#64) |
| T10 | No record of who changed what | Repudiation | Notes: the acting role is the commit author. Proposals keep actor, approver and timestamps. SQLite rows record no actor yet (audit F9); full audit log in v0.2. | built (notes), v0.1 → v0.2 |
| T11 | Someone who can reach the server, through an edge the deployer added, calls it | Spoofing | The server binds to `127.0.0.1`; every request needs a bearer token; Host and Origin allowlists ([ADR-0009](adr/0009-localhost-first-exposure.md)). Web sessions and CSRF defences come with the v0.4 web app. | built (MCP), v0.4 (web) |
| T12 | The brief in `initialize` instructions carries notes the token may not read | Information disclosure | The brief is built only through the credential's notes view; tools and the brief share one filter, and the type checker rejects unfiltered access from tools (#109, [ADR-0014](adr/0014-brief-in-mcp-instructions.md)). A token without `notes:read` gets no brief (tested). | built (#66) |
| T14 | An agent with `notes:write` writes an active decision or principle, which every later session receives in its `initialize` instructions (persistent prompt injection) | Tampering | Only the owner can create, change or retire an active model note; agents may write `draft` or `pending` ones (tested, #66). From v0.1.1, agent changes to the model are proposals (#62). | built (#66) |
| T13 | The stdio proxy is configured with the owner token, giving an agent approval rights | Elevation of privilege | `sb mcp` requires `--token-file` and never reads the CLI's `SB_MCP_TOKEN_FILE`, which holds the owner token (tested); approval is not an MCP tool, so even a misconfigured proxy cannot approve ([ADR-0018](adr/0018-stdio-proxy.md)). | built (#113) |
| T20 | Someone who can push to the notes remote writes a commit with a `Proposal-Id` trailer, so boot reconciliation or approval marks a proposal applied that never landed | Tampering | A trailer counts only on a commit the server committed, authored by the proposer, whose tree holds the proposed content at the proposal's path. Other trailer commits are ignored, never block a real approval, and show on `/status` as `proposals` `suspicious_trailer` with their commit IDs (tested, #62). Git identities are not authenticated, so this stops trailer-only forgery, not someone who can push the real content. | built (#62) |
| T15 | An agent records the weekly check-in score and grades its own work, so the success measure lies | Tampering | `checkin_record` needs `checkin:write`, which only the owner credential may hold and must list on purpose; agents never see the tool (tested, #67). Usage events store kind, role and time only, never queries or paths. | built (#67) |

## Agentic risks (OWASP ASI)

| OWASP | How it shows up here | Control | Milestone |
| --- | --- | --- | --- |
| ASI01 Agent goal hijack | A note, web page, or imported file contains instructions the agent follows. | The server decides, not prompts: path effects per token ([ADR-0012](adr/0012-path-effects.md)); proposals for every write; injection evals. | v0.1 partial, v0.2 |
| ASI02 Tool misuse | The agent calls a legitimate tool with harmful arguments (for example, overwriting a note). | Revision checks on every write; Git history for revert; path effects decide where it may write. Arguments are not checked (accepted in ADR-0012). | built, v0.1 |
| ASI03 Identity and privilege abuse | One role's token used for another role's actions. | One token per role, scopes checked on every call, each token configured only in that role's agent. | v0.1 |
| ASI04 Agentic supply chain | A compromised MCP server dependency, npm package, or optional agent plugin. | Lockfile installs, Dependabot, plugins shipped only from this repository. | v0.1 |
| ASI06 Memory and context poisoning | A bad proposal approved once poisons every future session. | Proposals show a diff and their source; the model is versioned in Git and revertible; owner approval required, on a path agents cannot reach (T2). | v0.1 |
| ASI10 Rogue agents | An agent acts outside its role over time. | Remove its credential from the roster and restart (today's kill switch); audit log review in v0.2. | built, v0.2 |

The other ASI entries are reviewed in the full v0.2 analysis.

## Accepted risks

| Risk | Why accepted | Revisit when |
| --- | --- | --- |
| What an agent reads is processed by its model provider | The user chooses each agent and its provider; the server limits what each token can read (T1, T8) but cannot see the prompt. | A local model is good enough for daily agents. |
| Finance, tasks and projects are checked per scope, not per record | ADR-0012 keeps path effects to notes; finance writes are idempotent and reversible. | An agent needs finance access narrower than read or write. |
| Single host, no high availability | Personal system; RTO of 2 hours is acceptable. | Downtime blocks daily use. |

## Still to analyse

Items below are not built yet; each gets its own threats and tests when it
is built.

| Change | New threat | Planned mitigation |
| --- | --- | --- |
| Local install (v1.0); the server is optional | The memory sits on the owner's computer that can be lost or stolen, or that other local processes can read | Bind to loopback only; keep data under the user's profile; document disk encryption; give the server mode its own boundary review |
| Import from a session-memory tool (v0.2 Could) | Session memory is untrusted input; a captured page or file can carry an indirect prompt injection | The import only creates proposals that the owner approves; it never writes directly; proposals show their source |
| Optional per-agent adapters (hooks, packaged plugins) | Plugins become a supply-chain surface: a tampered plugin or hook runs code inside the user's agent | Plugins ship from this repository only, pinned by version; hooks stay minimal and readable; releases are signed (v1.0 provenance) |
