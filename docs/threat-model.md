# Threat model

Status: **design-level, reviewed against the code on 2026-12-04** for what
v0.1 built: path rules per credential, the session brief in MCP
`instructions` and `brief_get`, the `sb mcp` stdio proxy, the usage metric
and weekly check-in, built-in modules, conflict paths on `/status`, and the
SQLite FTS5 search index, memory proposals (#62), approval through
`sb inbox` (#136), `sb model import` (#138) and the pending proposal cap
(#139). The web app (v0.4) is paused.
A full repository-level analysis with the `threat-model-analyst` skill
(STRIDE-A, data-flow diagrams, CVSS-rated findings) is a v0.2 exit
criterion and is refreshed before v1.0.

Method: [STRIDE](https://learn.microsoft.com/en-us/azure/security/develop/threat-modeling-tool-threats)
per trust boundary, plus the
[OWASP Top 10 for Agentic Applications](https://genai.owasp.org/resource/owasp-top-10-for-agentic-applications/)
(ASI01 to ASI10) for risks specific to agents.

## Assets

| Asset | Sensitivity | Where |
| --- | --- | --- |
| Profile, health measurements, conversations | High (personal, health) | Notes, SQLite |
| Finance ledger | High | SQLite |
| Notes | Medium to high | Git working copy, private Git remote, and a full-text copy in the SQLite search index (#130) |
| Pending proposals | Medium to high: full note text an agent wants to write | SQLite (#62) |
| Role tokens and Git credentials | Critical (they grant the above) | Secret files on the host; each agent's token file for `sb mcp` |
| Integrity of the model (profile, decisions, principles) | High: every agent session receives it in its MCP instructions | Decision and principle notes; only the owner makes them active |

## Trust boundaries

```mermaid
flowchart LR
  subgraph Z0["Owner devices"]
    P["Browser (web app, v0.4)"]
    PC["sb CLI (owner token)"]
    A["The owner's agents (MCP clients)"]
    X["sb mcp proxy (role token)"]
    L["Local vault clone (optional)"]
  end
  subgraph Z1["Docker host: server network"]
    E["Deployer's edge (optional)"]
    S["Server"]
    DB[("SQLite: data, search index, proposals")]
    N[("Notes checkout")]
  end
  subgraph Z2["Internet"]
    M["Model provider"]
    G["Git remote"]
    H["Hosted MCP client (Claude web and mobile)"]
  end
  P -- "session cookie (HTTPS outside localhost)" --> E --> S
  PC -- "MCP + owner token" --> E
  A -- "stdio" --> X -- "MCP + role token" --> E
  H -- "MCP + hosted-chat token, public HTTPS (ADR-0019)" --> E
  S --> DB
  S --> N
  A -- "prompts with what it read, and the brief" --> M
  N -- "Git over HTTPS" --> G
  L -- "git push" --> G
```

Three boundaries matter most:

- **B1**, between an agent and the server. The agent is untrusted: it acts on
  model output that may be steered by injected content. The server starts no
  agents ([ADR-0011](adr/0011-remove-server-run-agents.md)), so MCP is the
  only way in for agents.
- **B2**, the data an agent reads, including the brief it receives at
  connect time, which it then sends to its model provider.
- **B3**, the Git remote. Every server control (path rules, the
  active-model-note rule, proposals) sits on the MCP path. A commit pushed to
  the remote, or made in the checkout, skips all of them and reaches every
  session on the next sync (T18).

## STRIDE for the v0.1 surfaces

Status: `done` means the control exists and has tests; `partial` means part
of it does; `fixed in #N` means a threat found in this review was closed by
that pull request; `in review` means the control is in an open pull request;
`open` means it is not built; `accepted` means it is listed under accepted
risks. A version means it is planned there.

| ID | Threat | Category | Mitigation | Status |
| --- | --- | --- | --- | --- |
| T1 | A token meant for reading notes also reads health, finance and identity notes | Information disclosure | Changed: path rules per credential, as `notesInclude` and `notesExclude` prefixes matched by whole segments and case-insensitively. A hidden note returns `NOT_FOUND`, is left out of lists, search and the brief, and search applies the filter before the limit (tested). Only the `deny` and `read` effects of [ADR-0012](adr/0012-path-effects.md) are built; rules are default-allow (T16). | done (deny, read) |
| T2 | An agent holding the owner token approves its own proposal | Elevation of privilege | Approval is never an MCP tool, for any token: no tool approves or rejects (tested, #62), and approval lives only in `sb inbox`, over HTTP routes that need `memory:approve`, which only the owner credential may hold and must list explicitly (#136). The owner gets no new scope implicitly, so an approval scope is never handed to an agent by accident (#98). Keep the owner token out of agents (T13). | done (#136) |
| T3 | An agent writes the model (profile, decisions) directly | Elevation of privilege | Changed: `notesPropose` prefixes in the roster make a path propose-only for that credential; a direct write fails and the agent sends `memory_propose` (tested, #62). The owner credential cannot have propose rules. Without them, T14 still keeps agents from writing active model notes. | done |
| T4 | An approval overwrites a note edited after the proposal | Tampering | The base revision is checked when the agent proposes and again, under the store lock, when the owner approves; a stale approval fails with `CONFLICT` and the proposal stays pending (tested, #62). | done |
| T5 | A crash between the Git commit and the SQLite update leaves a proposal applied but shown as pending, or applied twice | Tampering | The note is committed with a `Proposal-Id` trailer, then the row is marked applied; boot and approval retries find the commit and do not write again (tested, #62). Only commits the server made for that proposal count (T20). | done |
| T6 | Sensitive data in logs or `/status` | Information disclosure | Logs redact authorization headers, cookies, tokens and secrets. `/status` carries fixed summaries, commit IDs and counts, never Git output or remote URLs. Changed: conflicting note paths appear only for `notes:sync`, which only the owner may hold and which takes no path rules (#128); the usage metric appears only for the owner (#125); invalid model notes are reported as a count (tested). | done |
| T7 | An agent floods writes, proposals or huge notes, filling the disk or the Git history | Denial of service | 1 MiB request body limit; every write is a revertible commit. Changed: pending proposals are capped per role (T21), and the search index keeps a second copy of every note. No per-role rate limit on writes yet. | partial |
| T8 | The brief sends life data to every agent's model provider | Information disclosure | Changed: the brief now arrives at connect time in `initialize` instructions ([ADR-0014](adr/0014-brief-in-mcp-instructions.md)), so it reaches the provider of every session, not only those that call `brief_get`. It is built only from what the token may read (T1, T12), holds one-line statements within about 400 tokens, and has no domain filter of its own (T17). | partial |
| T9 | An imported instruction file or ADR carries an injected instruction that becomes a decision | Tampering | `sb model import` creates proposals only, through `memory_propose`; each note records its file in `imported-from` and the proposal's `source`, and nothing is written without approval (tested). A re-run skips items already proposed, matched by source path and content hash through `memory_proposals_find`. The owner still has to read imported text before approving (T19). | done (#138) |
| T10 | No record of who changed what | Repudiation | Notes: the acting role is the commit author. Proposals keep actor, decider, timestamps and a rejection reason, and the applied commit has the agent as author and an `Approved-By` trailer (#62). Where an approval came from (`cli`) is recorded in `decided_via` (#136). SQLite rows of other tables record no actor yet (audit F9); full audit log in v0.2. | done (notes, proposals), v0.2 |
| T11 | Someone who can reach the server, through an edge the deployer added, calls it | Spoofing | The server binds to `127.0.0.1`; every request needs a bearer token; Host and Origin allowlists ([ADR-0009](adr/0009-localhost-first-exposure.md)). Changed: with a public edge for hosted clients ([ADR-0019](adr/0019-public-edge-for-hosted-clients.md)) anyone on the internet reaches `/mcp`, so the token is the only barrier; the edge publishes `/mcp` only. Web sessions and CSRF defences come with the v0.4 web app. | done (MCP), v0.4 (web) |
| T12 | The brief in `initialize` instructions carries notes the token may not read | Information disclosure | The brief is built only through the credential's notes view; tools and the brief share one filter, and the type checker rejects unfiltered access from tools (#109). A token without `notes:read` gets no brief (tested). | done |
| T13 | The stdio proxy is configured with the owner token, giving an agent approval rights | Elevation of privilege | `sb mcp` requires `--token-file` and never reads the CLI's `SB_MCP_TOKEN_FILE`, which holds the owner token (tested); approval is not an MCP tool, so even a misconfigured proxy cannot approve ([ADR-0018](adr/0018-stdio-proxy.md)). | done |
| T14 | An agent with `notes:write` writes an active decision or principle, which every later session receives in its `initialize` instructions (persistent prompt injection) | Tampering | Only the owner can create, change or retire an active model note through the server; agents may write `draft` or `pending` ones (tested). Model folders can also be propose-only (T3). The Git path skips this check (T18). | done |
| T15 | An agent records the weekly check-in score and grades its own work, so the success measure lies | Tampering | `checkin_record` needs `checkin:write`, which only the owner credential may hold and must list on purpose; agents never see the tool (tested). Usage events store kind, role and time only, never queries or paths. | done |
| T16 | A new folder of sensitive notes is readable by every agent token, because path rules are default-allow | Information disclosure | A credential without `notesInclude` reads every note that no `notesExclude` prefix covers. Give agent credentials an include list (an allowlist), not only excludes. [ADR-0015](adr/0015-classify-notes-by-label.md) makes unclassified notes denied for agents. | open (ADR-0015) |
| T17 | The brief leaks one life domain into unrelated work, for example health or finance decisions into every coding session | Information disclosure | The connect-time brief holds every active decision and principle the token can see, the same for every session, with no relevance filter. Keep model notes about sensitive domains under prefixes that coding tokens exclude (T1, T16). Domain scoping per token is v0.2. | open (v0.2) |
| T18 | A commit pushed to the notes remote, or made in the checkout, writes the model with no server control: an injected active decision reaches every session's instructions on the next sync | Tampering | Accepted for v0.1 (see below). Operators protect the remote with branch protection and keep agents out of local vault clones and Git credentials ([deploy](deploy.md#protecting-the-notes-remote)). The brief is built only from valid notes, one line each, at most 300 characters, within the size budget. Signed model notes are a v0.2 Should ([roadmap](roadmap.md)). | accepted, v0.2 |
| T19 | A proposed note carries an injected instruction (in its body, in markup a viewer hides, or in a `source` that claims authority); once approved it reaches agents through `notes_read` or the brief | Tampering | Nothing changes until the owner approves, outside MCP (T2). Model notes in a proposal must pass the schema. `sb inbox` shows the raw diff with invisible and direction-changing characters as `<U+XXXX>`, keeps paths and `source` on one line so they cannot fake another proposal (tested), flags HTML comments, HTML tags and link reference definitions as HIDDEN CONTENT, and labels `source` "claimed by agent, unverified" (#136). | done (#136) |
| T20 | Someone who can push to the notes remote writes a commit with a `Proposal-Id` trailer, so boot reconciliation or approval marks a proposal applied that never landed | Tampering, repudiation | A trailer counts only on a commit the server committed, authored by the proposer, whose tree holds the proposed content at the proposal's path. Other trailer commits are ignored, never block a real approval, and show on `/status` as `proposals` `suspicious_trailer` with their commit IDs (tested, #62; [runbook](deploy.md#proposals-degraded-suspicious_trailer)). Git identities are not authenticated, so this stops trailer-only forgery, not someone who can push the real content (T18). | fixed in #132 |
| T21 | An agent floods the inbox until the owner approves without reading (approval fatigue) | Elevation of privilege | Every proposal needs a decision, and the inbox shows a diff per proposal (#136); `sb inbox review` asks about each one, and an approval must name the proposal's ID, so repeated or early input approves nothing. Each role may have at most `SB_PROPOSALS_MAX_PENDING` pending proposals (default 20); past it `memory_propose` returns `CONFLICT` and stores nothing, and `/status` reports `pending_cap_reached` with the roles at the cap (tested). | fixed in #139 |
| T22 | The search index exposes note text outside the vault: SQLite files and their backups hold every note, deleted note text may stay in free pages and the WAL, and BM25 ranking uses statistics from notes the caller cannot see | Information disclosure | Hidden notes never appear in results (tested). The index is derived and rebuilt at each start (#130). Treat the data volume and its backups like the vault itself. The ranking side channel is accepted (see below). | done (filter), accepted (side channel) |
| T23 | `sb` or the `sb mcp` proxy sends its token in clear text, because `SB_MCP_URL` may be plain `http:` to another host | Information disclosure, spoofing | `sb` and `sb mcp` refuse `http:` unless the host is loopback (`localhost`, `127.0.0.0/8`, `::1`); `https:` is allowed everywhere (tested). The token comes from a file that must be a regular file with a valid token; the CLI warns when other users can read it, refuses redirects, and the proxy never reads the owner's token file (T13). | fixed in #134 |
| T24 | A leaked role token stays valid indefinitely | Spoofing | Revocation means removing the roster entry and restarting the server. Token expiry, live roster reload and `sb token revoke` are decided in [ADR-0017](adr/0017-harden-credential-roster.md). | open (ADR-0017) |
| T25 | The hosted-client token leaks from the client provider, which stores it in a way it does not document | Spoofing, information disclosure | The `hosted-chat` role reads only the notes chat needs, has no `notes:write`, finance, approval or check-in scope, and at most proposes model notes (T2, T3); its token is used nowhere else, so revoking it affects nothing else ([ADR-0019](adr/0019-public-edge-for-hosted-clients.md)). Revocation still needs a restart (T24). | open (ADR-0019) |
| T27 | An agent moves a note out of a `propose` folder into one it may write, then edits it freely; or moves it into a folder another token reads, disclosing it | Elevation of privilege, information disclosure | A move is never direct: `notes_move` only proposes, and the owner approves it in `sb inbox`, which shows source and destination and warns that the new folder's rules apply ([ADR-0020](adr/0020-propose-note-moves.md)). The source must be visible to the caller. A destination hidden from the caller is not checked at proposal time, so the answer does not reveal hidden notes (tested). | done |
| T26 | The public endpoint draws scanning, token guessing or request floods | Denial of service, spoofing | Tokens are random and long, so guessing fails; the edge publishes `/mcp` only, so `/healthz`, `/status` and the inbox routes stay private; the 1 MiB body limit and request timeouts apply. No per-IP rate limit in the server; an edge that can filter by source IP should allow only the provider's egress range. | open (ADR-0019) |

## Agentic risks (OWASP ASI)

| OWASP | How it shows up here | Control | Status |
| --- | --- | --- | --- |
| ASI01 Agent goal hijack | A note, a proposal, the brief, a web page or an imported file contains instructions the agent follows. | The server decides, not prompts: path rules per token (T1), owner-only active model notes (T14), proposals (T3, T19); injection evals in v0.2. | partial, v0.2 |
| ASI02 Tool misuse | The agent calls a legitimate tool with harmful arguments (for example, overwriting a note). | Revision checks on every write; Git history for revert; path rules decide what it may read and where it may write. Disabled modules register no tools (#127). Arguments are not checked (accepted in ADR-0012). | done |
| ASI03 Identity and privilege abuse | One role's token used for another role's actions, or a leaked token reused. | One token per role, scopes checked on every call, owner-only scopes refused for other roles, each token configured only in that role's agent through `sb mcp --token-file`. No expiry yet (T24). | partial |
| ASI04 Agentic supply chain | A compromised MCP server dependency, npm package, or optional agent plugin. | Lockfile installs, Dependabot, plugins shipped only from this repository. | done |
| ASI06 Memory and context poisoning | A bad model note poisons every future session through the brief. | Only the owner makes a model note active (T14); proposals show a diff and their claimed source (T19); the model is versioned in Git and revertible. Commits from the Git remote are trusted, an accepted risk until signed model notes in v0.2 (T18). | partial |
| ASI09 Human-agent trust exploitation | An agent's proposal is worded to win approval, or proposals arrive so often that the owner approves without reading. | Approval only by the owner, outside MCP (T2); raw diffs with hidden content revealed in the inbox (T19); a pending cap per role (T21). Persuasive wording still depends on the owner reading. | done (#136, #139) |
| ASI10 Rogue agents | An agent acts outside its role over time. | Remove its credential from the roster and restart (today's kill switch); audit log review in v0.2. | done, v0.2 |

The other ASI entries are reviewed in the full v0.2 analysis.

## Accepted risks

| Risk | Why accepted | Revisit when |
| --- | --- | --- |
| What an agent reads is processed by its model provider | The user chooses each agent and its provider; the server limits what each token can read (T1, T8) but cannot see the prompt. | A local model is good enough for daily agents. |
| Finance, tasks and projects are checked per scope, not per record | ADR-0012 keeps path effects to notes; finance writes are idempotent and reversible. | An agent needs finance access narrower than read or write. |
| Search ranking reflects notes the caller cannot see (T22) | BM25 uses statistics from the whole index, so a careful caller could infer that hidden notes contain a word. The signal is weak and needs many queries; separate indexes per credential would cost far more. | Notes are shared with a token that should not learn anything about hidden ones. |
| Commits from the notes remote change the model without server checks (T18) | The owner edits notes in any Markdown editor and pushes, which is a legitimate path, so the server cannot reject remote commits; and Git author identities are not authenticated, so it cannot tell the owner's commits from others. Protecting push access to the remote is the operator's control ([deploy](deploy.md#protecting-the-notes-remote)). | v0.2: model notes changed outside the server reach the brief only with a commit signed by a trusted key. |
| An agent with `notes:write` saves a wrong or injected ordinary note directly, in any folder its token may write | Approving every note made the owner review routine text, which invites approval without reading (T21). The note can reach later sessions through `notes_read` and `notes_search`, but not the brief: an active decision or principle is refused in every folder (T14), and paths in `notesPropose` still need approval (T3). The strongest path is the vault's root `AGENTS.md` and `Home.md`, which the skill tells agents to read first and follow, so the recommended `notesPropose` lists both. Each write is one Git commit authored by the role, so it can be found and reverted. | A wrong note goes unnoticed and misleads a later session, or the v0.2 injection evals show a harmful chain through ordinary notes. |
| Single host, no high availability | Personal system; RTO of 2 hours is acceptable. | Downtime blocks daily use. |

## Still to analyse

Items below are not built yet; each gets its own threats and tests when it
is built.

| Change | New threat | Planned mitigation |
| --- | --- | --- |
| Local install (v1.0); the server is optional | The memory sits on the owner's computer that can be lost or stolen, or that other local processes can read | Bind to loopback only; keep data under the user's profile; document disk encryption; give the server mode its own boundary review |
| Import from a session-memory tool (v0.2 Could) | Session memory is untrusted input; a captured page or file can carry an indirect prompt injection | The import only creates proposals that the owner approves; it never writes directly; proposals show their source |
| Optional per-agent adapters (hooks, packaged plugins) | Plugins become a supply-chain surface: a tampered plugin or hook runs code inside the user's agent | Plugins ship from this repository only, pinned by version; hooks stay minimal and readable; releases are signed (v1.0 provenance) |
