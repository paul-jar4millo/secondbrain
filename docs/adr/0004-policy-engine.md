# 0004. Govern agent actions with per-role policies

- Status: Accepted (v0.1 ships the `propose` path for memory; the engine ships in v0.2)
- Date: 2026-11-25
- Edited: 2026-12-03 (context restated as criteria; the decision is unchanged)

## Context and problem

Agents will act without a human watching: on schedules, on events, and on
work handed over by other agents. They read content the owner did not write
(web pages, imported notes), which can carry instructions (indirect prompt
injection, OWASP ASI01). The system needs autonomy where it is safe and
approval where it matters.

## Decision drivers

- Least privilege per role.
- Human in the loop for anything that changes the owner's truth or leaves the system.
- One mechanism for memory updates, new roles, and external actions.
- Every action attributable and reviewable later.

## Considered options

1. Per-role policy with effects `auto`, `propose`, `deny`, enforced at one point in the MCP layer, with an approval inbox and an append-only audit log.
2. Approval for every write, no policies.
3. Scopes only (what exists today): a role can or cannot call a tool.
4. Trust the model's instructions (system prompt rules).

## Decision

Option 1. Actions are named in a catalog; each role's configuration maps
actions to effects, deny by default. A single enforcement point evaluates
every tool call before it runs. `propose` creates an item in the inbox.
Every decision is written to the audit log in the same transaction as the
change. The v0.1 memory proposals are the first `propose` path and use the
same tables.

## Consequences

- Good: security does not depend on the prompt; autonomy is tuned
  per role; the audit log answers "who changed this and why".
- Bad: approval fatigue if policies are too strict; another component to
  test. Mitigated by a policy dry-run and by moving safe actions to `auto`
  deliberately.
- Open: in-house evaluator or Cedar. Decided by an ADR at the start of v0.2.
