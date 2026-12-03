# MCP server reference

How clients connect to the MCP server, and what the finance and agent-run
tools expect. Scopes are granted per role in the credential roster.

## Connect a client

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

When clients reach the server through an SSH tunnel, a reverse proxy or a VPN, add
the hostname or IP they send in the `Host` header to `SB_ALLOWED_HOSTS`.
For browser clients, set `SB_MCP_ALLOWED_ORIGINS` to the exact allowed
HTTP(S) origins. Both settings accept comma-separated lists.

## Finance ledger

Grant `finance:read` to list accounts, balances, and movements. Grant
`finance:write` to create or close accounts and record movements. Finance writes
use an idempotency key. Correct a posted movement with a reversal. Only an
account whose balance is zero on every date, future-dated movements
included, can be closed; a closed account takes no further movements.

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

## Agent runs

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
