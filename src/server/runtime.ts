import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Logger } from "pino";
import { disabledScopes } from "../modules/index.js";
import { buildApp } from "./app.js";
import { loadCredentials } from "./auth/credentials.js";
import type { ServerConfig } from "./config.js";
import { type Database, openDatabase } from "./data/db.js";
import { createLogger } from "./logger.js";
import { NotesStore, type SyncState } from "./notes/index.js";
import { PROPOSALS_COMPONENT, reconcileProposals } from "./proposals.js";
import {
  type ComponentReportInput,
  NOTES_COMPONENT,
  StatusRegistry,
} from "./status.js";

export const SQLITE_COMPONENT = "sqlite";
export { NOTES_COMPONENT, PROPOSALS_COMPONENT };
export const SEARCH_COMPONENT = "search";
export const DATABASE_FILENAME = "secondbrain.sqlite";

export interface CreateServerRuntimeOptions {
  config: ServerConfig;
  logger?: Logger;
  migrationsFolder?: string;
  startPeriodicSync?: boolean;
}

export interface ServerRuntime {
  readonly app: ReturnType<typeof buildApp>;
  readonly db: Database;
  readonly notes: NotesStore | undefined;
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
        details: conflictDetails(state),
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

/** Commit IDs and a count only: enough to find the conflict, no note paths. */
function conflictDetails(state: SyncState): Record<string, unknown> {
  return {
    localOid: state.conflictLocalOid ?? null,
    upstreamOid: state.conflictUpstreamOid ?? null,
    conflictingPathCount: state.conflictingPathCount ?? null,
  };
}

/**
 * Marks proposals applied whose commit landed before a crash (#62). A
 * failure never stops the server: approval checks Git again before it
 * writes, so nothing is applied twice; `/status` shows it until a restart.
 */
async function reconcileAtBoot(
  db: Database,
  notes: NotesStore,
  registry: StatusRegistry,
  logger: Logger,
): Promise<void> {
  try {
    const { fixed, suspicious } = await reconcileProposals(db, notes);
    if (fixed > 0)
      logger.info({ proposals: fixed }, "Marked proposals applied from Git");
    if (suspicious.length > 0) {
      // Commit IDs only: enough to inspect them, no paths or content.
      logger.warn({ commits: suspicious }, "Ignored forged proposal trailers");
      registry.report(PROPOSALS_COMPONENT, {
        state: "degraded",
        code: "suspicious_trailer",
        message:
          "Commits name a pending proposal but were not made by its approval; they were ignored",
        details: { commits: suspicious.slice(0, 20) },
      });
    }
  } catch (error) {
    logger.error(
      { errorType: (error as Error)?.name },
      "Could not reconcile proposals with Git history",
    );
    registry.reportFailure(
      PROPOSALS_COMPONENT,
      "reconcile_failed",
      "boot",
      "Could not check pending proposals against Git history; see logs",
    );
  }
}

export async function createServerRuntime(
  options: CreateServerRuntimeOptions,
): Promise<ServerRuntime> {
  const { config } = options;
  const logger = options.logger ?? createLogger(config.logLevel);
  const credentials = config.credentialsFile
    ? await loadCredentials(config.credentialsFile, {
        disabledScopes: disabledScopes(config.modules),
      })
    : undefined;
  if (credentials?.ignoredScopes.length) {
    logger.warn(
      { scopes: credentials.ignoredScopes },
      "Ignoring retired scopes in SB_MCP_CREDENTIALS_FILE; remove them (ADR-0011)",
    );
  }
  if (credentials?.disabledScopes.length) {
    logger.info(
      { scopes: credentials.disabledScopes },
      "Ignoring scopes of modules not listed in SB_MODULES",
    );
  }
  const registry = new StatusRegistry();

  let db: Database | undefined;
  let notes: NotesStore | undefined;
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
    if (notes) {
      try {
        await notes.close();
      } catch (error) {
        errors.push(error);
      }
    }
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
    mkdirSync(config.dataDir, { recursive: true });
    db = openDatabase(
      join(config.dataDir, DATABASE_FILENAME),
      options.migrationsFolder
        ? { migrationsFolder: options.migrationsFolder }
        : undefined,
    );
    await registry.report(SQLITE_COMPONENT, {
      state: "ok",
      message: "SQLite ready",
    });

    if (config.notes) {
      notes = await NotesStore.open({
        root: config.notes.dir,
        committer: config.notes.committer,
        remote: config.notes.remote,
        db,
        onStateChange: (state) =>
          registry.report(NOTES_COMPONENT, syncStateToComponentReport(state)),
        onSearchIndexChange: (healthy) =>
          registry.report(
            SEARCH_COMPONENT,
            healthy
              ? { state: "ok", message: "Notes search index ready" }
              : {
                  state: "degraded",
                  code: "index_failed",
                  message:
                    "Notes search index could not be updated; search scans files without ranking",
                },
          ),
      });
      const initialReport = syncStateToComponentReport(notes.syncState);
      registry.report(NOTES_COMPONENT, initialReport);
      await reconcileAtBoot(db, notes, registry, logger);
      if (config.notes.remote && options.startPeriodicSync !== false) {
        notes.startPeriodicSync(config.notes.syncIntervalMs);
      }
    } else {
      await registry.report(NOTES_COMPONENT, {
        state: "disabled",
        message: "Notes directory not configured",
      });
    }

    app = buildApp({
      config,
      registry,
      logger,
      credentials,
      mcp: { db, notes, maxPendingProposals: config.maxPendingProposals },
      ...(notes && { inbox: { notes } }),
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

  return { app, db, notes, registry, logger, close };
}
