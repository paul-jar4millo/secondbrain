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
import {
  createAccount,
  listAccounts,
  recordMovement,
} from "../../src/server/data/finance.js";
import { getProject } from "../../src/server/data/projects.js";
import { getTask } from "../../src/server/data/tasks.js";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "secondbrain-migrations-"));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

function migrationsThrough(count: number) {
  const folder = join(directory, `drizzle-${count}`);
  cpSync("drizzle", folder, { recursive: true });
  const journalPath = join(folder, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8"));
  journal.entries = journal.entries.slice(0, count);
  writeFileSync(journalPath, JSON.stringify(journal));
  return folder;
}

test.each([
  ["0000", 1],
  ["0001", 2],
  ["0003", 4],
  ["0006", 7],
])(
  "upgrades a populated %s database and supports finance and run records",
  (fromTag, migrationCount) => {
    const filename = join(directory, `old-${fromTag}.sqlite`);
    const old = openDatabase(filename, {
      migrationsFolder: migrationsThrough(migrationCount),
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
      ).toBe(8);
      expect(db.$client.pragma("foreign_key_list(agent_runs)")).toContainEqual(
        expect.objectContaining({ table: "tasks", from: "task_id", to: "id" }),
      );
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

      const cash = createAccount(db, {
        key: "cash",
        name: "Cash",
        kind: "asset",
        currency: "EUR",
      });
      const equity = createAccount(db, {
        key: "equity",
        name: "Equity",
        kind: "equity",
        currency: "EUR",
      });
      const movement = recordMovement(db, {
        key: "opening",
        kind: "opening",
        debitAccountId: cash.id,
        creditAccountId: equity.id,
        currency: "EUR",
        amountMinor: "5000",
        effectiveOn: "2026-01-01",
      });
      expect(movement).toMatchObject({ amountMinor: "5000" });
      expect(listAccounts(db).items).toEqual([
        expect.objectContaining({ id: cash.id, balanceMinor: "5000" }),
        expect.objectContaining({ id: equity.id, balanceMinor: "5000" }),
      ]);
    } finally {
      db.$client.close();
    }
  },
);
