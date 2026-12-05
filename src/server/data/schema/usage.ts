import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";
import { nonblankTextCheck, timestampCheck } from "./constraints.js";

/**
 * What an agent did with the memory. Lookups count toward a used day;
 * `session_brief` (the brief sent at connect time) is logged but never
 * counts, because a hook can serve it on every session.
 */
export const usageKinds = [
  "notes_search",
  "notes_read",
  "brief_get",
  "session_brief",
  "proposal_approved",
] as const;

export type UsageKind = (typeof usageKinds)[number];

/**
 * Kinds that make a day "used" (#67). `proposal_approved` is logged for the
 * proposing agent on the day the owner approves (#63).
 */
export const usedDayKinds = [
  "notes_search",
  "notes_read",
  "brief_get",
  "proposal_approved",
] as const satisfies readonly UsageKind[];

/**
 * One row per agent lookup. It stores only the kind, the role and the time:
 * never a query, a path or a result, so the metric cannot leak note content.
 */
export const usageEvents = sqliteTable(
  "usage_events",
  {
    id: integer().primaryKey(),
    kind: text({ enum: usageKinds }).notNull(),
    roleId: text("role_id").notNull(),
    at: integer().notNull(),
  },
  (table) => [
    check(
      "usage_events_kind",
      sql`${table.kind} IN ('notes_search', 'notes_read', 'brief_get', 'session_brief', 'proposal_approved')`,
    ),
    check("usage_events_role_id", nonblankTextCheck(table.roleId)),
    check("usage_events_at", timestampCheck(table.at)),
    index("usage_events_at_idx").on(table.at),
  ],
);

/** The owner's weekly answer to "did my agents decide my way?" (1–5). */
export const checkins = sqliteTable(
  "checkins",
  {
    id: integer().primaryKey(),
    score: integer().notNull(),
    at: integer().notNull(),
  },
  (table) => [
    check(
      "checkins_score",
      sql`typeof(${table.score}) = 'integer' AND ${table.score} BETWEEN 1 AND 5`,
    ),
    check("checkins_at", timestampCheck(table.at)),
    index("checkins_at_idx").on(table.at),
  ],
);
