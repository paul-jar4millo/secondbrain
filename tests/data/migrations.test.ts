import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { openDatabase } from "../../src/server/data/db.js";
import { getProject } from "../../src/server/data/projects.js";
import { getTask } from "../../src/server/data/tasks.js";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "secondbrain-migrations-"));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

function firstMigrationOnly() {
  const folder = join(directory, "drizzle");
  cpSync("drizzle", folder, { recursive: true });
  const journalPath = join(folder, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8"));
  journal.entries = journal.entries.slice(0, 1);
  writeFileSync(journalPath, JSON.stringify(journal));
  return folder;
}

test("upgrades a populated database whose tasks reference projects", () => {
  const filename = join(directory, "old.sqlite");
  const old = openDatabase(filename, {
    migrationsFolder: firstMigrationOnly(),
  });
  old.$client.exec(`
    INSERT INTO projects (legacy_id, title, body_md, created_at, updated_at)
      VALUES ('old-project', 'Parent', '', 1, 1);
    INSERT INTO tasks (title, body_md, project_id, status, created_at, updated_at, closed_at)
      VALUES ('Child', 'Body', 1, 'done', 1, 2, 2);
  `);
  old.$client.close();

  const db = openDatabase(filename);
  try {
    expect(
      db.$client
        .prepare("SELECT count(*) FROM __drizzle_migrations")
        .pluck()
        .get(),
    ).toBe(3);
    expect(db.$client.pragma("foreign_keys", { simple: true })).toBe(1);
    expect(getProject(db, { id: 1 })).toMatchObject({ title: "Parent" });
    expect(getTask(db, { id: 1 })).toMatchObject({
      projectId: 1,
      status: "done",
      closedAt: 2,
    });
    expect(() =>
      db.$client.prepare("DELETE FROM projects WHERE id = 1").run(),
    ).toThrow("FOREIGN KEY constraint failed");
  } finally {
    db.$client.close();
  }
});
