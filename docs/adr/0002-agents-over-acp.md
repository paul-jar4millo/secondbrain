# 0002. Run agents through ACP, Claude Code first

- Status: Accepted
- Date: 2026-11-25

## Context and problem

The system runs AI agents on the homelab. The owner finds no harness
comparable to Claude Code, but does not want the system tied to one
provider. The previous project broke on per-provider adapters and on a
hand-written agent loop. T3 Code was tried and did not fit: it targets code
only, and has neither roles nor memory.

## Decision drivers

- Keep the quality of existing harnesses (tools, context management, permissions).
- Add a provider without writing a new adapter.
- Use the owner's subscriptions rather than paying per token where allowed.
- Something the owner can explain in an interview.

## Considered options

1. [Agent Client Protocol](https://agentclientprotocol.com) only: one client in the server, one adapter process per provider (`claude-agent-acp`, `codex-acp`).
2. Claude Agent SDK directly, other providers later with their own SDKs.
3. An own agent loop over model APIs.
4. Adopt an existing orchestrator (T3 Code, Vibe Kanban, OpenHands).

## Decision

Option 1. The server speaks ACP over stdio to agent processes started by the
sandbox worker. Claude Code through `claude-agent-acp` is the first and, for
v0.1 and v0.2, only provider; Codex follows in v0.3.

## Consequences

- Good: the Claude Code harness is kept (the adapter wraps the Claude Agent
  SDK); a new provider is configuration plus an allowlisted executable.
- Bad: features that ACP does not expose are unavailable; adapter versions
  must be pinned and upgraded deliberately. Session resume support depends
  on the adapter and is verified by the v0.1 spike.
- Revisit if: ACP stalls, or a needed capability is only reachable through a
  provider SDK.
