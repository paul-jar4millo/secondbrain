import { sql } from "drizzle-orm";
import { check, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { nonblankTextCheck, timestampCheck } from "./constraints.js";

export const notesSyncPhases = [
  "idle",
  "syncing",
  "degraded",
  "paused",
] as const;

export type NotesSyncPhase = (typeof notesSyncPhases)[number];

export const notesSyncState = sqliteTable(
  "notes_sync_state",
  {
    id: integer().primaryKey(),
    phase: text({ enum: notesSyncPhases }).notNull().default("idle"),
    lastAttemptAt: integer("last_attempt_at"),
    lastSuccessAt: integer("last_success_at"),
    lastPushedOid: text("last_pushed_oid"),
    preRebaseOid: text("pre_rebase_oid"),
    upstreamOid: text("upstream_oid"),
    conflictUpstreamOid: text("conflict_upstream_oid"),
    issueCode: text("issue_code"),
    issueSince: integer("issue_since"),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    check(
      "notes_sync_state_singleton",
      sql`typeof(${table.id}) = 'integer' AND ${table.id} = 1`,
    ),
    check(
      "notes_sync_state_phase",
      sql`${table.phase} IN ('idle', 'syncing', 'degraded', 'paused')`,
    ),
    check(
      "notes_sync_state_last_attempt_at",
      sql`${table.lastAttemptAt} IS NULL OR (${timestampCheck(table.lastAttemptAt)})`,
    ),
    check(
      "notes_sync_state_last_success_at",
      sql`${table.lastSuccessAt} IS NULL OR (${timestampCheck(table.lastSuccessAt)})`,
    ),
    check(
      "notes_sync_state_last_pushed_oid",
      sql`${table.lastPushedOid} IS NULL OR (${nonblankTextCheck(table.lastPushedOid)})`,
    ),
    check(
      "notes_sync_state_pre_rebase_oid",
      sql`${table.preRebaseOid} IS NULL OR (${nonblankTextCheck(table.preRebaseOid)})`,
    ),
    check(
      "notes_sync_state_upstream_oid",
      sql`${table.upstreamOid} IS NULL OR (${nonblankTextCheck(table.upstreamOid)})`,
    ),
    check(
      "notes_sync_state_conflict_upstream_oid",
      sql`${table.conflictUpstreamOid} IS NULL OR (${nonblankTextCheck(table.conflictUpstreamOid)})`,
    ),
    check(
      "notes_sync_state_issue_code",
      sql`${table.issueCode} IS NULL OR (${nonblankTextCheck(table.issueCode)})`,
    ),
    check(
      "notes_sync_state_issue_since",
      sql`${table.issueSince} IS NULL OR (${timestampCheck(table.issueSince)})`,
    ),
    check("notes_sync_state_updated_at", timestampCheck(table.updatedAt)),
    check(
      "notes_sync_state_issue_consistency",
      sql`(${table.phase} IN ('degraded', 'paused') AND ${table.issueCode} IS NOT NULL AND ${table.issueSince} IS NOT NULL)
        OR (${table.phase} IN ('idle', 'syncing') AND ${table.issueCode} IS NULL AND ${table.issueSince} IS NULL)`,
    ),
    check(
      "notes_sync_state_conflict_oid_consistency",
      sql`(${table.phase} = 'paused' AND ${table.issueCode} = 'conflict' AND ${table.conflictUpstreamOid} IS NOT NULL)
        OR (NOT (${table.phase} = 'paused' AND ${table.issueCode} = 'conflict') AND ${table.conflictUpstreamOid} IS NULL)`,
    ),
  ],
);
