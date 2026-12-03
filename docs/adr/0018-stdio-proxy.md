# 0018. Reach the server over stdio through a versioned sb mcp proxy

- Status: Accepted
- Date: 2026-12-03
- Edited: 2026-12-03 (the role token comes from a required `--token-file`, never from the CLI's `SB_MCP_TOKEN_FILE`, which holds the owner token; the decision is unchanged)

## Context and problem

Many MCP clients start local servers over stdio and handle that better than a
remote HTTP endpoint with headers. The production install reached the server
through a hand-written stdio-to-HTTP bridge kept only on the host. It forwards
tool listing and tool calls only, so the brief in `initialize.instructions`
([ADR-0014](0014-brief-in-mcp-instructions.md)) and later elicitation would be
lost, and nothing tests or versions it.

## Decision drivers

- Every message of the protocol reaches the server unchanged.
- The server stays the only writer of SQLite and notes, however many agents
  connect.
- Everything production runs is versioned and tested in this repository.

## Considered options

1. `sb mcp`: a stdio-to-Streamable-HTTP proxy in the CLI that forwards the
   whole protocol with the role's token.
2. A native stdio mode where each agent starts the server itself.
3. HTTP only; agents use a tunnel or proxy and no stdio entry point exists.

## Decision

Option 1.

- `sb mcp` reads the endpoint like the rest of the CLI, takes the role
  token from a required `--token-file`, and forwards JSON-RPC messages in both directions, including `initialize`
  and its `instructions`, notifications, and server-to-client requests.
- It holds a role token for one agent, never the owner token.
- Host-specific bridges are replaced by it; a remote host is reached by
  running `sb mcp` over SSH or by pointing it at a tunnel.

## Consequences

- Good: one writer for any number of agents; protocol features added later
  pass through without changes.
- Bad: one more process between client and server, and the proxy must track
  SDK protocol versions.
- Revisit if: clients converge on remote HTTP with auth and stdio support
  becomes unnecessary.
