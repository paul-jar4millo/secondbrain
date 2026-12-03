import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { type Database, openDatabase } from "../../src/server/data/db.js";
import {
  type AccountKind,
  closeAccount,
  createAccount,
  listAccounts,
  listMovements,
  type Movement,
  recordMovement,
} from "../../src/server/data/finance.js";
import { DataError } from "../../src/server/data/shared.js";

let directory: string;
let filename: string;
let db: Database;
let keys = 0;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "secondbrain-finance-"));
  filename = join(directory, "test.sqlite");
  db = openDatabase(filename);
});

afterEach(() => {
  vi.restoreAllMocks();
  db?.$client.close();
  rmSync(directory, { recursive: true, force: true });
});

const key = () => `key-${++keys}`;

function account(name: string, kind: AccountKind, currency = "EUR") {
  return createAccount(db, { key: key(), name, kind, currency });
}

function move(
  kind: Exclude<Movement["kind"], "reversal">,
  debitAccountId: number,
  creditAccountId: number,
  amountMinor: string,
  effectiveOn = "2026-01-01",
  currency = "EUR",
) {
  return recordMovement(db, {
    key: key(),
    kind,
    debitAccountId,
    creditAccountId,
    currency,
    amountMinor,
    effectiveOn,
  });
}

function reverse(reversesId: number, effectiveOn: string) {
  return recordMovement(db, {
    key: key(),
    kind: "reversal",
    reversesId,
    effectiveOn,
  });
}

function balances(asOf?: string) {
  const { items } = listAccounts(db, asOf === undefined ? {} : { asOf });
  return Object.fromEntries(
    items.map((item) => [item.name, item.balanceMinor]),
  );
}

function expectError(write: () => unknown, code: DataError["code"]) {
  try {
    write();
  } catch (error) {
    expect(error).toBeInstanceOf(DataError);
    expect((error as DataError).code).toBe(code);
    return error as DataError;
  }
  throw new Error("Expected the write to fail");
}

function rowCount(table: string) {
  return db.$client.prepare(`SELECT count(*) FROM ${table}`).pluck().get();
}

test("signed openings set asset and liability balances in either direction", () => {
  const equity = account("Opening equity", "equity");
  const checking = account("Checking", "asset");
  const overdrawn = account("Overdrawn", "asset");
  const card = account("Card", "liability");
  const overpaid = account("Overpaid card", "liability");
  move("opening", checking.id, equity.id, "150000");
  move("opening", equity.id, overdrawn.id, "2500");
  move("opening", equity.id, card.id, "40000");
  move("opening", overpaid.id, equity.id, "1200");
  expect(balances()).toEqual({
    "Opening equity": "108700",
    Checking: "150000",
    Overdrawn: "-2500",
    Card: "40000",
    "Overpaid card": "-1200",
  });
  const income = account("Salary", "income");
  expectError(
    () => move("opening", checking.id, income.id, "1"),
    "VALIDATION_ERROR",
  );
  expectError(
    () => move("opening", checking.id, card.id, "1"),
    "VALIDATION_ERROR",
  );
});

