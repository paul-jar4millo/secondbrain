import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";
import { nonblankTextCheck, textCheck, timestampCheck } from "./constraints.js";

export const proposalKinds = ["decision", "principle", "note", "move"] as const;
export const proposalStatuses = ["pending", "applied", "rejected"] as const;

export type ProposalStatus = (typeof proposalStatuses)[number];

/**
 * A change to a note, or a move of one (ADR-0020), that an agent proposed and only the owner can apply
 * (#62). Rows are never deleted: a rejected proposal keeps its reason for
 * audit. The note itself lives in Git; `commit_oid` links an applied row to
 * the commit whose `Proposal-Id` trailer names it.
 */
export const proposals = sqliteTable(
  "proposals",
  {
    /** Random UUID: it stays unique even if the database is restored. */
    id: text().primaryKey(),
    kind: text({ enum: proposalKinds }).notNull(),
    /** Where the note is now: the path to change, or the destination of a move. */
    path: text().notNull(),
    /** The source of a `move` (ADR-0020); null for every other kind. */
    fromPath: text("from_path"),
    markdown: text().notNull(),
    /** The owner's edited text, saved before the approval commit (#63). */
    appliedMarkdown: text("applied_markdown"),
    /** The note revision the change was made against; null creates it. */
    baseRevision: text("base_revision"),
    status: text({ enum: proposalStatuses }).notNull(),
    /** The proposing credential's role and Git author. */
    actor: text().notNull(),
    authorName: text("author_name").notNull(),
    authorEmail: text("author_email").notNull(),
    /** Where the proposal came from, in the agent's words. */
    source: text(),
    createdAt: integer("created_at").notNull(),
    decidedAt: integer("decided_at"),
    decidedBy: text("decided_by"),
    /** Where the decision was made, such as `cli`; null when unknown. */
    decidedVia: text("decided_via"),
    /** Why the owner rejected it. */
    reason: text(),
    commitOid: text("commit_oid"),
  },
  (table) => [
    check(
      "proposals_kind",
      sql`${table.kind} IN ('decision', 'principle', 'note', 'move')`,
    ),
    check(
      "proposals_from_path",
      sql`(${table.kind} = 'move') = (${table.fromPath} IS NOT NULL AND ${nonblankTextCheck(table.fromPath)})`,
    ),
    check(
      "proposals_status",
      sql`${table.status} IN ('pending', 'applied', 'rejected')`,
    ),
    check("proposals_id", nonblankTextCheck(table.id)),
    check("proposals_path", nonblankTextCheck(table.path)),
    check("proposals_markdown", textCheck(table.markdown)),
    check("proposals_actor", nonblankTextCheck(table.actor)),
    check("proposals_created_at", timestampCheck(table.createdAt)),
    check(
      "proposals_decided_via",
      sql`${table.decidedVia} IS NULL OR ${nonblankTextCheck(table.decidedVia)}`,
    ),
    check(
      "proposals_decision",
      sql`(${table.status} = 'pending' AND ${table.decidedAt} IS NULL)
        OR (${table.status} <> 'pending' AND ${table.decidedAt} IS NOT NULL
          AND ${nonblankTextCheck(table.decidedBy)})`,
    ),
    check(
      "proposals_reason",
      sql`${table.status} <> 'rejected' OR ${nonblankTextCheck(table.reason)}`,
    ),
    index("proposals_status_created_idx").on(table.status, table.createdAt),
  ],
);
