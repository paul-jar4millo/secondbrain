# SecondBrain

[![CI](https://github.com/paul-jar4millo/secondbrain/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/paul-jar4millo/secondbrain/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node.js 24](https://img.shields.io/badge/node-24-339933)

**A model of you that every AI agent can ask, and only you can change.**

## Why

Every new agent session starts without knowing who you are, so you explain
your choices again. Session-memory tools remember what your agents did in a
repository. They don't remember how you decide.

SecondBrain keeps a model of you: your decisions and why you made them, your
principles and your goals. It lives in plain Markdown notes
you own and can open in any editor, Obsidian included. Claude Code, Codex,
Gemini and other agents read it over MCP. They save ordinary notes directly,
but no decision or principle becomes active until you approve it
([ADR-0008](docs/adr/0008-model-of-you.md)).

## Status

| | |
| --- | --- |
| **Running** | `v0.1.6` is in production ([changelog](CHANGELOG.md)): MCP server with scoped tokens and per-credential note path rules, a session brief of your decisions and principles at connect time, agent proposals (including note moves) you approve with `sb inbox review`, ranked notes search, notes in Git, tasks and a double-entry finance ledger in SQLite, an owner-only `sb` CLI with a stdio proxy (`sb mcp`) and a weekly check-in, a `/status` health endpoint with the usage metric, and a Claude Code plugin. |
| **Now (v0.1)** | *My agents know how I decide:* every coding session starts with a brief about your decisions and principles, and agents propose new ones for you to approve. |

Scope and exit criteria for every version are in the [roadmap](docs/roadmap.md);
progress is tracked in [milestones](https://github.com/paul-jar4millo/secondbrain/milestones).

## How it works

```mermaid
flowchart LR
  subgraph S["SecondBrain: model of you"]
    N[("Notes in Git<br/>decisions · principles · goals")]
    D[("SQLite<br/>tasks · finance")]
  end
  A["Your agents<br/>Claude Code · Codex · Gemini…"] -- "session-start brief<br/>MCP search" --> S
  A -- "memory_propose" --> P["You approve<br/>sb inbox"]
  P --> S
```

- **Your notes are the source.** The search index is built from them and can
  be rebuilt at any time; the Markdown stays readable without SecondBrain.
- **Agents ask, you change.** Agents read the model over MCP with a scoped
  token. A change to an active decision or principle, or to a folder you
  protect, arrives as a proposal you approve; ordinary notes are saved as Git
  commits.
- **Each agent sees only what it needs.** A coding session gets the
  decisions and principles that apply to it, not your finances.
- **It runs where you are.** A local install on your own computer, or a server install if you want one.

Built today: the MCP server, notes, tasks, finance, the agent skill and the
session brief. Proposals, `sb inbox` and `sb model import` arrived in
v0.1.1; the local install comes in v1.0.

## Tech stack

| Area | Choice | Why |
| --- | --- | --- |
| Server | TypeScript, Node.js 24, Fastify, Zod | Typed end to end, with schemas validated at the edge |
| Agent protocol | MCP SDK | Any agent the owner already uses connects without an adapter ([ADR-0010](docs/adr/0010-provider-neutral-agents.md)) |
| Storage | SQLite (Drizzle) and a Git repository | Structured data with transactions; notes with history ([ADR-0001](docs/adr/0001-hybrid-storage.md)) |
| Runtime | Docker Compose | Compose on a home server today; a local install is planned for v1.0 |
| Network | Localhost by default; any SSH, proxy, VPN or tunnel in front | No vendor lock-in; authentication does not depend on the network ([ADR-0009](docs/adr/0009-localhost-first-exposure.md)) |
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
MCP connection, which work in any agent that supports them. See
[Connect an AI agent](docs/agents.md).

## Documentation

| I want to… | Read |
| --- | --- |
| Run it locally | [Development](docs/development.md) |
| Deploy, upgrade, or back it up | [Deploy](docs/deploy.md) |
| Configure MCP clients and scopes | [MCP reference](docs/mcp.md) |
| Connect your AI agent | [Connect an AI agent](docs/agents.md) |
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
