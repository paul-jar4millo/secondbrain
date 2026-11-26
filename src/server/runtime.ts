import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Logger } from "pino";
import { AgentRunner } from "../runner/index.js";
import { launchLocalAgent } from "../runner/launcher.js";
import { loadRunnerProfiles } from "../runner/profiles.js";
import { createSocketLauncher } from "../runner/socket-launcher.js";
import { type Alerter, createAlertersFromConfig } from "./alerts.js";
import { buildApp } from "./app.js";
import { loadCredentials } from "./auth/credentials.js";
import { ConfigError, type ServerConfig } from "./config.js";
import { type Database, openDatabase } from "./data/db.js";
import { createLogger } from "./logger.js";
import { NotesStore, type SyncState } from "./notes/index.js";
import {
  ALERTS_COMPONENT,
  type ComponentReportInput,
  StatusRegistry,
} from "./status.js";

export const SQLITE_COMPONENT = "sqlite";
export const NOTES_COMPONENT = "notes";
export const DATABASE_FILENAME = "secondbrain.sqlite";

export interface CreateServerRuntimeOptions {
  config: ServerConfig;
  logger?: Logger;
  alerters?: readonly Alerter[];
  migrationsFolder?: string;
  startPeriodicSync?: boolean;
}

export interface ServerRuntime {
  readonly app: ReturnType<typeof buildApp>;
  readonly db: Database;
  readonly notes: NotesStore | undefined;
  readonly runner: AgentRunner;
  readonly registry: StatusRegistry;
  readonly logger: Logger;
  close(): Promise<void>;
}

export function syncStateToComponentReport(
  state: SyncState,
): ComponentReportInput {
  switch (state.status) {
    case "conflict":
      return {
        state: "paused",
        code: "conflict",
        message:
          state.lastError ??
          "Notes sync stopped on a rebase conflict; resolve it, then resume",
        ...(state.issueSince !== undefined && { since: state.issueSince }),
      };
    case "blocked":
      return {
        state: "paused",
        code: state.code ?? "blocked",
        message: state.lastError ?? "Notes working copy needs attention",
      };
    case "error":
      return {
        state: "degraded",
        code: state.code ?? "sync_failed",
        message: state.lastError ?? "Notes sync failed",
      };
    case "disabled":
      return {
        state: "ok",
        message: "Notes ready (remote sync disabled)",
      };
    case "idle":
    case "syncing":
    case "ok":
      return {
        state: "ok",
        message: state.lastSuccessAt
          ? `Notes synced (last success ${state.lastSuccessAt})`
          : "Notes ready",
      };
  }
}

export async function createServerRuntime(
  options: CreateServerRuntimeOptions,
): Promise<ServerRuntime> {
  const { config } = options;
  const logger = options.logger ?? createLogger(config.logLevel);
  const credentials = config.credentialsFile
    ? await loadCredentials(config.credentialsFile)
    : undefined;
  if (config.runnerProfilesFile && !credentials) {
    throw new ConfigError(
      "SB_MCP_CREDENTIALS_FILE is required when SB_RUNNER_PROFILES_FILE is set",
    );
  }
  const profiles = credentials
    ? await loadRunnerProfiles(config.runnerProfilesFile, credentials, {
        sandboxed: config.runnerSocket !== undefined,
      })
    : new Map();
  // With a worker socket, agents run in the agents container, not here.
  const launch = config.runnerSocket
    ? createSocketLauncher(config.runnerSocket)
    : launchLocalAgent;
  if (profiles.size > 0 && !config.mcpUrl) {
    throw new ConfigError("SB_MCP_URL is required for configured runner roles");
  }
  const alerters = options.alerters ?? createAlertersFromConfig(config);
  const registry = new StatusRegistry({ alerters, logger });

  let db: Database | undefined;
  let notes: NotesStore | undefined;
  let runner: AgentRunner | undefined;
  let app: ReturnType<typeof buildApp> | undefined;

  const cleanup = async (): Promise<void> => {
    const errors: unknown[] = [];
    notes?.stop();
    if (app) {
      try {
        await app.close();
      } catch (error) {
        errors.push(error);
      }
    }
    if (runner) {
      try {
        await runner.stop();
      } catch (error) {
        errors.push(error);
      }
    }
    if (notes) {
      try {
        await notes.close();
      } catch (error) {
        errors.push(error);
      }
    }
    registry.close();
    if (db) {
      try {
        db.$client.close();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length === 1) {
      throw errors[0];
    }
    if (errors.length > 1) {
      throw new AggregateError(errors, "Multiple errors during shutdown");
    }
  };

  try {
    if (alerters.length === 0) {
      await registry.report(
        ALERTS_COMPONENT,
        { state: "disabled", message: "No alert channels configured" },
        { notify: false },
      );
    } else {
      await registry.report(
        ALERTS_COMPONENT,
        {
          state: "ok",
          message: `Alert channels active (${alerters.map(({ name }) => name).join(", ")})`,
        },
        { notify: false },
      );
    }

    mkdirSync(config.dataDir, { recursive: true });
    db = openDatabase(
      join(config.dataDir, DATABASE_FILENAME),
      options.migrationsFolder
        ? { migrationsFolder: options.migrationsFolder }
        : undefined,
    );
    await registry.report(
      SQLITE_COMPONENT,
      { state: "ok", message: "SQLite ready" },
      { notify: false },
    );

    if (config.notes) {
      notes = await NotesStore.open({
        root: config.notes.dir,
        committer: config.notes.committer,
        remote: config.notes.remote,
        db,
        onStateChange: (state) =>
          registry.report(NOTES_COMPONENT, syncStateToComponentReport(state)),
      });
      const initialReport = syncStateToComponentReport(notes.syncState);
      const notify =
        initialReport.state === "degraded" ||
        initialReport.state === "paused" ||
        initialReport.state === "down";
      await registry.report(NOTES_COMPONENT, initialReport, { notify });
      if (config.notes.remote && options.startPeriodicSync !== false) {
        notes.startPeriodicSync(config.notes.syncIntervalMs);
      }
    } else {
      await registry.report(
        NOTES_COMPONENT,
        { state: "disabled", message: "Notes directory not configured" },
        { notify: false },
      );
    }

    runner = new AgentRunner(db, registry, profiles, config.mcpUrl, launch);
    app = buildApp({
      config,
      registry,
      logger,
      credentials,
      mcp: { db, notes, runner },
    });
  } catch (error) {
    await cleanup().catch((cleanupError: unknown) => {
      logger.error(
        { err: cleanupError },
        "Error cleaning up after failed boot",
      );
    });
    throw error;
  }

  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closing ??= cleanup();
    return closing;
  };

  return { app, db, notes, runner, registry, logger, close };
}