describe("movement kinds", () => {
  let checking: number;
  let savings: number;
  let card: number;
  let loan: number;
  let salary: number;
  let food: number;

  beforeEach(() => {
    checking = account("Checking", "asset").id;
    savings = account("Savings", "asset").id;
    card = account("Card", "liability").id;
    loan = account("Loan", "liability").id;
    salary = account("Salary", "income").id;
    food = account("Food", "expense").id;
  });

  test("transfers move between assets, between liabilities and from a liability into an asset", () => {
    move("transfer", savings, checking, "1000");
    move("transfer", card, loan, "300");
    move("transfer", checking, card, "200");
    expect(balances()).toMatchObject({
      Checking: "-800",
      Savings: "1000",
      Card: "-100",
      Loan: "300",
    });
    for (const [debit, credit] of [
      [card, checking],
      [checking, salary],
      [food, checking],
    ] as const) {
      expectError(
        () => move("transfer", debit, credit, "1"),
        "VALIDATION_ERROR",
      );
    }
  });

  test("income, expense, refund and payment follow the sign conventions", () => {
    move("income", checking, salary, "300000");
    move("expense", food, checking, "4500");
    move("expense", food, card, "2000");
    move("refund", card, food, "500");
    move("refund", checking, food, "250");
    move("payment", card, checking, "1500");
    expect(balances()).toEqual({
      Checking: "294250",
      Savings: "0",
      Card: "0",
      Loan: "0",
      Salary: "300000",
      Food: "5750",
    });
    const rejected = [
      ["income", salary, checking],
      ["income", card, salary],
      ["expense", checking, food],
      ["expense", food, salary],
      ["refund", food, checking],
      ["payment", checking, card],
      ["payment", card, loan],
    ] as const;
    for (const [kind, debit, credit] of rejected) {
      expectError(() => move(kind, debit, credit, "1"), "VALIDATION_ERROR");
    }
    expectError(
      () => move("transfer", checking, checking, "1"),
      "VALIDATION_ERROR",
    );
    expectError(() => move("transfer", checking, 999, "1"), "NOT_FOUND");
  });

  test("rejects fractional, zero, signed and oversized minor units", () => {
    for (const amountMinor of [
      "12.50",
      "1e3",
      "0",
      "-5",
      "007",
      " 5",
      "9223372036854775808",
    ]) {
      expectError(
        () => move("income", checking, salary, amountMinor),
        "VALIDATION_ERROR",
      );
    }
    expectError(
      () =>
        recordMovement(db, {
          key: key(),
          kind: "income",
          debitAccountId: checking,
          creditAccountId: salary,
          currency: "EUR",
          amountMinor: 1250,
          effectiveOn: "2026-01-01",
        }),
      "VALIDATION_ERROR",
    );
    expect(
      move("income", checking, salary, "9223372036854775807").amountMinor,
    ).toBe("9223372036854775807");
  });

  test("rejects movements across currencies", () => {
    const dollars = account("Dollars", "asset", "USD").id;
    expectError(
      () => move("transfer", dollars, checking, "100"),
      "VALIDATION_ERROR",
    );
    expectError(
      () => move("transfer", savings, checking, "100", "2026-01-01", "USD"),
      "VALIDATION_ERROR",
    );
    expect(() =>
      db.$client
        .prepare(
          `INSERT INTO finance_movements (kind, debit_account_id, credit_account_id,
            currency, amount_minor, effective_on, created_at)
            VALUES ('transfer', ?, ?, 'EUR', 100, '2026-01-01', 1)`,
        )
        .run(dollars, checking),
    ).toThrow("FOREIGN KEY constraint failed");
    expect(rowCount("finance_movements")).toBe(0);
  });

  test("reverses a movement, corrects a mistaken reversal, and reverses a correction on a later date", () => {
    const original = move("expense", food, checking, "4000", "2026-03-01");
    expectError(() => reverse(original.id, "2026-02-28"), "VALIDATION_ERROR");
    const reversal = reverse(original.id, "2026-03-10");
    expect(reversal).toMatchObject({
      kind: "reversal",
      debitAccountId: checking,
      creditAccountId: food,
      currency: "EUR",
      amountMinor: "4000",
      reversesId: original.id,
    });
    expectError(() => reverse(original.id, "2026-03-10"), "CONFLICT");
    expect(balances("2026-03-09")).toMatchObject({ Checking: "-4000" });
    expect(balances("2026-03-10")).toMatchObject({ Checking: "0", Food: "0" });

    expectError(() => reverse(reversal.id, "2026-03-09"), "VALIDATION_ERROR");
    const correction = reverse(reversal.id, "2026-03-10");
    expect(correction).toMatchObject({
      debitAccountId: food,
      creditAccountId: checking,
      reversesId: reversal.id,
    });
    expect(balances("2026-03-10")).toMatchObject({
      Checking: "-4000",
      Food: "4000",
    });
    expectError(() => reverse(correction.id, "2026-03-09"), "VALIDATION_ERROR");
    const laterReversal = reverse(correction.id, "2026-03-20");
    expect(laterReversal).toMatchObject({
      debitAccountId: checking,
      creditAccountId: food,
      reversesId: correction.id,
      effectiveOn: "2026-03-20",
    });
    expect(balances("2026-03-19")).toMatchObject({
      Checking: "-4000",
      Food: "4000",
    });
    expect(balances("2026-03-20")).toMatchObject({ Checking: "0", Food: "0" });
    expect(balances()).toMatchObject({ Checking: "0", Food: "0" });
    expectError(() => reverse(999, "2026-03-10"), "NOT_FOUND");
    expectError(
      () =>
        recordMovement(db, {
          key: key(),
          kind: "reversal",
          reversesId: original.id,
          amountMinor: "1",
          effectiveOn: "2026-03-10",
        }),
      "VALIDATION_ERROR",
    );
  });

  test("closed accounts keep their history and reject new and backdated movements", () => {
    const deposit = move("income", savings, salary, "700", "2026-01-05");
    move("transfer", checking, savings, "700", "2026-02-01");
    const request = { key: "close-savings", accountId: savings };
    const closed = closeAccount(db, request);
    expect(closed.closedAt).toEqual(expect.any(Number));
    expect(closeAccount(db, request)).toEqual(closed);
    expect(
      closeAccount(db, { key: "close-again", accountId: savings }),
    ).toEqual(closed);
    expectError(() => move("transfer", checking, savings, "1"), "CONFLICT");
    expectError(
      () => move("transfer", savings, checking, "1", "2025-01-01"),
      "CONFLICT",
    );
    expectError(() => reverse(deposit.id, "2026-03-01"), "CONFLICT");
    expectError(
      () => closeAccount(db, { key: key(), accountId: 999 }),
      "NOT_FOUND",
    );
    expect(balances()).toMatchObject({ Savings: "0", Checking: "700" });
    expect(listMovements(db, { accountId: savings }).items).toHaveLength(2);
  });

  test("an account with a balance cannot be closed, including future-dated movements", () => {
    move("income", savings, salary, "700", "2026-01-05");
    expectError(
      () => closeAccount(db, { key: "close-funded", accountId: savings }),
      "CONFLICT",
    );
    // The failed close leaves the account open and the key free to retry.
    move("transfer", checking, savings, "700", "2026-02-01");
    move("income", savings, salary, "50", "2099-01-01");
    expectError(
      () => closeAccount(db, { key: "close-funded", accountId: savings }),
      "CONFLICT",
    );
    move("transfer", checking, savings, "50", "2099-01-01");
    expect(
      closeAccount(db, { key: "close-funded", accountId: savings }).closedAt,
    ).toEqual(expect.any(Number));
  });
});

