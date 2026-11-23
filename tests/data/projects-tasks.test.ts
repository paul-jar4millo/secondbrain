import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { type Database, openDatabase } from "../../src/server/data/db.js";
import {
  createProject,
  getProject,
  listProjects,
  updateProject,
} from "../../src/server/data/projects.js";
import {
  createTask,
  getTask,
  listTasks,
  updateTask,
} from "../../src/server/data/tasks.js";

let directory: string;
let filename: string;
let db: Database;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "secondbrain-data-"));
  filename = join(directory, "test.sqlite");
  db = openDatabase(filename);
});

afterEach(() => {
  vi.restoreAllMocks();
  db?.$client.close();
  rmSync(directory, { recursive: true, force: true });
});

test("initializes an empty file, applies connection settings, and reopens without losing rows", () => {
  expect(db.$client.pragma("journal_mode", { simple: true })).toBe("wal");
  expect(db.$client.pragma("foreign_keys", { simple: true })).toBe(1);
  expect(db.$client.pragma("busy_timeout", { simple: true })).toBeGreaterThan(
    0,
  );

  const project = createProject(db, { title: "Prepare a demo" });
  const task = createTask(db, {
    title: "Write the outline",
    projectId: project.id,
  });
  db.$client.close();
  db = openDatabase(filename);
  expect(db.$client.pragma("foreign_keys", { simple: true })).toBe(1);
  expect(
    db.$client
      .prepare("SELECT count(*) FROM __drizzle_migrations")
      .pluck()
      .get(),
  ).toBe(4);
  expect(getProject(db, { id: project.id })).toEqual(project);
  expect(getTask(db, { id: task.id })).toEqual(task);
});

test("creates, reads, archives, and filters projects with optimistic revisions", () => {
  vi.spyOn(Date, "now").mockReturnValue(1_000);
  const project = createProject(db, { title: "Example" });
  expect(project).toStrictEqual({
    id: 1,
    title: "Example",
    bodyMd: "",
    status: "active",
    revision: 1,
    createdAt: 1_000,
    updatedAt: 1_000,
  });
  vi.spyOn(Date, "now").mockReturnValue(2_000);
  const updated = updateProject(db, {
    id: project.id,
    expectedRevision: project.revision,
    patch: {
      title: "Completed example",
      bodyMd: "## Notes",
      status: "archived",
    },
  });
  expect(updated).toMatchObject({
    title: "Completed example",
    bodyMd: "## Notes",
    status: "archived",
    revision: 2,
    createdAt: 1_000,
    updatedAt: 2_000,
  });
  expect(getProject(db, { id: project.id })).toEqual(updated);
  expect(listProjects(db, { status: "active" })).toEqual({
    items: [],
    nextCursor: null,
  });
  expect(listProjects(db, { status: "archived" })).toEqual({
    items: [updated],
    nextCursor: null,
  });
  expect(() =>
    updateProject(db, {
      id: project.id,
      expectedRevision: project.revision,
      patch: { title: "Stale edit" },
    }),
  ).toThrow(expect.objectContaining({ code: "CONFLICT" }));
  expect(() => getProject(db, { id: 99 })).toThrow(
    expect.objectContaining({ code: "NOT_FOUND" }),
  );
});

