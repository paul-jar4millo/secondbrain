import { sql } from "drizzle-orm";
import {
  type AnySQLiteColumn,
  blob,
  check,
  foreignKey,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  unique,
} from "drizzle-orm/sqlite-core";
import {
  dayCheck,
  nonblankTextCheck,
  positiveSafeIntegerCheck,
  textCheck,
  timestampCheck,
  titleCheck,
} from "./constraints.js";

export const accountKinds = [
  "asset",
  "liability",
  "income",
  "expense",
  "equity",
] as const;

export const movementKinds = [
  "opening",
  "transfer",
  "payment",
  "income",
  "expense",
  "refund",
  "reversal",
] as const;

export const financeOperations = [
  "create_account",
  "close_account",
  "record_movement",
] as const;

const currencyCheck = (column: AnySQLiteColumn) =>
  sql`typeof(${column}) = 'text' AND length(${column}) = 3
    AND ${column} GLOB '[A-Z][A-Z][A-Z]'`;

export const financeAccounts = sqliteTable(
  "finance_accounts",
  {
    id: integer().primaryKey(),
    name: text().notNull(),
    kind: text({ enum: accountKinds }).notNull(),
    currency: text().notNull(),
    createdAt: integer("created_at").notNull(),
    closedAt: integer("closed_at"),
  },
  (table) => [
    check("finance_accounts_id", positiveSafeIntegerCheck(table.id)),
    check("finance_accounts_name", titleCheck(table.name)),
    check(
      "finance_accounts_kind",
      sql`${table.kind} IN ('asset', 'liability', 'income', 'expense', 'equity')`,
    ),
    check("finance_accounts_currency", currencyCheck(table.currency)),
    check("finance_accounts_created_at", timestampCheck(table.createdAt)),
    check(
      "finance_accounts_closed_at",
      sql`${table.closedAt} IS NULL OR (${timestampCheck(table.closedAt)})`,
    ),
    unique("finance_accounts_currency_name").on(table.currency, table.name),
    // Target of the movements' composite keys, which pin each leg's currency.
    unique("finance_accounts_id_currency").on(table.id, table.currency),
  ],
);

export const financeMovements = sqliteTable(
  "finance_movements",
  {
    id: integer().primaryKey(),
    kind: text({ enum: movementKinds }).notNull(),
    debitAccountId: integer("debit_account_id").notNull(),
    creditAccountId: integer("credit_account_id").notNull(),
    currency: text().notNull(),
    amountMinor: integer("amount_minor").notNull(),
    effectiveOn: text("effective_on").notNull(),
    memo: text(),
    reversesId: integer("reverses_id")
      .unique()
      .references((): AnySQLiteColumn => financeMovements.id, {
        onDelete: "restrict",
      }),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    check("finance_movements_id", positiveSafeIntegerCheck(table.id)),
    check(
      "finance_movements_kind",
      sql`${table.kind} IN ('opening', 'transfer', 'payment', 'income', 'expense', 'refund', 'reversal')`,
    ),
    check(
      "finance_movements_legs",
      sql`typeof(${table.amountMinor}) = 'integer' AND ${table.amountMinor} > 0
    AND ${table.debitAccountId} <> ${table.creditAccountId}`,
    ),
    check("finance_movements_currency", currencyCheck(table.currency)),
    check("finance_movements_effective_on", dayCheck(table.effectiveOn)),
    check(
      "finance_movements_memo",
      sql`${table.memo} IS NULL OR (${textCheck(table.memo)}
    AND instr(${table.memo}, char(0)) = 0 AND length(${table.memo}) <= 1000)`,
    ),
    check(
      "finance_movements_reverses_id",
      sql`(${table.kind} = 'reversal' AND ${table.reversesId} IS NOT NULL
    AND ${table.reversesId} <> ${table.id})
    OR (${table.kind} <> 'reversal' AND ${table.reversesId} IS NULL)`,
    ),
    check("finance_movements_created_at", timestampCheck(table.createdAt)),
    foreignKey({
      name: "finance_movements_debit_account",
      columns: [table.debitAccountId, table.currency],
      foreignColumns: [financeAccounts.id, financeAccounts.currency],
    }).onDelete("restrict"),
    foreignKey({
      name: "finance_movements_credit_account",
      columns: [table.creditAccountId, table.currency],
      foreignColumns: [financeAccounts.id, financeAccounts.currency],
    }).onDelete("restrict"),
    index("finance_movements_debit_effective_on_id").on(
      table.debitAccountId,
      table.effectiveOn,
      table.id,
    ),
    index("finance_movements_credit_effective_on_id").on(
      table.creditAccountId,
      table.effectiveOn,
      table.id,
    ),
    index("finance_movements_effective_on_id").on(table.effectiveOn, table.id),
  ],
);

export const financeIdempotencyKeys = sqliteTable(
  "finance_idempotency_keys",
  {
    operation: text({ enum: financeOperations }).notNull(),
    key: text().notNull(),
    requestHash: blob("request_hash", { mode: "buffer" }).notNull(),
    result: text().notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.operation, table.key] }),
    check(
      "finance_idempotency_keys_operation",
      sql`${table.operation} IN ('create_account', 'close_account', 'record_movement')`,
    ),
    check(
      "finance_idempotency_keys_key",
      sql`${nonblankTextCheck(table.key)} AND length(${table.key}) <= 100`,
    ),
    check(
      "finance_idempotency_keys_request_hash",
      sql`typeof(${table.requestHash}) = 'blob' AND length(${table.requestHash}) = 32`,
    ),
    check(
      "finance_idempotency_keys_result",
      sql`typeof(${table.result}) = 'text' AND json_valid(${table.result})`,
    ),
    check(
      "finance_idempotency_keys_created_at",
      timestampCheck(table.createdAt),
    ),
  ],
);

export const financeImportState = sqliteTable(
  "finance_import_state",
  {
    id: integer().primaryKey(),
    snapshotDigest: text("snapshot_digest").notNull(),
    activeRecordsImported: integer("active_records_imported", {
      mode: "boolean",
    })
      .notNull()
      .default(false),
  },
  (table) => [check("finance_import_state_singleton", sql`${table.id} = 1`)],
);