test("balances are exact through asOf inclusive, beyond 64-bit sums", () => {
  const equity = account("Equity", "equity");
  const vault = account("Vault", "asset");
  const big = "5000000000000000000";
  move("opening", vault.id, equity.id, big, "2026-01-01");
  move("opening", vault.id, equity.id, big, "2026-01-02");
  move("opening", equity.id, vault.id, "1", "2026-01-03");
  expect(balances("2025-12-31")).toEqual({ Equity: "0", Vault: "0" });
  expect(balances("2026-01-01")).toEqual({ Equity: big, Vault: big });
  expect(balances("2026-01-02")).toEqual({
    Equity: "10000000000000000000",
    Vault: "10000000000000000000",
  });
  expect(balances()).toEqual({
    Equity: "9999999999999999999",
    Vault: "9999999999999999999",
  });

  // Overflow fallback runs inside one read transaction and only sums the page.
  const summedIds: bigint[] = [];
  const inTransactions: boolean[] = [];
  const originalPrepare = db.$client.prepare.bind(db.$client);
  const spy = vi.spyOn(db.$client, "prepare").mockImplementation((source) => {
    const stmt = originalPrepare(source);
    if (source.includes("SELECT amount_minor FROM finance_movements")) {
      const originalIterate = stmt.iterate.bind(stmt);
      vi.spyOn(stmt, "iterate").mockImplementation((...args) => {
        inTransactions.push(db.$client.inTransaction);
        summedIds.push(args[0] as bigint);
        return originalIterate(...args);
      });
    }
    return stmt;
  });
  const firstPage = listAccounts(db, { limit: 1 });
  spy.mockRestore();
  expect(firstPage.items).toEqual([
    expect.objectContaining({
      id: equity.id,
      name: "Equity",
      balanceMinor: "9999999999999999999",
    }),
  ]);
  expect(firstPage.nextCursor).toEqual(expect.any(String));
  expect(inTransactions).toEqual([true, true]);
  expect(summedIds).toEqual([BigInt(equity.id), BigInt(equity.id)]);
});

