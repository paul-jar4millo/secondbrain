import { and, eq, getTableColumns, gt, lte, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "./db.js";
import { recurrences, taskStatuses, tasks } from "./schema/tasks.js";
import {
  DataError,
  decodeCursor,
  getByIdSchema,
  hasDefinedFields,
  idSchema,
  makePage,
  pagingShape,
  parseInput,
  titleSchema,
} from "./shared.js";

const taskFieldsSchema = z.strictObject({
  title: titleSchema,
  bodyMd: z.string().optional(),
  projectId: idSchema.nullable().optional(),
  priority: z.boolean().optional(),
  dueOn: z.iso.date().nullable().optional(),
  plannedOn: z.iso.date().nullable().optional(),
  recurrence: z.enum(recurrences).nullable().optional(),
  recurrenceDay: z.int().min(1).max(31).nullable().optional(),
});

const recurrenceMessage =
  "A monthly recurrence needs a recurrence day; other tasks must not have one";

// Mirrors the tasks_recurrence_day check, which also guards merged updates.
function hasConsistentRecurrence(fields: {
  recurrence?: string | null;
  recurrenceDay?: number | null;
}) {
  return (fields.recurrence === "monthly") === (fields.recurrenceDay != null);
}

export const createTaskSchema = taskFieldsSchema.refine(
  hasConsistentRecurrence,
  recurrenceMessage,
);

export const getTaskSchema = getByIdSchema;
export const listTasksSchema = z.strictObject({
  ...pagingShape,
  projectId: idSchema.optional(),
  status: z.enum(taskStatuses).optional(),
  dueBefore: z.iso.date().optional(),
});

export const updateTaskSchema = z.strictObject({
  id: idSchema,
  expectedRevision: idSchema,
  patch: taskFieldsSchema
    .partial()
    .extend({
      status: z.enum(taskStatuses).optional(),
    })
    .refine(hasDefinedFields, "Task patch must include at least one field"),
});

// legacy_id only links offline imports to old vault notes; it stays internal.
const { legacyId: _legacyId, ...taskColumns } = getTableColumns(tasks);

export type Task = Omit<typeof tasks.$inferSelect, "legacyId">;

// Turns the constraint failures a caller can cause into validation errors:
// a missing project, or a patch that leaves the recurrence inconsistent.
function validateTaskWrite<T>(write: () => T): T {
  try {
    return write();
  } catch (error) {
    if (error instanceof Error && "code" in error) {
      if (error.code === "SQLITE_CONSTRAINT_FOREIGNKEY") {
        throw new DataError(
          "VALIDATION_ERROR",
          "The referenced project does not exist",
        );
      }
      if (
        error.code === "SQLITE_CONSTRAINT_CHECK" &&
        error.message.endsWith(": tasks_recurrence_day")
      ) {
        throw new DataError("VALIDATION_ERROR", recurrenceMessage);
      }
    }
    throw error;
  }
}

export function createTask(db: Database, input: unknown): Task {
  const { bodyMd = "", ...fields } = parseInput(createTaskSchema, input);
  const now = Date.now();
  return validateTaskWrite(() =>
    db
      .insert(tasks)
      .values({ ...fields, bodyMd, createdAt: now, updatedAt: now })
      .returning(taskColumns)
      .get(),
  );
}

export function getTask(db: Pick<Database, "select">, input: unknown): Task {
  const { id } = parseInput(getTaskSchema, input);
  const task = db.select(taskColumns).from(tasks).where(eq(tasks.id, id)).get();
  if (!task) throw new DataError("NOT_FOUND", `Task ${id} was not found`);
  return task;
}

export function listTasks(db: Database, input: unknown = {}) {
  const { cursor, limit, projectId, status, dueBefore } = parseInput(
    listTasksSchema,
    input,
  );
  const scope = JSON.stringify(["tasks", projectId, status, dueBefore]);
  // With dueBefore the list is sorted by due date, then ID, so the cursor
  // also carries the last due date.
  const byDueDate = dueBefore !== undefined;
  const position = decodeCursor(cursor, scope, byDueDate);
  const after =
    position === undefined
      ? undefined
      : byDueDate
        ? or(
            gt(tasks.dueOn, position.sortKey),
            and(eq(tasks.dueOn, position.sortKey), gt(tasks.id, position.id)),
          )
        : gt(tasks.id, position.id);
  const rows = db
    .select(taskColumns)
    .from(tasks)
    .where(
      and(
        after,
        projectId === undefined ? undefined : eq(tasks.projectId, projectId),
        status === undefined ? undefined : eq(tasks.status, status),
        byDueDate ? lte(tasks.dueOn, dueBefore) : undefined,
      ),
    )
    .orderBy(...(byDueDate ? [tasks.dueOn, tasks.id] : [tasks.id]))
    .limit(limit + 1)
    .all();
  return makePage(
    rows,
    limit,
    scope,
    byDueDate ? (row) => row.dueOn ?? "" : undefined,
  );
}

export function updateTask(db: Database, input: unknown): Task {
  const { id, expectedRevision, patch } = parseInput(updateTaskSchema, input);
  return validateTaskWrite(() =>
    db.transaction(
      (tx) => {
        const now = Date.now();
        const { status } = patch;
        const closedAt =
          status === undefined
            ? undefined
            : sql`CASE
      WHEN ${tasks.status} = ${status} THEN ${tasks.closedAt}
      WHEN ${status} IN ('done', 'cancelled') THEN ${now}
      ELSE NULL
    END`;
        const updated = tx
          .update(tasks)
          .set({
            ...patch,
            closedAt,
            updatedAt: now,
            revision: sql`${tasks.revision} + 1`,
          })
          .where(and(eq(tasks.id, id), eq(tasks.revision, expectedRevision)))
          .returning(taskColumns)
          .get();
        if (updated) return updated;
        const exists = tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, id))
          .get();
        if (!exists)
          throw new DataError("NOT_FOUND", `Task ${id} was not found`);
        throw new DataError("CONFLICT", `Task ${id} has a different revision`);
      },
      { behavior: "immediate" },
    ),
  );
}
