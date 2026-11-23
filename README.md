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
`60000`. For alert delivery, prefer `SB_NTFY_URL_FILE` and
`SB_DISCORD_WEBHOOK_URL_FILE` pointing to secret files (the direct
`SB_NTFY_URL` and `SB_DISCORD_WEBHOOK_URL` variables also work). Start the
service with `pnpm start` after building it. It binds to `127.0.0.1:8787` by
default. Use a Tailscale-only endpoint for other devices.

The credential file is a JSON array. Generate a distinct high-entropy token
for each role, for example with `openssl rand -hex 32`. Each entry supplies
either `token` or its 64-character SHA-256 hex digest as `tokenSha256`.
Client configuration always uses the original token. The `owner` role must
explicitly list all the scopes shown below. `notes:sync` is reserved for the
`owner` credential. Grant other roles the scopes their work needs.
The server uses `gitAuthor` for note commits and rereads the file on restart.

```json
[
  {
    "roleId": "owner",
    "token": "<replace-with-your-generated-token>",
    "scopes": [
      "notes:read", "notes:write", "tasks:read", "tasks:write",
      "projects:read", "projects:write", "status:read", "notes:sync",
      "finance:read", "finance:write", "delegate:run", "runs:read"
    ],
    "gitAuthor": { "name": "Owner", "email": "owner@example.invalid" }
  }
]
```

The Streamable HTTP endpoint is `/mcp`. The server filters tool discovery and
calls by scope. `GET /status` requires `status:read` and `GET /healthz` is open.
Requests carrying an `Origin` header must match an entry in the comma-separated
`SB_MCP_ALLOWED_ORIGINS` setting. Desktop clients typically omit that header.
Both `/mcp` and `/status` check the HTTP `Host` header. Set `SB_ALLOWED_HOSTS`
to the comma-separated hostnames or IPs clients use, such as the service's
tailnet hostname. A hostname without a port allows any port for that host.
The default list is `localhost,127.0.0.1,[::1]`.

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

For note edits, pass the `hash` from `notes_read` as `expectedHash`. Pass `null`
to `notes_write` when creating a note. A byte-identical write returns
`commitOid: null`. If a Git sync conflict pauses writes, reconcile the commits
and call `notes_sync_resume` with the owner credential. The tool returns the
same status snapshot as `status_get`. Writes stay paused until the retry
succeeds. The pause is saved in SQLite, so it survives a server restart, and
with a remote configured the first write after a start waits for one sync
attempt. With the owner credential, `/status` and `status_get` list the
conflicting paths under `notes-sync`; other credentials and alerts never see
them. Checkout problems such as uncommitted changes, another branch or an
unfinished rebase appear under `notes-sync` in `/status` and `status_get`.

Unexpected tool failures mark the `mcp` component degraded with
`tool_failed`, and database errors in a tool mark `sqlite` degraded with
the SQLite code, such as `sqlite_busy`. Each recovers once the failing tools
succeed again; details list the failing tool names only, and the server log
has the error type. Alerts follow the usual one-per-incident and cooldown rules.
Alert delivery state lives in memory: after a restart, conditions that still
hold, such as a persisted sync pause, alert again, and delivery history is gone.

The finance tools need `finance:read` or `finance:write`. Amounts are
decimal strings of integer minor units, for example `"1250"` for 12.50 EUR.
Every finance write takes a `key`: retrying with the same key and request
returns the saved result, and reusing a key for a different request fails with
`CONFLICT`. Correct a movement with a `reversal`; posted movements never change.

### sb CLI

Set `SB_MCP_URL` to the full endpoint URL, such as
`http://127.0.0.1:8787/mcp`. Set `SB_MCP_TOKEN_FILE` to a file outside the
repository containing the original token. On POSIX, restrict access with
`chmod 600`. After `pnpm build`, run
`node dist/cli/main.js --help` or use the package's `sb` executable.

```sh
sb status
sb --json notes read "daily/today.md"
sb notes write "daily/today.md" --hash "<hash>" --file ./today.md
sb notes sync resume
sb project create --title "Home inventory"
sb task list --status pending --due-before 2026-12-31
sb task create --title "Pay fiber" --recurrence monthly --recurrence-day 15
```

