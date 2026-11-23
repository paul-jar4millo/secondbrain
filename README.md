# secondbrain-mcp

A self-hosted personal control plane where AI agents (Claude Code, Codex, and
any ACP agent) run sandboxed, collaborate through MCP tools, and read and write
notes, tasks, and projects safely.

**Status:** in development.

## Requirements

- Node.js 24 LTS
- pnpm 10

## Development

Enable the repository commit-message hook once per clone:

```sh
git config core.hooksPath .githooks
```

Install dependencies and run checks:

```sh
pnpm install
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```
