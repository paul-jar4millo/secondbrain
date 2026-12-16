# Deploying the server

The server runs as one container started by Docker or Podman Compose on a
Linux host. Nothing from the host or its secrets lives in this repository: the
host keeps its own `.env`, `credentials.json` and `git-credentials` next to
`compose.yml`.

Two volumes hold all state:

- `sb-data`: the SQLite database (`/data` in the container).
- `sb-notes`: the notes Git checkout (`/notes`).

## First-time setup

1. **Registry login.** The package is private. Create a token that can read
   packages and log in once:

   ```sh
   echo "$GHCR_TOKEN" | docker login ghcr.io -u <github-user> --password-stdin
   ```

2. **Deployment directory.** Create one outside any clone and put
   `compose.yml` and `.env.example` in it. Everything below runs there.

3. **Secret files.** Create both files outside the repository:

   - `credentials.json`: roles and tokens (format:
     `src/server/auth/credentials.ts`).
   - `git-credentials`: one `git-credential-store` entry for HTTPS notes sync,
     `https://<user>:<token>@<git-host>` (create an empty file if sync is
     disabled).

   Both files are mounted read-only into `/run/secrets/` and read by the
   container's `node` user (UID/GID `1000`). Lock down ownership and mode to
   match how your container runtime maps UID `1000`:

   - **Rootful Docker** (container UID `1000` is host UID `1000`):

     ```sh
     chown 1000:1000 credentials.json git-credentials
     chmod 400 credentials.json git-credentials
     ```

     If a non-1000 operator account manages the deployment directory without
     `sudo`, keep the files owned by that user with group `1000` and mode
     `440` (`chgrp 1000 ... && chmod 440 ...`).

   - **Rootless Docker / Podman** (container UID `1000` maps to a host
     subuid from `/etc/subuid`, not host UID `1000`): give ownership to the
     mapped subuid with `chmod 400` (for Podman,
     `podman unshare chown 1000:1000 credentials.json git-credentials`), or
     use a shared group with `chmod 440`.

4. **Settings.** Copy `.env.example` to `.env`, restrict its permissions, and fill in the values you need:

   ```sh
   cp .env.example .env
   chmod 600 .env
   ```

   - Set `SB_IMAGE` to a released version, for example
     `ghcr.io/paul-jar4millo/secondbrain-mcp:X.Y.Z`. It has no default, so
     Compose refuses to start until it is set.
   - The port binds to `127.0.0.1`. Leave `SB_BIND_ADDR` empty unless your
     reverse proxy runs on another host; then bind only the interface that
     proxy uses, never a public one.
   - Set `SB_ALLOWED_HOSTS` to the comma-separated hostnames or IPs clients
     use in the HTTP `Host` header (for example your proxy's hostname, plus
     `127.0.0.1` if you also probe locally). Both
     `/mcp` and `/status` reject other `Host` values; when unset, only
     `localhost`, `127.0.0.1` and `[::1]` are accepted.
   - Set `SB_NOTES_REMOTE=origin` to turn on notes sync.
   - Use `SB_CREDENTIALS_HOST_FILE` or `SB_GIT_CREDENTIALS_HOST_FILE` if
     either secret file lives elsewhere.

5. **Notes checkout.** For a fresh local-only setup, leave `SB_NOTES_REMOTE`
   empty and skip the clone. The server initializes an empty notes volume
   on first startup. For an existing notes repository, clone into the
   `sb-notes` volume
   using the clean HTTPS URL (no token on the command line). The image
   configures a read-only Git credential helper that reads
   `/run/secrets/git-credentials` for both the clone and runtime sync, so the
   token never appears in process arguments, shell history or
   `/notes/.git/config`:

   ```sh
   docker compose pull
   docker compose run --rm --no-deps --entrypoint git server \
     clone https://<git-host>/<owner>/<notes-repo>.git /notes
   ```

   To rotate the Git token later, replace `git-credentials` on the host and
   recreate the container so it mounts the new file.

