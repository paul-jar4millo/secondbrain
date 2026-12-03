import { createHash } from "node:crypto";
import { z } from "zod";
import type { Database } from "./db.js";
import {
  accountKinds,
  type financeOperations,
  movementKinds,
} from "./schema/finance.js";
import {
  DataError,
  idSchema,
  type Page,
  pagingShape,
  parseInput,
  titleSchema,
} from "./shared.js";

// Amounts are 64-bit integers, so this module reads them with better-sqlite3's
// safe integers instead of the Drizzle query builder, which returns numbers.

export type AccountKind = (typeof accountKinds)[number];
export type MovementKind = (typeof movementKinds)[number];
type Operation = (typeof financeOperations)[number];

export type Account = {
  id: number;
  name: string;
  kind: AccountKind;
  currency: string;
  createdAt: number;
  closedAt: number | null;
};

export type AccountWithBalance = Account & { balanceMinor: string };

export type Movement = {
  id: number;
  kind: MovementKind;
  debitAccountId: number;
  creditAccountId: number;
  currency: string;
  amountMinor: string;
  effectiveOn: string;
  memo: string | null;
  reversesId: number | null;
  createdAt: number;
};

const maxMinor = 9_223_372_036_854_775_807n;
const firstDay = "0000-01-01";
const lastDay = "9999-12-31";

const characters = (value: string) => [...value].length;

const keySchema = z
  .string()
  .refine(
    (key) =>
      key.trim().length > 0 && !key.includes("\0") && characters(key) <= 100,
    "Key must be nonblank and contain at most 100 characters with no null character",
  );
const currencySchema = z
  .string()
  .regex(/^[A-Z]{3}$/, "Currency must be a three-letter uppercase code");
const minorPattern = /^[1-9][0-9]{0,18}$/;
const minorSchema = z
  .string()
  .regex(minorPattern, "Amount must be a positive whole number of minor units")
  .refine(
    (amount) => !minorPattern.test(amount) || BigInt(amount) <= maxMinor,
    "Amount must be a positive whole number of minor units that fits 64 bits",
  );
const daySchema = z.iso.date();
const memoSchema = z
  .string()
  .refine(
    (memo) => !memo.includes("\0") && characters(memo) <= 1000,
    "Memo must contain at most 1000 characters with no null character",
  );

export const createAccountSchema = z.strictObject({
  key: keySchema,
  name: titleSchema,
  kind: z.enum(accountKinds),
  currency: currencySchema,
});

export const closeAccountSchema = z.strictObject({
  key: keySchema,
  accountId: idSchema,
});

const legFields = [
  "debitAccountId",
  "creditAccountId",
  "currency",
  "amountMinor",
] as const;

// MCP tool inputs must be one JSON object schema, so the union of reversal and
// regular movements is one object whose required fields depend on `kind`.
export const recordMovementSchema = z
  .strictObject({
    key: keySchema,
    kind: z.enum(movementKinds),
    reversesId: idSchema.optional(),
    debitAccountId: idSchema.optional(),
    creditAccountId: idSchema.optional(),
    currency: currencySchema.optional(),
    amountMinor: minorSchema.optional(),
    effectiveOn: daySchema,
    memo: memoSchema.optional(),
  })
  .superRefine((input, context) => {
    const reversal = input.kind === "reversal";
    if (reversal !== (input.reversesId !== undefined)) {
      context.addIssue({
        code: "custom",
        path: ["reversesId"],
        message: reversal
          ? "A reversal requires reversesId"
          : "Only a reversal takes reversesId",
      });
    }
    for (const field of legFields) {
      if (reversal !== (input[field] === undefined)) {
        context.addIssue({
          code: "custom",
          path: [field],
          message: reversal
            ? "A reversal takes its accounts and amount from its target"
            : `${field} is required`,
        });
      }
    }
  });

export const listAccountsSchema = z.strictObject({
  ...pagingShape,
  asOf: daySchema.optional(),
});

export const listMovementsSchema = z
  .strictObject({
    ...pagingShape,
    accountId: idSchema.optional(),
    from: daySchema.optional(),
    through: daySchema.optional(),
  })
  .refine(
    ({ from, through }) =>
      from === undefined || through === undefined || from <= through,
    "from must not be later than through",
  );