test("creates and edits tasks, maps foreign key errors, and filters by project, status and due date", () => {
  const project = createProject(db, { title: "One" });
  const other = createProject(db, { title: "Two" });
  const task = createTask(db, {
    title: "First",
    bodyMd: "**Draft**",
    projectId: project.id,
    priority: true,
    dueOn: "2028-02-29",
    plannedOn: "2028-02-01",
  });
  expect(task).not.toHaveProperty("legacyId");
  expect(task).toMatchObject({
    projectId: project.id,
    status: "pending",
    priority: true,
    revision: 1,
    closedAt: null,
    recurrence: null,
    recurrenceDay: null,
    bodyMd: "**Draft**",
    plannedOn: "2028-02-01",
  });
  const patch = { status: "doing", priority: false, plannedOn: null };
  const updated = updateTask(db, { id: task.id, expectedRevision: 1, patch });
  expect(getTask(db, { id: task.id })).toMatchObject({ ...patch, revision: 2 });
  createTask(db, {
    title: "Exclude: other project",
    projectId: other.id,
    dueOn: "2028-02-28",
  });
  createTask(db, {
    title: "Exclude: other status",
    projectId: project.id,
    dueOn: "2028-02-28",
  });
  expect(
    listTasks(db, {
      projectId: project.id,
      status: "doing",
      dueBefore: "2028-02-29",
    }).items,
  ).toEqual([updated]);
  expect(
    listTasks(db, {
      projectId: project.id,
      status: "doing",
      dueBefore: "2028-02-28",
    }).items,
  ).toEqual([]);
  expect(
    listTasks(db, { dueBefore: "2028-02-29" }).items.map((item) => item.title),
  ).toEqual(["First", "Exclude: other project", "Exclude: other status"]);
  expect(
    listTasks(db, { dueBefore: "2028-02-28" }).items.map((item) => item.title),
  ).toEqual(["Exclude: other project", "Exclude: other status"]);
  expect(() => createTask(db, { title: "Orphan", projectId: 99 })).toThrow(
    expect.objectContaining({ code: "VALIDATION_ERROR" }),
  );
  expect(() =>
    updateTask(db, {
      id: task.id,
      expectedRevision: 2,
      patch: { projectId: 99 },
    }),
  ).toThrow(expect.objectContaining({ code: "VALIDATION_ERROR" }));
  expect(getTask(db, { id: task.id })).toEqual(updated);
  expect(() => updateTask(db, { id: 99, expectedRevision: 1, patch })).toThrow(
    expect.objectContaining({ code: "NOT_FOUND" }),
  );
});

test("maintains closure timestamps across task status changes and preserves imported null timestamps", () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
  const task = createTask(db, { title: "Write a test" });
  clock.mockReturnValue(2_000);
  expect(
    updateTask(db, {
      id: task.id,
      expectedRevision: 1,
      patch: { status: "done" },
    }).closedAt,
  ).toBe(2_000);
  clock.mockReturnValue(3_000);
  expect(
    updateTask(db, {
      id: task.id,
      expectedRevision: 2,
      patch: { status: "done", title: "Edited" },
    }).closedAt,
  ).toBe(2_000);
  expect(
    updateTask(db, {
      id: task.id,
      expectedRevision: 3,
      patch: { status: "doing" },
    }).closedAt,
  ).toBeNull();
  clock.mockReturnValue(4_000);
  expect(
    updateTask(db, {
      id: task.id,
      expectedRevision: 4,
      patch: { status: "cancelled" },
    }).closedAt,
  ).toBe(4_000);
  expect(
    updateTask(db, {
      id: task.id,
      expectedRevision: 5,
      patch: { status: "pending" },
    }).closedAt,
  ).toBeNull();

  const result = db.$client
    .prepare(
      "INSERT INTO tasks (legacy_id, title, body_md, status, created_at, updated_at) VALUES ('old-task', 'Imported', '', 'done', 1, 1)",
    )
    .run();
  const id = Number(result.lastInsertRowid);
  const imported = updateTask(db, {
    id,
    expectedRevision: 1,
    patch: { title: "Imported and edited" },
  });
  expect(imported).toMatchObject({ status: "done", closedAt: null });
  expect(imported).not.toHaveProperty("legacyId");
  expect(
    updateTask(db, {
      id,
      expectedRevision: 2,
      patch: { status: "done", title: "Imported, done again" },
    }),
  ).toMatchObject({ status: "done", closedAt: null });
  expect(
    db.$client
      .prepare("SELECT legacy_id FROM tasks WHERE id = ?")
      .pluck()
      .get(id),
  ).toBe("old-task");

  clock.mockReturnValue(5_000);
  const closed = createTask(db, { title: "Close, then cancel" });
  expect(
    updateTask(db, {
      id: closed.id,
      expectedRevision: 1,
      patch: { status: "done" },
    }).closedAt,
  ).toBe(5_000);
  clock.mockReturnValue(6_000);
  expect(
    updateTask(db, {
      id: closed.id,
      expectedRevision: 2,
      patch: { status: "cancelled" },
    }),
  ).toMatchObject({ status: "cancelled", closedAt: 6_000 });
});

