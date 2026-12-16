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
when the owner's roster lists it, such as `checkin:write` for the weekly
check-in or `memory:propose` ([usage metric](usage-metric.md)). Keep the owner token for the `sb` CLI;
give each agent its own credential with the scopes its work needs.

Start the built server with `pnpm start`. Configure an HTTP MCP client with
`http://127.0.0.1:8787/mcp` and the bearer token. `GET /status` also
requires `status:read`. `GET /healthz` is available without a token.

When clients reach the server through an SSH tunnel, a reverse proxy or a VPN, add
the hostname or IP they send in the `Host` header to `SB_ALLOWED_HOSTS`.
For browser clients, set `SB_MCP_ALLOWED_ORIGINS` to the exact allowed
HTTP(S) origins. Both settings accept comma-separated lists.

## Modules

Finance, tasks and projects are built-in modules ([ADR-0016](adr/0016-in-process-modules.md)).
`SB_MODULES` lists the ones to enable, separated by commas, such as
`SB_MODULES=projects,tasks`; leave it unset to enable all of them. Notes,
the brief and status are the core and always on; listing `notes` or `status`
is allowed and changes nothing. An unknown id stops the server at startup
with an error that names it and lists the known ids.

A disabled module exposes no tools, and no credential holds its scopes: a
roster may still list them, and the server logs that it ignores them, so
turning a module off needs no roster change. The owner then no longer needs
that module's scopes. Its tables stay in the database, empty or as they were,
because migrations always run in one sequence. Set `SB_MODULES` where `sb`
runs as well to hide the module's commands; without it, they answer
`NOT_FOUND`.

## Tools and scopes

Each tool needs one scope; a token sees only the tools its scopes allow.
`notes:sync` and `checkin:write` are reserved for the `owner` credential;
a roster that gives them to another role does not load. A test keeps this table
in step with the code.

Each tool also carries MCP tool annotations, which clients use to decide what
needs the user's confirmation: reads have `readOnlyHint`; writes state
`destructiveHint` (it can replace or end existing data) and `idempotentHint`
(a retry with the same revision or idempotency key has no further effect).
They are hints for clients; the server enforces scopes and path rules.
Each tool also has a human `title` ("List notes"), sent as the tool's
`title` and as `annotations.title` for older clients, so a client can show
readable names next to the read-only and write groups.

<!-- tools:start -->
| Tool | Scope | What it does |
| --- | --- | --- |
| `notes_list` | `notes:read` | List note paths under a prefix; note path rules apply |
| `notes_read` | `notes:read` | Read a note and its hash; note path rules apply |
| `notes_search` | `notes:read` | Ranked search (SQLite FTS5, BM25) for notes containing every query word, as prefixes, ignoring case and accents; note path rules apply before the limit |
| `notes_write` | `notes:write` | Write a note with its current hash; note path rules apply |
| `notes_append` | `notes:write` | Add text to the end of a note, or create it, without a hash; note path rules apply |
| `brief_get` | `notes:read` | The user's decisions and principles, filtered by tags or a query; lists invalid model notes |
| `notes_sync_resume` | `notes:sync` | Retry notes sync after a conflict; owner only |
| `projects_list` | `projects:read` | List projects |
| `projects_get` | `projects:read` | Get a project |
| `projects_create` | `projects:write` | Create a project |
| `projects_update` | `projects:write` | Update a project with its revision |
| `tasks_list` | `tasks:read` | List tasks |
| `tasks_get` | `tasks:read` | Get a task |
| `tasks_create` | `tasks:write` | Create a task |
| `tasks_update` | `tasks:write` | Update a task with its revision |
| `status_get` | `status:read` | Service status, the same as `/status`; the usage metric for the owner only |
| `checkin_record` | `checkin:write` | Record the weekly 1–5 score; owner only, agents never see it |
| `finance_accounts` | `finance:read` | Accounts and balances |
| `finance_movements` | `finance:read` | Movements of an account |
| `finance_active_records` | `finance:read` | Installments, recurring charges, pending items |
| `finance_create_account` | `finance:write` | Create an account |
| `finance_close_account` | `finance:write` | Close an account with a zero balance |
| `finance_record_movement` | `finance:write` | Record a movement (idempotent) |
| `finance_save_active_record` | `finance:write` | Create or replace an active record |
| `finance_archive_active_record` | `finance:write` | Archive an active record |
| `finance_settle_pending` | `finance:write` | Post a pending movement |
| `memory_propose` | `memory:propose` | Propose a new or changed note for the owner to approve; note path rules apply |
| `notes_move` | `memory:propose` | Propose moving, renaming or archiving a note; applied as one Git rename ([ADR-0020](adr/0020-propose-note-moves.md)) |
| `memory_proposals_find` | `memory:propose` | Read-only: the caller's own proposals with given `source` values, in any status |
<!-- tools:end -->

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
- A hidden note behaves like a missing one: `notes_read`, `notes_write` and
  `notes_append` return `NOT_FOUND`, and `notes_list` and `notes_search` leave it out.