type AccountRow = {
  id: number;
  name: string;
  kind: AccountKind;
  currency: string;
  created_at: number;
  closed_at: number | null;
};

type MovementRow = {
  id: bigint;
  kind: MovementKind;
  debit_account_id: bigint;
  credit_account_id: bigint;
  currency: string;
  amount_minor: bigint;
  effective_on: string;
  memo: string | null;
  reverses_id: bigint | null;
  created_at: bigint;
};

const accountColumns = "id, name, kind, currency, created_at, closed_at";
const movementColumns = `id, kind, debit_account_id, credit_account_id, currency,
  amount_minor, effective_on, memo, reverses_id, created_at`;

function toAccount(row: AccountRow): Account {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    currency: row.currency,
    createdAt: row.created_at,
    closedAt: row.closed_at,
  };
}

function toMovement(row: MovementRow): Movement {
  return {
    id: Number(row.id),
    kind: row.kind,
    debitAccountId: Number(row.debit_account_id),
    creditAccountId: Number(row.credit_account_id),
    currency: row.currency,
    amountMinor: row.amount_minor.toString(),
    effectiveOn: row.effective_on,
    memo: row.memo,
    reversesId: row.reverses_id === null ? null : Number(row.reverses_id),
    createdAt: Number(row.created_at),
  };
}

function requestHash(operation: Operation, request: Record<string, unknown>) {
  const { key: _key, ...fields } = request;
  const canonical = Object.keys(fields)
    .filter((name) => fields[name] !== undefined)
    .sort()
    .map((name) => [name, fields[name]]);
  return createHash("sha256")
    .update(JSON.stringify([operation, canonical]))
    .digest();
}

/**
 * Runs a write in one immediate transaction that also claims the key and saves
 * the result. A replay returns the saved result without running the write, and
 * a failed write rolls back the claim so the key can be retried.
 */
function idempotent<T>(
  db: Database,
  operation: Operation,
  request: { key: string } & Record<string, unknown>,
  write: () => T,
): T {
  const client = db.$client;
  const hash = requestHash(operation, request);
  return client
    .transaction(() => {
      const saved = client
        .prepare(
          `SELECT request_hash, result FROM finance_idempotency_keys
            WHERE operation = ? AND key = ?`,
        )
        .get(operation, request.key) as
        | { request_hash: Buffer; result: string }
        | undefined;
      if (saved) {
        if (!saved.request_hash.equals(hash)) {
          throw new DataError(
            "CONFLICT",
            "The key was already used for a different request",
          );
        }
        return JSON.parse(saved.result) as T;
      }
      const result = write();
      client
        .prepare(
          `INSERT INTO finance_idempotency_keys
            (operation, key, request_hash, result, created_at)
            VALUES (?, ?, ?, ?, ?)`,
        )
        .run(operation, request.key, hash, JSON.stringify(result), Date.now());
      return result;
    })
    .immediate();
}

function findAccount(db: Database, id: number): Account {
  const row = db.$client
    .prepare(`SELECT ${accountColumns} FROM finance_accounts WHERE id = ?`)
    .get(id) as AccountRow | undefined;
  if (!row) throw new DataError("NOT_FOUND", `Account ${id} was not found`);
  return toAccount(row);
}

function findMovement(db: Database, id: number): Movement {
  const row = db.$client
    .prepare(`SELECT ${movementColumns} FROM finance_movements WHERE id = ?`)
    .safeIntegers(true)
    .get(id) as MovementRow | undefined;
  if (!row) throw new DataError("NOT_FOUND", `Movement ${id} was not found`);
  return toMovement(row);
}

/**
 * `actor` is the role ID of the credential making the change; the MCP layer
 * always passes it. It is stored for attribution and not returned.
 */