test("pages by ID across edits and inserts and binds cursors to their filters and table", () => {
  for (const title of ["One", "Two", "Three"]) createProject(db, { title });
  const first = listProjects(db, { status: "active", limit: 1 });
  expect(first.items.map((project) => project.id)).toEqual([1]);
  expect(first.nextCursor).toEqual(expect.any(String));
  updateProject(db, { id: 1, expectedRevision: 1, patch: { title: "Edited" } });
  createProject(db, { title: "Four" });
  const second = listProjects(db, {
    status: "active",
    limit: 2,
    cursor: first.nextCursor,
  });
  expect(second.items.map((project) => project.id)).toEqual([2, 3]);
  const last = listProjects(db, {
    status: "active",
    cursor: second.nextCursor,
  });
  expect(last.items.map((project) => project.id)).toEqual([4]);
  expect(last.nextCursor).toBeNull();
  expect(() =>
    listProjects(db, { status: "archived", cursor: first.nextCursor }),
  ).toThrow(expect.objectContaining({ code: "VALIDATION_ERROR" }));
  expect(() => listTasks(db, { cursor: first.nextCursor })).toThrow(
    expect.objectContaining({ code: "VALIDATION_ERROR" }),
  );
});

test("rejects invalid input before writing", () => {
  const code = expect.objectContaining({ code: "VALIDATION_ERROR" });
  expect(() => createProject(db, { title: "\t\u00a0\n" })).toThrow(code);
  expect(() => createProject(db, { title: "x".repeat(501) })).toThrow(code);
  expect(() => createTask(db, { title: "Date", dueOn: "2027-02-29" })).toThrow(
    code,
  );
  expect(() => createTask(db, { title: "Priority", priority: 1 })).toThrow(
    code,
  );
  expect(() => getTask(db, { id: Number.MAX_SAFE_INTEGER + 1 })).toThrow(code);
  expect(() => listProjects(db, { limit: 101 })).toThrow(code);
  expect(() => listTasks(db, { cursor: "invalid" })).toThrow(code);
  expect(() =>
    updateProject(db, { id: 1, expectedRevision: 1, patch: {} }),
  ).toThrow(code);
  expect(() =>
    updateTask(db, { id: 1, expectedRevision: 0, patch: { closedAt: 3 } }),
  ).toThrow(code);
});

