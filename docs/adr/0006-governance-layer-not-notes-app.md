# 0006. Build the agent governance layer, not a notes app

- Status: Superseded by ADR-0008
- Date: 2026-11-25
- Edited: 2026-12-03 (product comparisons removed; Obsidian kept only as a compatibility fact; drivers restated as criteria; the decision is unchanged; 2026-12-03: drivers restated as product requirements after the design review)

## Context and problem

Vault connectors for agents now give any agent access to a local Markdown
vault. That covers the promise this project's README opens with: agents share
one memory, kept in open files the owner controls. Most of what runs in
production today (note tools over MCP, Git-backed notes) is now available for
free, with mature editors on top.

What those connectors do not provide is control over what an agent does with
that memory. An agent with write access edits the files directly: no policy
outside its prompt, no proposal the owner approves, no audit trail of agent
actions, no sandbox, and no invariants for structured data such as a
double-entry ledger. Building more note features would compete with free
tools on their strongest ground and leave the part only this project offers
unbuilt.

## Decision drivers

- A single maintainer with a few hours a week: spend effort only where no free tool already does the job.
- Agent safety must not depend on the prompt (ADR-0004).
- Notes stay plain files the owner can edit without the application (ADR-0001).
- A desktop Markdown editor on the phone needs a local vault copy and
  multi-device sync, the second-largest pain of the [previous project](../previous-version-postmortem.md).

## Considered options

1. Keep the current scope: memory, note tools and agents as one product.
2. Governance layer: notes stay compatible with Obsidian and other Markdown
   editors, any of which can serve as the editor; the project builds
   policies, approvals, audit, the sandboxed agent runtime and structured
   domains (finance, tasks, measurements).
3. Personal and learning project only, with no public release.
4. Drop the project: a Markdown editor with a vault connector plus a small
   finance tool.

## Decision

Option 2.

- The notes repository stays a plain Markdown vault any editor, Obsidian
  included, can open (Markdown, front matter, wikilinks, attachments at their
  paths). No editor is a **dependency**; on the phone the owner uses the PWA
  (ADR-0003), not a synced vault.
- The project does not build note editing, rendering, graph or advanced
  search features. Note tools stay minimal: read, list, search, write through
  policy.
- Agents reach notes only through this server. Giving an agent a direct
  vault connector (an editor's connector or a filesystem MCP) bypasses every
  policy, so the documentation says not to.
- The product is the control plane: per-role policies, the approval inbox,
  the audit log, the sandbox and structured data with real invariants.

## Consequences

- Good: no effort on a commodity; the README can state in one line what this
  does that a vault connector does not; v0.2 (policies and audit) becomes the
  core of the product, not an add-on.
- Bad: the differentiator is mostly unbuilt until v0.2; the owner may edit
  notes in a Markdown editor while agents write through the server, so the
  Git sync must be tested against those edits; the public release competes in a
  crowded field of self-hosted agents.
- Revisit if: vault connectors gain per-agent policies, approvals and audit;
  or v0.2 does not block an out-of-policy write in its eval suite.
