# secondbrain-mcp

[![CI](https://github.com/paul-jar4millo/secondbrain-mcp/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/paul-jar4millo/secondbrain-mcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node.js 24](https://img.shields.io/badge/node-24-339933)

A personal office of AI agents with memory, self-hosted on a homelab. Real
agent harnesses (Claude Code first, any [ACP](https://agentclientprotocol.com)
agent later) run in a sandbox, share one memory (the owner's notes and
structured data), and act under per-role rules that the owner sets and
approves. The owner reaches it from a phone or a PC over a private network.

**Built with** TypeScript on Node.js 24, Fastify, the MCP and ACP SDKs,
SQLite with Drizzle, Docker Compose, Tailscale and GitHub Actions.

## Why

Chat assistants forget you between conversations. Memory you give them is
tied to one provider and kept up to date by hand. And an agent that can act
on your notes, money, or code needs limits that do not depend on its prompt.
This project keeps the memory in systems the owner controls, reuses the best
existing harnesses instead of writing a new one, and puts every agent action
behind a policy, an approval when it matters, and an audit trail.

Vault connectors (Obsidian's, for example) already let agents read and write
shared notes. They do not decide what an agent may change, ask the owner
first, or record who did what. That control layer is what this project builds;
the notes stay a plain vault that any Markdown editor, Obsidian included, can
open ([ADR-0006](docs/adr/0006-governance-layer-not-notes-app.md)).

## Status

| | |
| --- | --- |
| In production | `v0.0.1` since 2026-11-24 on one Proxmox container, deployed with Compose. |
| Works today | MCP server over Streamable HTTP with scoped tokens; notes in Git with per-write commits and conflict-safe sync; projects, tasks and a double-entry finance ledger in SQLite; `sb` CLI; `/status` with ntfy and Discord alerts; legacy vault and finance import. |
| Next: v0.1 | Chat from the phone with a general agent that knows the owner and proposes profile updates for approval. |
| License | Public and [MIT](LICENSE)-licensed since 2026-12-02. |

The [roadmap](docs/roadmap.md) defines every version's scope and exit criteria;
live progress is tracked in [GitHub milestones](https://github.com/paul-jar4millo/secondbrain-mcp/milestones)
and [open issues](https://github.com/paul-jar4millo/secondbrain-mcp/issues).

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

More in [architecture](docs/architecture/README.md) (C4 diagrams),
[decision records](docs/adr/README.md), and the
[threat model](docs/threat-model.md).

## How it is built

One pull request per change, Conventional Commits, CI on every pull request
(typecheck, lint, tests, build, container image with a Compose startup
test, commit message checks), squash merges,
ADRs for decisions that are expensive to reverse, and versioned releases.
[Engineering practices](docs/engineering-practices.md) explains each
practice, why it is used, and what is deliberately skipped for a one-person
project. Contribution rules are in [AGENTS.md](AGENTS.md).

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

## Finance ledger

Grant `finance:read` to list accounts, balances, and movements. Grant
`finance:write` to create or close accounts and record movements. Finance writes
use an idempotency key. Correct a posted movement with a reversal.

### Active finance records

Use the MCP tools `finance_active_records` and
`finance_save_active_record` for installment plans, recurring charges, and
pending movements. List records to obtain their IDs and current revisions.
Pass both values when replacing a record or archiving it through
`finance_archive_active_record`. For installments, update the paid count
and any explicitly tracked remaining amount together.

Active records do not change posted balances. To post a pending movement,
use `finance_settle_pending` with the ID and revision originally used for
the request. Retrying those same values returns the existing result.

## sb CLI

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
`--due-before` (`dueBefore`) is inclusive (`dueOn <= YYYY-MM-DD`) and sorts
matching tasks by due date then ID. Tasks accept
`--recurrence <daily|weekly|monthly|null>` and `--recurrence-day <1-31|null>`
(`--recurrence-day` is required for `monthly` and disallowed otherwise;
recurrence is informational only).
Use the owner token for `sb notes sync resume`, which prints the service
status after the retry.

### Agent runs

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

### Finance commands

```sh
sb finance accounts --as-of 2026-11-23
sb finance movements --account 1 --from 2026-11-01 --to 2026-11-23
sb finance account create --name Checking --kind asset --currency MXN --idempotency-key checking
sb finance account create --name Equity --kind equity --currency MXN --idempotency-key equity
sb finance record --kind opening --debit-account-id 1 --credit-account-id 2 --currency MXN --amount 125.50 --effective-on 2026-11-23 --idempotency-key opening-checking
sb finance record --kind reversal --reverses-id 1 --effective-on 2026-11-23 --idempotency-key reverse-opening
sb finance account close 1 --idempotency-key close-checking
```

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

SQLite records completion in the same transaction as the ledger writes.
Repeating the same snapshot leaves the ledger untouched and regenerates
`finance-import-manifest.json` under `SB_IMPORT_STATE_DIR` (defaults to
`SB_DATA_DIR`) if the report was lost.

## One agent run

In production, delegated runs start inside the separate `agents` container over
the private Unix control socket (`SB_RUNNER_SOCKET`), where profiles name a
`provider` (`claude` in v0.1–v0.2) instead of a local `agentCommand`. See
[docs/deploy.md#agents-sandbox](docs/deploy.md#agents-sandbox) for the combined
Compose setup.

For local development with a synthetic vault (without `SB_RUNNER_SOCKET`), set
`SB_RUNNER_PROFILES_FILE` to an external JSON file keyed by role ID and set
`SB_MCP_URL` to the server's `/mcp` endpoint as seen by the agent. Include its
hostname in `SB_ALLOWED_HOSTS` when needed. For local development,
`http://127.0.0.1:8787/mcp` works with the defaults.

```json
{
  "research": {
    "agentCommand": "claude-agent-acp",
    "agentRef": "@agentclientprotocol/claude-agent-acp@0.112.0",
    "args": [],
    "cwd": "/absolute/path/to/workspace",
    "tokenFile": "/absolute/path/to/research.token",
    "permission": "reject"
  }
}
```

Pin the ACP executable separately and record that pin in `agentRef`. Each
`tokenFile` contains the bearer token for the matching server credential in
`SB_MCP_CREDENTIALS_FILE`. Keep credentials and profiles outside the repository.
The runner passes the role token to ACP as an HTTP MCP header and uses the
agent's CLI login for model access. An optional `model` selects a model
advertised through ACP session configuration. Restart the server to reload
profiles and tokens.

The default `reject` mode selects a one-time rejection when offered. Use
`allow` inside an enforced sandbox to select one-time approval when offered.
ACP client-side terminal and filesystem access are disabled. The agent's own
native sandbox and the container enforce what the agent can access directly.

- Call `delegate` with `taskId`, `role` and a caller-generated `startKey`.
  Use the same key to retry that request. A second run returns `BUSY` while
  the slot is occupied. The tool requires `delegate:run`.
- Use `run_get` with a `runId` or `taskId`, or with no filter for the latest run.
  Use `run_events` with `runId` and its returned cursor to follow events by
  sequence. Both tools require `runs:read`, which grants access to run history
  across roles. Message text is bounded and credential-redacted. Tool events
  contain the ACP tool kind and state.
- `/status` shows agent activity and the latest actionable run failure.
  Startup has a 15-second limit and a prompt turn has a 30-minute limit.
  Shutdown cancels an active turn and terminates the local process tree.
  Boot reconciliation assumes a full restart of the server container, which
  stops all of the previous container's local ACP processes. The new server
  marks stale runs as `interrupted` before accepting delegation. For local
  development outside Docker, stop any surviving agent and its descendants
  before restarting after a forced server exit. Windows tree cleanup uses
  `taskkill` and requires the agent process to still be alive to identify its
  descendants.

## Deploy

The server ships as a container image (`ghcr.io/paul-jar4millo/secondbrain-mcp`)
that runs with Compose. See [docs/deploy.md](docs/deploy.md) for first-time
setup, upgrades and backups.

## License

[MIT](LICENSE)
