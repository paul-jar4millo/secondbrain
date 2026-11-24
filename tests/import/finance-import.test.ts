/** Tests offline legacy finance import with synthetic fixtures in temporary directories. */
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyFinanceImport,
  reconcileFinanceLedger,
} from "../../src/cli/import/finance-apply.js";
import { scanLegacyFinance } from "../../src/cli/import/finance-scan.js";
import type { FinanceImportReport } from "../../src/cli/import/finance-types.js";
import { main } from "../../src/cli/main.js";
import { listActiveFinance } from "../../src/server/data/active-finance.js";
import { openDatabase } from "../../src/server/data/db.js";
import * as financeData from "../../src/server/data/finance.js";
import {
  createAccount,
  listAccounts,
  listMovements,
  recordMovement,
} from "../../src/server/data/finance.js";
import { tasks } from "../../src/server/data/schema/tasks.js";

const tempDirs: string[] = [];

vi.mock("../../src/server/data/finance.js", { spy: true });

afterEach(async () => {
  vi.resetAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeFixture(
  root: string,
  relativePath: string,
  content: string | Buffer,
): Promise<void> {
  const fullPath = path.join(root, ...relativePath.split("/"));
  await mkdir(path.dirname(fullPath), { recursive: true });
  await writeFile(fullPath, content);
}

async function runCli(
  argv: string[],
  env: NodeJS.ProcessEnv = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const code = await main(argv, {
    env,
    stdin: Readable.from([]),
    stdout: {
      write: (chunk) => {
        stdout += chunk;
      },
    },
    stderr: {
      write: (chunk) => {
        stderr += chunk;
      },
    },
  });
  return { code, stdout, stderr };
}

function countTableRows(dbPath: string, table: string): number {
  const db = openDatabase(dbPath);
  try {
    return Number(
      db.$client.prepare(`SELECT count(*) FROM "${table}"`).pluck().get(),
    );
  } finally {
    db.$client.close();
  }
}

async function buildStructuredFinanceVault(): Promise<string> {
  const source = await createTempDir("sb-fin-structured-src-");

  await writeFixture(source, "Home.md", "# Synthetic Home\n\nPlain note.\n");

  await writeFixture(
    source,
    "02-Areas/Finanzas/Datos-financieros.md",
    [
      "---",
      "type: finanzas",
      "financeReceipts:",
      "  req-001: { result: { ok: true } }",
      "  req-002: { result: { ok: true } }",
      "finance:",
      "  schemaVersion: 1",
      "  currency: MXN",
      '  reconciledAt: "2026-11-05"',
      "  incomeMonthlyMinor: 250000",
      '  leakCategories: ["Dining out"]',
      "  cards:",
      '    - { id: card-north, name: "Card North", last4: "1111", limitMinor: 1000000, balanceMinor: 70000, payMinor: 30000, cutDate: "2026-11-04", cycleStart: "2026-10-05", dueDate: "2026-11-24", asOf: "2026-11-05" }',
      '    - { id: card-south, name: "Card South", last4: "2222", limitMinor: 500000, balanceMinor: 20000, cycleStart: "2026-10-12", asOf: "2026-11-05" }',
      '    - { id: card-overpaid, name: "Card Overpaid", balanceMinor: -4500, asOf: "2026-11-05" }',
      '    - { id: card-exact, name: "Card Exact", balanceMinor: 12000, asOf: "2026-11-05" }',
      '    - { id: card-heavy, name: "Card Heavy Plug", balanceMinor: 100000, cycleStart: "2026-10-10", asOf: "2026-11-05" }',
      "  cash:",
      '    - { id: e01, label: "Emergency Savings", kind: savings, amountMinor: 150000, recurring: false, available: "2026-11-01" }',
      '    - { id: e02, label: "Monthly Stipend", kind: income, amountMinor: 200000, recurring: true, available: "2026-11-15" }',
      "  commitments:",
      '    - { id: c01, label: "Cloud Storage", amountMinor: 9900, card: card-north, dayOfMonth: 5 }',
      "  installments:",
      '    - { id: m01, label: "Desk Monitor", card: card-north, originalMinor: 360000, months: 6, monthlyMinor: 60000, paid: 2, remainingMinor: 240000 }',
      "  transactions:",
      '    - { id: t001, date: "2026-11-02", card: card-north, desc: "Groceries Market", category: "Groceries", amountMinor: 30000, type: charge, status: posted }',
      '    - { id: t002, date: "2026-11-03", card: card-north, desc: "Cloud Storage", category: "Software", amountMinor: 10000, type: charge, status: posted, note: "Monthly renewal", ref: "ext-002" }',
      '    - { id: t003, date: "2026-11-04", card: card-north, desc: "Store Refund", category: "  groceries  ", amountMinor: -3000, type: reversal, status: posted }',
      '    - { id: t004, date: "2026-11-04", card: card-north, desc: "Monthly Cashback", amountMinor: -2000, type: cashback, status: posted }',
      '    - { id: t005, date: "2026-11-01", card: card-south, desc: "Card Payment 1", category: "Payment", amountMinor: -5000, type: payment, status: posted }',
      '    - { id: t005b, date: "2026-11-02", card: card-south, desc: "Card Payment 2", category: "Payment", amountMinor: -3500, type: payment, status: posted }',
      '    - { id: t006, date: "2026-11-04", card: card-south, desc: "Pending Cinema", category: "Entertainment", amountMinor: 20000, type: charge, status: pending }',
      '    - { id: t007, date: "2026-11-03", card: card-exact, desc: "Bookshop", category: "Books", amountMinor: 12000, type: charge, status: posted }',
      '    - { id: t008, date: "2026-11-03", card: card-heavy, desc: "Coffee", category: "  GROCERIES", amountMinor: 10000, type: charge, status: posted }',
      "  questions:",
      '    - { id: q01, text: "Verify statement due date for Card North", since: "2026-11-05" }',
      "---",
      "# Synthetic Finance Data",
      "",
    ].join("\n"),
  );

  await writeFixture(
    source,
    "02-Areas/Finanzas/Registro financiero 2026-11-05.md",
    "# Registro\n\n### Resumen (exportado 2026-11-05)\n\n### Indicadores\n| Indicador | Valor |\n|---|---|\n| credito_usado | 900.00 |\n",
  );
  await writeFixture(
    source,
    "02-Areas/Finanzas/statement-nov.pdf",
    Buffer.from("%PDF-synthetic\n"),
  );

  return source;
}

const ACC_CHECKING = "11111111-1111-4111-a111-111111111111";
const ACC_SAVINGS = "22222222-2222-4222-a222-222222222222";
const ACC_CREDIT = "33333333-3333-4333-a333-333333333333";
const ACC_CLOSED = "44444444-4444-4444-a444-444444444444";

async function buildTypedFinanceVault(): Promise<string> {
  const source = await createTempDir("sb-fin-typed-src-");
  const files: [string, string][] = [
    [
      "02-Areas/Finanzas/App/acc-checking.md",
      `---\ntype: cuenta\ntitle: Main Checking\naccountType: asset\ncurrency: MXN\nsecond_brain:\n  id: ${ACC_CHECKING}\n  kind: account\n---\n`,
    ],
    [
      // Intentionally omits currency to verify defaulted-currency warning.
      "02-Areas/Finanzas/App/acc-savings.md",
      `---\ntype: cuenta\ntitle: Reserve Savings\naccountType: asset\nsecond_brain:\n  id: ${ACC_SAVINGS}\n  kind: account\n---\n`,
    ],
    [
      "02-Areas/Finanzas/App/acc-credit.md",
      `---\ntype: cuenta\ntitle: Travel Card\naccountType: credit\ncurrency: MXN\nsecond_brain:\n  id: ${ACC_CREDIT}\n  kind: account\n---\n`,
    ],
    [
      "02-Areas/Finanzas/App/acc-closed.md",
      `---\ntype: cuenta\ntitle: Old Wallet\naccountType: asset\ncurrency: MXN\nstatus: closed\nsecond_brain:\n  id: ${ACC_CLOSED}\n  kind: account\n---\n`,
    ],
    [
      "02-Areas/Finanzas/App/acc-deleted.md",
      `---\ntype: cuenta\ntitle: Deleted Account\naccountType: asset\nsecond_brain:\n  id: 55555555-5555-4555-a555-555555555555\n  kind: account\n  deleted: true\n---\n`,
    ],
    [
      "02-Areas/Finanzas/App/tx-01-opening.md",
      `---\ntype: movimiento\ntitle: Opening checking balance\ntransactionType: opening\namountMinor: 100000\naccountId: ${ACC_CHECKING}\ndate: "2026-10-01"\nstatus: confirmed\nsecond_brain:\n  id: a0000001-0000-4000-a000-000000000001\n  kind: transaction\n---\n`,
    ],
    [
      "02-Areas/Finanzas/App/tx-02-opening-debt.md",
      `---\ntype: movimiento\ntitle: Opening travel card debt\ntransactionType: opening_debt\namountMinor: 40000\naccountId: ${ACC_CREDIT}\ndate: "2026-10-01"\nstatus: confirmed\nsecond_brain:\n  id: a0000001-0000-4000-a000-000000000002\n  kind: transaction\n---\n`,
    ],
    [
      "02-Areas/Finanzas/App/tx-03-income.md",
      `---\ntype: movimiento\ntitle: Payroll deposit\ntransactionType: income\namountMinor: 50000\naccountId: ${ACC_CHECKING}\ncategory: Salary\ndate: "2026-10-15"\nstatus: confirmed\nsecond_brain:\n  id: a0000001-0000-4000-a000-000000000003\n  kind: transaction\n---\n`,
    ],
    [
      "02-Areas/Finanzas/App/tx-04-expense.md",
      `---\ntype: movimiento\ntitle: Train ticket\ntransactionType: expense\namountMinor: 12000\naccountId: ${ACC_CREDIT}\ncategory: Transit\ndate: "2026-10-18"\nstatus: confirmed\nsecond_brain:\n  id: a0000001-0000-4000-a000-000000000004\n  kind: transaction\n---\n`,
    ],
    [
      // Intentionally omits UUID and uses lowercase/padded category to verify path-derived-id + case-folding.
      "02-Areas/Finanzas/App/tx-05-refund.md",
      `---\ntype: movimiento\ntitle: Ticket adjustment\ntransactionType: refund\namountMinor: 2000\naccountId: ${ACC_CREDIT}\ncategory: "  transit "\ndate: "2026-10-19"\nstatus: confirmed\n---\n`,
    ],
    [
      "02-Areas/Finanzas/App/tx-06-transfer.md",
      `---\ntype: movimiento\ntitle: Move to reserve\ntransactionType: transfer\namountMinor: 30000\naccountId: ${ACC_CHECKING}\notherAccountId: ${ACC_SAVINGS}\ndate: "2026-10-20"\nstatus: confirmed\nsecond_brain:\n  id: a0000001-0000-4000-a000-000000000006\n  kind: transaction\n---\n`,
    ],
    [
      "02-Areas/Finanzas/App/tx-07-payment.md",
      `---\ntype: movimiento\ntitle: Pay travel card\ntransactionType: payment\namountMinor: 25000\naccountId: ${ACC_CHECKING}\notherAccountId: ${ACC_CREDIT}\ndate: "2026-10-22"\nstatus: confirmed\nsecond_brain:\n  id: a0000001-0000-4000-a000-000000000007\n  kind: transaction\n---\n`,
    ],
    [
      "02-Areas/Finanzas/App/tx-08-closed-open.md",
      `---\ntype: movimiento\ntitle: Old wallet opening\ntransactionType: opening\namountMinor: 5000\naccountId: ${ACC_CLOSED}\ndate: "2026-10-01"\nstatus: confirmed\nsecond_brain:\n  id: a0000001-0000-4000-a000-000000000008\n  kind: transaction\n---\n`,
    ],
    [
      "02-Areas/Finanzas/App/tx-09-closed-drain.md",
      `---\ntype: movimiento\ntitle: Close out old wallet\ntransactionType: transfer\namountMinor: 5000\naccountId: ${ACC_CLOSED}\notherAccountId: ${ACC_CHECKING}\ndate: "2026-10-25"\nstatus: confirmed\nsecond_brain:\n  id: a0000001-0000-4000-a000-000000000009\n  kind: transaction\n---\n`,
    ],
    [
      "02-Areas/Finanzas/App/tx-10-pending.md",
      `---\ntype: movimiento\ntitle: Unconfirmed dinner\ntransactionType: expense\namountMinor: 8500\naccountId: ${ACC_CREDIT}\ndate: "2026-10-26"\nstatus: pending\nsecond_brain:\n  id: a0000001-0000-4000-a000-000000000010\n  kind: transaction\n---\n`,
    ],
    [
      "02-Areas/Finanzas/App/stmt-oct.md",
      `---\ntype: corte\ntitle: October Travel Card Statement\naccountId: ${ACC_CREDIT}\ndate: "2026-10-28"\ndueDate: "2026-11-18"\nstatementBalanceMinor: 25000\nminimumMinor: 3000\nnoInterestMinor: 25000\nsecond_brain:\n  id: b0000001-0000-4000-a000-000000000001\n  kind: statement\n---\n`,
    ],
    [
      "02-Areas/Finanzas/App/obl-internet.md",
      `---\ntype: compromiso\ntitle: Fiber Internet\namountMinor: 59900\ndueDate: "2026-11-10"\nrecurrence: monthly\nsecond_brain:\n  id: c0000001-0000-4000-a000-000000000001\n  kind: obligation\n---\n`,
    ],
  ];
  for (const [rel, content] of files) await writeFixture(source, rel, content);
  return source;
}

describe("legacy finance importer", () => {
  it("excludes cash[] projections and structured card payments, lists derived opening plugs, and normalizes categories in dry-run", async () => {
    const source = await buildStructuredFinanceVault();

    const textResult = await runCli(["import", "finance", "--source", source]);
    expect(textResult.code).toBe(0);
    expect(textResult.stderr).toBe("");
    expect(textResult.stdout).toContain("dry-run");
    expect(textResult.stdout).toContain("Default currency: MXN");
    expect(textResult.stdout).toContain("Derived opening balances (plugs):");
    expect(textResult.stdout).toContain("Owner decisions (defaults applied):");
    expect(textResult.stdout).toContain("[cash-flow-projection]");
    expect(textResult.stdout).toContain("[unfunded-card-payment]");
    expect(textResult.stdout).toContain(
      "2 structured card payment(s) totaling 8500 MXN minor units skipped",
    );
    expect(textResult.stdout).not.toContain("Unassigned payment funding");

    const jsonResult = await runCli([
      "--json",
      "import",
      "finance",
      "--source",
      source,
    ]);
    expect(jsonResult.code).toBe(0);
    const report = JSON.parse(jsonResult.stdout) as FinanceImportReport;

    expect(report.ok).toBe(true);
    expect(report.mode).toBe("dry-run");
    expect(report.defaultCurrency).toBe("MXN");
    // Only the 5 cards are legacy accounts; cash[] rows (including savings) are excluded.
    expect(report.counts.legacyAccounts).toBe(5);
    expect(report.accounts.some((a) => a.name === "Emergency Savings")).toBe(
      false,
    );
    expect(
      report.accounts.some((a) => a.name === "Unassigned payment funding"),
    ).toBe(false);

    // Card North: closing 70000, posted delta = +30000 +10000 -3000 -2000 = +35000 => plug 35000 on cycleStart.
    expect(report.accounts.find((a) => a.name === "Card North")).toMatchObject({
      kind: "liability",
      openingDate: "2026-10-05",
      openingMinor: "35000",
      postedDeltaMinor: "35000",
      expectedClosingMinor: "70000",
    });

    // Card South: structured payments skipped, pending excluded => postedDelta 0, plug 20000 on asOf.
    expect(report.accounts.find((a) => a.name === "Card South")).toMatchObject({
      kind: "liability",
      openingDate: "2026-11-05",
      openingMinor: "20000",
      postedDeltaMinor: "0",
      expectedClosingMinor: "20000",
    });

    // Card Exact: closing 12000, posted 12000 => plug 0 (no opening movement).
    expect(report.accounts.find((a) => a.name === "Card Exact")).toMatchObject({
      openingMinor: "0",
      expectedClosingMinor: "12000",
    });
    expect(
      report.movements.filter(
        (m) =>
          m.kind === "opening" &&
          (m.debitAccountName === "Card Exact" ||
            m.creditAccountName === "Card Exact"),
      ),
    ).toHaveLength(0);

    // Negative plug (Card Overpaid) and large plug (Card Heavy Plug) both emit derived-opening-plug warnings.
    const plugWarnings = report.warnings.filter(
      (w) => w.code === "derived-opening-plug",
    );
    expect(plugWarnings.map((w) => w.legacyId).sort()).toEqual([
      "card-heavy",
      "card-overpaid",
    ]);

    // Case-folded category normalization: "Groceries", "  groceries  ", and "  GROCERIES" produce one account.
    expect(
      report.accounts.filter((a) => a.name.toLowerCase().includes("groceries")),
    ).toHaveLength(1);

    // Both cash[] entries excluded as cash-flow-projection; 2 payments summarized as 1 unfunded-card-payment.
    expect(report.counts.activeRecords).toEqual({
      installment: 1,
      recurring: 1,
      pending: 1,
    });
    expect(report.counts.exclusionsByCategory).toMatchObject({
      statement: 3,
      "cash-flow-projection": 2,
      "unfunded-card-payment": 1,
      "legacy-receipts": 1,
      question: 1,
      "reference-setting": 2,
      "secondary-export": 1,
      attachment: 1,
    });

    // Direct single-file --source works too.
    const singleFile = await runCli([
      "--json",
      "import",
      "finance",
      "--source",
      path.join(source, "02-Areas", "Finanzas", "Datos-financieros.md"),
    ]);
    expect(singleFile.code).toBe(0);
    expect(
      (JSON.parse(singleFile.stdout) as FinanceImportReport).counts
        .legacyAccounts,
    ).toBe(5);
  });

  it("applies atomically alongside existing vault tables, reports engine consistency, and skips reconciliation on repeat apply after cutover", async () => {
    const source = await buildStructuredFinanceVault();
    const target = await createTempDir("sb-fin-apply-target-");
    const dataDir = path.join(target, "data");
    const dbPath = path.join(dataDir, "secondbrain.sqlite");
    await mkdir(dataDir, { recursive: true });

    const seededDb = openDatabase(dbPath);
    try {
      const now = Date.now();
      seededDb
        .insert(tasks)
        .values({
          title: "Existing imported task",
          bodyMd: "",
          createdAt: now,
          updatedAt: now,
        })
        .run();
    } finally {
      seededDb.$client.close();
    }

    const env = { SB_DATA_DIR: dataDir };
    const firstText = await runCli(
      ["import", "finance", "--source", source, "--apply"],
      env,
    );
    expect(firstText.code).toBe(0);
    expect(firstText.stderr).toBe("");
    expect(firstText.stdout).toContain("engine consistency check only");
    expect(firstText.stdout).toContain("--expected-balances");

    const db = openDatabase(dbPath);
    let accountCountBeforeRepeat: number;
    let movementCountBeforeRepeat: number;
    try {
      expect(db.$client.pragma("journal_mode", { simple: true })).toBe("wal");
      const allAccounts = listAccounts(db, { limit: 100 }).items;
      const byName = new Map(allAccounts.map((a) => [a.name, a]));

      expect(byName.get("Card North")?.balanceMinor).toBe("70000");
      expect(byName.get("Card South")?.balanceMinor).toBe("20000");
      expect(byName.get("Card Overpaid")?.balanceMinor).toBe("-4500");
      expect(byName.get("Card Exact")?.balanceMinor).toBe("12000");
      expect(byName.get("Card Heavy Plug")?.balanceMinor).toBe("100000");
      expect(byName.has("Emergency Savings")).toBe(false);
      expect(byName.has("Unassigned payment funding")).toBe(false);
      // Groceries: 30000 (North) - 3000 (North refund) + 10000 (Heavy) = 37000
      expect(byName.get("Expense: Groceries")?.balanceMinor).toBe("37000");
      expect(byName.get("Expense: Software")?.balanceMinor).toBe("10000");
      expect(byName.get("Expense: Cashback")?.balanceMinor).toBe("-2000");
      expect(byName.get("Expense: Books")?.balanceMinor).toBe("12000");

      const allMovements = listMovements(db, { limit: 100 }).items;
      // 4 non-zero plugs + 6 non-payment posted txs = 10 movements
      expect(allMovements).toHaveLength(10);
      expect(
        allMovements.find((m) => m.memo?.includes("Cloud Storage")),
      ).toMatchObject({
        kind: "expense",
        amountMinor: "10000",
        effectiveOn: "2026-11-03",
        memo: "Cloud Storage — Monthly renewal [ref: ext-002]",
      });

      accountCountBeforeRepeat = allAccounts.length;
      movementCountBeforeRepeat = allMovements.length;

      // Simulate post-cutover live ledger usage before repeating --apply.
      const cardNorth = byName.get("Card North");
      const groceries = byName.get("Expense: Groceries");
      if (!cardNorth || !groceries)
        throw new Error("Expected imported accounts");
      recordMovement(db, {
        key: "post-cutover-live-1",
        kind: "expense",
        debitAccountId: groceries.id,
        creditAccountId: cardNorth.id,
        currency: "MXN",
        amountMinor: "5500",
        effectiveOn: "2026-11-06",
        memo: "Live post-cutover expense",
      });
    } finally {
      db.$client.close();
    }

    const active = openDatabase(dbPath);
    try {
      expect(
        listActiveFinance(active, {}).items.map(({ record }) => record),
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "installment",
            legacyId: "m01",
            paid: 2,
          }),
          expect.objectContaining({ kind: "recurring", legacyId: "c01" }),
          expect.objectContaining({ kind: "pending", legacyId: "t006" }),
        ]),
      );
    } finally {
      active.$client.close();
    }

    // Simulate upgrading an import completed before active records were supported.
    const upgraded = openDatabase(dbPath);
    try {
      upgraded.$client.exec(
        "DELETE FROM active_finance_records; UPDATE finance_import_state SET active_records_imported = 0",
      );
    } finally {
      upgraded.$client.close();
    }
    const backfill = await runCli(
      ["--json", "import", "finance", "--source", source, "--apply"],
      env,
    );
    expect(backfill.code).toBe(0);
    expect(JSON.parse(backfill.stdout).apply).toMatchObject({
      applied: true,
      alreadyCompleted: false,
      movementsCreated: 0,
      activeRecordsCreated: 3,
    });

    // A lost JSON report must not make a committed import unrecoverable.
    const manifestPath = path.join(
      path.dirname(dbPath),
      "finance-import-manifest.json",
    );
    await rm(manifestPath);
    const repeat = await runCli(
      ["--json", "import", "finance", "--source", source, "--apply"],
      env,
    );
    expect(repeat.code).toBe(0);
    expect(repeat.stderr).toBe("");
    const repeatReport = JSON.parse(repeat.stdout) as FinanceImportReport;
    expect(repeatReport.ok).toBe(true);
    expect(repeatReport.apply).toMatchObject({
      applied: false,
      alreadyCompleted: true,
      rolledBack: false,
      accountsCreated: 0,
      movementsCreated: 0,
      accountsClosed: 0,
    });
    expect(repeatReport.apply?.reconciliation).toBeUndefined();
    expect(JSON.parse(await readFile(manifestPath, "utf8"))).toMatchObject({
      completed: true,
      databasePath: dbPath,
    });

    // Still exact counts (+1 post-cutover live movement, no duplicate import rows).
    expect(countTableRows(dbPath, "finance_accounts")).toBe(
      accountCountBeforeRepeat,
    );
    expect(countTableRows(dbPath, "finance_movements")).toBe(
      movementCountBeforeRepeat + 1,
    );
  });

  it("verifies against --expected-balances and rolls back SQLite atomically on mismatch or mid-apply error", async () => {
    const source = await buildStructuredFinanceVault();
    const target = await createTempDir("sb-fin-atomic-target-");
    const dataDir = path.join(target, "data");
    const dbPath = path.join(dataDir, "secondbrain.sqlite");
    const manifestPath = path.join(dataDir, "finance-import-manifest.json");
    await mkdir(dataDir, { recursive: true });

    // Pre-seed a task row to ensure rollback leaves non-finance tables untouched.
    const seededDb = openDatabase(dbPath);
    try {
      const now = Date.now();
      seededDb
        .insert(tasks)
        .values({
          title: "Keep me",
          bodyMd: "",
          createdAt: now,
          updatedAt: now,
        })
        .run();
    } finally {
      seededDb.$client.close();
    }

    // 1. Mismatched --expected-balances oracle -> exit 1, 0 finance rows, no manifest, task preserved.
    const badOraclePath = path.join(target, "bad-expected.json");
    await writeFile(
      badOraclePath,
      JSON.stringify({ "Card North": "999999", "Unknown Account": 100 }),
    );
    const badRes = await runCli(
      [
        "--json",
        "import",
        "finance",
        "--source",
        source,
        "--apply",
        "--expected-balances",
        badOraclePath,
      ],
      { SB_DATA_DIR: dataDir },
    );
    expect(badRes.code).toBe(1);
    expect(badRes.stderr).toContain("rolled back");
    const badReport = JSON.parse(badRes.stdout) as FinanceImportReport;
    expect(badReport.ok).toBe(false);
    expect(badReport.apply).toMatchObject({
      applied: false,
      alreadyCompleted: false,
      rolledBack: true,
      accountsCreated: 0,
      movementsCreated: 0,
      reconciliation: {
        ok: false,
        oracle: "expected-balances",
        mismatchedAccounts: 2,
      },
    });
    expect(countTableRows(dbPath, "finance_accounts")).toBe(0);
    expect(countTableRows(dbPath, "finance_movements")).toBe(0);
    expect(countTableRows(dbPath, "finance_idempotency_keys")).toBe(0);
    expect(countTableRows(dbPath, "tasks")).toBe(1);
    await expect(readFile(manifestPath)).rejects.toThrow();

    // 2. Simulated mid-movements error also rolls back everything cleanly.
    const plan = await scanLegacyFinance(source);
    const actualFinance = await vi.importActual<typeof financeData>(
      "../../src/server/data/finance.js",
    );
    let moveCalls = 0;
    const failMidMove = vi
      .spyOn(financeData, "recordMovement")
      .mockImplementation((db, input) => {
        if (++moveCalls === 3) throw new Error("simulated crash mid-movements");
        return actualFinance.recordMovement(db, input);
      });
    await expect(applyFinanceImport(plan, { dataDir })).rejects.toThrow(
      "simulated crash mid-movements",
    );
    failMidMove.mockRestore();
    expect(countTableRows(dbPath, "finance_accounts")).toBe(0);
    expect(countTableRows(dbPath, "finance_movements")).toBe(0);
    expect(countTableRows(dbPath, "finance_idempotency_keys")).toBe(0);
    await expect(readFile(manifestPath)).rejects.toThrow();

    // 3. After fixing the oracle file, re-running --apply on the same SB_DATA_DIR succeeds cleanly.
    const goodOraclePath = path.join(target, "good-expected.json");
    await writeFile(
      goodOraclePath,
      JSON.stringify({
        "Card North": "70000",
        "card-south": 20000,
        "Expense: Groceries": "37000",
      }),
    );
    const okRes = await runCli(
      [
        "--json",
        "import",
        "finance",
        "--source",
        source,
        "--apply",
        "--expected-balances",
        goodOraclePath,
      ],
      { SB_DATA_DIR: dataDir },
    );
    expect(okRes.code).toBe(0);
    const okReport = JSON.parse(okRes.stdout) as FinanceImportReport;
    expect(okReport.apply).toMatchObject({
      applied: true,
      rolledBack: false,
      reconciliation: {
        ok: true,
        oracle: "expected-balances",
        checkedAccounts: 6,
        mismatchedAccounts: 0,
      },
    });

    // 4. Direct reconcileFinanceLedger detects missing account in SQLite.
    const dbMissing = openDatabase(dbPath);
    try {
      const rec = reconcileFinanceLedger(dbMissing, plan, new Map());
      expect(rec.ok).toBe(false);
      expect(rec.mismatchedAccounts).toBe(5);
    } finally {
      dbMissing.$client.close();
    }
  });

  it("imports typed legacy finance notes with all movement kinds, closures, category normalization, and path-derived-id/defaulted-currency warnings", async () => {
    const source = await buildTypedFinanceVault();
    const target = await createTempDir("sb-fin-typed-target-");
    const dataDir = path.join(target, "data");
    const stateDir = path.join(target, "state");

    const res = await runCli(
      ["--json", "import", "finance", "--source", source, "--apply"],
      { SB_DATA_DIR: dataDir, SB_IMPORT_STATE_DIR: stateDir },
    );
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    const report = JSON.parse(res.stdout) as FinanceImportReport;
    expect(report.ok).toBe(true);
    expect(report.apply?.manifestPath).toBe(
      path.join(stateDir, "finance-import-manifest.json"),
    );
    expect(report.apply).toMatchObject({
      applied: true,
      accountsClosed: 1,
      reconciliation: { ok: true, checkedAccounts: 4, mismatchedAccounts: 0 },
    });
    expect(report.warnings).toContainEqual(
      expect.objectContaining({
        code: "path-derived-id",
        sourcePath: "02-Areas/Finanzas/App/tx-05-refund.md",
      }),
    );
    expect(report.warnings).toContainEqual(
      expect.objectContaining({
        code: "defaulted-currency",
        sourcePath: "02-Areas/Finanzas/App/acc-savings.md",
      }),
    );
    expect(report.counts.activeRecords).toEqual({
      installment: 0,
      recurring: 1,
      pending: 1,
    });
    expect(report.counts.exclusionsByCategory).toMatchObject({
      statement: 1,
      tombstone: 1,
    });

    const db = openDatabase(path.join(dataDir, "secondbrain.sqlite"));
    try {
      const accounts = new Map(
        listAccounts(db, { limit: 100 }).items.map((a) => [a.name, a]),
      );
      expect(accounts.get("Main Checking")).toMatchObject({
        kind: "asset",
        balanceMinor: "100000",
        closedAt: null,
      });
      expect(accounts.get("Reserve Savings")?.balanceMinor).toBe("30000");
      expect(accounts.get("Travel Card")?.balanceMinor).toBe("25000");
      expect(accounts.get("Old Wallet")).toMatchObject({
        kind: "asset",
        balanceMinor: "0",
        closedAt: expect.any(Number),
      });
      expect(accounts.get("Income: Salary")?.balanceMinor).toBe("50000");
      expect(accounts.get("Expense: Transit")?.balanceMinor).toBe("10000");
    } finally {
      db.$client.close();
    }

    // Repeat apply returns alreadyCompleted cleanly.
    const repeat = await runCli(
      ["--json", "import", "finance", "--source", source, "--apply"],
      { SB_DATA_DIR: dataDir, SB_IMPORT_STATE_DIR: stateDir },
    );
    expect(repeat.code).toBe(0);
    expect(
      (JSON.parse(repeat.stdout) as FinanceImportReport).apply,
    ).toMatchObject({
      applied: false,
      alreadyCompleted: true,
      accountsClosed: 0,
    });
  });

  it("imports disjoint structured and typed sources together and warns on overlapping date ranges", async () => {
    const source = await createTempDir("sb-fin-combined-src-");
    const dataDir = await createTempDir("sb-fin-combined-data-");

    await writeFixture(
      source,
      "02-Areas/Finanzas/Datos-financieros.md",
      '---\nfinance:\n  schemaVersion: 1\n  reconciledAt: "2026-11-05"\n  cards:\n    - { id: card-a, name: "Card A", balanceMinor: 15000, cycleStart: "2026-10-15", asOf: "2026-11-05" }\n  transactions:\n    - { id: t1, date: "2026-10-20", card: card-a, desc: "Cafe", category: "Food", amountMinor: 5000, type: charge, status: posted }\n---\n',
    );
    await writeFixture(
      source,
      "02-Areas/Finanzas/App/checking.md",
      `---\ntype: cuenta\ntitle: Bank Checking\naccountType: asset\ncurrency: MXN\nsecond_brain:\n  id: ${ACC_CHECKING}\n  kind: account\n---\n`,
    );
    await writeFixture(
      source,
      "02-Areas/Finanzas/App/opening.md",
      `---\ntype: movimiento\ntitle: Checking opening\ntransactionType: opening\namountMinor: 80000\naccountId: ${ACC_CHECKING}\ndate: "2026-10-18"\nstatus: confirmed\nsecond_brain:\n  id: d0000001-0000-4000-a000-000000000001\n  kind: transaction\n---\n`,
    );

    const res = await runCli(
      ["--json", "import", "finance", "--source", source, "--apply"],
      { SB_DATA_DIR: dataDir },
    );
    expect(res.code).toBe(0);
    const report = JSON.parse(res.stdout) as FinanceImportReport;
    expect(report.warnings).toContainEqual(
      expect.objectContaining({ code: "date-overlap" }),
    );
    expect(report.warnings).toContainEqual(
      expect.objectContaining({ code: "defaulted-currency" }),
    );
    expect(report.apply?.reconciliation).toMatchObject({
      ok: true,
      checkedAccounts: 2,
      mismatchedAccounts: 0,
    });
  });

  it("reports every skipped file in the exclusion report instead of dropping them silently", async () => {
    const source = await createTempDir("sb-fin-skipped-src-");
    await writeFixture(
      source,
      "02-Areas/Finanzas/Datos-financieros.md",
      '---\nfinance:\n  schemaVersion: 1\n  currency: MXN\n  reconciledAt: "2026-11-05"\n  cards:\n    - { id: c1, name: "Card One", balanceMinor: 0 }\n---\n',
    );
    await writeFixture(
      source,
      "02-Areas/Finanzas/Unclassified-Notes.md",
      "---\ntype: nota\n---\n# Unclassified finance note\n",
    );
    await writeFixture(source, ".env", "SECRET=synthetic\n");
    await writeFixture(source, ".obsidian/app.json", "{}\n");
    await writeFixture(source, "apps/ignored.md", "# App\n");
    await writeFixture(source, "secrets/key.md", "# Secret\n");
    await writeFixture(source, "03-Recursos/private.pem", "KEY\n");
    await writeFixture(source, "99-Meta/Templates/tpl.md", "# Template\n");
    await writeFixture(
      source,
      "Broken-Outside.md",
      "---\nlist: [unclosed\n---\n# Broken outside finance\n",
    );
    const outsideDir = await createTempDir("sb-fin-outside-");
    await writeFixture(outsideDir, "outside.md", "# Outside\n");
    await symlink(outsideDir, path.join(source, "linked-dir"), "junction");

    const res = await runCli([
      "--json",
      "import",
      "finance",
      "--source",
      source,
    ]);
    expect(res.code).toBe(0);
    const report = JSON.parse(res.stdout) as FinanceImportReport;
    const skippedPaths = report.exclusions
      .filter((e) => e.category === "skipped-file")
      .map((e) => e.sourcePath);
    expect(skippedPaths).toEqual(
      expect.arrayContaining([
        ".env",
        ".obsidian",
        "02-Areas/Finanzas/Unclassified-Notes.md",
        "03-Recursos/private.pem",
        "99-Meta/Templates",
        "Broken-Outside.md",
        "apps",
        "linked-dir",
        "secrets",
      ]),
    );
  });

  it("rejects malformed input, missing card balanceMinor, and overlapping sources with exit 1 and zero DB writes", async () => {
    const dataDir = await createTempDir("sb-fin-malformed-data-");
    const dbFile = path.join(dataDir, "secondbrain.sqlite");

    // 1. Broken YAML syntax & alias bomb
    const brokenYamlDir = await createTempDir("sb-fin-bad-yaml-");
    await writeFixture(
      brokenYamlDir,
      "02-Areas/Finanzas/Datos-financieros.md",
      "---\nfinance:\n  cards: [unclosed\n---\n",
    );
    const brokenRes = await runCli(
      ["--json", "import", "finance", "--source", brokenYamlDir, "--apply"],
      { SB_DATA_DIR: dataDir },
    );
    expect(brokenRes.code).toBe(1);
    expect(JSON.parse(brokenRes.stdout).errors).toContainEqual(
      expect.objectContaining({ code: "malformed-frontmatter" }),
    );
    await expect(readFile(dbFile)).rejects.toThrow();

    const aliasDir = await createTempDir("sb-fin-bad-alias-");
    await writeFixture(
      aliasDir,
      "02-Areas/Finanzas/Datos-financieros.md",
      "---\na: &a [1,2,3,4,5]\nb: &b [*a,*a,*a,*a,*a]\nc: &c [*b,*b,*b,*b,*b]\nd: &d [*c,*c,*c,*c,*c]\n---\n",
    );
    const aliasRes = await runCli([
      "--json",
      "import",
      "finance",
      "--source",
      aliasDir,
    ]);
    expect(aliasRes.code).toBe(1);
    expect(JSON.parse(aliasRes.stdout).errors).toContainEqual(
      expect.objectContaining({ code: "malformed-frontmatter" }),
    );

    // 2. Invalid structured fields including missing card balanceMinor
    const badFieldsDir = await createTempDir("sb-fin-bad-fields-");
    await writeFixture(
      badFieldsDir,
      "02-Areas/Finanzas/Datos-financieros.md",
      [
        "---",
        "finance:",
        "  schemaVersion: 2",
        "  currency: mxn",
        "  cards:",
        '    - { id: c1, name: "Card One", balanceMinor: 5000 }',
        '    - { id: c2, name: "Card Missing Balance" }',
        "  transactions:",
        '    - { id: t1, date: "2026-02-30", card: c1, desc: "Bad date", amountMinor: 100, type: charge }',
        '    - { id: t2, date: "2026-11-01", card: missing-card, desc: "Missing card", amountMinor: 100, type: charge }',
        '    - { id: t3, date: "2026-11-01", card: c1, desc: "Wrong sign payment", amountMinor: 500, type: payment }',
        '    - { id: t4, date: "2026-11-01", card: c1, desc: "Fractional amount", amountMinor: 12.5, type: charge }',
        '    - { id: t4, date: "2026-11-02", card: c1, desc: "Duplicate id", amountMinor: 100, type: charge }',
        "---",
      ].join("\n"),
    );
    const badFieldsRes = await runCli([
      "--json",
      "import",
      "finance",
      "--source",
      badFieldsDir,
    ]);
    expect(badFieldsRes.code).toBe(1);
    const badFieldsReport = JSON.parse(
      badFieldsRes.stdout,
    ) as FinanceImportReport;
    expect(badFieldsReport.errors).toContainEqual(
      expect.objectContaining({
        code: "invalid-amount",
        legacyId: "c2",
      }),
    );
    expect(new Set(badFieldsReport.errors.map((e) => e.code))).toEqual(
      new Set([
        "unsupported-schema-version",
        "invalid-currency",
        "invalid-date",
        "missing-reference",
        "invalid-amount",
        "duplicate-id",
        "missing-opening-date",
      ]),
    );

    // 3. Invalid typed notes: bad transfer pair & cross-currency
    const badTypedDir = await createTempDir("sb-fin-bad-typed-");
    await writeFixture(
      badTypedDir,
      "02-Areas/Finanzas/App/a1.md",
      `---\ntype: cuenta\ntitle: Asset MXN\naccountType: asset\ncurrency: MXN\nsecond_brain:\n  id: ${ACC_CHECKING}\n  kind: account\n---\n`,
    );
    await writeFixture(
      badTypedDir,
      "02-Areas/Finanzas/App/a2.md",
      `---\ntype: cuenta\ntitle: Card MXN\naccountType: credit\ncurrency: MXN\nsecond_brain:\n  id: ${ACC_CREDIT}\n  kind: account\n---\n`,
    );
    await writeFixture(
      badTypedDir,
      "02-Areas/Finanzas/App/a3.md",
      `---\ntype: cuenta\ntitle: Asset USD\naccountType: asset\ncurrency: USD\nsecond_brain:\n  id: ${ACC_SAVINGS}\n  kind: account\n---\n`,
    );
    await writeFixture(
      badTypedDir,
      "02-Areas/Finanzas/App/bad-transfer.md",
      `---\ntype: movimiento\ntitle: Bad transfer\ntransactionType: transfer\namountMinor: 100\naccountId: ${ACC_CHECKING}\notherAccountId: ${ACC_CREDIT}\ndate: "2026-11-01"\nstatus: confirmed\n---\n`,
    );
    await writeFixture(
      badTypedDir,
      "02-Areas/Finanzas/App/bad-fx.md",
      `---\ntype: movimiento\ntitle: Cross currency\ntransactionType: transfer\namountMinor: 100\naccountId: ${ACC_CHECKING}\notherAccountId: ${ACC_SAVINGS}\ndate: "2026-11-01"\nstatus: confirmed\n---\n`,
    );
    const badTypedRes = await runCli([
      "--json",
      "import",
      "finance",
      "--source",
      badTypedDir,
    ]);
    expect(badTypedRes.code).toBe(1);
    expect(
      new Set(
        (JSON.parse(badTypedRes.stdout) as FinanceImportReport).errors.map(
          (e) => e.code,
        ),
      ),
    ).toEqual(new Set(["invalid-transaction", "invalid-currency"]));

    // 4. Overlap between structured note and typed notes on same account name
    const overlapDir = await createTempDir("sb-fin-overlap-");
    await writeFixture(
      overlapDir,
      "02-Areas/Finanzas/Datos-financieros.md",
      '---\nfinance:\n  schemaVersion: 1\n  currency: MXN\n  reconciledAt: "2026-11-05"\n  cards:\n    - { id: shared, name: "Shared Card", balanceMinor: 1000 }\n---\n',
    );
    await writeFixture(
      overlapDir,
      "02-Areas/Finanzas/App/shared.md",
      `---\ntype: cuenta\ntitle: Shared Card\naccountType: credit\ncurrency: MXN\nsecond_brain:\n  id: ${ACC_CREDIT}\n  kind: account\n---\n`,
    );
    const overlapRes = await runCli([
      "--json",
      "import",
      "finance",
      "--source",
      overlapDir,
    ]);
    expect(overlapRes.code).toBe(1);
    expect(JSON.parse(overlapRes.stdout).errors).toContainEqual(
      expect.objectContaining({ code: "source-overlap" }),
    );

    // 5. Empty source
    const emptyDir = await createTempDir("sb-fin-empty-");
    await writeFixture(emptyDir, "Home.md", "# Just a note\n");
    const emptyRes = await runCli([
      "--json",
      "import",
      "finance",
      "--source",
      emptyDir,
    ]);
    expect(emptyRes.code).toBe(1);
    expect(JSON.parse(emptyRes.stdout).errors).toContainEqual(
      expect.objectContaining({ code: "no-finance-sources" }),
    );
  });

  it("returns documented CLI exit codes for help, usage, config, active-ledger safety, and mismatched manifests", async () => {
    const source = await buildStructuredFinanceVault();
    const nonMdFile = path.join(
      source,
      "02-Areas",
      "Finanzas",
      "statement-nov.pdf",
    );
    const badJsonFile = path.join(source, "bad-oracle.json");
    await writeFile(badJsonFile, "{not json");

    for (const args of [
      ["import", "--help"],
      ["import", "finance", "--help"],
    ]) {
      const res = await runCli(args, {});
      expect(res.code).toBe(0);
      expect(res.stdout).toContain(
        "sb import finance --source <path> [--apply]",
      );
      expect(res.stderr).toBe("");
    }

    for (const args of [
      ["import", "finance"],
      ["import", "finance", "--source", "   "],
      ["import", "finance", "--source", path.join(source, "does-not-exist")],
      ["import", "finance", "--source", nonMdFile],
      [
        "import",
        "finance",
        "--source",
        source,
        "--expected-balances",
        path.join(source, "missing.json"),
      ],
      [
        "import",
        "finance",
        "--source",
        source,
        "--expected-balances",
        badJsonFile,
      ],
      ["import", "finance", "--source", source, "extra-arg"],
      ["import", "finance", "--source", source, "--unknown"],
    ]) {
      const res = await runCli(args, {});
      expect(res.code, args.join(" ")).toBe(2);
      expect(res.stdout).toBe("");
      expect(res.stderr).toContain("--help");
    }

    for (const [env, expected] of [
      [{}, "SB_DATA_DIR"],
      [{ SB_DATA_DIR: path.join(source, "data") }, "separate from"],
    ] as [NodeJS.ProcessEnv, string][]) {
      const res = await runCli(
        ["import", "finance", "--source", source, "--apply"],
        env,
      );
      expect(res.code, expected).toBe(3);
      expect(res.stderr).toContain(expected);
    }

    // Active non-empty finance ledger without manifest -> exit 1
    const activeData = await createTempDir("sb-fin-active-");
    const db = openDatabase(path.join(activeData, "secondbrain.sqlite"));
    try {
      createAccount(db, {
        key: "manual-account-1",
        name: "Manual Cash",
        kind: "asset",
        currency: "MXN",
      });
    } finally {
      db.$client.close();
    }
    const activeRes = await runCli(
      ["import", "finance", "--source", source, "--apply"],
      { SB_DATA_DIR: activeData },
    );
    expect(activeRes.code).toBe(1);
    expect(activeRes.stderr).toContain("active finance ledger");

    // Manifest pointing to a different database or different snapshot -> exit 1
    const target = await createTempDir("sb-fin-manifest-diff-");
    const data1 = path.join(target, "data1");
    const data2 = path.join(target, "data2");
    const state = path.join(target, "state");
    expect(
      (
        await runCli(["import", "finance", "--source", source, "--apply"], {
          SB_DATA_DIR: data1,
          SB_IMPORT_STATE_DIR: state,
        })
      ).code,
    ).toBe(0);

    const diffDb = await runCli(
      ["import", "finance", "--source", source, "--apply"],
      { SB_DATA_DIR: data2, SB_IMPORT_STATE_DIR: state },
    );
    expect(diffDb.code).toBe(1);
    expect(diffDb.stderr).toContain("different database");

    // Restoring an empty database must not inherit the old JSON report.
    const databasePath = path.join(data1, "secondbrain.sqlite");
    await rm(databasePath);
    const restored = await runCli(
      ["--json", "import", "finance", "--source", source, "--apply"],
      { SB_DATA_DIR: data1, SB_IMPORT_STATE_DIR: state },
    );
    expect(restored.code).toBe(0);
    expect(JSON.parse(restored.stdout).apply).toMatchObject({
      applied: true,
      alreadyCompleted: false,
    });

    const datosPath = path.join(
      source,
      "02-Areas",
      "Finanzas",
      "Datos-financieros.md",
    );
    await writeFile(
      datosPath,
      `${await readFile(datosPath, "utf8")}\n<!-- edited -->\n`,
    );
    const diffSnap = await runCli(
      ["import", "finance", "--source", source, "--apply"],
      { SB_DATA_DIR: data1, SB_IMPORT_STATE_DIR: state },
    );
    expect(diffSnap.code).toBe(1);
    expect(diffSnap.stderr).toContain("different source snapshot");
  });
});