test("creates, updates, clears, and validates task recurrence fields", () => {
  const code = expect.objectContaining({ code: "VALIDATION_ERROR" });
  const monthly = createTask(db, {
    title: "Pay rent",
    recurrence: "monthly",
    recurrenceDay: 15,
  });
  expect(monthly).toMatchObject({ recurrence: "monthly", recurrenceDay: 15 });

  // Update day alone on an already-monthly task
  const shifted = updateTask(db, {
    id: monthly.id,
    expectedRevision: monthly.revision,
    patch: { recurrenceDay: 31 },
  });
  expect(shifted).toMatchObject({ recurrence: "monthly", recurrenceDay: 31 });

  // Clear day while keeping monthly recurrence
  const clearedDay = updateTask(db, {
    id: monthly.id,
    expectedRevision: shifted.revision,
    patch: { recurrenceDay: null },
  });
  expect(clearedDay).toMatchObject({
    recurrence: "monthly",
    recurrenceDay: null,
  });

  // Restore day, then change to weekly (auto-clears recurrenceDay)
  const restored = updateTask(db, {
    id: monthly.id,
    expectedRevision: clearedDay.revision,
    patch: { recurrenceDay: 1 },
  });
  const weekly = updateTask(db, {
    id: monthly.id,
    expectedRevision: restored.revision,
    patch: { recurrence: "weekly" },
  });
  expect(weekly).toMatchObject({ recurrence: "weekly", recurrenceDay: null });

  // Setting recurrenceDay alone on a non-monthly task fails with VALIDATION_ERROR
  expect(() =>
    updateTask(db, {
      id: monthly.id,
      expectedRevision: weekly.revision,
      patch: { recurrenceDay: 10 },
    }),
  ).toThrow(code);
  // Stale revision takes precedence over recurrenceDay validation
  expect(() =>
    updateTask(db, {
      id: monthly.id,
      expectedRevision: 1,
      patch: { recurrenceDay: 10 },
    }),
  ).toThrow(expect.objectContaining({ code: "CONFLICT" }));
  expect(() =>
    updateTask(db, {
      id: 999,
      expectedRevision: 1,
      patch: { recurrenceDay: 10 },
    }),
  ).toThrow(expect.objectContaining({ code: "NOT_FOUND" }));

  // Clearing recurrence with null also clears any monthly recurrenceDay
  const monthlyAgain = updateTask(db, {
    id: monthly.id,
    expectedRevision: weekly.revision,
    patch: { recurrence: "monthly", recurrenceDay: 20 },
  });
  const cleared = updateTask(db, {
    id: monthly.id,
    expectedRevision: monthlyAgain.revision,
    patch: { recurrence: null },
  });
  expect(cleared).toMatchObject({ recurrence: null, recurrenceDay: null });

  // Invalid create and update combinations
  for (const invalid of [
    { title: "Bad", recurrence: "yearly" },
    { title: "Bad", recurrenceDay: 5 },
    { title: "Bad", recurrence: null, recurrenceDay: 5 },
    { title: "Bad", recurrence: "daily", recurrenceDay: 5 },
    { title: "Bad", recurrence: "weekly", recurrenceDay: 5 },
    { title: "Bad", recurrence: "monthly", recurrenceDay: 0 },
    { title: "Bad", recurrence: "monthly", recurrenceDay: 32 },
    { title: "Bad", recurrence: "monthly", recurrenceDay: 1.5 },
  ]) {
    expect(() => createTask(db, invalid)).toThrow(code);
  }
  for (const patch of [
    { recurrence: "weekly", recurrenceDay: 5 },
    { recurrence: null, recurrenceDay: 5 },
    { recurrence: "monthly", recurrenceDay: 0 },
    { recurrence: "monthly", recurrenceDay: 32 },
  ]) {
    expect(() =>
      updateTask(db, {
        id: monthly.id,
        expectedRevision: cleared.revision,
        patch,
      }),
    ).toThrow(code);
  }
});