6. **Start.**

   ```sh
   docker compose up -d
   docker compose ps          # State should become "healthy"
   curl http://127.0.0.1:8787/healthz
   ```

   `/status` needs a token with `status:read` and a `Host` header listed in
   `SB_ALLOWED_HOSTS`:
   `curl -H "Authorization: Bearer <token>" http://127.0.0.1:8787/status`.

If the host cannot pull the image, set `SB_IMAGE` to a local tag (for
example `secondbrain-mcp:X.Y.Z`) and run `docker compose up -d --build` from
a checkout of this repository instead.

## Reaching a server install

The server listens on `127.0.0.1` only
([ADR-0009](adr/0009-localhost-first-exposure.md)). Pick one way in:

- **SSH tunnel.** `ssh -N -L 8787:127.0.0.1:8787 <host>`, then use
  `http://127.0.0.1:8787` on your computer. No change on the server.
- **Reverse proxy.** Terminate HTTPS at the proxy and forward to
  `127.0.0.1:8787` (or to `SB_BIND_ADDR` if the proxy runs on another host).
  Add the public hostname to `SB_ALLOWED_HOSTS` and the web origin to
  `SB_MCP_ALLOWED_ORIGINS`. Every route still needs a token or a login
  session; restrict the proxy to the networks you trust as a second layer.
- **VPN or tunnel.** Treat it like a reverse proxy: it must serve HTTPS to the
  browser, and the server still authenticates every request.

### Hosted clients (Claude web and mobile)

Hosted chat apps reach MCP servers from the provider's cloud, not from your
device, so a tunnel or VPN to your computer is not enough: the server needs a
public HTTPS address ([ADR-0019](adr/0019-public-edge-for-hosted-clients.md)).
Whatever edge you use:

- Publish only the `/mcp` path. Keep `/healthz`, `/status` and the inbox
  routes private.
- Create a role just for the hosted client (for example `hosted-chat`) with a
  new random token, `notes:read` and a `notesInclude` allowlist. Never give it
  `notes:write`, approval, check-in or finance scopes. From v0.1.1, add
  `memory:propose` with `notesPropose` on the model folders; v0.1.0 refuses
  to start with that scope. Use the token nowhere else.
- `SB_ALLOWED_HOSTS` replaces the default list: keep `localhost,127.0.0.1`
  and add the public hostname, or `sb` on the host stops working. Add the
  connector's `Origin` to `SB_MCP_ALLOWED_ORIGINS` if it sends one.
- In the client, add a custom connector with the URL `https://<public-host>/mcp`
  and the header `Authorization: Bearer <token>`. Never put the token in the
  URL. Add it from the web or desktop app; the phone app then uses it.

Any edge that serves HTTPS on a public name and can publish a single path
works: a reverse proxy with a port forward, a tunnel service, or a small
server in front. If it can filter by source IP, allow only the provider's
published egress range as a second layer.

Check from outside your network that `https://<public-host>/mcp` answers
`401` without a token and that `/healthz` is not reachable. To revoke
the token, remove the role from the roster and restart the server.

## Protecting the notes remote

The server checks every change an agent makes through MCP, but it accepts
whatever arrives from the vault's Git remote: that is how edits from any
Markdown editor reach it. Anyone who can push to the remote can therefore
change the decisions and principles that every agent session receives
([threat model](threat-model.md), T18). Treat push access to the remote like
the owner token:

- Use your Git host's branch protection or rulesets so that only the
  server's own Git credential (a deploy key or a token scoped to that one
  repository), and people you trust, can push to the vault's default branch.
- Keep agents out of local clones of the vault. An agent that can edit a
  clone and push skips path rules and proposals; give it an MCP token
  instead.
- Do not give agents the server's Git credential or any other credential
  that can push to the remote.

## Monitoring

