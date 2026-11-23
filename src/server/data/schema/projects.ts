import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";
import {
  legacyIdCheck,
  positiveSafeIntegerCheck,
  textCheck,
  timestampCheck,
  titleCheck,
} from "./constraints.js";

export const projectStatuses = ["active", "archived"] as const;

export const projects = sqliteTable(
  "projects",
  {
    id: integer().primaryKey(),
    legacyId: text("legacy_id").unique(),
    title: text().notNull(),
    bodyMd: text("body_md").notNull(),
    status: text({ enum: projectStatuses }).notNull().default("active"),
    revision: integer().notNull().default(1),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    check("projects_id", positiveSafeIntegerCheck(table.id)),
    check("projects_legacy_id", legacyIdCheck(table.legacyId)),
    check("projects_title", titleCheck(table.title)),
    check("projects_body_md", textCheck(table.bodyMd)),
    check("projects_status", sql`${table.status} IN ('active', 'archived')`),
    check("projects_revision", positiveSafeIntegerCheck(table.revision)),
    check("projects_created_at", timestampCheck(table.createdAt)),
    check("projects_updated_at", timestampCheck(table.updatedAt)),
    index("projects_status_id").on(table.status, table.id),
  ],
);
