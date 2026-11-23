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

4. **Settings.** Copy `.env.example` to `.env`, restrict its permissions (it
   may hold alert webhook URLs such as `SB_NTFY_URL` or
   `SB_DISCORD_WEBHOOK_URL`), and fill in the values you need:

   ```sh
   cp .env.example .env
   chmod 600 .env
   ```

   - Set `SB_PUBLISH_HOST` to the host's Tailscale address so the port is never
     reachable from the LAN; without it the port binds to `127.0.0.1`.
   - Set `SB_ALLOWED_HOSTS` to the comma-separated hostnames or IPs clients
     use in the HTTP `Host` header (for example the host's tailnet hostname
     and/or Tailscale IP, plus `127.0.0.1` if you also probe locally). Both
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
   curl http://<SB_PUBLISH_HOST>:8787/healthz
   ```

   `/status` needs a token with `status:read` and a `Host` header listed in
   `SB_ALLOWED_HOSTS`:
   `curl -H "Authorization: Bearer <token>" http://<SB_PUBLISH_HOST>:8787/status`.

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
