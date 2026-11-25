# System context

Level 1: the system as one box, the people who use it, and the systems it
depends on.

```mermaid
C4Context
  title System context for the second brain (target v0.1)

  Person(owner, "Owner", "Talks to agents, approves proposals, edits notes")

  System(sb, "Second brain", "Private agent office: memory, sandboxed agents, policies")

  System_Ext(desktop, "Desktop agents", "Claude Code and Codex on the owner's PC")
  System_Ext(provider, "Model providers", "Anthropic and, from v0.3, OpenAI")
  System_Ext(github, "GitHub", "Private notes repository, source code, GHCR images")
  System_Ext(alerts, "Alert channels", "ntfy and Discord webhooks")
  System_Ext(tailnet, "Tailscale", "Private network, HTTPS certificates, identity")

  Rel(owner, sb, "Chats and approves", "PWA over HTTPS")
  Rel(owner, desktop, "Works with")
  Rel(desktop, sb, "Reads and writes memory", "MCP over HTTP")
  Rel(sb, provider, "Sends prompts and tool results", "HTTPS")
  Rel(sb, github, "Syncs notes", "Git over HTTPS")
  Rel(sb, alerts, "Sends failures", "HTTPS")
  Rel(owner, tailnet, "Joins with phone and PC")

  UpdateLayoutConfig($c4ShapeInRow="3", $c4BoundaryInRow="1")
```

## What crosses the boundary

| Flow | Data | Notes |
| --- | --- | --- |
| Owner → second brain | Messages, approvals | Only on the tailnet. No public endpoint ([ADR-0003](../adr/0003-private-pwa-over-tailnet.md)). |
| Second brain → model providers | Prompts with profile, notes, measurements | **Sensitive data leaves the homelab here.** See the [threat model](../threat-model.md). |
| Second brain → GitHub | Notes as Git commits | Private repository; one commit per write with the agent as author. |
| Desktop agents → second brain | MCP tool calls | Scoped bearer tokens per role. |
