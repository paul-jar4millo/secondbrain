# 0012. Enforce memory access with path effects at one point

- Status: Accepted; the "domain comes from the folder" rule is superseded by [ADR-0015](0015-classify-notes-by-label.md)
- Date: 2026-12-03
- Edited: 2026-12-03 (drivers restated as product requirements after the design review; the decision is unchanged)
- Supersedes: [ADR-0004](0004-policy-engine.md)

## Context and problem

ADR-0004 chose a policy engine: an action catalog, per-role effects (`auto`,
`propose`, `deny`), one enforcement point and an audit log, with the engine
left for v0.2 and the evaluator (in-house or Cedar) still open. Since then:

- [ADR-0008](0008-model-of-you.md) narrowed the product to a model of the
  owner that agents read. What needs governing is mostly which notes an
  agent may read and whether it may change the model, not a catalog of
  external actions.
- The enforcement point already exists: every MCP call passes the role's
  scope check before a tool runs.
- Vaults are organized by folders, and a folder is always present, while
  tags are often missing. The default layout uses `01-core/` for the model,
  `02-domains/<domain>/` for each life domain, and `99-meta/` for
  conventions.
- Today any token with `notes:read` can read every note, health and finance
  included, which breaks ADR-0008's "the server enforces scope".

## Decision drivers

- Safety must not depend on the prompt (unchanged from ADR-0004).
- A single maintainer: the mechanism must be small enough to test
  completely.
- Policy should follow how users already organize notes, not a second
  taxonomy that drifts.

## Considered options

| Option | What | Cost | Risk |
| --- | --- | --- | --- |
| 1. Path effects at the existing enforcement point | Each credential gets `notes` rules: path prefix → `read`, `propose`, `write` or `deny`. | Small to medium; reuses the scope check and the proposals table (#62) | Coarse: it does not look at arguments, such as finance amounts |
| 2. Keep ADR-0004 as written | In-house evaluator with an action catalog, deny by default, dry-run | Large | Approval fatigue and test surface for one user; likely unused |
| 3. Cedar | A policy language that can be analyzed formally | Large, plus a WASM or native dependency | Ceremony at this scale |
| 4. Scopes only (today) | A role can or cannot call a tool | None | Fails ADR-0008: a reader token reads health notes |

## Decision

Option 1.

- **Rules.** A credential in the roster may list `notes` rules, each a path
  prefix and an effect. The longest matching prefix wins; paths that match
  no rule get the credential's default (`read` when it has `notes:read`).
  The owner gets `write` everywhere and cannot be narrowed by mistake.
- **Effects.**
  - `deny`: the note does not exist for this token. Reads return
    `NOT_FOUND`, and lists and search leave it out, so a denied path does
    not reveal that it exists.
  - `read`: read, list and search.
  - `propose`: read, and writes become proposals the owner approves (#62).
  - `write`: direct writes with a revision check.
- **One enforcement point.** The notes tools apply the rules through one
  filter passed to the notes store. No tool checks paths on its own.
- **Domain comes from the folder.** `02-domains/<domain>/` gives a note its
  domain; a `domain/` tag is only an override. v0.2 domain scoping is a set
  of rules over these prefixes, not a new mechanism.
- **Not covered.** Tasks, projects and finance keep scope-level checks
  (`finance:read`, `finance:write`). Approval is never an MCP tool (#62).
  The audit log stays a separate v0.2 item.

Delivery: `deny` and `read` land first, as include and exclude prefixes on
each credential. `propose` lands with #62 and `write` with the proposal
apply path.

## Consequences

- Good: a reader token can be kept away from health, finance and identity
  notes today, with one small mechanism the tests can cover completely.
- Good: the owner's folder layout is the policy, so there is no second
  taxonomy to keep in sync.
- Bad: moving a note to another folder changes who can read it. Folder moves
  must be reviewed like permission changes.
- Bad: rules cannot express conditions on arguments. If the v0.2 injection
  evals show that prefixes are too coarse, reopen option 2 or 3 with that
  evidence.