`--json` writes the tool result to stdout. Errors go to stderr. Exit codes
are `0` for success, `1` for a command or tool error, `2` for invalid usage,
`3` for configuration, connection, or authorization errors, and `4` when the
agent slot is busy. Note writes read stdin by default. To create a note,
omit `--hash` or use `--hash null`.
For project and task updates, pass the current `revision` to `--revision`.
`sb task list` (and MCP `tasks_list`) returns tasks ordered by ID; `--due-before`
(`dueBefore`) is inclusive (`dueOn <= YYYY-MM-DD`) and omits tasks without a due
date. Tasks accept `--recurrence <daily|weekly|monthly|null>` and
`--recurrence-day <1-31|null>` (`--recurrence-day` is only valid when
`--recurrence` is `monthly`; clearing or changing away from `monthly` clears
`recurrenceDay`). Recurrence is informational only (no automatic task creation or
due-date advancement).
Use the owner token for `sb notes sync resume`, which prints the service
status after the retry.

#### Agent runs

```sh
sb task run 12 --role reader --start-key task-12-review --follow
sb task log 7
sb task log --task-id 12
sb task log --follow
```

`task run` prints the run ID as soon as the server accepts the request. It
generates a start key by default. Supply your own `--start-key` and reuse it
with the same task and role when retrying a request. `task log` reads the latest
run when you omit both `<run-id>` and `--task-id`, or the latest run for a task
when `--task-id <id>` is supplied. Both commands accept `--follow` to print
events as they arrive, with exit code `0` for a successful run and `1` for a
failed or interrupted run. With `--json --follow`, the first line is the run
object (with its `id`) and each subsequent line contains one JSON event. With
`--json` alone, `task log` returns one object with `runId` and `items`. Starting
a run requires `delegate:run`, and reading or following a log requires
`runs:read`.

#### Finance

```sh
sb finance accounts --as-of 2026-11-23
sb finance movements --account 1 --from 2026-11-01 --to 2026-11-23
sb finance account create --name Checking --kind asset --currency MXN --idempotency-key checking
sb finance account create --name Equity --kind equity --currency MXN --idempotency-key equity
sb finance record --kind opening --debit-account-id 1 --credit-account-id 2 --currency MXN --amount 125.50 --effective-on 2026-11-23 --idempotency-key opening-checking
sb finance record --kind reversal --reverses-id 1 --effective-on 2026-11-23 --idempotency-key reverse-opening
sb finance account close 1 --idempotency-key close-checking
```

Date filters include their endpoints. Use `--limit` and `--cursor` to page
through either list. Amounts and balances in the output are in integer minor
units. `--amount` converts a decimal string using the currency's ISO 4217
minor units and rejects excess decimal places. Use `--amount-minor 12550`
to supply the integer directly or for currencies outside the conversion table.
A reversal copies the amount and currency
from the referenced movement. Reuse `--idempotency-key` when retrying the same
write. Read and write commands require `finance:read` and `finance:write`,
respectively.

### Offline legacy vault import

With the server stopped, inspect a frozen, read-only copy of the legacy vault.
Run the dry-run and apply on the same system so both use the same filesystem
path rules. Dry-run is the default.

```sh
sb import vault --source /path/to/legacy-vault-copy
```

Review the report (notes to copy, projects/tasks to create, excluded finance
sources, skipped entries, and warnings). Prepare an empty notes Git checkout
with `git init -b main` and a fresh SQLite data directory outside it, then run
with `--apply`.

```sh
SB_DATA_DIR=/path/to/data SB_NOTES_DIR=/path/to/notes \
  sb import vault --source /path/to/legacy-vault-copy --apply
```

`--apply` copies notes and attachments byte-for-byte in a single Git commit
authored by `import`. Standalone project and task documents also remain at
their original paths as archival notes, preserving frontmatter and links.
SQLite holds the active records. The report lists documents that could only
be archived, finance inputs, and attachments excluded from the finance folder.
Imported done and cancelled tasks retain their status with an unknown closure
date.

Import uses the copied files' timestamps when legacy metadata has no valid
timestamp. The snapshot digest uses only the paths and bytes of imported
files. An interrupted run can resume against the same notes checkout and
database using `vault-import-manifest.json` in `SB_IMPORT_STATE_DIR`, which
defaults to `SB_DATA_DIR`.

### Offline legacy finance import

With the server stopped, inspect a frozen, read-only copy of the legacy finance
sources (a vault root or finance directory containing `Datos-financieros.md`
and/or typed finance notes). Dry-run is the default.

```sh
sb import finance --source /path/to/legacy-vault-copy
```

