import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import {
  nonblankTextCheck,
  positiveSafeIntegerCheck,
  timestampCheck,
} from "./constraints.js";
import { tasks } from "./tasks.js";

export const runStatuses = [
  "starting",
  "running",
  "succeeded",
  "failed",
  "interrupted",
] as const;
export const eventKinds = ["state", "message", "tool", "error"] as const;

export const agentRuns = sqliteTable(
  "agent_runs",
  {
    id: integer().primaryKey(),
    taskId: integer("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "restrict" }),
    roleId: text("role_id").notNull(),
    requestedBy: text("requested_by").notNull(),
    startKey: text("start_key").notNull(),
    agentRef: text("agent_ref").notNull(),
    status: text({ enum: runStatuses }).notNull(),
    createdAt: integer("created_at").notNull(),
    startedAt: integer("started_at"),
    finishedAt: integer("finished_at"),
    exitCode: integer("exit_code"),
    errorCode: text("error_code"),
  },
  (table) => [
    uniqueIndex("agent_runs_active_slot")
      .on(sql`(1)`)
      .where(sql`${table.status} IN ('starting', 'running')`),
    uniqueIndex("agent_runs_start_key").on(table.requestedBy, table.startKey),
    index("agent_runs_task_id_id").on(table.taskId, table.id),
    check("agent_runs_id", positiveSafeIntegerCheck(table.id)),
    check("agent_runs_role_id", nonblankTextCheck(table.roleId)),
    check("agent_runs_requested_by", nonblankTextCheck(table.requestedBy)),
    check("agent_runs_start_key_text", nonblankTextCheck(table.startKey)),
    check("agent_runs_agent_ref", nonblankTextCheck(table.agentRef)),
    check("agent_runs_created_at", timestampCheck(table.createdAt)),
    check(
      "agent_runs_started_at",
      sql`${table.startedAt} IS NULL OR (${timestampCheck(table.startedAt)})`,
    ),
    check(
      "agent_runs_finished_at",
      sql`${table.finishedAt} IS NULL OR (${timestampCheck(table.finishedAt)})`,
    ),
    check(
      "agent_runs_status",
      sql`(
    (${table.status} = 'starting' AND ${table.startedAt} IS NULL AND ${table.finishedAt} IS NULL)
    OR (${table.status} = 'running' AND ${table.startedAt} IS NOT NULL AND ${table.finishedAt} IS NULL)
    OR (${table.status} IN ('succeeded', 'failed', 'interrupted') AND ${table.finishedAt} IS NOT NULL)
  )`,
    ),
  ],
);

export const runEvents = sqliteTable(
  "run_events",
  {
    runId: integer("run_id")
      .notNull()
      .references(() => agentRuns.id, { onDelete: "restrict" }),
    seq: integer().notNull(),
    at: integer().notNull(),
    kind: text({ enum: eventKinds }).notNull(),
    payload: text({ mode: "json" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.runId, table.seq] }),
    check("run_events_seq", positiveSafeIntegerCheck(table.seq)),
    check("run_events_at", timestampCheck(table.at)),
    check(
      "run_events_kind",
      sql`${table.kind} IN ('state', 'message', 'tool', 'error')`,
    ),
    check(
      "run_events_payload",
      sql`json_valid(${table.payload}) AND json_type(${table.payload}) = 'object'`,
    ),
  ],
);
