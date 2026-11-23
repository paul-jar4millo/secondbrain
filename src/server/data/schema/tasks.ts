import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";
import {
  dayCheck,
  legacyIdCheck,
  positiveSafeIntegerCheck,
  textCheck,
  timestampCheck,
  titleCheck,
} from "./constraints.js";
import { projects } from "./projects.js";

export const taskStatuses = ["pending", "doing", "done", "cancelled"] as const;
export const recurrences = ["daily", "weekly", "monthly"] as const;

export const tasks = sqliteTable(
  "tasks",
  {
    id: integer().primaryKey(),
    legacyId: text("legacy_id").unique(),
    projectId: integer("project_id").references(() => projects.id, {
      onDelete: "restrict",
    }),
    title: text().notNull(),
    bodyMd: text("body_md").notNull(),
    status: text({ enum: taskStatuses }).notNull().default("pending"),
    priority: integer({ mode: "boolean" }).notNull().default(false),
    dueOn: text("due_on"),
    plannedOn: text("planned_on"),
    recurrence: text({ enum: recurrences }),
    recurrenceDay: integer("recurrence_day"),
    revision: integer().notNull().default(1),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    closedAt: integer("closed_at"),
  },
  (table) => [
    check("tasks_id", positiveSafeIntegerCheck(table.id)),
    check("tasks_legacy_id", legacyIdCheck(table.legacyId)),
    check("tasks_title", titleCheck(table.title)),
    check("tasks_body_md", textCheck(table.bodyMd)),
    check(
      "tasks_status",
      sql`${table.status} IN ('pending', 'doing', 'done', 'cancelled')`,
    ),
    check("tasks_priority", sql`${table.priority} IN (0, 1)`),
    check("tasks_due_on", dayCheck(table.dueOn)),
    check("tasks_planned_on", dayCheck(table.plannedOn)),
    check(
      "tasks_recurrence",
      sql`${table.recurrence} IN ('daily', 'weekly', 'monthly')`,
    ),
    check(
      "tasks_recurrence_day",
      sql`(${table.recurrence} IS NOT 'monthly' AND ${table.recurrenceDay} IS NULL) OR (
    ${table.recurrence} IS 'monthly'
    AND typeof(${table.recurrenceDay}) = 'integer'
    AND ${table.recurrenceDay} BETWEEN 1 AND 31
  )`,
    ),
    check("tasks_revision", positiveSafeIntegerCheck(table.revision)),
    check("tasks_created_at", timestampCheck(table.createdAt)),
    check("tasks_updated_at", timestampCheck(table.updatedAt)),
    check(
      "tasks_closed_at",
      sql`${table.closedAt} IS NULL OR (
    ${timestampCheck(table.closedAt)} AND ${table.status} IN ('done', 'cancelled')
  )`,
    ),
    index("tasks_project_id_id").on(table.projectId, table.id),
    index("tasks_status_id").on(table.status, table.id),
    index("tasks_due_on_id").on(table.dueOn, table.id),
    index("tasks_project_id_status_id").on(
      table.projectId,
      table.status,
      table.id,
    ),
    // tasks_list with dueBefore sorts by (due_on, id) under each filter.
    index("tasks_project_id_due_on_id").on(
      table.projectId,
      table.dueOn,
      table.id,
    ),
    index("tasks_status_due_on_id").on(table.status, table.dueOn, table.id),
    index("tasks_project_id_status_due_on_id").on(
      table.projectId,
      table.status,
      table.dueOn,
      table.id,
    ),
  ],
);
