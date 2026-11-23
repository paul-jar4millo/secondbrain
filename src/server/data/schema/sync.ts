import { sql } from "drizzle-orm";
import { check, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { nonblankTextCheck, timestampCheck } from "./constraints.js";

export const syncPhases = ["idle", "syncing", "degraded", "paused"] as const;

/**
 * The notes sync latch, one row. Git stays authoritative for the checkout;
 * this row carries a conflict pause across restarts. The server writes only
 * `idle` and `paused` today.
 */
export const notesSyncState = sqliteTable(
  "notes_sync_state",
  {
    id: integer().primaryKey(),
    phase: text({ enum: syncPhases }).notNull(),
    lastSuccessAt: integer("last_success_at"),
    preRebaseOid: text("pre_rebase_oid"),
    conflictUpstreamOid: text("conflict_upstream_oid"),
    /** JSON array of the conflicting note paths, for the owner only. */
    conflictPaths: text("conflict_paths"),
    issueCode: text("issue_code"),
    issueSince: integer("issue_since"),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    check("notes_sync_state_singleton", sql`${table.id} = 1`),
    check(
      "notes_sync_state_phase",
      sql`${table.phase} IN ('idle', 'syncing', 'degraded', 'paused')`,
    ),
    check(
      "notes_sync_state_issue",
      sql`${table.phase} NOT IN ('degraded', 'paused') OR (${table.issueCode} IS NOT NULL AND ${table.issueSince} IS NOT NULL)`,
    ),
    check(
      "notes_sync_state_issue_code",
      sql`${table.issueCode} IS NULL OR (${nonblankTextCheck(table.issueCode)})`,
    ),
    check(
      "notes_sync_state_conflict_paths",
      sql`${table.conflictPaths} IS NULL OR (json_valid(${table.conflictPaths}) AND json_type(${table.conflictPaths}) = 'array')`,
    ),
    check(
      "notes_sync_state_last_success_at",
      sql`${table.lastSuccessAt} IS NULL OR (${timestampCheck(table.lastSuccessAt)})`,
    ),
    check(
      "notes_sync_state_issue_since",
      sql`${table.issueSince} IS NULL OR (${timestampCheck(table.issueSince)})`,
    ),
    check("notes_sync_state_updated_at", timestampCheck(table.updatedAt)),
  ],
);
