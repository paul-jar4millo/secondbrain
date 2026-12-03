import { and, asc, eq, gt, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "./db.js";
import { recordMovement, recordMovementSchema } from "./finance.js";
import { activeFinanceRecords } from "./schema/active-finance.js";
import { financeAccounts } from "./schema/finance.js";
import {
  DataError,
  decodeCursor,
  idSchema,
  makePage,
  pagingShape,
  parseInput,
  titleSchema,
} from "./shared.js";

const kinds = ["installment", "recurring", "pending"] as const;
const minorPattern = /^(0|[1-9][0-9]{0,18})$/;
const minor = z
  .string()
  .regex(minorPattern)
  .refine(
    (value) =>
      !minorPattern.test(value) || BigInt(value) <= 9223372036854775807n,
  );
const positiveMinor = recordMovementSchema.shape.amountMinor.unwrap();
const pendingMovementSchema = z
  .strictObject({
    kind: z.enum([
      "opening",
      "transfer",
      "payment",
      "income",
      "expense",
      "refund",
    ]),
    debitAccountId: idSchema,
    creditAccountId: idSchema.optional(),
    currency: recordMovementSchema.shape.currency.unwrap(),
    amountMinor: positiveMinor,
    effectiveOn: recordMovementSchema.shape.effectiveOn,
    memo: recordMovementSchema.shape.memo,
  })
  .refine(
    (value) => value.kind === "payment" || value.creditAccountId !== undefined,
    "Credit account is required",
  );
export const activeFinanceRecordSchema = z.discriminatedUnion("kind", [
  z
    .strictObject({
      kind: z.literal("installment"),
      label: titleSchema,
      accountId: idSchema.optional(),
      months: z.int().positive(),
      paid: z.int().nonnegative(),
      monthlyMinor: positiveMinor,
      remainingMinor: minor.optional(),
      originalMinor: minor.optional(),
      estimated: z.boolean().optional(),
    })
    .refine(
      (value) => value.paid <= value.months,
      "Paid installments cannot exceed term",
    ),
  z.strictObject({
    kind: z.literal("recurring"),
    label: titleSchema,
    accountId: idSchema.optional(),
    amountMinor: positiveMinor,
    dayOfMonth: z.int().min(1).max(31).optional(),
    dueOn: z.iso.date().optional(),
    recurrence: titleSchema.optional(),
    note: z.string().max(1000).optional(),
  }),
  z.strictObject({
    kind: z.literal("pending"),
    label: titleSchema,
    movement: pendingMovementSchema,
  }),
]);

export const saveActiveFinanceSchema = z
  .strictObject({
    id: idSchema.optional(),
    expectedRevision: idSchema.optional(),
    record: activeFinanceRecordSchema,
  })
  .refine(
    (value) =>
      (value.id === undefined) === (value.expectedRevision === undefined),
    "Supply id and expectedRevision together when editing",
  );
export const activeFinanceRevisionSchema = z.strictObject({
  id: idSchema,
  expectedRevision: idSchema,
});
export const listActiveFinanceSchema = z.strictObject({
  ...pagingShape,
  kind: z.enum(kinds).optional(),
  includeInactive: z.boolean().default(false),
});

export type ActiveFinanceRecord = z.infer<typeof activeFinanceRecordSchema>;

type Row = typeof activeFinanceRecords.$inferSelect;
function view(row: Row) {
  // Attribution columns are for audit, not part of the tool output.
  const { createdByRole: _created, updatedByRole: _updated, ...rest } = row;
  return { ...rest, record: activeFinanceRecordSchema.parse(row.record) };
}

function getRecord(db: Database, id: number) {
  const row = db
    .select()
    .from(activeFinanceRecords)
    .where(eq(activeFinanceRecords.id, id))
    .get();
  if (!row) throw new DataError("NOT_FOUND", "Finance record was not found");
  return view(row);
}

function assertEditable(
  row: Pick<Row, "revision" | "archived" | "movementId">,
  expectedRevision: number,
) {
  if (
    row.revision !== expectedRevision ||
    row.archived ||
    row.movementId !== null
  ) {
    throw new DataError("CONFLICT", "Finance record changed or is inactive");
  }
}

export function listActiveFinance(db: Database, raw: unknown) {
  const input = parseInput(listActiveFinanceSchema, raw);
  const scope = JSON.stringify([
    "active-finance",
    input.kind,
    input.includeInactive,
  ]);
  const cursor = decodeCursor(input.cursor, scope);
  const rows = db
    .select()
    .from(activeFinanceRecords)
    .where(
      and(
        cursor && gt(activeFinanceRecords.id, cursor.id),
        input.kind &&
          sql`json_extract(${activeFinanceRecords.record}, '$.kind') = ${input.kind}`,
        input.includeInactive
          ? undefined
          : and(
              eq(activeFinanceRecords.archived, false),
              isNull(activeFinanceRecords.movementId),
              sql`(json_extract(${activeFinanceRecords.record}, '$.kind') != 'installment'
                OR json_extract(${activeFinanceRecords.record}, '$.paid') < json_extract(${activeFinanceRecords.record}, '$.months'))`,
            ),
      ),
    )
    .orderBy(asc(activeFinanceRecords.id))
    .limit(input.limit + 1)
    .all();
  return makePage(rows.map(view), input.limit, scope);
}

export function saveActiveFinance(
  db: Database,
  raw: unknown,
  actor: string | null = null,
) {
  const { id, expectedRevision, record } = parseInput(
    saveActiveFinanceSchema,
    raw,
  );
  return db.$client
    .transaction(() => {
      if (
        record.kind !== "pending" &&
        record.accountId !== undefined &&
        !db
          .select({ id: financeAccounts.id })
          .from(financeAccounts)
          .where(eq(financeAccounts.id, record.accountId))
          .get()
      ) {
        throw new DataError("NOT_FOUND", "Finance account was not found");
      }
      if (id === undefined) {
        return view(
          db
            .insert(activeFinanceRecords)
            .values({ record, createdByRole: actor, updatedByRole: actor })
            .returning()
            .get(),
        );
      }
      const row = getRecord(db, id);
      assertEditable(row, expectedRevision as number);
      if (row.record.kind !== record.kind)
        throw new DataError(
          "VALIDATION_ERROR",
          "Finance record kind cannot change",
        );
      return view(
        db
          .update(activeFinanceRecords)
          .set({ record, revision: row.revision + 1, updatedByRole: actor })
          .where(eq(activeFinanceRecords.id, id))
          .returning()
          .get(),
      );
    })
    .immediate();
}

export function archiveActiveFinance(
  db: Database,
  raw: unknown,
  actor: string | null = null,
) {
  const { id, expectedRevision } = parseInput(activeFinanceRevisionSchema, raw);
  return db.$client
    .transaction(() => {
      const row = getRecord(db, id);
      if (row.archived && row.revision === expectedRevision + 1) return row;
      assertEditable(row, expectedRevision);
      return view(
        db
          .update(activeFinanceRecords)
          .set({
            archived: true,
            revision: row.revision + 1,
            updatedByRole: actor,
          })
          .where(eq(activeFinanceRecords.id, id))
          .returning()
          .get(),
      );
    })
    .immediate();
}

export function settlePendingFinance(
  db: Database,
  raw: unknown,
  actor: string | null = null,
) {
  const { id, expectedRevision } = parseInput(activeFinanceRevisionSchema, raw);
  return db.$client
    .transaction(() => {
      const row = getRecord(db, id);
      if (row.record.kind !== "pending")
        throw new DataError(
          "VALIDATION_ERROR",
          "Only a pending movement can be settled",
        );
      if (row.movementId !== null && row.revision === expectedRevision + 1)
        return row;
      assertEditable(row, expectedRevision);
      if (row.record.movement.creditAccountId === undefined) {
        throw new DataError(
          "VALIDATION_ERROR",
          "Set the funding account on this pending payment before settling it",
        );
      }
      const movement = recordMovement(
        db,
        { ...row.record.movement, key: `pending-finance:${id}` },
        actor,
      );
      return view(
        db
          .update(activeFinanceRecords)
          .set({
            movementId: movement.id,
            revision: row.revision + 1,
            updatedByRole: actor,
          })
          .where(eq(activeFinanceRecords.id, id))
          .returning()
          .get(),
      );
    })
    .immediate();
}
