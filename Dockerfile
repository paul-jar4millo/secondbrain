# syntax=docker/dockerfile:1

# ---- build: compile TypeScript and the native SQLite binding ----
FROM node:24.22.3-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54 AS build
WORKDIR /app

# Toolchain for better-sqlite3 when no prebuilt binary matches.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*

# Prepare and verify pnpm from package.json ("packageManager") before copying
# the lockfile so lockfile changes reuse the verified Corepack cache layer.
COPY package.json ./
RUN corepack enable && corepack prepare --activate

COPY pnpm-lock.yaml ./
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile \
 # better-sqlite3 is not in onlyBuiltDependencies, so build it explicitly.
 && pnpm rebuild better-sqlite3

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN pnpm build \
 && pnpm prune --prod

# ---- runtime: Node, Git, production dependencies only ----
FROM node:24.22.3-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54 AS runtime

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 # The notes checkout is a volume that may belong to another UID.
 && git config --system --add safe.directory /notes \
 # Read HTTPS credentials from a mounted secret file without ever writing to it.
 && git config --system credential.helper '!f() { [ "$1" = get ] && [ -r "${SB_GIT_CREDENTIALS_FILE:-/run/secrets/git-credentials}" ] || exit 0; exec git credential-store --file="${SB_GIT_CREDENTIALS_FILE:-/run/secrets/git-credentials}" get; }; f'

ENV NODE_ENV=production \
    SB_HOST=0.0.0.0 \
    SB_PORT=8787 \
    SB_DATA_DIR=/data \
    SB_NOTES_DIR=/notes \
    SB_GIT_CREDENTIALS_FILE=/run/secrets/git-credentials

WORKDIR /app
COPY --from=build --chown=root:root /app/node_modules ./node_modules
COPY --from=build --chown=root:root /app/dist ./dist
COPY --from=build --chown=root:root /app/package.json ./package.json
# Migrations are resolved relative to dist/, see src/server/data/db.ts.
COPY --chown=root:root drizzle ./drizzle

# Empty, node-owned mount points so new named volumes start writable.
COPY --chmod=755 deploy/server-entrypoint.sh /usr/local/bin/secondbrain-entrypoint
RUN mkdir -p /data /notes && chown node:node /data /notes
VOLUME ["/data", "/notes"]

USER node
# Fail the build if the native SQLite binding cannot load as the runtime user.
RUN node -e "new (require('better-sqlite3'))(':memory:').close()"
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.SB_PORT+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

ENTRYPOINT ["/usr/local/bin/secondbrain-entrypoint"]
CMD ["node", "dist/server/main.js"]
