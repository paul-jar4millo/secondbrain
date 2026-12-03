# Proposal flow (v0.1)

How an agent's change to the model reaches the vault: the agent proposes, only
the owner approves, and the server applies the change with a revision check.
This is the target for #62 (proposals) and #63 (`sb inbox`). Shown as a
sequence diagram because order matters more than layout here.

```mermaid
sequenceDiagram
  autonumber
  participant A as Agent (any MCP client)
  participant S as Server
  participant DB as SQLite
  participant N as Notes (Git)
  actor O as Owner (sb CLI)

  A->>S: memory_propose(path, change, base revision) with the agent's token
  S->>S: Path rules: the path is a propose prefix for this token
  S->>DB: Store proposal (pending, actor, source, base revision)
  S-->>A: pending, with the proposal ID
  O->>S: sb inbox approve <id> with the owner token
  S->>N: Read the note's current revision
  alt Revision still current
    S->>N: Commit the change with trailer Proposal-Id: <id>
    S->>DB: proposal = applied, commit OID
    S-->>O: applied
  else Note changed since the proposal
    S->>DB: proposal = conflict
    S-->>O: CONFLICT, ask the agent to propose again
  end
```

## Proposal lifecycle

```mermaid
stateDiagram-v2
  [*] --> pending: agent calls memory_propose
  pending --> applied: owner approves, revision current
  pending --> conflict: owner approves, revision stale
  pending --> rejected: owner rejects with a reason
  conflict --> [*]
  applied --> [*]
  rejected --> [*]
```

## Rules

1. **Approval is never an MCP tool.** Approve and reject exist only on the
   owner's path (the CLI, later the web app), behind a scope that is never
   granted implicitly. An agent that holds any token cannot approve its own
   proposal.
2. **Commit first, then mark the row.** Git and SQLite share no transaction.
   The commit carries a `Proposal-Id` trailer; on boot, the server marks any
   `pending` proposal whose trailer it finds in recent history as `applied`.
   A crash between the two steps therefore never shows an applied change as
   pending, and never applies it twice.
3. **Rejected proposals are kept** with their reason, so the owner can see
   what agents tried to change.
