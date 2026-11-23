import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { FastifyBaseLogger } from "fastify";
import pino from "pino";
import { AgentRunner } from "../runner/index.js";
import { launchLocalAgent } from "../runner/launcher.js";
import { loadRunnerProfiles } from "../runner/profiles.js";
import { createSocketLauncher } from "../runner/socket-launcher.js";
import { createAlertersFromConfig } from "./alerts.js";
import { buildApp } from "./app.js";
import { loadCredentials } from "./auth/credentials.js";
import { ConfigError, type ServerConfig } from "./config.js";
import { type Database, openDatabase, sqliteFailureCode } from "./data/db.js";
import { loadSyncPause, saveSyncPause } from "./data/sync.js";
import { NotesStore, type SyncLatch, type SyncState } from "./notes/index.js";
import {
  ALERTS_COMPONENT,
  NOTES_SYNC_COMPONENT,
  StatusRegistry,
  type StatusRegistryOptions,
} from "./status.js";

const committer = { name: "Second Brain", email: "secondbrain@localhost" };
const notesComponent = NOTES_SYNC_COMPONENT;
const latchSource = "notes_sync_state";
const defaultShutdownTimeoutMs = 30_000;

/** Persists the notes sync pause and reports SQLite failures to save it. */
function sqliteLatch(
  db: Database,
  registry: StatusRegistry,
  logger: FastifyBaseLogger,
): SyncLatch {
  return {
    load: () => loadSyncPause(db),
    save(pause) {
      try {
        saveSyncPause(db, pause);
      } catch (error) {
        const sqlite = sqliteFailureCode(error);
        const code = sqlite ?? "sync_state_save_failed";
        // The error and the pause can carry note paths; log the code only.
        logger.error(
          {
            source: latchSource,
            errorType: sqlite ? "SqliteError" : "UnexpectedError",
            code,
          },
          "Could not save the notes sync state",
        );
        void registry.reportFailure("sqlite", latchSource, {
          code,
          message: "Could not save the notes sync state; see the server log",
        });
        throw error;
      }
      void registry.reportSuccess("sqlite", latchSource);
    },
  };
}

/**
 * Mirrors the notes sync state in the registry and logs safe diagnostics.
 */
function reportNotes(
  registry: StatusRegistry,
  logger: FastifyBaseLogger,
  state: SyncState,
): Promise<void> | undefined {
  const details = { lastSuccessAt: state.lastSuccessAt };
  switch (state.status) {
    case "disabled":
      return registry.report(notesComponent, {
        state: "disabled",
        message: "No notes remote configured",
        details,
      });
    case "conflict":
    case "blocked":
    case "error": {
      const previous = registry.getComponent(notesComponent);
      if (
        previous?.code !== state.code ||
        previous?.message !== state.lastError
      ) {
        // The store supplies fixed summaries without paths, URLs or stderr.
        logger.error(
          { code: state.code, detail: state.lastError },
          "Notes sync failed",
        );
      }
      return registry.report(notesComponent, {
        state: "degraded",
        ...(state.code !== null && { code: state.code }),
        ...(state.lastError !== null && { message: state.lastError }),
        ...(state.since !== undefined && { since: state.since }),
        details,
      });
    }
    case "ok":
      return registry.report(notesComponent, { state: "ok", details });
    case "idle":
    case "syncing":
      // A retry must not clear an active alert until sync succeeds.
      if (!registry.getComponent(notesComponent)) {
        return registry.report(notesComponent, {
          state: "ok",
          message: "Waiting for first notes sync",
          details,
        });
      }
  }
}

export interface BuildServerOptions {
  logger?: FastifyBaseLogger;
  shutdownTimeoutMs?: number;
  /** Status registry settings; alert channels default to the configured ones. */
  status?: Omit<StatusRegistryOptions, "logger">;
}

async function drainStores(
  notes: NotesStore,
  registry: StatusRegistry,
  logger: FastifyBaseLogger,
  timeoutMs: number,
): Promise<void> {
  const drained = notes.stop().then(() => registry.close());
  let timer: NodeJS.Timeout | undefined;
  try {
    const timedOut = await Promise.race([
      drained.then(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), timeoutMs);
      }),
    ]);
    if (timedOut) {
      void registry.close();
      logger.warn({ timeoutMs }, "Timed out draining notes sync and alerts");
    }
  } finally {
    clearTimeout(timer);
  }
}

export async function buildServer(
  config: ServerConfig,
  options: BuildServerOptions = {},
) {
  const logger = options.logger ?? pino({ level: config.logLevel });
  if (!config.credentialsFile)
    throw new ConfigError("SB_CREDENTIALS_FILE is required");
  if (!config.notesDir) throw new ConfigError("SB_NOTES_DIR is required");
  const credentials = await loadCredentials(config.credentialsFile);
  const profiles = await loadRunnerProfiles(
    config.runnerProfilesFile,
    credentials,
    { sandboxed: config.runnerSocket !== undefined },
  );
  // With a worker socket, agents run in the agents container, not here.
  const launch = config.runnerSocket
    ? createSocketLauncher(config.runnerSocket)
    : launchLocalAgent;
  if (profiles.size > 0 && !config.mcpUrl) {
    throw new ConfigError("SB_MCP_URL is required for configured runner roles");
  }
  const alerters = options.status?.alerters ?? createAlertersFromConfig(config);
  const registry = new StatusRegistry({ ...options.status, alerters, logger });
  await registry.report(
    ALERTS_COMPONENT,
    alerters.length > 0
      ? {
          state: "ok",
          message: `Alert channels active (${alerters.map(({ name }) => name).join(", ")})`,
        }
      : { state: "disabled", message: "No alert channels configured" },
    { notify: false },
  );
  await mkdir(config.dataDir, { recursive: true });
  const db = openDatabase(join(config.dataDir, "secondbrain.sqlite"));
  try {
    await registry.report("sqlite", { state: "ok" });
    await registry.report("mcp", { state: "ok" });
    // The persisted pause is loaded before the store serves anything. Other
    // checkout problems are reported as the blocked state and clear once
    // fixed; a path that is not a working copy is a configuration mistake.
    const notes = await NotesStore.open({
      root: config.notesDir,
      committer,
      remote: config.notesRemote
        ? { name: config.notesRemote, branch: config.notesBranch ?? "main" }
        : undefined,
      latch: sqliteLatch(db, registry, logger),
      syncBeforeFirstWrite: true,
      onStateChange: (state) => {
        if (state.code !== "not_repository")
          return reportNotes(registry, logger, state);
      },
    });
    if (notes.syncState.code === "not_repository") {
      throw new ConfigError(
        "SB_NOTES_DIR must point to the root of a Git working copy",
      );
    }
    await reportNotes(registry, logger, notes.syncState);
    const runner = new AgentRunner(
      db,
      registry,
      profiles,
      config.mcpUrl,
      launch,
    );
    const app = buildApp({
      config,
      registry,
      credentials,
      logger,
      mcp: { db, notes, runner },
    });
    app.addHook("onReady", async () => {
      notes.startPeriodicSync(config.notesSyncIntervalMs ?? 60_000);
      void notes.syncOnce();
    });
    app.addHook("onClose", async () => {
      try {
        await runner.stop();
        await drainStores(
          notes,
          registry,
          logger,
          options.shutdownTimeoutMs ?? defaultShutdownTimeoutMs,
        );
      } finally {
        db.$client.close();
      }
    });
    return app;
  } catch (error) {
    void registry.close();
    db.$client.close();
    throw error;
  }
}
