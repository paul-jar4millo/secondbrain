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
  ["0007", 8],
])(
  "upgrades a populated %s database and supports finance records",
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
      ).toBe(15);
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

test("keeps proposals and usage events through 0013", () => {
  const filename = join(directory, "old-0012.sqlite");
  const old = openDatabase(filename, {
    migrationsFolder: migrationsThrough(13),
  });
  old.$client.exec(`
    INSERT INTO proposals (id, kind, path, markdown, base_revision, status,
      actor, author_name, author_email, source, created_at, decided_at,
      decided_by, reason, commit_oid)
      VALUES ('p1', 'note', 'a.md', 'Text', NULL, 'rejected', 'coding',
        'Agent', 'agent@example.invalid', NULL, 1, 2, 'owner', 'No', NULL);
    INSERT INTO usage_events (kind, role_id, at)
      VALUES ('notes_read', 'coding', 1);
  `);
  old.$client.close();

  const db = openDatabase(filename);
  try {
    expect(db.$client.prepare("SELECT * FROM proposals").get()).toMatchObject({
      id: "p1",
      reason: "No",
      decided_via: null,
      applied_markdown: null,
    });
    db.$client
      .prepare("INSERT INTO usage_events (kind, role_id, at) VALUES (?, ?, ?)")
      .run("proposal_approved", "coding", 2);
    expect(
      db.$client.prepare("SELECT count(*) FROM usage_events").pluck().get(),
    ).toBe(2);
  } finally {
    db.$client.close();
  }
});

test("keeps proposals through 0014 and ties from_path to move proposals", () => {
  const filename = join(directory, "old-0013.sqlite");
  const old = openDatabase(filename, {
    migrationsFolder: migrationsThrough(14),
  });
  old.$client.exec(`
    INSERT INTO proposals (id, kind, path, markdown, status, actor,
      author_name, author_email, created_at)
      VALUES ('p1', 'note', 'a.md', 'Text', 'pending', 'coding',
        'Agent', 'agent@example.invalid', 1);
  `);
  old.$client.close();

  const db = openDatabase(filename);
  try {
    expect(db.$client.prepare("SELECT * FROM proposals").get()).toMatchObject({
      id: "p1",
      kind: "note",
      from_path: null,
    });
    const insert = db.$client.prepare(`
      INSERT INTO proposals (id, kind, path, from_path, markdown, status,
        actor, author_name, author_email, created_at)
        VALUES (?, ?, 'b.md', ?, 'Text', 'pending', 'coding', 'Agent',
          'agent@example.invalid', 1)`);
    insert.run("p2", "move", "a.md");
    expect(() => insert.run("p3", "move", null)).toThrow();
    expect(() => insert.run("p4", "note", "a.md")).toThrow();
  } finally {
    db.$client.close();
  }
});

test("drops legacy import data when upgrading a 0007 database", () => {
  const filename = join(directory, "old-0007-legacy.sqlite");
  const old = openDatabase(filename, {
    migrationsFolder: migrationsThrough(8),
  });
  old.$client.exec(`
    INSERT INTO finance_import_state (id, snapshot_digest) VALUES (1, 'digest');
    INSERT INTO active_finance_records (record)
      VALUES ('{"kind":"recurring","legacyId":"old","label":"Rent","amountMinor":"100"}');
  `);
  old.$client.close();

  const db = openDatabase(filename);
  try {
    const tables = db.$client
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .pluck()
      .all();
    expect(tables).not.toContain("finance_import_state");
    for (const table of ["projects", "tasks"]) {
      const columns = (
        db.$client.pragma(`table_info(${table})`) as { name: string }[]
      ).map((column) => column.name);
      expect(columns).not.toContain("legacy_id");
    }
    const record = db.$client
      .prepare("SELECT record FROM active_finance_records WHERE id = 1")
      .pluck()
      .get() as string;
    expect(JSON.parse(record)).toEqual({
      kind: "recurring",
      label: "Rent",
      amountMinor: "100",
    });
  } finally {
    db.$client.close();
  }
});

test("drops agent run history when upgrading a 0008 database", () => {
  const filename = join(directory, "old-0008-runs.sqlite");
  const old = openDatabase(filename, {
    migrationsFolder: migrationsThrough(9),
  });
  old.$client.exec(`
    INSERT INTO tasks (title, body_md, status, created_at, updated_at)
      VALUES ('Delegated', '', 'pending', 1, 1);
    INSERT INTO agent_runs (task_id, role_id, requested_by, start_key, agent_ref, status, created_at, finished_at)
      VALUES (1, 'writer', 'owner', 'key', 'fake@1.0.0', 'succeeded', 1, 2);
  `);
  old.$client.close();

  const db = openDatabase(filename);
  try {
    const tables = db.$client
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .pluck()
      .all();
    expect(tables).not.toContain("agent_runs");
    expect(tables).not.toContain("run_events");
    // The run no longer pins its task.
    db.$client.prepare("DELETE FROM tasks WHERE id = 1").run();
  } finally {
    db.$client.close();
  }
});
