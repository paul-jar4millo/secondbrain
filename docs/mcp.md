# MCP server reference

How clients connect to the MCP server, and what the finance tools expect. Scopes are granted per role in the credential roster.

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

The `owner` credential must list every core scope (`notes:*`, `tasks:*`,
`projects:*`, `status:read`, `notes:sync`) and also gets `finance:read` and
`finance:write` without listing them. Any scope added later is granted only
when the owner's roster lists it. Keep the owner token for the `sb` CLI;
give each agent its own credential with the scopes its work needs.

Start the built server with `pnpm start`. Configure an HTTP MCP client with
`http://127.0.0.1:8787/mcp` and the bearer token. `GET /status` also
requires `status:read`. `GET /healthz` is available without a token.

When clients reach the server through an SSH tunnel, a reverse proxy or a VPN, add
the hostname or IP they send in the `Host` header to `SB_ALLOWED_HOSTS`.
For browser clients, set `SB_MCP_ALLOWED_ORIGINS` to the exact allowed
HTTP(S) origins. Both settings accept comma-separated lists.

## Note path rules

A credential can be limited to parts of the vault with two optional lists of
path prefixes ([ADR-0012](adr/0012-path-effects.md)):

```json
{
  "roleId": "coding",
  "token": "<token>",
  "scopes": ["notes:read", "status:read"],
  "gitAuthor": { "name": "Coding Agent", "email": "agent@example.invalid" },
  "notesInclude": ["02-domains/", "03-projects/"],
  "notesExclude": ["02-domains/health", "02-domains/finance"]
}
```

- A prefix matches whole path segments, ignoring case: `02-domains/health`
  covers `02-domains/health/x.md`, not `02-domains/healthcare/x.md`.
- With `notesInclude`, the credential sees only those prefixes. A path in
  `notesExclude` is hidden even when it is also included.
- A hidden note behaves like a missing one: `notes_read` and `notes_write`
  return `NOT_FOUND`, and `notes_list` and `notes_search` leave it out.
- The `owner` credential cannot have rules; it always sees every note.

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
