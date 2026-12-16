# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
While the version is `0.y.z`, `y` grows with each roadmap version and `z` with
fixes (see [docs/engineering-practices.md](docs/engineering-practices.md#5-releases)).

## [Unreleased]

## [0.1.6] - 2026-12-16

### Added

- `sb inbox review` goes through the pending proposals one by one, with the
  diff, and asks to approve, reject with a reason, skip or quit. An approval
  names the proposal (`a 3f2a`), so early or repeated input approves nothing.

### Removed

- **BREAKING:** `sb notes list`, `read`, `search` and `write`, and every
  `sb project`, `sb task` and `sb finance` command. They repeated the MCP
  tools, which stay the same: ask an agent, or call the tools from a script.
  `sb` keeps `status`, `checkin`, `brief`, `inbox`, `model import`, `mcp` and
  `notes sync resume`, and no longer reads `SB_MODULES`.

## [0.1.5] - 2026-12-16

### Added

- `/status`, `status_get` and `sb status` show the owner how many decisions
  and principles the session brief holds and how many did not fit
  (`usage.brief`), and say `EMPTY` when agents start without knowing them.
  `overall` does not change.

### Changed

- The instructions agents receive at connect time tell them to search the
  notes without being asked when a task touches the owner's life, work,
  projects or past decisions.

## [0.1.4] - 2026-12-16

### Fixed

- Agents no longer send ordinary notes to the owner's inbox. The skill and
  the tool descriptions say to save them with `notes_write` or
  `notes_append`, and to propose only decisions, active principles and changes the
  server refuses with `FORBIDDEN`. The recommended `notesPropose` is
  `01-core`, `99-meta`, `AGENTS.md` and `Home.md`; existing rosters must be edited to match
  ([upgrade notes](docs/deploy.md#upgrading-to-v014)).

## [0.1.3] - 2026-12-11

### Added

- `notes_move` (`memory:propose`, [ADR-0020](docs/adr/0020-propose-note-moves.md)):
  agents propose moving, renaming or archiving a note. The owner approves it
  with `sb inbox`, which shows `from -> to`; approval commits one rename
  with unchanged content, so `git log --follow` keeps the history. Hidden
  destinations are checked only at approval, case-only renames are refused,
  and a failed commit restores both paths. Migration `0014` adds the `move`
  kind and `from_path`; 0.1.2 still runs on it, but cannot approve a
  pending move, so reject those before rolling back.
- The SecondBrain skill describes how to create a vault module (index note
  and registration in the home, conventions and schema notes) as a set of
  proposals.

## [0.1.2] - 2026-12-11

### Added

- MCP tools have human titles ("List notes", "Record a finance movement"),
  sent as `title` and `annotations.title`, so clients show readable names.
- `notes_append` adds text to the end of a note, or creates it, in one
  commit. Agents send only the new text and no hash, so a growing log no
  longer costs a full rewrite with `notes_write` each time.

## [0.1.1] - 2026-12-05

### Added

- `sb inbox` (#63): the owner lists proposals with a diff against the
  current note, then approves (optionally an edited version, `--file`) or
  rejects them with a reason. It calls new `/proposals` HTTP routes behind
  the owner-only `memory:approve` scope, which is never granted implicitly;
  no MCP tool decides proposals. Decisions record who and from where
  (`cli`), also in the commit's `Approved-By` and `Approved-Via` trailers.
  An approved proposal makes the proposing agent's day a used day.
  Migration `0013` adds the decision columns.

- `sb model import <path...>` ([CLI](docs/cli.md#import-decisions-and-rules-sb-model-import)):
  proposes a decision or principle for each MADR ADR, rule list item
  (`AGENTS.md`, `CLAUDE.md`) and Claude-style memory file, through
  `memory_propose` only. Superseded ADRs import as `superseded`, with their
  reasons and rejected options. Re-runs skip items already proposed and notes
  that exist. `--folder` sets the target folder and `--dry-run` prints the
  plan.
- `memory_proposals_find` (`memory:propose`, read-only): the caller's own
  proposals with given `source` values, so an import can skip them.

- Proposals (#62): agents propose a new or changed note with
  `memory_propose` (scope `memory:propose`), and nothing changes until the
  owner approves it. A credential's `notesPropose` prefixes make folders
  propose-only, so `notes_write` there returns `FORBIDDEN`. No MCP tool
  approves or rejects, for any token. Approval commits the note with a
  `Proposal-Id` trailer and refuses a stale base with `CONFLICT`; the boot
  reconciles a crash between the commit and the row update. Rejected
  proposals keep their reason. A `Proposal-Id` trailer counts only on a
  commit the server made with the proposed content; others are ignored and
  reported as `suspicious_trailer`. Migration `0012` adds `proposals`.
- A cap on pending proposals per role (#137): `SB_PROPOSALS_MAX_PENDING`
  (default 20). Past it, `memory_propose` returns `CONFLICT` and stores
  nothing until the owner decides some; `/status` reports `proposals`
  `pending_cap_reached` with the roles at the cap.

- Ranked notes search: `notes_search` reads a SQLite FTS5 index and orders
  notes by BM25 relevance. The index is derived from the checkout (ADR-0001):
  rebuilt at every start, updated after each write and sync, and created at
  runtime with no migration. Without a database, or while the index fails
  (`search` component `index_failed` on `/status`), search scans the files.
- Brief evals ([docs/development.md](docs/development.md#brief-evals)):
  `pnpm eval:brief` asks an agent CLI 10 synthetic tasks with and without the
  session brief, built from a fixture vault by the real brief code, and prints
  the match rate with and without it. On demand only; never in CI.
- Operations docs ([docs/deploy.md](docs/deploy.md)): a runbook for an agent
  that does not answer, the backup scope of every store, wider checks for a
  restored copy, and the restore drill procedure with its first record
  (2026-12-04: 16 minutes to a working `/status`).

### Changed

- `notes_search` now finds notes that contain every word of the query, each
  as a prefix, ignoring case and accents, best match first. It used to match
  one literal substring in path order.

### Security

- `sb` and `sb mcp` refuse an `SB_MCP_URL` that uses plain `http://` to a
  host other than this machine (`localhost`, `127.0.0.0/8`, `::1`), because
  the bearer token would cross the network unencrypted (threat model T23).
  Use `https://`, or an SSH tunnel to `http://127.0.0.1`.

## [0.1.0] - 2026-12-04

### Added

- Built-in modules ([ADR-0016](docs/adr/0016-in-process-modules.md)):
  `SB_MODULES` lists the modules to enable (`projects`, `tasks`, `finance`);
  notes, the brief and status are always on. A disabled module exposes no
  MCP tools, `sb` commands or scopes, and the owner no longer needs its
  scopes. An unknown id stops startup with a readable error. Unset, every
  module is on, as before.

- Usage metric ([docs/usage-metric.md](docs/usage-metric.md)): `/status`,
  `status_get` and `sb status` show the owner the days in the last 7 and 14
  on which an agent searched or read the memory or called `brief_get` with
  tags or a query, the days with a session brief (logged, never counted), and
  the latest weekly check-in. The owner's own calls never count, and other
  tokens get status without the metric. `SB_TIMEZONE` sets the day boundary
  (default `UTC`). Migration `0011` adds `usage_events` and `checkins`.
- `sb checkin` and the owner-only `checkin_record` tool record the weekly
  1 to 5 answer to "Did my agents decide my way this week?". It needs the new
  `checkin:write` scope, which only the owner may hold and must list in the
  roster.
- `sb mcp --token-file <path>`: a stdio MCP server that forwards every
  JSON-RPC message to the HTTP endpoint, so stdio agents receive the session
  brief (ADR-0018). It requires the agent's own role token and never reads
  `SB_MCP_TOKEN_FILE`.
- Session brief (ADR-0014): the MCP `initialize` response carries usage
  instructions and about 400 tokens of the user's active principles and
  newest decisions, built through the caller's notes view. The new
  `brief_get` tool and `sb brief` return more, filtered by tags or a query.
  Invalid model notes are left out and reported on `/status` as `model`
  degraded (`invalid_model_note`), by count only; a brief that cannot be
  built never blocks a session (`brief_failed`). Only the owner can create,
  change or retire an active decision or principle; other credentials get
  `FORBIDDEN` and may write drafts.
- Decision and principle notes: a note with `type: decision` or
  `type: principle` in its front matter is part of the model of the owner.
  `notes_write` rejects one that breaks the schema with `VALIDATION_ERROR`
  naming the field ([docs/model-of-you.md](docs/model-of-you.md)).
- Every MCP tool carries annotations (`readOnlyHint`, `destructiveHint`,
  `idempotentHint`, `openWorldHint`) and a description that says when to use
  it, where its hash, revision or idempotency key comes from, and how to
  handle a conflict.
- Finance writes record which credential made them: migration `0010` adds
  `created_by_role` to accounts, movements and active records, plus
  `closed_by_role` on accounts and `updated_by_role` on active records. The
  columns are for audit and are not returned by the tools. Rows written
  before this version have no actor.

### Changed

- The Claude Code plugin's version now follows the package version (it said
  `0.1.0`), and a test keeps them in step. `engines.node` is `^24`, and
  `.nvmrc` pins Node 24 for local work and CI.

### Fixed

- With a remote configured, the first note write or delete after boot waits
  for one sync attempt, so it commits on top of the remote instead of a stale
  checkout. A failed attempt does not block the write.
- Note paths over 255 UTF-8 bytes per segment or 4096 in total fail with
  `VALIDATION_ERROR` and no longer degrade `mcp`.
- While notes sync is paused on a conflict, the owner (`notes:sync`) sees
  `conflictingPaths` on the `notes` component in `/status`, `status_get` and
  `sb status`. Other tokens still get the count only. The list is kept in
  memory and found again by the next resume after a restart.

### Security

- Note path rules now fail closed at the tool boundary. MCP tools reach notes
  only through a view bound to the caller's filter (`NotesStore.view`), so a
  new tool cannot list, search, read or write a note without the
  credential's `notesInclude` and `notesExclude` rules.

## [0.0.2] - 2026-12-03

### Added

- Note path rules per credential: `notesInclude` and `notesExclude` path
  prefixes in the roster limit which notes a token can list, search, read and
  write (ADR-0012). Hidden notes answer like missing ones. The owner
  credential cannot have rules.
- While notes sync is paused on a conflict, `/status`, `sb status` and
  `status_get` show the local and upstream commit IDs and the number of
  conflicting paths in the `notes` component's `details`. Note paths are
  never included.

### Fixed

- Closing a finance account that still holds a balance is refused with
  `CONFLICT`. A closed account rejects every movement, reversals included,
  so that balance could never be moved out.

### Changed

- Notes sync fetches from the remote outside the store lock, so reads,
  searches and writes no longer wait on a slow remote. A write made during a
  fetch now commits right away and is rebased with the other local commits.
- The `owner` credential no longer receives future scopes automatically.
  It keeps `finance:read` and `finance:write` without listing them, as
  before; any scope added from now on must be listed in the owner's roster.
- `SB_IMAGE` is required. `compose.yml` no longer falls back to the rolling
  `main` image; set `SB_IMAGE` in `.env` to a released version before
  `docker compose up`.
- The server binds to `127.0.0.1` by default; exposure beyond the host is the
  deployer's choice (ADR-0009, supersedes ADR-0003). `SB_PUBLISH_HOST` is
  replaced by `SB_BIND_ADDR`; remove `SB_PUBLISH_HOST` from `.env` (an install
  that set it to `127.0.0.1` keeps the same behavior).

### Removed

- Server-run agents ([ADR-0011](docs/adr/0011-remove-server-run-agents.md)):
  the agents sandbox (`compose.agents.yml`, `Dockerfile.agents`,
  `deploy/agents/`), the MCP tools `delegate`, `run_get` and `run_events`,
  `sb task run` and `sb task log`, and the `agent_runs` and `run_events`
  tables (migration `0009`). Remove `SB_RUNNER_*`, `SB_WORKER_*`,
  `SB_AGENT_*` and the agents entries in `COMPOSE_FILE` from `.env`. Rosters
  that still list `delegate:run` or `runs:read` keep loading for this release;
  those scopes grant nothing and the server logs a warning. Remove them before
  v0.1.0. The last code is on the tag `archive/server-runner`.
- The one-time import of the previous version's vault and finance data
  (`sb import vault`, `sb import finance`) and its stored state: the
  `finance_import_state` table, the `legacy_id` columns on projects and tasks,
  and `legacyId` in active finance records. Migration `0008` drops them.
- Push alerts to ntfy and Discord, with `SB_NTFY_URL`, `SB_DISCORD_WEBHOOK_URL`
  and their `_FILE` variants, and the `alerts` component on `/status`. Health
  is pulled from `/status`, `status_get` and `sb status`; point an external
  monitor at `/status` to be paged. Remove those variables from `.env`.


## [0.0.1] - 2026-11-25

Baseline release: what runs in production since 2026-11-24.

### Added

- MCP server over stateless Streamable HTTP with scoped bearer tokens per role:
  notes, projects, tasks, status and finance tools.
- Notes store on a Git working copy with one commit per write, periodic fetch
  and rebase, and a sync pause on conflict that survives restarts.
- Projects and tasks in SQLite with Drizzle migrations.
- Double-entry finance ledger with idempotent writes, reversals, account
  closure, and active records (installments, recurring charges, pending
  movements).
- `sb` CLI for notes, projects, tasks, finance and status.
- Offline import of the legacy vault and legacy finance data, with dry-run
  reports and resumable apply.
- `/healthz`, `/status` and alerts to ntfy and Discord.
- Container image, Compose deployment and CI (typecheck, lint, tests, build,
  container startup test, Conventional Commits).
- Roadmap, C4 architecture, ADRs 0001 to 0005, threat model and engineering
  practices documentation.

[Unreleased]: https://github.com/paul-jar4millo/secondbrain/compare/v0.1.6...HEAD
[0.1.6]: https://github.com/paul-jar4millo/secondbrain/compare/v0.1.5...v0.1.6
[0.1.5]: https://github.com/paul-jar4millo/secondbrain/compare/v0.1.4...v0.1.5
[0.1.4]: https://github.com/paul-jar4millo/secondbrain/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/paul-jar4millo/secondbrain/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/paul-jar4millo/secondbrain/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/paul-jar4millo/secondbrain/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/paul-jar4millo/secondbrain/compare/v0.0.2...v0.1.0
[0.0.2]: https://github.com/paul-jar4millo/secondbrain/compare/v0.0.1...v0.0.2
[0.0.1]: https://github.com/paul-jar4millo/secondbrain/releases/tag/v0.0.1
