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
  note paths; the count is `null` after a restart.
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

To cut a release: bump the version in `package.json` and `src/index.ts`
(a test checks they match), move the `Unreleased` changelog entries under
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

## Rollback

Set `SB_IMAGE` back to the previous version and run `docker compose up -d`.
Because migrations only move forward, a release that adds a migration must
keep working with the previous release's code for one version, or the
rollback must restore the backup taken before the upgrade.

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
