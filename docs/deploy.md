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

4. **Settings.** Copy `.env.example` to `.env`, restrict its permissions, and
   fill in the values you need:

   ```sh
   cp .env.example .env
   chmod 600 .env
   ```

   - Set `SB_BIND_ADDR` to the host's Tailscale address so the port is never
     reachable from the LAN; without it the port binds to `127.0.0.1`.
   - Set `SB_ALLOWED_HOSTS` to the comma-separated hostnames or IPs clients
     use in the HTTP `Host` header (for example the host's tailnet hostname
     and/or Tailscale IP, plus `127.0.0.1` if you also probe locally). Both
     `/mcp` and `/status` reject other `Host` values; when unset, only
     `localhost`, `127.0.0.1` and `[::1]` are accepted.
   - Set `SB_NOTES_REMOTE=origin` to turn on notes sync.
   - Use `SB_CREDENTIALS_HOST_FILE` or `SB_GIT_CREDENTIALS_HOST_FILE` if
     either secret file lives elsewhere.
   - For alert webhooks, prefer `SB_NTFY_URL_FILE` and
     `SB_DISCORD_WEBHOOK_URL_FILE` pointing to read-only secret files (for
     example mounted via Docker secrets or a local Compose override) instead of
     putting webhook URLs directly in `.env`. The direct `SB_NTFY_URL` and
     `SB_DISCORD_WEBHOOK_URL` variables remain supported, but do not set both
     the direct variable and `*_FILE` for the same channel.

5. **Notes checkout.** Clone the notes repository into the `sb-notes` volume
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

   To rotate the Git token later, update `git-credentials` on the host.

6. **Start.**

   ```sh
   docker compose up -d
   docker compose ps          # State should become "healthy"
   curl http://<SB_BIND_ADDR>:8787/healthz
   ```

   `/status` needs a token with `status:read` and a `Host` header listed in
   `SB_ALLOWED_HOSTS`:
   `curl -H "Authorization: Bearer <token>" http://<SB_BIND_ADDR>:8787/status`.

If the host cannot pull the image, `docker compose up -d --build` builds it
from a checkout of this repository instead.

## Upgrade

```sh
docker compose pull && docker compose up -d
```

`main` is a rolling tag. Every build also has an immutable `sha-<short>` tag;
to roll back, set `image:` in `compose.yml` to that tag and run `up -d`.
SQLite migrations run at startup and are applied forward only, so take a
backup before upgrading.

## Backup and restore

Back up both volumes together; stop the server first so SQLite is consistent.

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

The notes are also in their Git remote, so `sb-notes` is the lower-risk
volume; `sb-data` has no other copy. Keep the backups, `.env`,
`credentials.json` and `git-credentials` off this host.

## Agents sandbox

Delegated runs start each agent in the separate agents container, never in
the server. The server keeps SQLite, the notes and every token, and agents
reach it only through MCP with their role's token. How the isolation works and
what verifies it: [deploy/agents/README.md](../deploy/agents/README.md).

The agents image is built locally, so this part runs from a checkout of this
repository while keeping `.env`, secret files and the runner directory
**outside the repository checkout** (per `AGENTS.md`). Store
`.env` in your external deployment directory (for example
`/srv/secondbrain/.env`), set `SB_ENV_FILE=/srv/secondbrain/.env` inside it
along with `SB_CREDENTIALS_HOST_FILE`, `SB_GIT_CREDENTIALS_HOST_FILE` and
`SB_RUNNER_HOST_DIR`, and pass `--env-file /srv/secondbrain/.env` to every
`docker compose` command run from the checkout.

1. **Runner role.** Add a credential for the role, for example `writer`, to
   `credentials.json` with only the scopes its tasks need (such as
   `notes:read` and `notes:write`). The `owner` credential is never a runner
   role.

2. **Runner directory.** Create it outside the repository and point
   `SB_RUNNER_HOST_DIR` at it. It holds `profiles.json` and the role's
   plain token in its own file, readable by UID `1000` like the other
   secrets. It is mounted read-only at `/run/runner` in the server:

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

   `provider` is `claude` or `codex` (`deploy/agents/providers.json`), `cwd`
   is the agent's workspace inside the agents container under `/workspace`,
   and `permission` answers the agent's ACP permission requests (`reject` by
   default).

