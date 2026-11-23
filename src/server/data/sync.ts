import { eq } from "drizzle-orm";
import type { Database } from "./db.js";
import { type NotesSyncPhase, notesSyncState } from "./schema/sync.js";

export interface PersistedNotesSyncState {
  phase: NotesSyncPhase;
  lastAttemptAt: number | null;
  lastSuccessAt: number | null;
  lastPushedOid: string | null;
  preRebaseOid: string | null;
  upstreamOid: string | null;
  conflictUpstreamOid: string | null;
  issueCode: string | null;
  issueSince: number | null;
  updatedAt: number;
}

export type SaveNotesSyncStateInput = Omit<
  PersistedNotesSyncState,
  "updatedAt"
> & {
  updatedAt?: number;
};

const SINGLETON_ID = 1;

export function getNotesSyncState(
  db: Database,
): PersistedNotesSyncState | null {
  const row = db
    .select()
    .from(notesSyncState)
    .where(eq(notesSyncState.id, SINGLETON_ID))
    .get();
  if (!row) return null;
  return {
    phase: row.phase,
    lastAttemptAt: row.lastAttemptAt,
    lastSuccessAt: row.lastSuccessAt,
    lastPushedOid: row.lastPushedOid,
    preRebaseOid: row.preRebaseOid,
    upstreamOid: row.upstreamOid,
    conflictUpstreamOid: row.conflictUpstreamOid,
    issueCode: row.issueCode,
    issueSince: row.issueSince,
    updatedAt: row.updatedAt,
  };
}

export function saveNotesSyncState(
  db: Database,
  input: SaveNotesSyncStateInput,
): PersistedNotesSyncState {
  const record: PersistedNotesSyncState = {
    phase: input.phase,
    lastAttemptAt: input.lastAttemptAt,
    lastSuccessAt: input.lastSuccessAt,
    lastPushedOid: input.lastPushedOid,
    preRebaseOid: input.preRebaseOid,
    upstreamOid: input.upstreamOid,
    conflictUpstreamOid: input.conflictUpstreamOid,
    issueCode: input.issueCode,
    issueSince: input.issueSince,
    updatedAt: input.updatedAt ?? Date.now(),
  };

  db.insert(notesSyncState)
    .values({ id: SINGLETON_ID, ...record })
    .onConflictDoUpdate({
      target: notesSyncState.id,
      set: record,
    })
    .run();

  return record;
}
