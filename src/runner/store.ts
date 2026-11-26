import { and, desc, eq, getTableColumns, gt, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "../server/data/db.js";
import {
  agentRuns,
  runEvents,
  runStatuses,
} from "../server/data/schema/runs.js";
import {
  DataError,
  decodeCursor,
  encodeCursor,
  idSchema,
  pagingShape,
} from "../server/data/shared.js";
import { getTask } from "../server/data/tasks.js";

export const delegateSchema = z.strictObject({
  taskId: idSchema,
  role: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
  startKey: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[^\p{Cc}]+$/u)
    .refine((key) => key.trim().length > 0),
});
export const runGetSchema = z
  .strictObject({ runId: idSchema.optional(), taskId: idSchema.optional() })
  .refine(
    ({ runId, taskId }) => runId === undefined || taskId === undefined,
    "Pass either runId or taskId, not both",
  );
export const runEventsSchema = z.strictObject({
  ...pagingShape,
  runId: idSchema,
});

const {
  startKey: _startKey,
  requestedBy: _requestedBy,
  ...runColumns
} = getTableColumns(agentRuns);
type Run = Omit<typeof agentRuns.$inferSelect, "startKey" | "requestedBy">;
type RunStatus = Run["status"];
type Job = z.infer<typeof delegateSchema>;
type RunDatabase = Pick<Database, "select" | "insert" | "update">;
export const messageLimit = 2048;
const event = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("state"),
    payload: z.strictObject({ status: z.enum(runStatuses) }),
  }),
  z.strictObject({
    kind: z.literal("message"),
    payload: z.strictObject({ text: z.string().max(messageLimit) }),
  }),
  z.strictObject({
    kind: z.literal("tool"),
    payload: z.strictObject({
      name: z.enum([
        "read",
        "edit",
        "delete",
        "move",
        "search",
        "execute",
        "think",
        "fetch",
        "switch_mode",
        "other",
      ]),
      state: z.enum(["pending", "in_progress", "completed", "failed"]),
    }),
  }),
  z.strictObject({
    kind: z.literal("error"),
    payload: z.strictObject({
      code: z.string().max(64),
      message: z.string().max(256),
    }),
  }),
]);
export type RunEvent = z.infer<typeof event>;
export type RunFailure = Extract<RunEvent, { kind: "error" }>["payload"];
export type RunResult = {
  status: Extract<RunStatus, "succeeded" | "failed" | "interrupted">;
  exitCode: number | null;
  failure?: RunFailure;
};

const active = inArray(agentRuns.status, ["starting", "running"]);

export class RunStore {
  constructor(private readonly db: Database) {}

  reserve(job: Job, requestedBy: string, agentRef: () => string) {
    return this.db.transaction(
      (tx) => {
        const previous = tx
          .select(runColumns)
          .from(agentRuns)
          .where(
            and(
              eq(agentRuns.requestedBy, requestedBy),
              eq(agentRuns.startKey, job.startKey),
            ),
          )
          .get();
        if (previous) {
          if (previous.taskId !== job.taskId || previous.roleId !== job.role) {
            throw new DataError(
              "CONFLICT",
              "Start key belongs to a different task or role",
            );
          }
          return { run: previous };
        }
        if (
          tx.select({ id: agentRuns.id }).from(agentRuns).where(active).get()
        ) {
          throw new DataError("BUSY", "The agent slot is occupied");
        }
        const ref = agentRef();
        const task = getTask(tx, { id: job.taskId });
        const run = tx
          .insert(agentRuns)
          .values({
            taskId: job.taskId,
            roleId: job.role,
            requestedBy,
            startKey: job.startKey,
            status: "starting",
            agentRef: ref,
            createdAt: Date.now(),
          })
          .returning(runColumns)
          .get();
        this.append(tx, run.id, {
          kind: "state",
          payload: { status: "starting" },
        });
        return { run, task };
      },
      { behavior: "immediate" },
    );
  }