The server sends no notifications. Health is pulled, so it works the same on
a laptop and on a server, with whatever monitor the deployer already uses:

- `GET /healthz`: liveness, no token. Compose uses it as the health check.
- `GET /status`: the state of each component (`ok`, `degraded`, `paused`,
  `down` or `disabled`) and an `overall` state. It needs a token with
  `status:read`. Point any monitor that can send an `Authorization` header at
  it and alert when `overall` is not `ok`. While notes sync is paused on a
  conflict, the `notes` component's `details` carry `localOid` (the local
  commit that failed to rebase), `upstreamOid` (the remote commit it failed
  on) and `conflictingPathCount`. They are commit IDs and a count, never
  note paths; the count is `null` after a restart. Only a token with
  `notes:sync` (the owner) also gets `conflictingPaths`, the notes that
  collide. The server keeps that list in memory, so after a restart it
  returns with the next `sb notes sync resume` that hits the conflict.
- `sb status` and the MCP tool `status_get` return the same snapshot, so an
  agent or the CLI sees a failure where the owner is already working.

## Releases and image tags

Production runs a **released version**, never the rolling `main` tag. Each
release is a Git tag `vX.Y.Z` with a GitHub Release and an entry in
[`CHANGELOG.md`](../CHANGELOG.md). The image workflow publishes:

| Image tag | Moves? | Use |
| --- | --- | --- |
| `X.Y.Z` | No | Production pin. |
| `X.Y` | Yes, to the latest fix | Not for production. |
| `latest` | Yes, to the latest release tag | Convenience only; not for production. |
| `main` | Yes, every merge | Trying unreleased changes. |
| `sha-<short>` | No | Pinning an exact build. |

To cut a release: bump the version in `package.json`, `src/index.ts` and
`.claude-plugin/plugin.json` (a test checks they match), move the `Unreleased` changelog entries under
the new version, merge, then tag the merge commit and publish the release:

```sh
git tag -a vX.Y.Z -m "vX.Y.Z" <merge-commit> && git push origin vX.Y.Z
gh release create vX.Y.Z --title vX.Y.Z --notes-file <notes>
```

## Upgrade

Take a backup first (below): SQLite migrations run at startup and are
applied forward only. Then set `SB_IMAGE` in `.env` to the new version and
recreate the container:

```sh
# .env: SB_IMAGE=ghcr.io/paul-jar4millo/secondbrain-mcp:X.Y.Z
docker compose pull && docker compose up -d
docker compose ps          # wait for "healthy"
```

A host that cannot pull from GHCR builds the same release from its tag
instead and pins that local tag:

```sh
git -C <checkout> fetch --tags && git -C <checkout> checkout vX.Y.Z
docker build -t secondbrain-mcp:X.Y.Z <checkout>
# .env: SB_IMAGE=secondbrain-mcp:X.Y.Z
docker compose up -d
```

### Upgrading to v0.1.0

- Add `checkin:write` to the owner's `scopes` in the roster, or `sb checkin`
  answers `FORBIDDEN`. Only the owner may hold it; the server refuses to
  start if another role lists it.
- Optionally set `SB_TIMEZONE` in `.env` (such as `America/Mexico_City`) so
  the usage metric counts your days, not UTC days.
- Migration `0011` adds the `usage_events` and `checkins` tables.

### Upgrading to v0.1.1

- Migrations `0012` and `0013` add the `proposals` table and the decision
  columns, and let usage events record approved proposals.
- Add `memory:approve` to the owner's `scopes` in the roster, or `sb inbox`
  answers `FORBIDDEN`. Only the owner may hold it; the server refuses to
  start if another role lists it.
