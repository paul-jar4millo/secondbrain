import { afterEach, expect, test } from "vitest";
import {
  listActiveFinance,
  saveActiveFinance,
  settlePendingFinance,
} from "../../src/server/data/active-finance.js";
import { type Database, openDatabase } from "../../src/server/data/db.js";
import { createAccount, listMovements } from "../../src/server/data/finance.js";

let db: Database | undefined;
afterEach(() => db?.$client.close());

test("stores active records without posting and settles a pending movement once", () => {
  db = openDatabase(":memory:");
  const card = createAccount(db, {
    key: "card",
    name: "Card",
    kind: "liability",
    currency: "MXN",
  });
  const expense = createAccount(db, {
    key: "expense",
    name: "Expense",
    kind: "expense",
    currency: "MXN",
  });
  const plan = saveActiveFinance(db, {
    record: {
      kind: "installment",
      label: "Laptop",
      accountId: card.id,
      months: 12,
      paid: 3,
      monthlyMinor: "400",
    },
  });
  saveActiveFinance(db, {
    record: {
      kind: "recurring",
      label: "Hosting",
      accountId: card.id,
      amountMinor: "100",
      dayOfMonth: 21,
    },
  });
  const pending = saveActiveFinance(db, {
    record: {
      kind: "pending",
      label: "Supplies",
      movement: {
        kind: "expense",
        debitAccountId: expense.id,
        creditAccountId: card.id,
        amountMinor: "125",
        currency: "MXN",
        effectiveOn: "2026-11-24",
      },
    },
  });
  expect(listActiveFinance(db, {}).items).toHaveLength(3);
  expect(listMovements(db).items).toHaveLength(0);
  expect(
    saveActiveFinance(db, {
      id: plan.id,
      expectedRevision: plan.revision,
      record: { ...plan.record, paid: 4 },
    }).revision,
  ).toBe(2);
  const settled = settlePendingFinance(db, {
    id: pending.id,
    expectedRevision: pending.revision,
  });
  expect(
    settlePendingFinance(db, {
      id: pending.id,
      expectedRevision: pending.revision,
    }),
  ).toEqual(settled);
  expect(listMovements(db).items).toHaveLength(1);
});
