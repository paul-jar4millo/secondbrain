/** Reads and writes the persisted notes sync pause. */
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { SyncPause } from "../notes/index.js";
import type { Database } from "./db.js";
import { notesSyncState } from "./schema/sync.js";

const pathsSchema = z.array(z.string());

function iso(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

function ms(value: string | null): number | null {
  return value === null ? null : Date.parse(value);
}

/** Returns the persisted pause, or null when sync was not paused. */
export function loadSyncPause(db: Database): SyncPause | null {
  const row = db
    .select()
    .from(notesSyncState)
    .where(eq(notesSyncState.id, 1))
    .get();
  if (row?.phase !== "paused") return null;
  // An unreadable path list must not lift the pause, only hide the paths.
  const parsed = pathsSchema.safeParse(
    row.conflictPaths === null ? [] : safeJson(row.conflictPaths),
  );
  return {
    code: "conflict",
    since: iso(row.issueSince) as string,
    lastSuccessAt: iso(row.lastSuccessAt),
    preRebaseOid: row.preRebaseOid,
    upstreamOid: row.conflictUpstreamOid,
    paths: parsed.success ? parsed.data : [],
  };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Persists a pause, or clears it with `null`. */
export function saveSyncPause(
  db: Database,
  pause: SyncPause | null,
  now = Date.now(),
): void {
  const values = pause
    ? {
        phase: "paused" as const,
        lastSuccessAt: ms(pause.lastSuccessAt),
        preRebaseOid: pause.preRebaseOid,
        conflictUpstreamOid: pause.upstreamOid,
        conflictPaths: JSON.stringify(pause.paths),
        issueCode: pause.code,
        issueSince: ms(pause.since),
        updatedAt: now,
      }
    : {
        phase: "idle" as const,
        lastSuccessAt: null,
        preRebaseOid: null,
        conflictUpstreamOid: null,
        conflictPaths: null,
        issueCode: null,
        issueSince: null,
        updatedAt: now,
      };
  db.insert(notesSyncState)
    .values({ id: 1, ...values })
    .onConflictDoUpdate({ target: notesSyncState.id, set: values })
    .run();
}
