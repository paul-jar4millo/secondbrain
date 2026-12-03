# 0002. Run agents through ACP, Claude Code first

- Status: Superseded by [ADR-0011](0011-remove-server-run-agents.md) (the "Claude Code first" part was superseded earlier by [ADR-0010](0010-provider-neutral-agents.md))
- Date: 2026-11-25
- Edited: 2026-12-03 (product comparisons and the provider schedule removed; drivers restated as criteria; the decision is unchanged)

## Context and problem

The system runs AI agents on a server. Mature agent harnesses already
provide tool use, context management and permissions; rebuilding them would
cost more than the rest of the project. Tying the system to one provider
would make it depend on that provider's terms and quotas. The [previous project](../previous-version-postmortem.md) broke on per-provider adapters and on a
hand-written agent loop. An existing coding-agent orchestrator was tried and
did not fit: it targets code only, and has neither roles nor memory.

## Decision drivers

- Keep the quality of existing harnesses (tools, context management, permissions).
- Add a provider without writing a new adapter.
- Run on flat-rate subscriptions rather than per-token billing where the provider allows it.

## Considered options

1. [Agent Client Protocol](https://agentclientprotocol.com) only: one client in the server, one adapter process per provider (`claude-agent-acp`, `codex-acp`).
2. Claude Agent SDK directly, other providers later with their own SDKs.
3. An own agent loop over model APIs.
4. Adopt an existing agent orchestrator.

## Decision

Option 1. The server speaks ACP over stdio to agent processes started by the
sandbox worker. Claude Code through `claude-agent-acp` is the first provider;
others are added later through their own ACP adapters.

## Consequences

- Good: the Claude Code harness is kept (the adapter wraps the Claude Agent
  SDK); a new provider is configuration plus an allowlisted executable.
- Bad: features that ACP does not expose are unavailable; adapter versions
  must be pinned and upgraded deliberately. Session resume support depends
  on the adapter and is verified by the v0.1 spike.
- Revisit if: ACP stalls, or a needed capability is only reachable through a
  provider SDK.
