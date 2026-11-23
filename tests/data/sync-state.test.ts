import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "../../src/server/data/db.js";
import {
  getNotesSyncState,
  saveNotesSyncState,
} from "../../src/server/data/sync.js";

describe("notes_sync_state repository and constraints", () => {
  let directory: string;
  let db: Database;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "secondbrain-sync-state-"));
    db = openDatabase(join(directory, "test.sqlite"));
  });

  afterEach(() => {
    db.$client.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it("returns null before any state is saved and upserts the singleton row", () => {
    expect(getNotesSyncState(db)).toBeNull();

    const paused = saveNotesSyncState(db, {
      phase: "paused",
      lastAttemptAt: 1_000,
      lastSuccessAt: 500,
      lastPushedOid: "aaaa1111",
      preRebaseOid: "bbbb2222",
      upstreamOid: "cccc3333",
      conflictUpstreamOid: "cccc3333",
      issueCode: "conflict",
      issueSince: 1_000,
      updatedAt: 1_000,
    });
    expect(getNotesSyncState(db)).toEqual(paused);

    const recovered = saveNotesSyncState(db, {
      phase: "idle",
      lastAttemptAt: 2_000,
      lastSuccessAt: 2_000,
      lastPushedOid: "dddd4444",
      preRebaseOid: "bbbb2222",
      upstreamOid: "dddd4444",
      conflictUpstreamOid: null,
      issueCode: null,
      issueSince: null,
      updatedAt: 2_000,
    });
    expect(getNotesSyncState(db)).toEqual(recovered);
    expect(
      db.$client.prepare("SELECT count(*) FROM notes_sync_state").pluck().get(),
    ).toBe(1);
  });

  it("enforces singleton id and phase/issue/conflict CHECK constraints", () => {
    // Non-singleton id rejected
    expect(() =>
      db.$client
        .prepare(
          "INSERT INTO notes_sync_state (id, phase, updated_at) VALUES (2, 'idle', 100)",
        )
        .run(),
    ).toThrow(/CHECK constraint failed/);

    // Degraded/paused without issue_code or issue_since rejected
    expect(() =>
      db.$client
        .prepare(
          "INSERT INTO notes_sync_state (id, phase, updated_at) VALUES (1, 'degraded', 100)",
        )
        .run(),
    ).toThrow(/CHECK constraint failed/);

    // Idle with issue_code rejected
    expect(() =>
      db.$client
        .prepare(
          "INSERT INTO notes_sync_state (id, phase, issue_code, issue_since, updated_at) VALUES (1, 'idle', 'fetch_failed', 100, 100)",
        )
        .run(),
    ).toThrow(/CHECK constraint failed/);

    // Paused on conflict without conflict_upstream_oid rejected
    expect(() =>
      db.$client
        .prepare(
          "INSERT INTO notes_sync_state (id, phase, issue_code, issue_since, updated_at) VALUES (1, 'paused', 'conflict', 100, 100)",
        )
        .run(),
    ).toThrow(/CHECK constraint failed/);

    // Non-conflict with conflict_upstream_oid rejected
    expect(() =>
      db.$client
        .prepare(
          "INSERT INTO notes_sync_state (id, phase, conflict_upstream_oid, updated_at) VALUES (1, 'idle', 'abc123', 100)",
        )
        .run(),
    ).toThrow(/CHECK constraint failed/);
  });
});