export function createAccount(
  db: Database,
  input: unknown,
  actor: string | null = null,
): Account {
  const request = parseInput(createAccountSchema, input);
  return idempotent(db, "create_account", request, () => {
    const { name, kind, currency } = request;
    const taken = db.$client
      .prepare("SELECT 1 FROM finance_accounts WHERE currency = ? AND name = ?")
      .get(currency, name);
    if (taken) {
      throw new DataError(
        "CONFLICT",
        `A ${currency} account with this name already exists`,
      );
    }
    const row = db.$client
      .prepare(
        `INSERT INTO finance_accounts (name, kind, currency, created_at, created_by_role)
          VALUES (?, ?, ?, ?, ?) RETURNING ${accountColumns}`,
      )
      .get(name, kind, currency, Date.now(), actor) as AccountRow;
    return toAccount(row);
  });
}

/** Exact balance over every date, future-dated movements included. */
function lifetimeBalance(db: Database, account: Account): bigint {
  const total = (leg: "debit" | "credit") => {
    let sum = 0n;
    const amounts = db.$client
      .prepare(
        `SELECT amount_minor FROM finance_movements WHERE ${leg}_account_id = ?`,
      )
      .pluck()
      .safeIntegers(true)
      .iterate(account.id);
    for (const amount of amounts) sum += amount as bigint;
    return sum;
  };
  return sign(account.kind, total("debit"), total("credit"));
}

export function closeAccount(
  db: Database,
  input: unknown,
  actor: string | null = null,
): Account {
  const request = parseInput(closeAccountSchema, input);
  return idempotent(db, "close_account", request, () => {
    const account = findAccount(db, request.accountId);
    if (account.closedAt !== null) return account;
    // A closed account rejects every movement, reversals included, so a
    // balance left in it could never be moved out.
    if (lifetimeBalance(db, account) !== 0n) {
      throw new DataError(
        "CONFLICT",
        "Move the balance to another account before closing it",
      );
    }
    const row = db.$client
      .prepare(
        `UPDATE finance_accounts SET closed_at = ?, closed_by_role = ?
          WHERE id = ? AND closed_at IS NULL RETURNING ${accountColumns}`,
      )
      .get(Date.now(), actor, account.id) as AccountRow;
    return toAccount(row);
  });
}

const balanceSheet = (kind: AccountKind) =>
  kind === "asset" || kind === "liability";

// Allowed (debit, credit) account kinds for each movement kind.
const allowedPairs: Record<
  Exclude<MovementKind, "reversal">,
  (debit: AccountKind, credit: AccountKind) => boolean
> = {
  opening: (debit, credit) =>
    (balanceSheet(debit) && credit === "equity") ||
    (debit === "equity" && balanceSheet(credit)),
  // Between assets, between liabilities, or a draw on a liability into an asset.
  transfer: (debit, credit) =>
    (debit === "asset" && credit === "asset") ||
    (debit === "liability" && credit === "liability") ||
    (debit === "asset" && credit === "liability"),
  payment: (debit, credit) => debit === "liability" && credit === "asset",
  income: (debit, credit) => debit === "asset" && credit === "income",
  expense: (debit, credit) => debit === "expense" && balanceSheet(credit),
  refund: (debit, credit) => balanceSheet(debit) && credit === "expense",
};

function assertOpen(...accounts: Account[]) {
  for (const account of accounts) {
    if (account.closedAt !== null) {
      throw new DataError("CONFLICT", `Account ${account.id} is closed`);
    }
  }
}

type Leg = {
  kind: MovementKind;
  debitAccountId: number;
  creditAccountId: number;
  currency: string;
  amountMinor: bigint;
  effectiveOn: string;
  memo: string | null;
  reversesId: number | null;
};

function reversalLeg(
  db: Database,
  reversesId: number,
  effectiveOn: string,
  memo: string | null,
): Leg {
  const target = findMovement(db, reversesId);
  const reversed = db.$client
    .prepare("SELECT id FROM finance_movements WHERE reverses_id = ?")
    .get(target.id);
  if (reversed) {
    throw new DataError(
      "CONFLICT",
      `Movement ${target.id} has already been reversed`,
    );
  }
  if (effectiveOn < target.effectiveOn) {
    throw new DataError(
      "VALIDATION_ERROR",
      "A reversal cannot take effect before the movement it reverses",
    );
  }
  assertOpen(
    findAccount(db, target.debitAccountId),
    findAccount(db, target.creditAccountId),
  );
  return {
    kind: "reversal",
    debitAccountId: target.creditAccountId,
    creditAccountId: target.debitAccountId,
    currency: target.currency,
    amountMinor: BigInt(target.amountMinor),
    effectiveOn,
    memo,
    reversesId: target.id,
  };
}

