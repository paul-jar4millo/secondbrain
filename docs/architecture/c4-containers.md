# Containers

Level 2: the deployable and runnable parts. A C4 "container" is anything that
runs or stores data, not only a Docker container.

```mermaid
C4Container
  title Containers of the second brain (target v0.1)

  Person(owner, "Owner", "Browser and desktop agents")
  System_Ext(desktop, "Desktop agents", "Claude Code, Codex")
  System_Ext(provider, "Model providers", "Anthropic API")
  System_Ext(gitremote, "Git remote", "Private notes repository on any Git host")

  System_Boundary(sb, "Second brain") {
    Container(web, "Web app", "React, Vite, assistant-ui, PWA", "Chat, proposals, later the inbox and board")
    Container(server, "Server", "Node 24, Fastify", "Chat API (SSE), MCP endpoint, session manager, status")
    ContainerDb(sqlite, "Structured store", "SQLite, Drizzle", "Tasks, projects, finance, conversations, measurements, proposals")
    ContainerDb(notes, "Notes", "Git working copy", "Markdown notes and the profile note")
    Container(worker, "Agent worker", "Node 24, Unix socket", "Starts and stops agent processes in the sandbox")
    Container(agent, "Agent process", "claude-agent-acp", "Claude Code harness speaking ACP over stdio")
    Container(proxy, "Egress proxy", "Squid", "Allowlisted HTTPS egress only")
    Container(cli, "sb CLI", "Node 24", "Owner commands from the PC")
  }

  Rel(owner, web, "Uses", "HTTPS")
  Rel(web, server, "Calls API, streams answers", "JSON, SSE")
  Rel(cli, server, "Calls tools", "MCP over HTTP")
  Rel(desktop, server, "Calls tools", "MCP over HTTP")
  Rel(server, sqlite, "Reads and writes", "SQL")
  Rel(server, notes, "Reads and commits", "Files, git")
  Rel(notes, gitremote, "Fetches, rebases, pushes", "Git over HTTPS")
  Rel(server, worker, "Launches and stops agents", "JSON lines, Unix socket")
  Rel(worker, agent, "Spawns, pipes stdio", "ACP JSON-RPC")
  Rel(agent, server, "Calls memory tools", "MCP over HTTP, role token")
  Rel(agent, proxy, "Sends model requests")
  Rel(proxy, provider, "Forwards", "HTTPS CONNECT")

  UpdateLayoutConfig($c4ShapeInRow="3", $c4BoundaryInRow="1")
```

## Responsibilities

| Container | Owns | Since |
| --- | --- | --- |
| Web app | The owner's interface. Holds no secrets; every action goes through the server. | v0.1 |
| Server | Authentication, the chat API, the MCP endpoint, the session manager, proposals, status and alerts. The only writer of SQLite and notes. | v0.0 (chat API v0.1) |
| Structured store | One SQLite file; migrations with Drizzle. | v0.0 |
| Notes | Git working copy; the server commits each write. | v0.0 |
| Agent worker | The only process allowed to start agents; checks provider and workspace. | v0.1 (PR #10) |
| Agent process | The harness. It never touches SQLite or notes files: only MCP with its role's token. | v0.1 (PR #7) |
| Egress proxy | The agents' only route out, by domain allowlist; blocks private ranges. | v0.1 (PR #2) |
| `sb` CLI | Owner operations from the PC. | v0.0 |

## Rules that keep this shape

1. Only the server writes data. Agents reach memory through MCP with a
   scoped token, never through the filesystem.
2. The agents' network can reach only the server and the egress proxy.
3. The web app is a client like any other; it has no privileged path.

Added later: the policy engine and audit log live inside the server (v0.2),
the scheduler and run queue inside the server (v0.3), a second provider
agent next to Claude Code (v0.3).
