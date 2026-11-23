import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import pino from "pino";
import { createAlerterFromConfig } from "./alerts.js";
import { buildApp } from "./app.js";
import { loadCredentials } from "./auth/credentials.js";
import { ConfigError, type ServerConfig } from "./config.js";
import { openDatabase } from "./data/db.js";
import { NotesGit } from "./notes/git.js";
import { NotesStore, type SyncState } from "./notes/index.js";
import { ALERTS_COMPONENT, StatusRegistry } from "./status.js";

const committer = { name: "Second Brain", email: "secondbrain@localhost" };
const notesComponent = "notes-sync";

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
      });
    case "conflict":
      return registry.report(notesComponent, {
        state: "degraded",
        message:
          "Notes sync is paused after a Git conflict. Resolve it and resume sync.",
        details: { ...details, code: "SYNC_CONFLICT" },
      });
    case "error":
      return registry.report(notesComponent, {
        state: "degraded",
        message: "Notes failed to sync",
        details: { ...details, code: "SYNC_FAILED" },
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
        });
      }
  }
}

export async function buildServer(
  config: ServerConfig,
  logger = pino({ level: config.logLevel }),
) {
  if (!config.credentialsFile)
    throw new ConfigError("SB_CREDENTIALS_FILE is required");
  if (!config.notesDir) throw new ConfigError("SB_NOTES_DIR is required");
  const credentials = await loadCredentials(config.credentialsFile);
  try {
    await new NotesGit(config.notesDir, committer).ready();
  } catch {
    throw new ConfigError(
      "SB_NOTES_DIR must point to the root of a Git working copy without an active Git operation",
    );
  }
  const alerter = createAlerterFromConfig(config);
  const registry = new StatusRegistry({ alerter, logger });
  await registry.report(
    ALERTS_COMPONENT,
    alerter
      ? { state: "ok", message: `Alert channel active (${alerter.name})` }
      : { state: "disabled", message: "No alert channels configured" },
    { notify: false },
  );
  const notes = new NotesStore({
    root: config.notesDir,
    committer,
    remote: config.notesRemote
      ? { name: config.notesRemote, branch: config.notesBranch ?? "main" }
      : undefined,
    onStateChange: (state) => {
      void reportNotes(registry, state);
    },
  });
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
      db.$client.close();
    });
    return app;
  } catch (error) {
    db.$client.close();
    throw error;
  }
}