export function recordMovement(
  db: Database,
  input: unknown,
  actor: string | null = null,
): Movement {
  const request = parseInput(recordMovementSchema, input);
  return idempotent(db, "record_movement", request, () => {
    const memo = request.memo ?? null;
    let leg: Leg;
    if (request.kind === "reversal") {
      leg = reversalLeg(
        db,
        request.reversesId as number,
        request.effectiveOn,
        memo,
      );
    } else {
      const debit = findAccount(db, request.debitAccountId as number);
      const credit = findAccount(db, request.creditAccountId as number);
      if (debit.id === credit.id) {
        throw new DataError(
          "VALIDATION_ERROR",
          "A movement needs two different accounts",
        );
      }
      if (
        debit.currency !== request.currency ||
        credit.currency !== request.currency
      ) {
        throw new DataError(
          "VALIDATION_ERROR",
          "Both accounts must use the movement's currency",
        );
      }
      if (!allowedPairs[request.kind](debit.kind, credit.kind)) {
        throw new DataError(
          "VALIDATION_ERROR",
          `A ${request.kind} cannot debit ${debit.kind} and credit ${credit.kind}`,
        );
      }
      assertOpen(debit, credit);
      leg = {
        kind: request.kind,
        debitAccountId: debit.id,
        creditAccountId: credit.id,
        currency: request.currency as string,
        amountMinor: BigInt(request.amountMinor as string),
        effectiveOn: request.effectiveOn,
        memo,
        reversesId: null,
      };
    }
    const row = db.$client
      .prepare(
        `INSERT INTO finance_movements (kind, debit_account_id, credit_account_id,
          currency, amount_minor, effective_on, memo, reverses_id, created_at,
          created_by_role)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${movementColumns}`,
      )
      .safeIntegers(true)
      .get(
        leg.kind,
        leg.debitAccountId,
        leg.creditAccountId,
        leg.currency,
        leg.amountMinor,
        leg.effectiveOn,
        leg.memo,
        leg.reversesId,
        Date.now(),
        actor,
      ) as MovementRow;
    return toMovement(row);
  });
}

function encodeCursor(parts: unknown[]) {
  return Buffer.from(JSON.stringify(parts)).toString("base64url");
}