- `notesPropose` lists prefixes the credential may change only through
  `memory_propose`: `notes_write` and `notes_append` there return
  `FORBIDDEN`. Recommended for agent tokens that also hold `notes:write`:

  ```json
  "notesPropose": ["01-core", "99-meta", "AGENTS.md", "Home.md"]
  ```

  That protects the owner's profile and the vault's own rules, and leaves
  every other folder open to direct writes, so "note this down" works without
  an approval. A prefix can also name one file: `AGENTS.md` and `Home.md` are
  listed because the skill tells agents to read them first and follow them, so
  one bad edit there would steer every later session.
- Active decisions and principles do not depend on this list: no agent can
  create, change or retire one directly, in any folder
  ([model](model-of-you.md#who-can-change-the-model)).
- The `owner` credential cannot have rules; it always sees every note.

## Proposals

`memory_propose` stores a proposed note in the `proposals` table; nothing
reaches the vault until the owner approves it. The proposal records the
note's hash at the time (`expectedHash`, or `null` for a new note), the
proposing role and its Git author, and an optional `source`. A stale hash
is refused with `CONFLICT` when proposing and again when approving.

No MCP tool approves or rejects a proposal, for any token, the owner's
included: approval happens only on the owner's path, `sb inbox` ([CLI](cli.md#review-proposals-sb-inbox)).
It calls plain HTTP routes, not MCP: `GET /proposals`, `GET /proposals/:id`,
`POST /proposals/:id/approve` (optional edited `markdown`) and
`POST /proposals/:id/reject` (a `reason`). They need `memory:approve`, which
only the owner credential may hold and must list in the roster; it is never
granted implicitly. Each decision records who made it and from where
(`decided_by`, `decided_via`: `cli`).
Approving checks the hash and commits the note, authored by the proposer,
with a `Proposal-Id: <id>` trailer, then marks the row `applied` with the
commit ID. If the server stops between the two steps, the next boot finds
the trailer in Git history and marks the row `applied`, so a change is
never applied twice or shown as pending after it landed. If that check
fails, `/status` reports `proposals` degraded (`reconcile_failed`).
A trailer counts only on a commit the server made for that proposal:
committed by the server's identity, authored by the proposer, and leaving
the proposed content at its path. Any other commit naming a pending
proposal is ignored and reported as `suspicious_trailer`.
Rejecting keeps the row, with the owner's reason, for audit.

### Moves

`notes_move` proposes moving or renaming a note (`from`, `to`,
`expectedHash` of the source, optional `source`); archiving is a move to the
vault's archive folder. It is a proposal like any other: same scope, pending
cap and inbox. The row has kind `move`, `from_path` set to the source and
`path` to the destination, and keeps the source's content and hash.
Approving runs one commit that only renames the file, so `git log --follow`
keeps the note's history; the owner cannot edit a move on approval, and
links to the old path are not rewritten. The source must be visible to the
caller and unchanged. A destination the caller can see must be free; a
destination it cannot see (an archive folder hidden from agents) is checked
only at approval, so the tool never reveals a hidden note. A rename that
changes only letter case is refused. A move commit counts as applied (T20)
only if it also removed the source. Moving a note changes which path rules
apply to it, so the owner reviews it like a permission change
([ADR-0012](adr/0012-path-effects.md)).

`memory_proposals_find` takes up to 200 `source` values and returns the
proposals the calling role made with them, in any status (id, source,
status, path). It never shows another role's proposals or their content.
`sb model import` uses it to skip items it already proposed
([CLI](cli.md#import-decisions-and-rules-sb-model-import)).

### Pending cap

Each role may have at most `SB_PROPOSALS_MAX_PENDING` pending proposals
(default 20, from 1 to 1000), so an agent cannot fill the inbox faster than
the owner reads it. Past the cap, `memory_propose` returns `CONFLICT` and
stores nothing; the agent should ask the owner to decide its proposals with
`sb inbox`. Approving or rejecting one frees a slot at once. The `owner`
credential is not capped: the cap protects the owner from agents, and an
`sb model import` with the owner's token may propose a whole folder. An
import with an agent token reports items past the cap as failed; run it
again after deciding some. While any role
is at the cap, `/status` reports `proposals` degraded with code
`pending_cap_reached` and lists the roles in `details.rolesAtCap`; a
reconciliation problem on the same component keeps its own code and gains
that list.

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
