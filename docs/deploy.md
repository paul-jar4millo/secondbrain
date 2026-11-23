# Deploying the server

The server runs as one container started by Docker or Podman Compose on a
Linux host. Nothing from the host or its secrets lives in this repository: the
host keeps its own `.env` and credentials file next to `compose.yml`.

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

3. **Credentials file.** Create `credentials.json` with the roles and their
   tokens (format: `src/server/auth/credentials.ts`). It must be readable by
   UID 1000, the user inside the container, and by nobody else:

   ```sh
   chown 1000 credentials.json && chmod 400 credentials.json
   ```

4. **Settings.** Copy `.env.example` to `.env` and fill in the values you
   need. Set `SB_BIND_ADDR` to the host's Tailscale address so the port is
   never reachable from the LAN; without it the port binds to `127.0.0.1`.
   Set `SB_NOTES_REMOTE=origin` to turn on notes sync. Use
   `SB_CREDENTIALS_HOST_FILE` if the credentials file is somewhere else.

5. **Notes checkout.** Clone the notes repository into the `sb-notes` volume
   with the same image. Git needs HTTPS access; the token stays in the
   checkout's own Git config inside the volume, never in this repository:

   ```sh
   docker compose pull
   docker compose run --rm --no-deps --entrypoint git server \
     clone https://<user>:<token>@<git-host>/<owner>/<notes-repo>.git /notes
   ```

6. **Start.**

   ```sh
   docker compose up -d
   docker compose ps          # State should become "healthy"
   curl http://<SB_BIND_ADDR>:8787/healthz
   ```

   `/status` needs a token with `status:read`:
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

Restore into empty volumes (`docker compose down -v` first, then
`docker volume create` them again):

```sh
docker run --rm -v secondbrain_sb-data:/vol -v "$PWD":/backup alpine \
  tar xzf /backup/sb-data-<date>.tar.gz -C /vol
```

Do the same for `sb-notes`, then `docker compose up -d`. The notes are also in
their Git remote, so `sb-notes` is the lower-risk volume; `sb-data` has no
other copy. Keep the backups, `.env` and `credentials.json` off this host.
