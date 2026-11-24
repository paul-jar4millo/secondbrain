import { sql } from "drizzle-orm";
import { check, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { financeMovements } from "./finance.js";

export const activeFinanceRecords = sqliteTable(
  "active_finance_records",
  {
    id: integer().primaryKey(),
    revision: integer().notNull().default(1),
    record: text({ mode: "json" }).notNull(),
    archived: integer({ mode: "boolean" }).notNull().default(false),
    movementId: integer("movement_id").references(() => financeMovements.id),
  },
  (table) => [
    check("active_finance_revision_positive", sql`${table.revision} > 0`),
    check(
      "active_finance_record_object",
      sql`json_valid(${table.record}) AND json_type(${table.record}) = 'object'`,
    ),
  ],
);
