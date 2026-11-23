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

## MCP

Set `SB_MCP_CREDENTIALS_FILE` to a JSON roster kept outside this repository.
For example, a read-only entry has the following shape:

```json
[
  {
    "roleId": "reader",
    "token": "<replace with a securely generated bearer token>",
    "scopes": ["notes:read", "status:read"],
    "gitAuthor": { "name": "Local Agent", "email": "agent@example.invalid" }
  }
]
```

Use a random token of at least 32 characters. A roster entry can store its
hex SHA-256 digest as `tokenSha256` instead of `token`. Keep the raw token in
the client configuration or its secret store. To edit notes, add
`notes:write` to the applicable credential. Point `SB_NOTES_DIR` at the root
of a clean Git working copy with an initial commit.

Start the built server with `pnpm start`. Configure an HTTP MCP client with
`http://127.0.0.1:8787/mcp` and the bearer token. `GET /status` also
requires `status:read`. `GET /healthz` is available without a token.

For tailnet access, add the intended hostname or IP to `SB_ALLOWED_HOSTS`.
For browser clients, set `SB_MCP_ALLOWED_ORIGINS` to the exact allowed
HTTP(S) origins. Both settings accept comma-separated lists.