test("pages accounts by ID and movements by effective date and ID with bound cursors", () => {
  const equity = account("Equity", "equity");
  const cash = account("Cash", "asset");
  const bank = account("Bank", "asset");
  const days = ["2026-01-03", "2026-01-01", "2026-01-02", "2026-01-01"];
  const movements = days.map((day) =>
    move("opening", cash.id, equity.id, "10", day),
  );
  move("opening", bank.id, equity.id, "5", "2026-01-01");

  const first = listAccounts(db, { limit: 2 });
  expect(first.items.map(({ name }) => name)).toEqual(["Equity", "Cash"]);
  const second = listAccounts(db, { limit: 2, cursor: first.nextCursor ?? "" });
  expect(second).toMatchObject({ items: [{ name: "Bank" }], nextCursor: null });
  expectError(
    () =>
      listAccounts(db, { asOf: "2026-01-01", cursor: first.nextCursor ?? "" }),
    "VALIDATION_ERROR",
  );

  const ids = (page: { items: Movement[] }) => page.items.map(({ id }) => id);
  const filter = {
    accountId: cash.id,
    from: "2026-01-01",
    through: "2026-01-02",
  };
  const page = listMovements(db, { ...filter, limit: 2 });
  expect(ids(page)).toEqual([movements[1]?.id, movements[3]?.id]);
  const next = listMovements(db, {
    ...filter,
    limit: 2,
    cursor: page.nextCursor ?? "",
  });
  expect(next).toMatchObject({ nextCursor: null });
  expect(ids(next)).toEqual([movements[2]?.id]);
  expectError(
    () => listMovements(db, { limit: 2, cursor: page.nextCursor ?? "" }),
    "VALIDATION_ERROR",
  );
  expect(listMovements(db, { accountId: equity.id }).items).toHaveLength(5);
  expect(listMovements(db, { through: "2026-01-01" }).items).toHaveLength(3);
  expectError(
    () => listMovements(db, { from: "2026-01-02", through: "2026-01-01" }),
    "VALIDATION_ERROR",
  );
  expectError(
    () => listMovements(db, { from: "2026-02-30" }),
    "VALIDATION_ERROR",
  );
});

