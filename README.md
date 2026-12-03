# SecondBrain

[![CI](https://github.com/paul-jar4millo/secondbrain/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/paul-jar4millo/secondbrain/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node.js 24](https://img.shields.io/badge/node-24-339933)

**A model of you that every AI agent can ask, and only you can change.**

## Why

Every new agent session starts without knowing who you are, so you explain
your choices again. Session-memory tools such as
[agentmemory](https://github.com/rohitg00/agentmemory) remember what your
agents did in a repository. They don't remember how you decide.

SecondBrain keeps a model of you: your decisions and why you made them, your
principles, your goals, and what you know. It lives in plain Markdown notes
you own and can open in any editor, Obsidian included. Claude Code, Codex,
Gemini and other agents read it over MCP. They can propose changes, but
nothing enters the model until you approve it
([ADR-0008](docs/adr/0008-model-of-you.md)).

## Status

| | |
| --- | --- |
| **Running** | `v0.0.1` in production since 2026-11-24: MCP server with scoped tokens, notes in Git, tasks and a double-entry finance ledger in SQLite, `sb` CLI, health alerts, and a Claude Code plugin. |
| **Now (v0.1)** | *My agents know how I decide:* every coding session starts with a brief about your decisions and principles, and agents propose new ones for you to approve. |

Scope and exit criteria for every version are in the [roadmap](docs/roadmap.md);
progress is tracked in [milestones](https://github.com/paul-jar4millo/secondbrain/milestones).

## How it works

```mermaid
flowchart LR
  subgraph S["SecondBrain: model of you"]
    N[("Notes in Git<br/>decisions · principles · goals")]
    G["Derived graph"]
    D[("SQLite<br/>tasks · finance")]
    N --> G
  end
  A["Your agents<br/>Claude Code · Codex · Gemini…"] -- "session-start brief<br/>MCP search" --> S
  A -- "memory_propose" --> P["You approve<br/>in session · sb inbox"]
  P --> S
  M["agentmemory sessions<br/>(optional)"] -. "proposed decisions" .-> P
```

- **Your notes are the source.** The graph is built from them and can be
  rebuilt at any time; the Markdown stays readable without SecondBrain.
- **Agents ask, you change.** Agents read the model over MCP with a scoped
  token. Every change arrives as a proposal you approve.
- **Each agent sees only what it needs.** A coding session gets the
  decisions and principles that apply to it, not your finances.
- **It runs where you are.** A laptop by default, a home server if you want one.

Built today: the MCP server, notes, tasks, finance and the Claude Code
plugin. The session brief, proposals, the derived graph and the laptop install
are planned for v0.1; an optional agentmemory feed is a v0.2 Could.

## Tech stack

| Area | Choice | Why |
| --- | --- | --- |
| Server | TypeScript, Node.js 24, Fastify, Zod | Typed end to end, with schemas validated at the edge |
| Agent protocols | MCP and ACP SDKs | Reuse existing agent harnesses instead of writing one |
| Storage | SQLite (Drizzle) and a Git repository | Structured data with transactions; notes with history ([ADR-0001](docs/adr/0001-hybrid-storage.md)) |
| Runtime | Docker Compose, Squid egress proxy | Compose on a home server today, a laptop install is planned; server-run agents stay sandboxed |
| Network | Tailscale (server installs) | Private access to a home server without exposing a port |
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