/** Decodes a cursor whose first part is the list scope, returning the rest. */
function decodeCursor<T extends unknown[]>(
  cursor: string | undefined,
  scope: string,
  rest: z.ZodType<T>,
): T | undefined {
  if (cursor === undefined) return undefined;
  try {
    const bytes = Buffer.from(cursor, "base64url");
    if (bytes.toString("base64url") === cursor) {
      const parts: unknown = JSON.parse(bytes.toString("utf8"));
      if (Array.isArray(parts) && parts[0] === scope) {
        const parsed = rest.safeParse(parts.slice(1));
        if (parsed.success) return parsed.data;
      }
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  throw new DataError(
    "VALIDATION_ERROR",
    "Cursor must match the requested list and filters",
  );
}

function isIntegerOverflow(error: unknown) {
  return error instanceof Error && error.message === "integer overflow";
}

const sign = (kind: AccountKind, debits: bigint, credits: bigint) =>
  kind === "asset" || kind === "expense" ? debits - credits : credits - debits;

type AccountSumsRow = {
  id: bigint;
  name: string;
  kind: AccountKind;
  currency: string;
  created_at: bigint;
  closed_at: bigint | null;
  debits?: bigint;
  credits?: bigint;
};

export function listAccounts(
  db: Database,
  input: unknown = {},
): Page<AccountWithBalance> {
  const { cursor, limit, asOf } = parseInput(listAccountsSchema, input);
  const scope = JSON.stringify(["finance_accounts", asOf]);
  const after = decodeCursor(cursor, scope, z.tuple([idSchema]))?.[0] ?? 0;
  const through = asOf ?? lastDay;
  const page = `FROM finance_accounts a WHERE a.id > ? ORDER BY a.id LIMIT ?`;
  const sum = (leg: "debit" | "credit") =>
    `(SELECT coalesce(sum(m.amount_minor), 0) FROM finance_movements m
      WHERE m.${leg}_account_id = a.id AND m.effective_on <= ?)`;
  const { pageRows, hasMore } = db.$client.transaction(() => {
    let rows: AccountSumsRow[];
    let pageRows: AccountSumsRow[];
    try {
      rows = db.$client
        .prepare(
          `SELECT a.id, a.name, a.kind, a.currency, a.created_at, a.closed_at,
            ${sum("debit")} AS debits, ${sum("credit")} AS credits ${page}`,
        )
        .safeIntegers(true)
        .all(through, through, after, limit + 1) as AccountSumsRow[];
      pageRows = rows.slice(0, limit);
    } catch (error) {
      if (!isIntegerOverflow(error)) throw error;
      // SQLite's integer SUM stops at 64 bits; add this page's legs exactly here.
      rows = db.$client
        .prepare(`SELECT a.id, a.name, a.kind, a.currency, a.created_at,
            a.closed_at ${page}`)
        .safeIntegers(true)
        .all(after, limit + 1) as AccountSumsRow[];
      pageRows = rows.slice(0, limit);
      const legs = (leg: "debit" | "credit") =>
        db.$client
          .prepare(`SELECT amount_minor FROM finance_movements
            WHERE ${leg}_account_id = ? AND effective_on <= ?`)
          .pluck()
          .safeIntegers(true);
      const debitLegs = legs("debit");
      const creditLegs = legs("credit");
      for (const row of pageRows) {
        row.debits = 0n;
        row.credits = 0n;
        for (const amount of debitLegs.iterate(row.id, through))
          row.debits += amount as bigint;
        for (const amount of creditLegs.iterate(row.id, through))
          row.credits += amount as bigint;
      }
    }
    return { pageRows, hasMore: rows.length > limit };
  })();
  const items = pageRows.map((row) => ({
    ...toAccount({
      ...row,
      id: Number(row.id),
      created_at: Number(row.created_at),
      closed_at: row.closed_at === null ? null : Number(row.closed_at),
    }),
    balanceMinor: sign(
      row.kind,
      row.debits ?? 0n,
      row.credits ?? 0n,
    ).toString(),
  }));
  const last = items.at(-1);
  return {
    items,
    nextCursor: last && hasMore ? encodeCursor([scope, last.id]) : null,
  };
}

export function listMovements(
  db: Database,
  input: unknown = {},
): Page<Movement> {
  const { cursor, limit, accountId, from, through } = parseInput(
    listMovementsSchema,
    input,
  );
  const scope = JSON.stringify(["finance_movements", accountId, from, through]);
  const [afterDay, afterId] = decodeCursor(
    cursor,
    scope,
    z.tuple([daySchema, idSchema]),
  ) ?? ["", 0];
  const range = [from ?? firstDay, through ?? lastDay, afterDay, afterId];
  const filter = `effective_on BETWEEN ? AND ? AND (effective_on, id) > (?, ?)`;
  const order = `ORDER BY effective_on, id LIMIT ?`;
  const statement =
    accountId === undefined
      ? db.$client
          .prepare(`SELECT ${movementColumns} FROM finance_movements
            WHERE ${filter} ${order}`)
          .safeIntegers(true)
      : db.$client
          .prepare(`SELECT * FROM (SELECT ${movementColumns} FROM finance_movements
              WHERE debit_account_id = ? AND ${filter} ${order})
            UNION ALL
            SELECT * FROM (SELECT ${movementColumns} FROM finance_movements
              WHERE credit_account_id = ? AND ${filter} ${order})
            ${order}`)
          .safeIntegers(true);
  const parameters =
    accountId === undefined
      ? [...range, limit + 1]
      : [
          accountId,
          ...range,
          limit + 1,
          accountId,
          ...range,
          limit + 1,
          limit + 1,
        ];
  const rows = (statement.all(...parameters) as MovementRow[]).map(toMovement);
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return {
    items,
    nextCursor:
      last && rows.length > limit
        ? encodeCursor([scope, last.effectiveOn, last.id])
        : null,
  };
}
