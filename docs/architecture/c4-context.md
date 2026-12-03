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
  System_Ext(gitremote, "Git remote", "Private notes repository on any Git host")
  System_Ext(alerts, "Alert channels", "ntfy and Discord webhooks")

  Rel(owner, sb, "Chats and approves", "PWA over HTTPS")
  Rel(owner, desktop, "Works with")
  Rel(desktop, sb, "Reads and writes memory", "MCP over HTTP")
  Rel(sb, provider, "Sends prompts and tool results", "HTTPS")
  Rel(sb, gitremote, "Syncs notes", "Git over HTTPS")
  Rel(sb, alerts, "Sends failures", "HTTPS")

  UpdateLayoutConfig($c4ShapeInRow="3", $c4BoundaryInRow="1")
```

## What crosses the boundary

| Flow | Data | Notes |
| --- | --- | --- |
| Owner → second brain | Messages, approvals | Localhost by default; any other path is the deployer's edge. The web app needs a login session ([ADR-0009](../adr/0009-localhost-first-exposure.md)). |
| Second brain → model providers | Prompts with profile, notes, measurements | **Sensitive data leaves the owner's machines here.** See the [threat model](../threat-model.md). |
| Second brain → Git remote | Notes as Git commits | Private repository on the deployer's Git host; one commit per write with the agent as author. |
| Desktop agents → second brain | MCP tool calls | Scoped bearer tokens per role. |