test("enforces constraints for offline imports that write directly to SQLite", () => {
  const project = createProject(db, { title: "Parent" });
  const task = createTask(db, { title: "Child", projectId: project.id });
  const check = expect.objectContaining({ code: "SQLITE_CONSTRAINT_CHECK" });
  const fk = expect.objectContaining({ code: "SQLITE_CONSTRAINT_FOREIGNKEY" });

  for (const assignment of [
    "title = char(9, 160, 10)",
    "status = 'disabled'",
    "revision = 0",
    "revision = 1.5",
    "title = X'68656c6c6f'",
    "body_md = X'68656c6c6f'",
    "legacy_id = ''",
    "legacy_id = char(32, 9)",
    "legacy_id = 'a' || char(0)",
    "legacy_id = X'6f6c64'",
    "created_at = -1",
    "updated_at = 9007199254740992",
  ]) {
    expect(() =>
      db.$client
        .prepare(`UPDATE projects SET ${assignment} WHERE id = ?`)
        .run(project.id),
    ).toThrow(check);
  }
  for (const assignment of [
    "status = 'scheduled'",
    "priority = 2",
    "due_on = '2027-02-29'",
    "planned_on = '2028-2-01'",
    "recurrence = 'yearly'",
    "recurrence_day = 5",
    "recurrence = 'weekly', recurrence_day = 5",
    "recurrence = 'monthly', recurrence_day = 32",
    "closed_at = 1",
    "status = 'done', closed_at = -1",
    "due_on = X'323032382d30322d3239'",
  ]) {
    expect(() =>
      db.$client
        .prepare(`UPDATE tasks SET ${assignment} WHERE id = ?`)
        .run(task.id),
    ).toThrow(check);
  }
  expect(() =>
    db.$client
      .prepare("UPDATE tasks SET project_id = 999 WHERE id = ?")
      .run(task.id),
  ).toThrow(fk);
  expect(() =>
    db.$client.prepare("DELETE FROM projects WHERE id = ?").run(project.id),
  ).toThrow("FOREIGN KEY constraint failed");

  db.$client
    .prepare(
      "UPDATE tasks SET legacy_id = 'legacy-1', recurrence = 'monthly', recurrence_day = 31, due_on = '2028-02-29' WHERE id = ?",
    )
    .run(task.id);
  expect(
    db.$client
      .prepare("SELECT legacy_id FROM tasks WHERE id = ?")
      .pluck()
      .get(task.id),
  ).toBe("legacy-1");
  expect(getTask(db, { id: task.id })).toMatchObject({
    recurrence: "monthly",
    recurrenceDay: 31,
    dueOn: "2028-02-29",
  });
  expect(() =>
    db.$client
      .prepare(
        "INSERT INTO tasks (legacy_id, title, body_md, created_at, updated_at) VALUES ('legacy-1', 'Duplicate', '', 1, 1)",
      )
      .run(),
  ).toThrow(expect.objectContaining({ code: "SQLITE_CONSTRAINT_UNIQUE" }));
});

test("task pagination advances by ID within the selected filters", () => {
  const project = createProject(db, { title: "Project" });
  const filters = {
    projectId: project.id,
    status: "pending",
    dueBefore: "2028-02-01",
  };
  const first = createTask(db, {
    title: "First",
    projectId: project.id,
    dueOn: "2028-01-31",
  });
  createTask(db, { title: "Excluded", projectId: project.id });
  const second = createTask(db, {
    title: "Second",
    projectId: project.id,
    dueOn: "2028-01-01",
  });
  const page = listTasks(db, { ...filters, limit: 1 });
  expect(page.items).toEqual([first]);
  expect(page.nextCursor).toEqual(expect.any(String));
  expect(listTasks(db, { ...filters, cursor: page.nextCursor })).toEqual({
    items: [second],
    nextCursor: null,
  });
  expect(() =>
    listTasks(db, {
      ...filters,
      dueBefore: "2028-02-02",
      cursor: page.nextCursor,
    }),
  ).toThrow(expect.objectContaining({ code: "VALIDATION_ERROR" }));
});

test("only one of two concurrent connections can write the same revision", async () => {
  const task = createTask(db, { title: "Original" });
  const workers = ["First writer", "Second writer"].map(
    (title) =>
      new Worker(new URL("./task-writer.ts", import.meta.url), {
        workerData: { filename, id: task.id, title },
      }),
  );
  try {
    const revisions = await Promise.all(
      workers.map((worker) => once(worker, "message")),
    );
    expect(revisions).toEqual([[1], [1]]);
    const results = workers.map((worker) => once(worker, "message"));
    for (const worker of workers) worker.postMessage("write");
    const outcomes = (await Promise.all(results)).flat();
    const saved = getTask(db, { id: task.id });
    expect(saved.revision).toBe(2);
    expect(outcomes).toEqual(
      expect.arrayContaining([
        { code: "CONFLICT" },
        { title: saved.title, revision: 2 },
      ]),
    );
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
  }
});
