# System context

Level 1: the system as one box, the people who use it, and the systems it
depends on.

```mermaid
C4Context
  title System context for the second brain (target v0.1)

  Person(owner, "Owner", "Works with agents, approves proposals, edits notes")

  System(sb, "Second brain", "A model of the owner: notes, structured data, proposals")

  System_Ext(agents, "The owner's agents", "Any MCP client on the owner's machines")
  System_Ext(provider, "Model providers", "Whichever each agent uses")
  System_Ext(gitremote, "Git remote", "Private notes repository on any Git host")

  Rel(owner, sb, "Approves proposals, runs commands", "sb CLI")
  Rel(owner, agents, "Works with")
  Rel(agents, sb, "Reads the model, proposes changes", "MCP over HTTP")
  Rel(agents, provider, "Sends prompts with what they read", "HTTPS")
  Rel(sb, gitremote, "Syncs notes", "Git over HTTPS")

  UpdateLayoutConfig($c4ShapeInRow="3", $c4BoundaryInRow="1")
```

## What crosses the boundary

| Flow | Data | Notes |
| --- | --- | --- |
| Owner → second brain | Approvals, commands | Localhost by default; any other path is the deployer's edge ([ADR-0009](../adr/0009-localhost-first-exposure.md)). |
| Agents → second brain | MCP tool calls | Scoped bearer tokens per role. |
| Second brain → agents → model providers | The brief, notes and records an agent reads | **Sensitive data leaves the owner's machines here**, inside each agent's prompts. The server limits what each token can read; it does not talk to providers itself. See the [threat model](../threat-model.md). |
| Second brain → Git remote | Notes as Git commits | Private repository on the deployer's Git host; one commit per write with the acting role as author. |