  get({ runId, taskId }: z.infer<typeof runGetSchema>) {
    const run = this.db
      .select(runColumns)
      .from(agentRuns)
      .where(
        runId !== undefined
          ? eq(agentRuns.id, runId)
          : taskId !== undefined
            ? eq(agentRuns.taskId, taskId)
            : undefined,
      )
      .orderBy(desc(agentRuns.id))
      .get();
    if (!run) throw new DataError("NOT_FOUND", "Agent run was not found");
    return run;
  }

  events({ runId, cursor, limit }: z.infer<typeof runEventsSchema>) {
    const run = this.get({ runId });
    const scope = `run:${runId}`;
    const after = decodeCursor(cursor, scope)?.id ?? 0;
    const rows = this.db
      .select()
      .from(runEvents)
      .where(and(eq(runEvents.runId, runId), gt(runEvents.seq, after)))
      .orderBy(runEvents.seq)
      .limit(limit + 1)
      .all();
    const items = rows.slice(0, limit).map(({ kind, payload, ...row }) => ({
      ...row,
      ...event.parse({ kind, payload }),
    }));
    const position = items.at(-1)?.seq ?? after;
    const mayHaveMore =
      rows.length > limit ||
      run.status === "starting" ||
      run.status === "running";
    return {
      items,
      nextCursor:
        position > 0 && mayHaveMore ? encodeCursor(scope, position) : null,
    };
  }

  started(id: number) {
    this.db.transaction(
      (tx) => {
        tx.update(agentRuns)
          .set({ status: "running", startedAt: Date.now() })
          .where(eq(agentRuns.id, id))
          .run();
        this.append(tx, id, { kind: "state", payload: { status: "running" } });
      },
      { behavior: "immediate" },
    );
  }

  record(id: number, input: RunEvent) {
    this.append(this.db, id, input);
  }

  finish(id: number, result: RunResult) {
    this.db.transaction((tx) => this.finishIn(tx, id, result), {
      behavior: "immediate",
    });
  }

  reconcile(failure: RunFailure) {
    return this.db.transaction(
      (tx) => {
        const run = tx
          .select({ id: agentRuns.id })
          .from(agentRuns)
          .where(active)
          .get();
        if (!run) return false;
        this.finishIn(tx, run.id, {
          status: "interrupted",
          exitCode: null,
          failure,
        });
        return true;
      },
      { behavior: "immediate" },
    );
  }

  lastFailure() {
    const run = this.db
      .select({ id: agentRuns.id, code: agentRuns.errorCode })
      .from(agentRuns)
      .where(inArray(agentRuns.status, ["succeeded", "failed", "interrupted"]))
      .orderBy(desc(agentRuns.id))
      .get();
    if (run?.code) {
      const row = this.db
        .select({ payload: runEvents.payload })
        .from(runEvents)
        .where(and(eq(runEvents.runId, run.id), eq(runEvents.kind, "error")))
        .orderBy(desc(runEvents.seq))
        .get();
      const parsed = event.safeParse({ kind: "error", payload: row?.payload });
      if (parsed.success && parsed.data.kind === "error")
        return parsed.data.payload;
    }
  }

  private finishIn(
    db: RunDatabase,
    id: number,
    { status, exitCode, failure }: RunResult,
  ) {
    db.update(agentRuns)
      .set({
        status,
        finishedAt: Date.now(),
        exitCode,
        errorCode: failure?.code ?? null,
      })
      .where(eq(agentRuns.id, id))
      .run();
    if (failure) this.append(db, id, { kind: "error", payload: failure });
    this.append(db, id, { kind: "state", payload: { status } });
  }

  private append(db: RunDatabase, id: number, input: RunEvent) {
    const { kind, payload } = event.parse(input);
    const seq = db
      .select({ seq: sql<number>`coalesce(max(${runEvents.seq}), 0) + 1` })
      .from(runEvents)
      .where(eq(runEvents.runId, id));
    db.insert(runEvents)
      .values({ runId: id, seq: sql`(${seq})`, at: Date.now(), kind, payload })
      .run();
  }
}
