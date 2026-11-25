# secondbrain-mcp

A self-hosted personal control plane where AI agents (Claude Code, Codex, and
any ACP agent) run sandboxed, collaborate through MCP tools, and read and write
notes, tasks, and projects safely.

**Status:** in development. See the [roadmap](docs/roadmap.md), the
[architecture](docs/architecture/README.md), the
[decision records](docs/adr/README.md), and how the project is built in
[engineering practices](docs/engineering-practices.md).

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
sb task list --status pending
```

`--json` writes the tool result to stdout. Errors go to stderr. Exit codes
are `0` for success, `1` for a command or tool error, `2` for invalid usage,
and `3` for configuration, connection, or authorization errors. Note writes
read stdin by default. To create a note, omit `--hash` or use `--hash null`.
For project and task updates, pass the current `revision` to `--revision`.
Use the owner token for `sb notes sync resume`, which prints the service
status after the retry.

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

## Deploy

The server ships as a container image (`ghcr.io/paul-jar4millo/secondbrain-mcp`)
that runs with Compose. See [docs/deploy.md](docs/deploy.md) for first-time
setup, upgrades and backups.
