# Containers

Level 2: the deployable and runnable parts. A C4 "container" is anything that
runs or stores data, not only a Docker container.

```mermaid
C4Container
  title Containers of the second brain (target v0.1)

  Person(owner, "Owner", "CLI today; web app from v0.4")
  System_Ext(agents, "The owner's agents", "Any MCP client: coding agents, chat apps")
  System_Ext(gitremote, "Git remote", "Private notes repository on any Git host")

  System_Boundary(sb, "Second brain") {
    Container(server, "Server", "Node 24, Fastify", "MCP endpoint, scoped tokens, status; v0.1 adds the brief and proposals")
    ContainerDb(sqlite, "Structured store", "SQLite, Drizzle", "Tasks, projects, finance; v0.1 adds proposals")
    ContainerDb(notes, "Notes", "Git working copy", "Markdown notes: profile, decisions, principles")
    Container(cli, "sb CLI", "Node 24", "Owner commands; v0.1 adds the inbox and the sb mcp stdio proxy")
  }

  Rel(owner, cli, "Uses")
  Rel(cli, server, "Calls tools", "MCP over HTTP, owner token")
  Rel(agents, server, "Reads the model, proposes changes", "MCP over HTTP, role token")
  Rel(server, sqlite, "Reads and writes", "SQL")
  Rel(server, notes, "Reads and commits", "Files, git")
  Rel(notes, gitremote, "Fetches, rebases, pushes", "Git over HTTPS")

  UpdateLayoutConfig($c4ShapeInRow="3", $c4BoundaryInRow="1")
```

## Responsibilities

| Container | Owns | Since |
| --- | --- | --- |
| Server | Authentication by scoped bearer token, the MCP endpoint, `/status`. From v0.1: the brief in `initialize` instructions and `brief_get`, memory search and proposals. Domains such as finance are modules enabled in config ([ADR-0016](../adr/0016-in-process-modules.md)). The only writer of SQLite and notes. | v0.0 |
| Structured store | One SQLite file; migrations with Drizzle. | v0.0 |
| Notes | Git working copy; the server commits each write with the acting role as author. | v0.0 |
| `sb` CLI | Owner operations; from v0.1 the proposal inbox, and `sb mcp`, a stdio proxy that agents start with their own role token ([ADR-0018](../adr/0018-stdio-proxy.md)). | v0.0 |

The owner's agents are outside the system: they run on the owner's machines
in their own harnesses and reach the server only over MCP. The server starts
no agents ([ADR-0011](../adr/0011-remove-server-run-agents.md)).

## Rules that keep this shape

1. Only the server writes data. Agents reach memory through MCP with a
   scoped token, never through the filesystem.
2. Agents propose changes to the model; only the owner approves them, and
   approval is not an MCP tool an agent can call.
3. A future web app (v0.4, [ADR-0005](../adr/0005-web-stack.md)) is a client
   like any other; it has no privileged path.

Added later: domain scoping and the audit log inside the server (v0.2).