Review the accounts, opening and regular movements, excluded items (such as
cash projections, obligations, or unfunded entries), and any warnings or
blocking errors. When ready, run with `--apply` against a fresh finance ledger
in `SB_DATA_DIR`. Pass `--expected-balances <file>` to verify the imported
account balances inside the same transaction; any mismatch rolls back all
ledger writes and exits non-zero.

```sh
SB_DATA_DIR=/path/to/data \
  sb import finance --source /path/to/legacy-vault-copy --apply \
  --expected-balances /path/to/expected-balances.json
```

`--apply` writes `finance-import-manifest.json` under `SB_IMPORT_STATE_DIR`
(defaults to `SB_DATA_DIR`) so an already-applied snapshot is idempotent on
rerun.

## One agent run

In production, delegated runs execute inside the separate `agents` sandbox
container over a private Unix control socket (`SB_RUNNER_SOCKET`), as described
in [docs/deploy.md](docs/deploy.md#agents-sandbox) and
[deploy/agents/README.md](deploy/agents/README.md). Set
`SB_RUNNER_PROFILES_FILE` to an external JSON file keyed by role ID and set
`SB_MCP_URL` to the server's `/mcp` endpoint as seen by the agent (adding its
hostname to `SB_ALLOWED_HOSTS` when needed).

```json
{
  "writer": {
    "provider": "claude",
    "cwd": "/workspace/writer",
    "agentRef": "@agentclientprotocol/claude-agent-acp@0.109.1",
    "tokenFile": "/run/runner/writer.token",
    "permission": "allow"
  }
}
```

With `SB_RUNNER_SOCKET` set, each role profile specifies a `provider`
(`claude` or `codex`, mapped by the worker through `SB_WORKER_PROVIDERS_FILE`,
default `/etc/secondbrain/providers.json`) and a `cwd` under the worker's
workspace root (`SB_WORKER_WORKSPACE_ROOT`, default `/workspace`). The worker
drops to an unprivileged agent UID (`10001`), keeps no server secrets or
SQLite/notes access, and runs behind the Squid egress allowlist proxy.

For local development with synthetic data (without `SB_RUNNER_SOCKET`), a
profile can specify `agentCommand` and optional `args` instead of `provider`
to run a local ACP process directly; `http://127.0.0.1:8787/mcp` works with
the default `SB_ALLOWED_HOSTS`.

Pin the ACP executable separately and record that pin in `agentRef`. Each
`tokenFile` contains the bearer token for the matching server credential.
Keep the credentials and profiles outside the repository. The runner passes
the role token to ACP as an HTTP MCP header and uses the agent's CLI login
for model access. An optional `model` selects a model advertised through ACP
session configuration. Restart the server to reload profiles and tokens.

The default `reject` mode selects a one-time rejection when offered. Use
`allow` inside an enforced sandbox to select one-time approval when offered.
ACP client-side terminal and filesystem access are disabled. The agent's own
native sandbox and the container enforce what the agent can access directly.

- Call `delegate` with `taskId`, `role` and a caller-generated `startKey`
  (or run `sb task run <id> --role <role>`). Use the same key to retry that
  request. A second run returns `BUSY` while the slot is occupied. The tool
  requires `delegate:run`.
- Use `run_get` with a `runId` or `taskId`, or with no filter for the latest run
  (or `sb task log [run-id] [--task-id <id>] [--follow]`). Use `run_events`
  with `runId` and its returned cursor to follow events by sequence. Both tools
  require `runs:read`, which grants access to run history across roles. Message
  text is bounded and credential-redacted. Tool events contain the ACP tool
  kind and state.
- `/status` shows agent activity and the latest actionable run failure.
  Startup has a 15-second limit and a prompt turn has a 30-minute limit.
  Shutdown cancels an active turn and asks the worker (or local launcher) to
  stop the process tree. Boot reconciliation confirms no previous run is
  active and marks stale runs as `interrupted` before accepting delegation. For
  local development outside Docker, stop any surviving agent and its
  descendants before restarting after a forced server exit. Windows tree
  cleanup uses `taskkill` and requires the agent process to still be alive to
  identify its descendants.

## Deploy

The server ships as a container image (`ghcr.io/paul-jar4millo/secondbrain-mcp`)
that runs with Compose. See [docs/deploy.md](docs/deploy.md) for first-time
setup, upgrades and backups.
