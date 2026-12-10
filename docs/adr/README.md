# Architecture decision records

An ADR records one decision that is expensive to reverse: its context, the
options considered, and the consequences. Format: [MADR](https://adr.github.io/madr/)
(Markdown Architectural Decision Records), short version.

## Rules

- One decision per file, numbered `NNNN-title.md`, never renumbered.
- Status: `Proposed` → `Accepted` → `Superseded by ADR-NNNN` or `Deprecated`; or `Deferred`.
- An accepted ADR is not edited to change the decision; a new ADR supersedes it.
- Editorial edits (wording, links, typos, the status line, removing content
  that does not change the decision) are allowed. Each one adds or extends a
  dated `Edited:` line that says what changed. Git keeps the earlier text.
- Write an ADR when the decision is near and expensive to reverse (the last
  responsible moment), before the code. An ADR for a version that is not
  "Now" stays `Proposed` until that version starts. Decisions that are cheap
  to reverse go in the pull request description instead.
- `Deferred` marks a decision postponed to a named version; it is re-decided
  there, usually by a new ADR.

## Index

Superseded and deferred ADRs are kept, never deleted: they record
why a path was left, and their numbers stay valid references.

### Accepted or proposed

| ADR | Decision | Status |
| --- | --- | --- |
| [0001](0001-hybrid-storage.md) | Notes in Git, structured data in SQLite | Accepted |
| [0008](0008-model-of-you.md) | Position SecondBrain as a model of the owner that every agent can ask | Accepted |
| [0009](0009-localhost-first-exposure.md) | Bind to localhost and leave network exposure to the deployer | Accepted |
| [0010](0010-provider-neutral-agents.md) | Keep the core provider-neutral, with optional per-agent adapters | Accepted; sandbox part superseded by ADR-0011 |
| [0011](0011-remove-server-run-agents.md) | Remove server-run agents | Accepted |
| [0012](0012-path-effects.md) | Enforce memory access with path effects at one point | Accepted; "domain from folder" superseded by ADR-0015 |
| [0013](0013-single-tenant-product.md) | Ship SecondBrain as a single-tenant, self-hosted product | Accepted |
| [0014](0014-brief-in-mcp-instructions.md) | Deliver the brief in MCP instructions, with brief_get for detail | Accepted |
| [0015](0015-classify-notes-by-label.md) | Classify notes by label, with a configurable folder map as default | Accepted |
| [0016](0016-in-process-modules.md) | Add domains as in-process modules enabled in configuration | Accepted |
| [0017](0017-harden-credential-roster.md) | Harden the credential roster instead of adopting OAuth | Accepted |
| [0018](0018-stdio-proxy.md) | Reach the server over stdio through a versioned sb mcp proxy | Accepted |
| [0019](0019-public-edge-for-hosted-clients.md) | Support hosted MCP clients through a public HTTPS edge with a narrow static token | Proposed |
| [0020](0020-propose-note-moves.md) | Move notes only through proposals, as one Git rename | Proposed |

### Superseded or deferred

| ADR | Decision | Status |
| --- | --- | --- |
| [0002](0002-agents-over-acp.md) | Run agents through ACP, Claude Code first | Superseded by ADR-0011 |
| [0003](0003-private-pwa-over-tailnet.md) | Own PWA on the tailnet instead of remote MCP connectors | Superseded by ADR-0009 |
| [0004](0004-policy-engine.md) | Govern agent actions with per-role policies: auto, propose, deny | Superseded by ADR-0012 |
| [0005](0005-web-stack.md) | Web stack: React, Vite, PWA plugin, assistant-ui; server stays on Node 24 | Deferred to v0.4 |
| [0006](0006-governance-layer-not-notes-app.md) | Build the agent governance layer, not a notes app | Superseded by ADR-0008 |
| [0007](0007-chat-session-lifecycle.md) | Keep long-lived ACP chat sessions with session/resume and SQLite replay fallback | Superseded by ADR-0011 |

## Template

```markdown
# NNNN. Title in imperative mood

- Status: Proposed
- Date: YYYY-MM-DD

## Context and problem
## Decision drivers
## Considered options
## Decision
## Consequences
(Good, bad, and what would make us revisit it.)
```