- Give agents `memory:propose` and list the model folders in their
  `notesPropose` rules ([note path rules](mcp.md#note-path-rules)), so they
  propose decisions instead of writing them.

### Upgrading to v0.1.3

- Back up `sb-data` first: migration `0014` adds the `move` proposal kind
  and the `from_path` column, for `notes_move`.
- Nothing changes in the roster: agents with `memory:propose` get
  `notes_move`.
- To roll back to v0.1.2, reject pending moves with `sb inbox` first; v0.1.2
  runs on the new schema but cannot approve a move.

### Upgrading to v0.1.4

- No migration. Agents are now told to save ordinary notes directly and to
  propose only decisions, active principles and what the server refuses.
- For that to work, the agent's roster entry needs `notes:write`, and its
  `notesPropose` must list only the folders you want to approve:
  `["01-core", "99-meta", "AGENTS.md", "Home.md"]` is the recommended start
  ([note path rules](mcp.md#note-path-rules)). Leave `notesExclude` as it is.
  Back up the roster file and restart the server after the change.
- Update every copy of the [skill](../skills/secondbrain/SKILL.md) your agents
  read. Upgrading the server changes only the tool descriptions.

### Upgrading to v0.1.5

- No migration and no roster change.
- Run `sb status`: the `Session brief` line says how many decisions and
  principles agents receive. If it says `EMPTY`, approve some with `sb inbox`
  or write them yourself ([model of you](model-of-you.md)).

### Upgrading to v0.1.6

- No migration and no roster change.
- **Breaking for the CLI only:** `sb notes list`, `read`, `search` and
  `write`, and every `sb project`, `sb task` and `sb finance` command are
  gone. A script that used them must call the MCP tools, as
  `deploy/compose-smoke.sh` does with `curl`. Agents need no change.
- Decide pending proposals with `sb inbox review`. If you run `sb` through a
  wrapper, it must pass standard input on ([CLI](cli.md)).

## Rollback

Set `SB_IMAGE` back to the previous version and run `docker compose up -d`.
Because migrations only move forward, a release that adds a migration must
keep working with the previous release's code for one version, or the
rollback must restore the backup taken before the upgrade.

## Runbooks

One entry per failure `/status` can report. Commands run from the directory
with `compose.yml` and assume your `.env` (add `--env-file` if it lives
elsewhere). `docker compose exec server …` runs as the image's `node` user,
the owner of `/notes`. Read the server log first in every case:
`docker compose logs --since 1h server`.

### The agent does not answer

An agent says it cannot reach SecondBrain, its SecondBrain tools are
missing, or it works without your decisions. Check the server before the
agent, from the machine the agent runs on, with that agent's token:

```sh
SB_MCP_TOKEN_FILE=<agent-token-file> sb status   # exit code tells the layer
```

| `sb status` result | Cause | Fix |
| --- | --- | --- |
| Exit `3`, "Could not connect" | Server down, wrong `SB_MCP_URL`, or the path to it (tunnel, proxy, VPN) is down | `curl http://127.0.0.1:8787/healthz` on the server. If it fails, see [Server down or unhealthy](#server-down-or-unhealthy); if it answers, fix the URL, tunnel or proxy ([Reaching a server install](#reaching-a-server-install)). |
| Exit `3`, "returned HTTP 401" | The token is not in the roster: mistyped, rotated, or the wrong file | Compare the token file with the roster entry (or its `tokenSha256`). The roster is read at startup, so recreate the container after editing it. |
| Exit `3`, "returned HTTP 403" | The `Host` or `Origin` header the client sends is not allowed | `curl -i` the same URL: the body says "Untrusted Host" or "Untrusted Origin". Add the value to `SB_ALLOWED_HOSTS` or `SB_MCP_ALLOWED_ORIGINS` and recreate the container. |
| Exit `1`, protocol or tool error | The token lacks `status:read`, so `status_get` is not one of its tools | Not an outage. Check with the owner token, or add the scope. |
| Exit `4` | The server is busy | Retry; if it lasts, read the log for slow Git or SQLite work. |
| Exit `0`, `overall` is `ok` | The server is fine | The problem is the agent's configuration: see below. |
| Exit `0`, a component is not `ok` | A known failure | Follow that component's runbook below. |

If the server is fine but the agent still fails:

- **No SecondBrain tools.** The agent's MCP config points at the wrong URL
  or token file, or it was not restarted after the change. With `sb mcp`,
  run the same command by hand: its diagnostics go to stderr. A token sees
  only the tools its scopes allow ([MCP server](mcp.md#tools-and-scopes)).
- **No brief.** `sb brief` with the agent's token prints exactly what the
  agent receives at connect time. Empty output means the token's path rules
  hide the decision and principle notes, or there are none yet. A `model`
  component that is `degraded` means some notes were left out (runbooks
  below). If `sb brief` shows the model but the agent ignores it, its client
  may not use the MCP `instructions` field: the skill tells it to call
  `brief_get`. The "days with a session brief" line of `sb status` (owner
  token) shows whether sessions receive the brief at all.
- **Stale or missing notes.** `notes` paused or degraded means reads and
  writes still work on the server's copy, but other machines do not see
  them until sync resumes: see the `notes` runbooks below.

### Server down or unhealthy

`/healthz` fails or `docker compose ps` does not show `healthy`.

1. `docker compose logs server | tail -50`. A configuration error names the
   variable and exits at boot; fix `.env` or the secret file and run
   `docker compose up -d`.
2. A failed migration after an upgrade: roll back to the previous `SB_IMAGE`
   and restore the backup taken before the upgrade ([Rollback](#rollback)).
3. The disk is full or the volume is read-only: free space, then restart.

### `notes` paused: `conflict`

The server could not rebase its notes onto the remote, for example because
the same note changed in both places. Sync stays paused, even across
restarts, until you resolve it and resume; notes reads and writes keep
working locally. `details` on `/status` give `localOid` and `upstreamOid`;
`sb status` with the owner token also lists `conflictingPaths`.

1. See what conflicts:

   ```sh
   docker compose exec server git -C /notes fetch
   docker compose exec server git -C /notes diff --stat <localOid> <upstreamOid>
   ```

2. Rebase by hand. Notes writes are refused with `operation_in_progress`
   while the rebase is open, so nothing races with you. The container has no
   Git identity of its own (the server passes one per command), so give
   yours:

   ```sh
   ID='-c user.name=Your-Name -c user.email=you@example.com'
   docker compose exec server git -C /notes $ID rebase <upstreamOid>
   docker compose exec server git -C /notes diff --name-only --diff-filter=U
   ```

3. For each conflicting note, keep one side or copy in a merged file. During
   a rebase `--ours` is the **remote** version and `--theirs` is the
   **local** one:

   ```sh
   docker compose exec server git -C /notes checkout --theirs -- <path>
   # or: docker compose cp ./merged.md server:/notes/<path>
   docker compose exec server git -C /notes add -- <path>
   docker compose exec server git -C /notes $ID -c core.editor=true rebase --continue
   ```

   To give up and return to the paused state, run `git -C /notes rebase --abort`.
4. `sb notes sync resume` with the owner token. It pushes the result and
   `/status` returns to `ok`. If it pauses again, the remote moved meanwhile;
   repeat from step 1.

### `notes` paused: a working-copy problem

Codes `dirty`, `operation_in_progress`, `detached_head`, `wrong_branch`,
`not_repository`, `no_commits` or `recovery_failed`. Someone or something
changed `/notes` outside the server, or a Git command was interrupted.

```sh
docker compose exec server git -C /notes status
```

- `dirty`: commit the changes if they are wanted, or discard them with
  `git -C /notes restore --staged --worktree .` and `git -C /notes clean -n`
  (review the list, then `-f`).
- `operation_in_progress`: finish it, or `git -C /notes rebase --abort`
  (or `merge --abort`).
- `detached_head` or `wrong_branch`: `git -C /notes switch <SB_NOTES_BRANCH>`.
- `not_repository` or `no_commits`: the volume is not the notes checkout;
  see [First-time setup](#first-time-setup) or restore it.
- `recovery_failed`: the server could not undo a failed operation; use
  `git status` and fix it by hand as above.

The state clears on the next sync or write once the working copy is clean.

### `notes` degraded: `fetch_failed`, `push_failed`, `rebase_failed`, `timeout`

Sync retries on its own every interval; act if it does not clear.

- `fetch_failed` or `push_failed`: check that the host can reach the Git
  remote, that the token in `git-credentials` is still valid and can write,
  and that the branch is not protected against the server's pushes.
- `timeout`: the remote is slow or unreachable; same checks.
- `rebase_failed`: a rebase failed for a reason other than a conflict; the
  log has the Git step. Check the working copy as in the previous runbook.

### `notes` degraded: `sync_state_unavailable`

The server could not save the sync state to SQLite: usually a full disk or a
read-only `sb-data` volume. Fix the volume, then restart the server.

### `mcp` degraded: `tool_failed`

A tool call failed in a way the server did not expect; the agent got
`UNAVAILABLE`. Bad input (an invalid or overlong path, wrong arguments) never
causes this. The log line `Tool execution failed` names the tool and the
error type, never its message. The state clears once each failing tool
succeeds again; if it does not, check the `notes` and `sqlite` components,
then report the log line as a bug.

### `sqlite` degraded: `sqlite_<code>`

A tool call hit an unexpected SQLite error, for example `sqlite_full` (disk
full), `sqlite_readonly` (read-only volume) or `sqlite_corrupt`. Busy or
locked errors are retried by the caller and never degrade it. Fix the
volume and retry the tool; the state clears once the failing tool succeeds.
For `sqlite_corrupt`, run the integrity check under
[Backup and restore](#backup-and-restore) and restore if it fails.

### `search` degraded: `index_failed`

The server could not build or update the notes search index, a table in
SQLite derived from the notes checkout. Search keeps working by scanning
the files, unranked. Usually the `sb-data` volume is full or read-only; fix
it. The server retries on the next write or sync, and rebuilds the whole
index at every start, so a restart is the rebuild command. The index holds a
copy of the notes' text, so it is in `sb-data` backups too; deleting it
loses nothing.

### `proposals` degraded: `reconcile_failed`

- **Meaning:** at start, the server could not compare pending proposals with
  Git history. Approvals still check Git before they write, so nothing is
  applied twice.
- **Fix:** check `notes` first and fix its runbook; then restart the server.

### `proposals` degraded: `suspicious_trailer`

- **Meaning:** commits on the notes branch name a pending proposal in a
  `Proposal-Id` trailer, but the server did not make them for that
  proposal. They were ignored; the proposals stay pending. `details.commits`
  lists the commit IDs.
- **Fix:** inspect each commit (`git show <commit>`) and find who pushed it
  to the remote. Revert anything unexpected and rotate the remote's
  credentials if needed, then decide the proposals as usual. Restart the
  server to clear the state.

### `proposals` degraded: `pending_cap_reached`

- **Meaning:** the roles in `details.rolesAtCap` have
  `SB_PROPOSALS_MAX_PENDING` pending proposals each, so their next
  `memory_propose` is refused ([pending cap](mcp.md#pending-cap)).
- **Fix:** decide their proposals with `sb inbox`; each decision frees a slot
  and the state clears on the next `/status` read. If one agent keeps
  reaching the cap, check what it is doing before raising the limit.

### `model` degraded: `invalid_model_note`

One or more decision or principle notes have front matter that breaks the
schema ([model of you](model-of-you.md)), usually after an edit outside the
server. They are left out of the brief; sessions keep working.

1. Run `sb brief` with the owner token: it lists the invalid notes after
   the brief.
2. Fix each note's front matter. The report clears the next time a brief is
   built by a token that can see that note.

### `model` degraded: `brief_failed`

The server could not read the notes to build the brief. Sessions start
without it. Check the `notes` component first: a paused or blocked checkout
causes this. The report clears on the next successful brief.

## Backup and restore

Backups are the operator's job: use whatever already backs up this host.
The server only needs these properties from it:

- **What:** the `sb-data` (SQLite) and `sb-notes` (Git working copy) volumes,
  **together**, so finance and tasks match the notes. `sb-data` has no other
  copy; `sb-notes` is also in its Git remote, except commits the server has
  not pushed yet. The [backup scope](#backup-scope) lists what each holds.
  Keep `.env`, `credentials.json` and `git-credentials` in your secret
  store, not next to the backups.
- **How, consistently:** either stop the server and copy the volumes (below),
  or take a snapshot of the whole volume filesystem at one instant (a VM,
  container or ZFS/LVM snapshot). SQLite runs in WAL mode, which recovers
  from such a crash-consistent snapshot; copying the files of a running
  server one by one does not.
- **Proof:** a backup counts only after a restore drill. Restore into a
  copy, check it as below, and record how long it took (the RTO).

### Backup scope

Every store the server keeps, and whether a backup of the two volumes
covers it. Check this table when a release adds a table or a store.

| Store | Where | Since | Other copy |
| --- | --- | --- | --- |
| Notes, including decision and principle notes | `sb-notes`: the Git working copy and its `.git` | v0.0 | The Git remote, minus unpushed commits |
| Projects and tasks (`projects`, `tasks`) | `sb-data` | v0.0 | None |
| Finance ledger (`finance_accounts`, `finance_movements`, `finance_idempotency_keys`, `active_finance_records`) | `sb-data` | v0.0 | None |
| Notes sync state (`notes_sync_state`): a pause survives restarts | `sb-data` | v0.0 | None |
| Usage metric and weekly check-ins (`usage_events`, `checkins`) | `sb-data`, migration `0011` | v0.1.0 | None |
| Applied migrations (`__drizzle_migrations`) | `sb-data` | v0.0 | None |
| Notes search index (`notes_fts` and its FTS5 shadow tables): a copy of the notes' text | `sb-data`, created at runtime, no migration | v0.1.1 | Derived: rebuilt from the checkout at every start, so losing it loses nothing; it still holds note text, so protect the backup like the notes |
| Proposals and their decisions (`proposals`) | `sb-data`, migrations `0012`, `0013` and `0014` | v0.1.1 (moves: v0.1.3) | None |
| Conversations and measurements | `sb-data`, when added | Later | None |
| Settings and credential roster | `.env`, `credentials.json`, `git-credentials` on the host | v0.0 | Your secret store, **not** the volume backup |

Back up the SQLite database with its WAL files (`-wal`, `-shm`) as one
unit: the whole `sb-data` volume. Logs are not state.

A stop-and-copy backup with plain Docker:

```sh
docker compose stop server
for v in sb-data sb-notes; do
  docker run --rm -v secondbrain_$v:/vol:ro -v "$PWD":/backup alpine \
    tar czf /backup/$v-$(date +%F).tar.gz -C /vol .
done
docker compose start server
```

To restore into empty volumes, let Compose recreate the labeled volumes
(`secondbrain_sb-data` and `secondbrain_sb-notes`) with `node:node` ownership
before extracting the archives:

```sh
docker compose down -v
docker compose up --no-start
for v in sb-data sb-notes; do
  docker run --rm -v secondbrain_$v:/vol -v "$PWD":/backup alpine \
    tar xzf /backup/$v-<date>.tar.gz -C /vol
done
docker compose up -d
```

### Checking a restored copy

Boot a drill copy **without network access to the Git remote** (no network
at all, or `SB_NOTES_REMOTE` unset). A restored copy is older than the
remote, and if it syncs it can push stale notes or pause on a conflict.

```sh
# SQLite: prints "ok"
docker run --rm --network none -v secondbrain_sb-data:/data \
  --entrypoint node "$SB_IMAGE" -e \
  "const D=require('better-sqlite3');console.log(new D('/data/secondbrain.sqlite').pragma('integrity_check',{simple:true}))"
# Notes: a clean working copy and the expected last commit
docker run --rm --network none -v secondbrain_sb-notes:/notes \
  --entrypoint git "$SB_IMAGE" -C /notes status --short --branch
docker run --rm --network none -v secondbrain_sb-notes:/notes \
  --entrypoint git "$SB_IMAGE" -C /notes log -1 --format='%h %ci %s'
```

Then check that every store in the [backup scope](#backup-scope) came back
and that the server boots on the copy:

```sh
# Tables and row counts: expect projects, tasks, finance_*,
# active_finance_records, notes_sync_state, usage_events, checkins,
# __drizzle_migrations, and notes_fts* if the server has run
# (the search index; an empty or missing one is rebuilt at start)
docker run --rm --network none -v secondbrain_sb-data:/data \
  --entrypoint node "$SB_IMAGE" -e \
  "const D=require('better-sqlite3');const d=new D('/data/secondbrain.sqlite',{readonly:true});for(const {name} of d.prepare(\"select name from sqlite_master where type='table' order by name\").all())console.log(name,d.prepare('select count(*) n from \"'+name+'\"').get().n)"
# Git objects: no errors
docker run --rm --network none -v secondbrain_sb-notes:/notes \
  --entrypoint git "$SB_IMAGE" -C /notes fsck --no-progress
# The server boots offline and answers /status
docker compose up -d && docker compose ps
curl -H "Authorization: Bearer <owner-token>" http://127.0.0.1:8787/status
```

With `SB_NOTES_REMOTE` unset, every component is `ok` and `notes` says
remote sync is disabled. With the remote set but unreachable, `notes` is
`degraded` with `fetch_failed`, which is expected on a copy. Never run
`sb notes sync resume` on a copy.

### Restore drill

Run one before each version closes and at least every quarter. It proves
the RPO and RTO in the [roadmap](roadmap.md#6-service-levels-draft-measured-from-v02)
with real data, not a test fixture.

1. Pick the newest backup and note its time: the data lost if production
   died now (RPO).
2. Start a timer. Restore the backup into an isolated copy: a spare
   machine, VM or container with **no network**, or volumes with other
   names on the same host used only with `--network none`. Never restore
   over production.
3. Remove the copy's network **before its first boot**: a restored machine
   or container starts the server on its own if Compose's restart policy
   says so. Then confirm it has no network (no default route, no DNS, a
   fetch from the Git remote fails).
4. Run [Checking a restored copy](#checking-a-restored-copy). Stop the
   timer when `/status` answers: that duration is the measured RTO.
5. Destroy the copy, volumes included. It holds real notes, finance data
   and tokens.
6. Add a row below. A failed drill gets a row too, with an issue for the
   fix.

| Date | Restore time (RTO) | Backup age (RPO) | Verified | Result |
| --- | --- | --- | --- | --- |
| 2026-12-04 | 16 min to `/status` (15.5 min of it downloading and unpacking the offsite whole-machine backup) | 12.5 h | Server v0.0.2 booted offline, healthy; `/status` answered, `notes` turned `degraded`/`fetch_failed` as expected; SQLite `integrity_check` ok, every v0.0.2 table present with rows; v0.1.0 migrations (`0010`, `0011`) applied to a scratch copy of the restored database with no errors, adding `usage_events` and `checkins`; notes `git fsck` clean, working copy clean, nothing unpushed, last commit from the evening before the backup | Pass. Within the 2 h RTO and 24 h RPO targets. The backup was taken on v0.0.2; production moved to v0.1.0 later that day, so `usage_events` and `checkins` were checked only on the scratch copy. Backups from the next night on include them; the next drill checks them in the backup itself. |
