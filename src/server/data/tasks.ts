import { and, eq, getTableColumns, gt, lte, sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "./db.js";
import { taskRecurrences, taskStatuses, tasks } from "./schema/tasks.js";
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

const recurrenceDayError =
  "Recurrence day is only allowed when recurrence is monthly";

// Recurrence fields are informational only (no automatic rescheduling or task
// creation; manual scheduling is an owner decision for Stage 1).
const taskCreateShape = {
  title: titleSchema,
  bodyMd: z.string().optional(),
  projectId: idSchema.nullable().optional(),
  priority: z.boolean().optional(),
  dueOn: z.iso.date().nullable().optional(),
  plannedOn: z.iso.date().nullable().optional(),
  recurrence: z.enum(taskRecurrences).nullable().optional(),
  recurrenceDay: z.int().min(1).max(31).nullable().optional(),
};

export const createTaskSchema = z
  .strictObject(taskCreateShape)
  .superRefine(({ recurrence, recurrenceDay }, context) => {
    if (
      recurrenceDay !== undefined &&
      recurrenceDay !== null &&
      recurrence !== "monthly"
    ) {
      context.addIssue({
        code: "custom",
        path: ["recurrenceDay"],
        message: recurrenceDayError,
      });
    }
  });

export const getTaskSchema = getByIdSchema;
export const listTasksSchema = z.strictObject({
  ...pagingShape,
  projectId: idSchema.optional(),
  status: z.enum(taskStatuses).optional(),
  dueBefore: z.iso
    .date()
    .describe("Include tasks due on or before this YYYY-MM-DD date")
    .optional(),
});

export const updateTaskSchema = z.strictObject({
  id: idSchema,
  expectedRevision: idSchema,
  patch: z
    .strictObject({
      ...taskCreateShape,
      title: titleSchema.optional(),
      status: z.enum(taskStatuses).optional(),
    })
    .refine(hasDefinedFields, "Task patch must include at least one field")
    .superRefine(({ recurrence, recurrenceDay }, context) => {
      if (
        recurrenceDay !== undefined &&
        recurrenceDay !== null &&
        recurrence !== undefined &&
        recurrence !== "monthly"
      ) {
        context.addIssue({
          code: "custom",
          path: ["recurrenceDay"],
          message: recurrenceDayError,
        });
      }
    }),
});

// legacy_id only links offline imports to old vault notes; it stays internal.
const { legacyId: _legacyId, ...taskColumns } = getTableColumns(tasks);

export type Task = Omit<typeof tasks.$inferSelect, "legacyId">;

function validateProjectReference<T>(write: () => T): T {
  try {
    return write();
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      error.code === "SQLITE_CONSTRAINT_FOREIGNKEY"
    ) {
      throw new DataError(
        "VALIDATION_ERROR",
        "The referenced project does not exist",
      );
    }
    throw error;
  }
}

export function createTask(db: Database, input: unknown): Task {
  const { bodyMd = "", ...fields } = parseInput(createTaskSchema, input);
  const now = Date.now();
  return validateProjectReference(() =>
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
  // Ordered by ID for stable cursor pagination; dueBefore is inclusive (<=)
  // and excludes tasks with a null dueOn.
  const rows = db
    .select(taskColumns)
    .from(tasks)
    .where(
      and(
        gt(tasks.id, decodeCursor(cursor, scope)),
        projectId === undefined ? undefined : eq(tasks.projectId, projectId),
        status === undefined ? undefined : eq(tasks.status, status),
        dueBefore === undefined ? undefined : lte(tasks.dueOn, dueBefore),
      ),
    )
    .orderBy(tasks.id)
    .limit(limit + 1)
    .all();
  return makePage(rows, limit, scope);
}

export function updateTask(db: Database, input: unknown): Task {
  const { id, expectedRevision, patch } = parseInput(updateTaskSchema, input);
  return validateProjectReference(() =>
    db.transaction(
      (tx) => {
        const now = Date.now();
        const { status } = patch;
        const needsExistingCheck =
          patch.recurrence === undefined &&
          patch.recurrenceDay !== undefined &&
          patch.recurrenceDay !== null;
        if (needsExistingCheck) {
          const existing = tx
            .select({
              revision: tasks.revision,
              recurrence: tasks.recurrence,
            })
            .from(tasks)
            .where(eq(tasks.id, id))
            .get();
          if (!existing)
            throw new DataError("NOT_FOUND", `Task ${id} was not found`);
          if (existing.revision !== expectedRevision)
            throw new DataError(
              "CONFLICT",
              `Task ${id} has a different revision`,
            );
          if (existing.recurrence !== "monthly")
            throw new DataError("VALIDATION_ERROR", recurrenceDayError);
        }
        const clearRecurrenceDay =
          patch.recurrence !== undefined &&
          patch.recurrence !== "monthly" &&
          patch.recurrenceDay === undefined;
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
            ...(clearRecurrenceDay ? { recurrenceDay: null } : {}),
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
