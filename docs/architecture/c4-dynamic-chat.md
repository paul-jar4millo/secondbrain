# Chat flow (v0.1)

What happens when the owner sends a message, the agent answers with context,
and proposes a profile update that the owner approves. Shown as a sequence
diagram because order matters more than layout here.

```mermaid
sequenceDiagram
  autonumber
  actor O as Owner (PWA)
  participant S as Server
  participant DB as SQLite
  participant W as Agent worker
  participant A as Agent (claude-agent-acp)
  participant N as Notes (Git)

  O->>S: POST /api/conversations/:id/messages
  S->>DB: Store user message
  alt No live session for this conversation
    S->>W: launch(role=general)
    W->>A: spawn, ACP initialize
    S->>N: Read profile note
    S->>DB: Read recent measurements
    S->>A: session/new (or resume) with context
  end
  S->>A: session/prompt(message)
  S-->>O: SSE stream opens
  loop While the agent works
    A->>S: MCP tool call (notes_search, measurements_list, ...)
    S-->>A: Tool result (scoped to role token)
    A-->>S: session/update (text chunks)
    S-->>O: SSE event: text delta
  end
  A->>S: MCP memory_propose(profile diff)
  S->>DB: Store proposal (status=pending, base revision)
  S-->>O: SSE event: proposal card
  A-->>S: prompt finished
  S->>DB: Store assistant message
  S-->>O: SSE event: done
  O->>S: POST /api/proposals/:id/approve
  S->>N: Write profile with base revision check
  alt Revision still current
    N-->>S: Committed
    S->>DB: proposal = applied
    S-->>O: 200 applied
  else Profile changed since the proposal
    S->>DB: proposal = conflict
    S-->>O: 409 CONFLICT, ask the agent to re-propose
  end
```

## Proposal lifecycle

```mermaid
stateDiagram-v2
  [*] --> pending: agent calls memory_propose
  pending --> applied: owner approves, revision current
  pending --> conflict: owner approves, revision stale
  pending --> rejected: owner rejects
  pending --> expired: not decided in 14 days
  conflict --> [*]
  applied --> [*]
  rejected --> [*]
  expired --> [*]
```

## Contracts to pin down in the E2 spec

- SSE event types: `text_delta`, `tool_call`, `proposal`, `error`, `done`,
  each with the message id so the client can resume after a dropped
  connection (`Last-Event-ID`).
- Cancel: `POST /api/conversations/:id/cancel` maps to ACP `session/cancel`.
- Idle sessions are stopped after a timeout; the next message resumes or
  replays from SQLite (decided by the v0.1 spike).
