import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { type Database, openDatabase } from "../../src/server/data/db.js";
import { loadSyncPause, saveSyncPause } from "../../src/server/data/sync.js";
import type { SyncPause } from "../../src/server/notes/index.js";

let directory: string;
let db: Database;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "secondbrain-sync-state-"));
  db = openDatabase(join(directory, "db.sqlite"));
});

afterEach(() => {
  db.$client.close();
  rmSync(directory, { recursive: true, force: true });
});

const pause: SyncPause = {
  code: "conflict",
  since: "2026-11-23T10:00:00.000Z",
  lastSuccessAt: "2026-11-23T09:00:00.000Z",
  preRebaseOid: "a".repeat(40),
  upstreamOid: "b".repeat(40),
  paths: ["Topics/One.md", "shared.md"],
};

test("saves, reloads across connections and clears the notes sync pause", () => {
  expect(loadSyncPause(db)).toBeNull();
  saveSyncPause(db, pause, 1);
  db.$client.close();
  db = openDatabase(join(directory, "db.sqlite"));
  expect(loadSyncPause(db)).toEqual(pause);

  saveSyncPause(db, null, 2);
  expect(loadSyncPause(db)).toBeNull();
  expect(
    db.$client.prepare("SELECT count(*) FROM notes_sync_state").pluck().get(),
  ).toBe(1);
});

test("keeps the pause when the stored path list is unreadable", () => {
  saveSyncPause(db, pause);
  db.$client.exec("UPDATE notes_sync_state SET conflict_paths = '[1]'");
  expect(loadSyncPause(db)).toEqual({ ...pause, paths: [] });
});

test("rejects a second row and a pause without its code and start time", () => {
  saveSyncPause(db, pause);
  expect(() =>
    db.$client.exec(
      "INSERT INTO notes_sync_state (id, phase, updated_at) VALUES (2, 'idle', 0)",
    ),
  ).toThrow(expect.objectContaining({ code: "SQLITE_CONSTRAINT_CHECK" }));
  expect(() =>
    db.$client.exec(
      "UPDATE notes_sync_state SET issue_since = NULL WHERE id = 1",
    ),
  ).toThrow(expect.objectContaining({ code: "SQLITE_CONSTRAINT_CHECK" }));
  expect(() =>
    db.$client.exec(
      "UPDATE notes_sync_state SET conflict_paths = 'not json' WHERE id = 1",
    ),
  ).toThrow(expect.objectContaining({ code: "SQLITE_CONSTRAINT_CHECK" }));
});