describe("idempotency keys", () => {
  test("replays the saved result for the same request and conflicts on a different one", () => {
    const request = {
      key: "open-cash",
      name: "Cash",
      kind: "asset",
      currency: "EUR",
    };
    const created = createAccount(db, request);
    expect(createAccount(db, { ...request })).toEqual(created);
    expectError(
      () => createAccount(db, { ...request, name: "Other" }),
      "CONFLICT",
    );
    expect(
      createAccount(db, { ...request, key: "other-key", name: "Bank" }).id,
    ).toBe(created.id + 1);
    expectError(
      () => createAccount(db, { ...request, key: "duplicate-name" }),
      "CONFLICT",
    );

    const equity = account("Equity", "equity");
    const movement = {
      key: "open-1",
      kind: "opening",
      debitAccountId: created.id,
      creditAccountId: equity.id,
      currency: "EUR",
      amountMinor: "100",
      effectiveOn: "2026-01-01",
    };
    const recorded = recordMovement(db, movement);
    // Only an empty account can be closed.
    reverse(recorded.id, "2026-01-02");
    closeAccount(db, { key: key(), accountId: created.id });
    expect(recordMovement(db, movement)).toEqual(recorded);
    expectError(
      () => recordMovement(db, { ...movement, amountMinor: "101" }),
      "CONFLICT",
    );
    expectError(
      () => recordMovement(db, { ...movement, memo: "note" }),
      "CONFLICT",
    );
    // Keys are per operation.
    expect(
      closeAccount(db, { key: "open-1", accountId: equity.id }).closedAt,
    ).not.toBeNull();
    expect(rowCount("finance_movements")).toBe(2);
  });

  test("a failed write rolls back and leaves the key free to retry", () => {
    const cash = account("Cash", "asset");
    const equity = account("Equity", "equity");
    const request = {
      key: "retry-me",
      kind: "opening",
      debitAccountId: cash.id,
      creditAccountId: equity.id,
      currency: "EUR",
      amountMinor: "100",
      effectiveOn: "2026-01-01",
    };
    const statement = db.$client.prepare.bind(db.$client);
    const spy = vi.spyOn(db.$client, "prepare").mockImplementation((source) => {
      if (source.includes("INSERT INTO finance_idempotency_keys")) {
        throw new Error("disk I/O error");
      }
      return statement(source);
    });
    expect(() => recordMovement(db, request)).toThrow("disk I/O error");
    spy.mockRestore();
    expect(rowCount("finance_movements")).toBe(0);
    expect(rowCount("finance_idempotency_keys")).toBe(2);
    expect(recordMovement(db, request)).toMatchObject({ amountMinor: "100" });
    expect(rowCount("finance_movements")).toBe(1);

    expectError(
      () => recordMovement(db, { ...request, key: "bad", debitAccountId: 999 }),
      "NOT_FOUND",
    );
    expect(recordMovement(db, { ...request, key: "bad" })).toMatchObject({
      id: 2,
    });
  });

  test("concurrent retries with one key record one movement and return one result", async () => {
    const cash = account("Cash", "asset");
    const equity = account("Equity", "equity");
    const request = {
      key: "concurrent",
      kind: "opening",
      debitAccountId: cash.id,
      creditAccountId: equity.id,
      currency: "EUR",
      amountMinor: "100",
      effectiveOn: "2026-01-01",
    };
    const workers = [1, 2, 3].map(
      () =>
        new Worker(new URL("./finance-writer.ts", import.meta.url), {
          workerData: { filename, request },
        }),
    );
    try {
      await Promise.all(workers.map((worker) => once(worker, "message")));
      const results = workers.map((worker) => once(worker, "message"));
      for (const worker of workers) worker.postMessage("write");
      const outcomes = (await Promise.all(results)).flat();
      expect(outcomes).toHaveLength(3);
      expect(
        new Set(outcomes.map((outcome) => JSON.stringify(outcome))).size,
      ).toBe(1);
      expect(outcomes[0]).toMatchObject({ amountMinor: "100" });
      expect(rowCount("finance_movements")).toBe(1);
    } finally {
      await Promise.all(workers.map((worker) => worker.terminate()));
    }
  });
});

test("the schema rejects unbalanced or malformed rows written directly", () => {
  const cash = account("Cash", "asset");
  const equity = account("Equity", "equity");
  const insert = db.$client.prepare(
    `INSERT INTO finance_movements (kind, debit_account_id, credit_account_id,
      currency, amount_minor, effective_on, reverses_id, created_at)
      VALUES (?, ?, ?, 'EUR', ?, ?, ?, 1)`,
  );
  for (const row of [
    ["opening", cash.id, cash.id, 100, "2026-01-01", null],
    ["opening", cash.id, equity.id, 1.5, "2026-01-01", null],
    ["opening", cash.id, equity.id, -1, "2026-01-01", null],
    ["opening", cash.id, equity.id, 100, "2026-02-30", null],
    ["reversal", cash.id, equity.id, 100, "2026-01-01", null],
  ]) {
    expect(() => insert.run(...row)).toThrow("CHECK constraint failed");
  }
  expect(() =>
    db.$client
      .prepare(
        `INSERT INTO finance_idempotency_keys VALUES ('record_movement', 'k', x'00', '{}', 1)`,
      )
      .run(),
  ).toThrow("CHECK constraint failed");
});
