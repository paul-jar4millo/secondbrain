# SecondBrain

[![CI](https://github.com/paul-jar4millo/secondbrain/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/paul-jar4millo/secondbrain/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node.js 24](https://img.shields.io/badge/node-24-339933)

**A self-hosted control plane for AI agents that share your memory.** Real
agent harnesses (Claude Code first) run in a sandbox, read and write your
notes and data through MCP, and act only within the rules you set.

## Why

Chat assistants forget you between conversations, and an agent that can
touch your notes, money, or code needs limits that do not depend on its
prompt. SecondBrain keeps the memory on hardware you own and puts every agent
action behind a role policy, your approval when it matters, and an audit
trail. The notes stay a plain Markdown vault that any editor, Obsidian
included, can open ([why not a notes app](docs/adr/0006-governance-layer-not-notes-app.md)).

## Status

| | |
| --- | --- |
| **Running** | `v0.0.1` in production since 2026-11-24 on a Proxmox homelab: MCP server with scoped tokens, Git-backed notes, SQLite tasks and double-entry finance ledger, `sb` CLI, health alerts. |
| **Next (v0.1)** | Chat from the phone with an agent that knows the owner and proposes memory updates for approval. |

Scope and exit criteria for every version are in the [roadmap](docs/roadmap.md);
progress is tracked in [milestones](https://github.com/paul-jar4millo/secondbrain/milestones).

## How it works

```mermaid
flowchart LR
  O["Owner<br/>phone PWA · PC"] -- "tailnet only" --> S["Server<br/>Fastify · MCP · chat API"]
  S --> D[("SQLite<br/>tasks · finance · chats")]
  S --> N[("Notes<br/>Git repository")]
  S -- "Unix socket" --> W["Sandbox<br/>agent worker"]
  W -- "ACP" --> A["Agent<br/>Claude Code"]
  A -- "MCP, role token" --> S
  A -- "allowlisted egress" --> M["Model provider"]
```

- **Only the server writes data.** Agents reach memory through MCP with a
  token scoped to their role, never through the filesystem.
- **Agents are untrusted.** They run non-root in an isolated container whose
  only routes are the server and an allowlisted egress proxy.
- **Policies decide, not prompts.** Each action is `auto`, `propose`, or
  `deny` per role; proposals wait for the owner (from v0.2; memory proposals
  in v0.1).
- **No public endpoint.** Everything is reachable only on the owner's
  Tailscale network.

The diagram shows the v0.1 target: the phone app, chat API, and policy engine
are in progress.

## Tech stack

| Area | Choice | Why |
| --- | --- | --- |
| Server | TypeScript, Node.js 24, Fastify, Zod | Typed end to end, with schemas validated at the edge |
| Agent protocols | MCP and ACP SDKs | Reuse existing agent harnesses instead of writing one |
| Storage | SQLite (Drizzle) and a Git repository | Structured data with transactions; notes with history ([ADR-0001](docs/adr/0001-hybrid-storage.md)) |
| Runtime | Docker Compose, Squid egress proxy | Sandboxed agents on a single homelab host |
| Network | Tailscale | Private access without exposing a port |
| Delivery | GitHub Actions, GHCR, gitleaks | Every change is tested, scanned, and shipped as a pinned image |

## Quick start

Requires Node.js 24 and pnpm 10.

```sh
git clone https://github.com/paul-jar4millo/secondbrain.git
cd secondbrain
git config core.hooksPath .githooks
pnpm install
pnpm test
pnpm build
```

To run the server and connect a client, follow [Development](docs/development.md)
and the [MCP reference](docs/mcp.md).

## Use it from your AI agent

The repository ships an [Agent Skills](https://agentskills.io) skill and the
MCP connection for any agent. In Claude Code, one command installs both:

```text
/plugin install secondbrain --marketplace paul-jar4millo/secondbrain
```

For Codex, Gemini CLI, Cursor, Copilot and others, see
[Connect an AI agent](docs/agents.md).

## Documentation

| I want to… | Read |
| --- | --- |
| Run it locally or try an agent run | [Development](docs/development.md) |
| Deploy, upgrade, or back it up | [Deploy](docs/deploy.md) |
| Configure MCP clients and scopes | [MCP reference](docs/mcp.md) |
| Connect Claude Code, Codex, Cursor or another agent | [Connect an AI agent](docs/agents.md) |
| Use the command line | [sb CLI reference](docs/cli.md) |
| Understand the design | [Architecture](docs/architecture/README.md), [decisions](docs/adr/README.md), [threat model](docs/threat-model.md) |

All pages are listed in the [docs index](docs/README.md).

## How it is built

One pull request per change, Conventional Commits, CI on every pull request
(typecheck, lint, tests, container build and startup test, secret scanning),
squash merges, ADRs for decisions that are expensive to reverse, and
versioned releases. [Engineering practices](docs/engineering-practices.md)
explains each practice and what is deliberately skipped for a one-person
project. Contribution rules are in [AGENTS.md](AGENTS.md).

## License

[MIT](LICENSE)