3. **One combined stack.** Add `SB_ENV_FILE`, the compose files with the
   overlay of the provider your roles use (`provider-codex.yml` for Codex),
   and absolute host paths for the secret files and the runner directory to
   your external `.env`:

   ```sh
   SB_ENV_FILE=/srv/secondbrain/.env
   COMPOSE_FILE=compose.yml:compose.agents.yml:deploy/agents/compose.server.yml:deploy/agents/provider-claude.yml
   SB_CREDENTIALS_HOST_FILE=/srv/secondbrain/credentials.json
   SB_GIT_CREDENTIALS_HOST_FILE=/srv/secondbrain/git-credentials
   SB_RUNNER_HOST_DIR=/srv/secondbrain/runner
   ```

   Compose resolves relative paths against the checkout, not against the
   folder that holds `.env`, so these three must be absolute.
   `docker compose --env-file /srv/secondbrain/.env` then merges the files
   and loads the external `.env` without placing any `.env` file in the
   checkout.
   Build the agents image and start everything:

   ```sh
   docker compose --env-file /srv/secondbrain/.env pull server
   docker compose --env-file /srv/secondbrain/.env build agents
   docker compose --env-file /srv/secondbrain/.env up -d
   docker compose --env-file /srv/secondbrain/.env ps   # egress-proxy, agents and server become "healthy"
   ```

   On an AppArmor host, load the profile and append
   `:deploy/agents/compose.apparmor.yml` as the deploy/agents README shows.

4. **Provider login, once.** The login lives in the provider's volume
   (`agent-login-claude` or `agent-login-codex`) and survives restarts. Log in
   as the agent user through the egress proxy:

   ```sh
   # Claude: opens the Claude CLI; run /login there, then exit.
   docker compose --env-file /srv/secondbrain/.env run --rm -it --user 10001:10001 --entrypoint claude-agent-acp agents --cli
   # Codex:
   docker compose --env-file /srv/secondbrain/.env run --rm -it --user 10001:10001 --entrypoint codex agents login --device-auth
   ```

5. **Smoke test.** Create a synthetic task, for example "Create the note
   `sandbox-smoke.md` with the output of `id` and `hostname`", and run it as
   the role:

   ```sh
   sb task run <task-id> --role writer --follow
   sb task log --task-id <task-id>
   ```

   You can also call the MCP tool `delegate` with
   `{"taskId": <task-id>, "role": "writer", "startKey": "smoke-1"}` from an
   owner client and follow `run_get` and `run_events`. Expect the run to
   reach `succeeded`, `/status` to show `agents` as `ok`, and the note to show
   UID `10001` and the agents container's hostname.

6. **Verify the isolation on this host** with the stack running. The script
   calls `docker compose` without `--env-file`, so export the same
   `COMPOSE_FILE` and `SB_ENV_FILE` first; without `SB_ENV_FILE`, Compose
   looks for a `.env` in the checkout and stops:

   ```sh
   export SB_ENV_FILE=/srv/secondbrain/.env
   export COMPOSE_FILE=compose.yml:compose.agents.yml:deploy/agents/compose.server.yml:deploy/agents/provider-claude.yml
   bash tests/sandbox/check.sh
   ```

   It only inspects the mounted provider login volume and never writes into
   it.

If `/status` shows `agents` as degraded with `worker_lost`, the agents
container restarted during a run (the worker restarts it whenever it cannot
vouch for an agent). That run is finished as failed; delegate again once the
container is healthy.

To upgrade: `docker compose --env-file /srv/secondbrain/.env pull server &&
docker compose --env-file /srv/secondbrain/.env build --pull agents &&
docker compose --env-file /srv/secondbrain/.env up -d`. If the agents container
keeps restarting with a message about `/run/sb-worker`, stop the stack and
remove the `agent-control` volume (`docker volume rm secondbrain_agent-control`);
the image recreates it with the right owner.
