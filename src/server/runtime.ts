import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { FastifyBaseLogger } from "fastify";
import pino from "pino";
import { createAlertersFromConfig } from "./alerts.js";
import { buildApp } from "./app.js";
import { loadCredentials } from "./auth/credentials.js";
import { ConfigError, type ServerConfig } from "./config.js";
import { openDatabase } from "./data/db.js";
import { NotesStore, type SyncState } from "./notes/index.js";
import {
  ALERTS_COMPONENT,
  StatusRegistry,
  type StatusRegistryOptions,
} from "./status.js";

const committer = { name: "Second Brain", email: "secondbrain@localhost" };
const notesComponent = "notes-sync";

/**
 * Mirrors the notes sync state in the registry. `code` and `lastError` are
 * fixed summaries without paths or Git output, so they are safe in alerts and
 * `/status`; conflicting paths stay in the store.
 */
function reportNotes(
  registry: StatusRegistry,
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
    case "error":
      return registry.report(notesComponent, {
        state: "degraded",
        ...(state.code !== null && { code: state.code }),
        ...(state.lastError !== null && { message: state.lastError }),
        details,
      });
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
  /** Status registry settings; alert channels default to the configured ones. */
  status?: Omit<StatusRegistryOptions, "logger">;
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
  // Other checkout problems are reported as the blocked state and clear once
  // fixed; a path that is not a working copy is a configuration mistake.
  const notes = await NotesStore.open({
    root: config.notesDir,
    committer,
    remote: config.notesRemote
      ? { name: config.notesRemote, branch: config.notesBranch ?? "main" }
      : undefined,
    onStateChange: (state) => reportNotes(registry, state),
  });
  if (notes.syncState.code === "not_repository") {
    registry.close();
    throw new ConfigError(
      "SB_NOTES_DIR must point to the root of a Git working copy",
    );
  }
  await reportNotes(registry, notes.syncState);

  await mkdir(config.dataDir, { recursive: true });
  const db = openDatabase(join(config.dataDir, "secondbrain.sqlite"));
  try {
    await registry.report("sqlite", { state: "ok" });
    const app = buildApp({
      config,
      registry,
      credentials,
      logger,
      mcp: { db, notes },
    });
    app.addHook("onReady", async () => {
      notes.startPeriodicSync(config.notesSyncIntervalMs ?? 60_000);
      void notes.syncOnce();
    });
    app.addHook("onClose", async () => {
      notes.stop();
      registry.close();
      db.$client.close();
    });
    return app;
  } catch (error) {
    registry.close();
    db.$client.close();
    throw error;
  }
}
