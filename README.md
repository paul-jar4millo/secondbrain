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

## Connect to Second Brain

Set `SB_NOTES_DIR` to the root of the notes Git checkout and
`SB_CREDENTIALS_FILE` to a JSON file outside this repository. The server stores
tasks and projects in SQLite under `SB_DATA_DIR` (defaults to `./data`).
Set `SB_NOTES_REMOTE` to a configured remote name to enable sync.
`SB_NOTES_BRANCH` defaults to `main` and `SB_NOTES_SYNC_INTERVAL_MS` to
`60000`. Start the service with `pnpm start` after building it. It binds to
`127.0.0.1:8787` by default. Use a Tailscale-only endpoint for other devices.

The credential file is a JSON array. Generate a distinct high-entropy token
for each role, for example with `openssl rand -hex 32`. Each entry supplies
either `token` or its 64-character SHA-256 hex digest as `tokenSha256`.
Client configuration always uses the original token. The `owner` role must
include all eight scopes. For other roles, grant the scopes their work needs.
The server uses `gitAuthor` for note commits and rereads the file on restart.

```json
[
  {
    "roleId": "owner",
    "token": "<replace-with-your-generated-token>",
    "scopes": [
      "notes:read", "notes:write", "tasks:read", "tasks:write",
      "projects:read", "projects:write", "status:read", "sync:admin"
    ],
    "gitAuthor": { "name": "Owner", "email": "owner@example.invalid" }
  }
]
```

The Streamable HTTP endpoint is `/mcp`. The server filters tool discovery and
calls by scope. `GET /status` requires `status:read` and `GET /healthz` is open.
Requests carrying an `Origin` header must match an entry in the comma-separated
`SB_MCP_ALLOWED_ORIGINS` setting. Desktop clients typically omit that header.

### Claude Code

Set `SB_MCP_TOKEN` in your shell and register the server with Claude Code.
Replace the placeholder URL with the service's tailnet URL.

```sh
claude mcp add --transport http secondbrain https://secondbrain.example.invalid/mcp \
  --header "Authorization: Bearer ${SB_MCP_TOKEN}"
```

### Codex desktop

Add this entry to `~/.codex/config.toml` and set `SB_MCP_TOKEN` in the environment
of the Codex app before launching it.

```toml
[mcp_servers.secondbrain]
url = "https://secondbrain.example.invalid/mcp"
bearer_token_env_var = "SB_MCP_TOKEN"
```

For note edits and deletions, pass the `hash` from `notes_read` as
`expectedRevision`. Pass `null` to `notes_write` when creating a note. If a Git
sync conflict pauses writes, reconcile the commits in the notes checkout and
call `notes_sync_resume` with a credential that has `sync:admin`. A checkout
problem, such as uncommitted changes, another branch or an unfinished rebase,
shows as a degraded `notes-sync` component with its `code` in `/status` and
`status_get`. Fix it in the checkout; the next write or sync clears it.
