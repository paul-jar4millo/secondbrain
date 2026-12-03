# Threat model

Status: **initial, design-level** (2026-11-25). It covers the surfaces that
v0.1 adds: the web chat, agent sessions, and memory proposals. A full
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
| Role tokens, Git credentials, agent logins | Critical (they grant the above) | Secret files, agent login volume |
| Integrity of the owner's truth | High | Everything agents can write |

## Trust boundaries

```mermaid
flowchart LR
  subgraph T0["Owner devices"]
    P["Browser (web app)"]
    PC["CLI, desktop agents"]
  end
  subgraph T1["Docker host: server network"]
    E["Deployer's edge (optional)"]
    S["Server"]
    DB[("SQLite")]
    N[("Notes")]
  end
  subgraph T2["Docker host: agents-internal network"]
    W["Worker"]
    A["Agent process"]
    X["Egress proxy"]
  end
  subgraph T3["Internet"]
    M["Model provider"]
    G["Git remote"]
  end
  P -- "session cookie (HTTPS outside localhost)" --> E --> S
  PC -- "MCP + bearer token" --> E
  S --> DB
  S --> N
  S -- "Unix socket" --> W --> A
  A -- "MCP + role token" --> S
  A --> X -- "allowlisted HTTPS" --> M
  N -- "Git over HTTPS" --> G
```

The two boundaries that matter most: **B1**, between the agent process and
the server (the agent is untrusted: it acts on model output that may be
steered by injected content), and **B2**, the data that leaves for the model
provider.

## STRIDE for the v0.1 surfaces

| ID | Threat | Category | Mitigation | Milestone |
| --- | --- | --- | --- | --- |
| T1 | Someone who can reach the server, through any edge the deployer added, calls the web API | Spoofing | The server binds to `127.0.0.1`. The web app needs a session obtained with the owner token; sessions expire and can be revoked. An opt-in trusted proxy header is accepted only from configured proxy addresses ([ADR-0009](adr/0009-localhost-first-exposure.md)). | v0.4 |
| T2 | A web page in the browser makes a state-changing request to the API (CSRF) | Tampering | `SameSite=Strict` session cookie, `Origin` check and a CSRF token on state-changing routes, strict CORS and Content Security Policy. | v0.4 |
| T3 | The agent writes the profile or measurements directly | Elevation of privilege | The general role's token has no write scope for them; it can only call `memory_propose`. | v0.1 |
| T4 | An approval overwrites a profile edited after the proposal | Tampering | Base-revision check; stale approvals become `conflict`. | v0.1 |
| T5 | Sensitive data in logs or `/status` | Information disclosure | pino redaction extended to message bodies; logs carry ids, not content. | v0.1 |
| T6 | A runaway session consumes quota or CPU | Denial of service | Idle timeout, one session per conversation, container CPU and memory limits, run budget. | v0.1 |
| T7 | No record of who approved what | Repudiation | Proposals keep actor, approver, and timestamps; full audit log in v0.2. | v0.1 → v0.2 |
| T8 | Agent escapes to the LAN or the host | Elevation of privilege | Sandbox container (non-root, read-only rootfs, no capabilities), internal network, proxy blocks private ranges (PR #2). | v0.1 |

## Agentic risks (OWASP ASI)

| OWASP | How it shows up here | Control | Milestone |
| --- | --- | --- | --- |
| ASI01 Agent goal hijack | A note, web page, or imported file contains instructions the agent follows. | Policies decide, not prompts ([ADR-0004](adr/0004-policy-engine.md)); proposals for every write; injection evals. | v0.1 partial, v0.2 |
| ASI02 Tool misuse | The agent calls a legitimate tool with harmful arguments (for example, overwriting a note). | Per-action policy with resource conditions; revision checks; Git history for revert. | v0.2 |
| ASI03 Identity and privilege abuse | One role's token used for another role's actions. | One token per role, scopes checked on every call, tokens mounted only into that role's process. | v0.1 |
| ASI04 Agentic supply chain | A compromised agent adapter, MCP server, or npm package. | Pinned adapter versions, allowlisted executables in the worker, Dependabot, egress allowlist. | v0.1 |
| ASI06 Memory and context poisoning | A bad proposal approved once poisons every future session. | Proposals show a diff; profile is versioned in Git and revertible; owner approval required. | v0.1 |
| ASI08 Cascading failures | Agents delegate to each other in a loop. | Maximum delegation depth, run budget, deduplication. | v0.4 |
| ASI10 Rogue agents | An agent acts outside its role over time. | Deny by default, audit log review, kill switch per role. | v0.2 |

The other ASI entries are reviewed in the full v0.2 analysis.

## Accepted risks

| Risk | Why accepted | Revisit when |
| --- | --- | --- |
| Prompts with profile and health data are processed by the model provider | No local model matches the harness quality; the provider's data terms are accepted. | A local model is good enough for the general agent. |
| Single host, no high availability | Personal system; RTO of 2 hours is acceptable. | Downtime blocks daily use. |

## Changes under ADR-0008 (planned, not built)

[ADR-0008](adr/0008-model-of-you.md) changes where SecondBrain runs and what
reaches agent prompts. None of the items below exists yet; each one gets its
own threats and tests when it is built.

| Change | New threat | Planned mitigation |
| --- | --- | --- |
| Laptop-first default; the server is optional | The memory sits on a developer laptop that can be lost or stolen, or that other local processes can read | Bind to loopback only; keep data under the user's profile; document disk encryption; give the server mode its own boundary review |
| Session-start brief about the owner | Life data (health, finance, goals) reaches every agent prompt and the model provider | Scope each brief to the task and the agent's role; coding briefs exclude health and finance by default; set a size budget; log which notes went into each brief |
| Import from a session-memory tool (v0.2 Could) | Session memory is untrusted input; a captured page or file can carry an indirect prompt injection | The import only creates proposals that the owner approves; it never writes directly; proposals show their source |
| One plugin per agent (Claude Code, Codex, Gemini, Copilot) | Plugins become a supply-chain surface: a tampered plugin or hook runs code inside the user's agent | Plugins ship from this repository only, pinned by version; hooks stay minimal and readable; releases are signed (v1.0 provenance) |
