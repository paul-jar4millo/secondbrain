/** Tests offline legacy finance import with synthetic fixtures in temporary directories. */
import * as fs from "node:fs/promises";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

vi.mock("node:fs/promises", { spy: true });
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

async function buildStructuredFinanceVault(): Promise<string> {
  const source = await createTempDir("sb-fin-structured-src-");

  // Ordinary note outside finance (must be ignored cleanly).
  await writeFixture(source, "Home.md", "# Synthetic Home\n\nPlain note.\n");

  // Structured legacy finance note with cards, cash, posted + pending txs,
  // installments (MSI), commitments (recurring), questions, and legacy receipts.
  await writeFixture(
    source,
    "02-Areas/Finanzas/Datos-financieros.md",
    [
      "---",
      "type: finanzas",
      "status: active",
      "updated: 2026-11-05",
      "verified: 2026-11-05",
      "financeReceipts:",
      "  req-001:",
      "    result:",
      "      ok: true",
      "  req-002:",
      "    result:",
      "      ok: true",
      "finance:",
      "  schemaVersion: 1",
      "  currency: MXN",
      '  reconciledAt: "2026-11-05"',
      "  validityDays: 7",
      "  staleAfterDays: 3",
      "  incomeMonthlyMinor: 250000",
      "  leakCategories:",
      '    - "Dining out"',
      "  cards:",
      "    - id: card-north",
      '      name: "Card North"',
      '      last4: "1111"',
      "      limitMinor: 1000000",
      "      balanceMinor: 70000",
      "      payMinor: 30000",
      '      cutDate: "2026-11-04"',
      '      cycleStart: "2026-10-05"',
      '      dueDate: "2026-11-24"',
      '      asOf: "2026-11-05"',
      "    - id: card-south",
      '      name: "Card South"',
      '      last4: "2222"',
      "      limitMinor: 500000",
      "      balanceMinor: 20000",
      '      cycleStart: "2026-10-12"',
      '      asOf: "2026-11-05"',
      "    - id: card-overpaid",
      '      name: "Card Overpaid"',
      "      balanceMinor: -4500",
      '      asOf: "2026-11-05"',
      "    - id: card-exact",
      '      name: "Card Exact"',
      "      balanceMinor: 12000",
      '      asOf: "2026-11-05"',
      "  cash:",
      "    - id: e01",
      '      label: "Emergency Savings"',
      "      kind: savings",
      "      amountMinor: 150000",
      "      recurring: false",
      '      available: "2026-11-01"',
      '      note: "Synthetic reserve"',
      "    - id: e02",
      '      label: "Monthly Stipend"',
      "      kind: income",
      "      amountMinor: 200000",
      "      recurring: true",
      '      available: "2026-11-15"',
      "  commitments:",
      "    - id: c01",
      '      label: "Cloud Storage"',
      "      amountMinor: 9900",
      "      card: card-north",
      "      dayOfMonth: 5",
      "  installments:",
      "    - id: m01",
      '      label: "Desk Monitor"',
      "      card: card-north",
      "      originalMinor: 360000",
      "      months: 6",
      "      monthlyMinor: 60000",
      "      paid: 2",
      "      remainingMinor: 240000",
      "      estimated: false",
      "  transactions:",
      "    - id: t001",
      '      date: "2026-11-02"',
      "      card: card-north",
      '      desc: "Groceries Market"',
      '      category: "Groceries"',
      "      amountMinor: 30000",
      "      type: charge",
      "      status: posted",
      "    - id: t002",
      '      date: "2026-11-03"',
      "      card: card-north",
      '      desc: "Cloud Storage"',
      '      category: "Software"',
      "      amountMinor: 10000",
      "      type: charge",
      "      status: posted",
      '      note: "Monthly renewal"',
      '      ref: "ext-002"',
      "    - id: t003",
      '      date: "2026-11-04"',
      "      card: card-north",
      '      desc: "Store Refund"',
      '      category: "Groceries"',
      "      amountMinor: -3000",
      "      type: reversal",
      "      status: posted",
      "    - id: t004",
      '      date: "2026-11-04"',
      "      card: card-north",
      '      desc: "Monthly Cashback"',
      "      amountMinor: -2000",
      "      type: cashback",
      "      status: posted",
      "    - id: t005",
      '      date: "2026-11-01"',
      "      card: card-south",
      '      desc: "Card Payment"',
      '      category: "Payment"',
      "      amountMinor: -5000",
      "      type: payment",
      "      status: posted",
      "    - id: t006",
      '      date: "2026-11-04"',
      "      card: card-south",
      '      desc: "Pending Cinema"',
      '      category: "Entertainment"',
      "      amountMinor: 20000",
      "      type: charge",
      "      status: pending",
      "    - id: t007",
      '      date: "2026-11-03"',
      "      card: card-exact",
      '      desc: "Bookshop"',
      '      category: "Books"',
      "      amountMinor: 12000",
      "      type: charge",
      "      status: posted",
      "  questions:",
      "    - id: q01",
      '      text: "Verify statement due date for Card North"',
      '      since: "2026-11-05"',
      "---",
      "# Synthetic Finance Data",
      "",
    ].join("\n"),
  );

  // Secondary dated Markdown export (must be excluded to avoid double counting).
  await writeFixture(
    source,
    "02-Areas/Finanzas/Registro financiero 2026-11-05.md",
    [
      "# Registro",
      "",
      "### Resumen (exportado 2026-11-05)",
      "",
      "### Indicadores",
      "| Indicador | Valor |",
      "|---|---|",
      "| credito_usado | 900.00 |",
      "",
    ].join("\n"),
  );

  // Non-Markdown finance attachment (must be excluded).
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

async function buildTypedFinanceVault(
  options: { mismatchedBalance?: number } = {},
): Promise<string> {
  const source = await createTempDir("sb-fin-typed-src-");

  const checkingFrontmatter = [
    "---",
    "type: cuenta",
    "title: Main Checking",
    "accountType: asset",
    "currency: MXN",
    ...(options.mismatchedBalance !== undefined
      ? [`balanceMinor: ${options.mismatchedBalance}`]
      : []),
    "second_brain:",
    `  id: ${ACC_CHECKING}`,
    "  kind: account",
    "---",
    "# Main Checking",
    "",
  ].join("\n");
  await writeFixture(
    source,
    "02-Areas/Finanzas/App/acc-checking.md",
    checkingFrontmatter,
  );

  await writeFixture(
    source,
    "02-Areas/Finanzas/App/acc-savings.md",
    [
      "---",
      "type: cuenta",
      "title: Reserve Savings",
      "accountType: asset",
      "currency: MXN",
      "second_brain:",
      `  id: ${ACC_SAVINGS}`,
      "  kind: account",
      "---",
      "",
    ].join("\n"),
  );

  await writeFixture(
    source,
    "02-Areas/Finanzas/App/acc-credit.md",
    [
      "---",
      "type: cuenta",
      "title: Travel Card",
      "accountType: credit",
      "currency: MXN",
      "second_brain:",
      `  id: ${ACC_CREDIT}`,
      "  kind: account",
      "---",
      "",
    ].join("\n"),
  );

  await writeFixture(
    source,
    "02-Areas/Finanzas/App/acc-closed.md",
    [
      "---",
      "type: cuenta",
      "title: Old Wallet",
      "accountType: asset",
      "currency: MXN",
      "status: closed",
      "second_brain:",
      `  id: ${ACC_CLOSED}`,
      "  kind: account",
      "---",
      "",
    ].join("\n"),
  );

  // Tombstoned account (must be excluded).
  await writeFixture(
    source,
    "02-Areas/Finanzas/App/acc-deleted.md",
    [
      "---",
      "type: cuenta",
      "title: Deleted Account",
      "accountType: asset",
      "second_brain:",
      "  id: 55555555-5555-4555-a555-555555555555",
      "  kind: account",
      "  deleted: true",
      "---",
      "",
    ].join("\n"),
  );

  // Confirmed transactions covering all 7 legacy transaction types:
  // 1. opening on Main Checking: +100000
  await writeFixture(
    source,
    "02-Areas/Finanzas/App/tx-01-opening.md",
    [
      "---",
      "type: movimiento",
      "title: Opening checking balance",
      "transactionType: opening",
      "amountMinor: 100000",
      `accountId: ${ACC_CHECKING}`,
      'date: "2026-10-01"',
      "status: confirmed",
      "second_brain:",
      "  id: a0000001-0000-4000-a000-000000000001",
      "  kind: transaction",
      "---",
      "",
    ].join("\n"),
  );

  // 2. opening_debt on Travel Card: +40000 debt
  await writeFixture(
    source,
    "02-Areas/Finanzas/App/tx-02-opening-debt.md",
    [
      "---",
      "type: movimiento",
      "title: Opening travel card debt",
      "transactionType: opening_debt",
      "amountMinor: 40000",
      `accountId: ${ACC_CREDIT}`,
      'date: "2026-10-01"',
      "status: confirmed",
      "second_brain:",
      "  id: a0000001-0000-4000-a000-000000000002",
      "  kind: transaction",
      "---",
      "",
    ].join("\n"),
  );

  // 3. income into Main Checking: +50000 -> checking = 150000
  await writeFixture(
    source,
    "02-Areas/Finanzas/App/tx-03-income.md",
    [
      "---",
      "type: movimiento",
      "title: Payroll deposit",
      "transactionType: income",
      "amountMinor: 50000",
      `accountId: ${ACC_CHECKING}`,
      "category: Salary",
      'date: "2026-10-15"',
      "status: confirmed",
      "second_brain:",
      "  id: a0000001-0000-4000-a000-000000000003",
      "  kind: transaction",
      "---",
      "",
    ].join("\n"),
  );

  // 4. expense on Travel Card: +12000 -> card = 52000
  await writeFixture(
    source,
    "02-Areas/Finanzas/App/tx-04-expense.md",
    [
      "---",
      "type: movimiento",
      "title: Train ticket",
      "transactionType: expense",
      "amountMinor: 12000",
      `accountId: ${ACC_CREDIT}`,
      "category: Transit",
      'date: "2026-10-18"',
      "status: confirmed",
      "second_brain:",
      "  id: a0000001-0000-4000-a000-000000000004",
      "  kind: transaction",
      "---",
      "",
    ].join("\n"),
  );

  // 5. refund to Travel Card: -2000 -> card = 50000
  await writeFixture(
    source,
    "02-Areas/Finanzas/App/tx-05-refund.md",
    [
      "---",
      "type: movimiento",
      "title: Ticket adjustment",
      "transactionType: refund",
      "amountMinor: 2000",
      `accountId: ${ACC_CREDIT}`,
      "category: Transit",
      'date: "2026-10-19"',
      "status: confirmed",
      "second_brain:",
      "  id: a0000001-0000-4000-a000-000000000005",
      "  kind: transaction",
      "---",
      "",
    ].join("\n"),
  );

  // 6. transfer from Main Checking to Reserve Savings: 30000 -> checking = 120000, savings = 30000
  await writeFixture(
    source,
    "02-Areas/Finanzas/App/tx-06-transfer.md",
    [
      "---",
      "type: movimiento",
      "title: Move to reserve",
      "transactionType: transfer",
      "amountMinor: 30000",
      `accountId: ${ACC_CHECKING}`,
      `otherAccountId: ${ACC_SAVINGS}`,
      'date: "2026-10-20"',
      "status: confirmed",
      "second_brain:",
      "  id: a0000001-0000-4000-a000-000000000006",
      "  kind: transaction",
      "---",
      "",
    ].join("\n"),
  );

  // 7. payment from Main Checking to Travel Card: 25000 -> checking = 95000, card = 25000
  await writeFixture(
    source,
    "02-Areas/Finanzas/App/tx-07-payment.md",
    [
      "---",
      "type: movimiento",
      "title: Pay travel card",
      "transactionType: payment",
      "amountMinor: 25000",
      `accountId: ${ACC_CHECKING}`,
      `otherAccountId: ${ACC_CREDIT}`,
      'date: "2026-10-22"',
      "status: confirmed",
      "second_brain:",
      "  id: a0000001-0000-4000-a000-000000000007",
      "  kind: transaction",
      "---",
      "",
    ].join("\n"),
  );

  // Movement on Old Wallet before closure: opening 5000 then transfer 5000 to Checking
  // -> Old Wallet = 0 (then closed!), Main Checking = 100000.
  await writeFixture(
    source,
    "02-Areas/Finanzas/App/tx-08-closed-open.md",
    [
      "---",
      "type: movimiento",
      "title: Old wallet opening",
      "transactionType: opening",
      "amountMinor: 5000",
      `accountId: ${ACC_CLOSED}`,
      'date: "2026-10-01"',
      "status: confirmed",
      "second_brain:",
      "  id: a0000001-0000-4000-a000-000000000008",
      "  kind: transaction",
      "---",
      "",
    ].join("\n"),
  );
  await writeFixture(
    source,
    "02-Areas/Finanzas/App/tx-09-closed-drain.md",
    [
      "---",
      "type: movimiento",
      "title: Close out old wallet",
      "transactionType: transfer",
      "amountMinor: 5000",
      `accountId: ${ACC_CLOSED}`,
      `otherAccountId: ${ACC_CHECKING}`,
      'date: "2026-10-25"',
      "status: confirmed",
      "second_brain:",
      "  id: a0000001-0000-4000-a000-000000000009",
      "  kind: transaction",
      "---",
      "",
    ].join("\n"),
  );

  // Pending unconfirmed transaction (must be excluded).
  await writeFixture(
    source,
    "02-Areas/Finanzas/App/tx-10-pending.md",
    [
      "---",
      "type: movimiento",
      "title: Unconfirmed dinner",
      "transactionType: expense",
      "amountMinor: 8500",
      `accountId: ${ACC_CREDIT}`,
      'date: "2026-10-26"',
      "status: pending",
      "second_brain:",
      "  id: a0000001-0000-4000-a000-000000000010",
      "  kind: transaction",
      "---",
      "",
    ].join("\n"),
  );

  // Statement note (must be excluded).
  await writeFixture(
    source,
    "02-Areas/Finanzas/App/stmt-oct.md",
    [
      "---",
      "type: corte",
      "title: October Travel Card Statement",
      `accountId: ${ACC_CREDIT}`,
      'date: "2026-10-28"',
      'dueDate: "2026-11-18"',
      "statementBalanceMinor: 25000",
      "minimumMinor: 3000",
      "noInterestMinor: 25000",
      "second_brain:",
      "  id: b0000001-0000-4000-a000-000000000001",
      "  kind: statement",
      "---",
      "",
    ].join("\n"),
  );

  // Obligation / recurring charge note (must be excluded).
  await writeFixture(
    source,
    "02-Areas/Finanzas/App/obl-internet.md",
    [
      "---",
      "type: compromiso",
      "title: Fiber Internet",
      "amountMinor: 59900",
      'dueDate: "2026-11-10"',
      "recurrence: monthly",
      "second_brain:",
      "  id: c0000001-0000-4000-a000-000000000001",
      "  kind: obligation",
      "---",
      "",
    ].join("\n"),
  );

  return source;
}

describe("legacy finance importer", () => {
  it("runs dry-run by default without touching targets and reports mapped balances, openings and exclusions", async () => {
    const source = await buildStructuredFinanceVault();

    const textResult = await runCli(["import", "finance", "--source", source]);
    expect(textResult.code).toBe(0);
    expect(textResult.stderr).toBe("");
    expect(textResult.stdout).toContain("dry-run");
    expect(textResult.stdout).toContain("Card North");
    expect(textResult.stdout).toContain("Card South");
    expect(textResult.stdout).toContain("Emergency Savings");
    expect(textResult.stdout).toContain("[installment-plan]");
    expect(textResult.stdout).toContain("[recurring-charge]");
    expect(textResult.stdout).toContain("[statement]");
    expect(textResult.stdout).toContain("[pending-transaction]");
    expect(textResult.stdout).toContain("[secondary-export]");
    expect(textResult.stdout).toContain("[legacy-receipts]");

    const jsonResult = await runCli([
      "--json",
      "import",
      "finance",
      "--source",
      source,
    ]);
    expect(jsonResult.code).toBe(0);
    expect(jsonResult.stderr).toBe("");
    const report = JSON.parse(jsonResult.stdout) as FinanceImportReport;

    expect(report.ok).toBe(true);
    expect(report.mode).toBe("dry-run");
    expect(report.apply).toBeUndefined();
    expect(report.counts.legacyAccounts).toBe(5);
    expect(report.counts.errors).toBe(0);

    // Card North: closing 70000, posted delta = +30000 +10000 -3000 -2000 = +35000
    // => opening = 35000 on cycleStart 2026-10-05 (no double counting!).
    const north = report.accounts.find((a) => a.name === "Card North");
    expect(north).toMatchObject({
      kind: "liability",
      currency: "MXN",
      openingDate: "2026-10-05",
      openingMinor: "35000",
      expectedClosingMinor: "70000",
    });

    // Card South: closing 20000, posted delta = -5000 (pending t006 excluded)
    // => opening = 25000 on cycleStart 2026-10-12.
    const south = report.accounts.find((a) => a.name === "Card South");
    expect(south).toMatchObject({
      kind: "liability",
      openingDate: "2026-10-12",
      openingMinor: "25000",
      expectedClosingMinor: "20000",
    });

    // Card Overpaid: negative closing -4500, no txs => opening -4500 on asOf 2026-11-05.
    const overpaid = report.accounts.find((a) => a.name === "Card Overpaid");
    expect(overpaid).toMatchObject({
      kind: "liability",
      openingDate: "2026-11-05",
      openingMinor: "-4500",
      expectedClosingMinor: "-4500",
    });

    // Card Exact: closing 12000, posted delta = +12000 => opening = 0 (no opening movement created!).
    const exact = report.accounts.find((a) => a.name === "Card Exact");
    expect(exact).toMatchObject({
      kind: "liability",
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

    // Savings cash entry -> asset account with opening on stated available date.
    const savings = report.accounts.find((a) => a.name === "Emergency Savings");
    expect(savings).toMatchObject({
      kind: "asset",
      openingDate: "2026-11-01",
      openingMinor: "150000",
      expectedClosingMinor: "150000",
    });

    // All non-representable categories appear in exclusions.
    expect(report.counts.exclusionsByCategory).toMatchObject({
      "installment-plan": 1,
      "recurring-charge": 1,
      statement: 2,
      "pending-transaction": 1,
      "cash-flow-projection": 1,
      "legacy-receipts": 1,
      question: 1,
      "reference-setting": 2,
      "secondary-export": 1,
      attachment: 1,
    });

    // Payment warning emitted because Datos-financieros.md omits funding bank account.
    expect(report.warnings).toContainEqual(
      expect.objectContaining({ code: "unassigned-payment-funding" }),
    );

    // Direct single-file --source works too.
    const singleFile = await runCli([
      "--json",
      "import",
      "finance",
      "--source",
      path.join(source, "02-Areas", "Finanzas", "Datos-financieros.md"),
    ]);
    expect(singleFile.code).toBe(0);
    const singleReport = JSON.parse(singleFile.stdout) as FinanceImportReport;
    expect(singleReport.counts.legacyAccounts).toBe(5);
  });

  it("applies structured finance offline alongside existing vault tables, reconciles per account, and is idempotent on repeat apply", async () => {
    const source = await buildStructuredFinanceVault();
    const target = await createTempDir("sb-fin-apply-target-");
    const dataDir = path.join(target, "data");
    await mkdir(dataDir, { recursive: true });

    // Pre-seed a task row (as if `sb import vault --apply` already ran in stage 1a).
    const seededDb = openDatabase(path.join(dataDir, "secondbrain.sqlite"));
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
    const first = await runCli(
      ["--json", "import", "finance", "--source", source, "--apply"],
      env,
    );
    expect(first.code).toBe(0);
    expect(first.stderr).toBe("");
    const firstReport = JSON.parse(first.stdout) as FinanceImportReport;
    expect(firstReport.ok).toBe(true);
    expect(firstReport.mode).toBe("apply");
    expect(firstReport.apply).toMatchObject({
      applied: true,
      alreadyCompleted: false,
      resumed: false,
      accountsExisting: 0,
      movementsExisting: 0,
      reconciliation: {
        ok: true,
        checkedAccounts: 5,
        mismatchedAccounts: 0,
      },
    });
    expect(firstReport.apply?.accountsCreated).toBe(
      firstReport.counts.totalAccounts,
    );
    expect(firstReport.apply?.movementsCreated).toBe(
      firstReport.counts.totalMovements,
    );

    // Inspect SQLite balances directly via the finance data layer.
    const db = openDatabase(path.join(dataDir, "secondbrain.sqlite"));
    let accountCountBeforeRepeat: number;
    let movementCountBeforeRepeat: number;
    let keyCountBeforeRepeat: number;
    try {
      expect(db.$client.pragma("journal_mode", { simple: true })).toBe("wal");
      const allAccounts = listAccounts(db, { limit: 100 }).items;
      const byName = new Map(allAccounts.map((a) => [a.name, a]));

      expect(byName.get("Card North")).toMatchObject({
        kind: "liability",
        currency: "MXN",
        balanceMinor: "70000",
      });
      expect(byName.get("Card South")).toMatchObject({
        kind: "liability",
        currency: "MXN",
        balanceMinor: "20000",
      });
      expect(byName.get("Card Overpaid")).toMatchObject({
        kind: "liability",
        currency: "MXN",
        balanceMinor: "-4500",
      });
      expect(byName.get("Card Exact")).toMatchObject({
        kind: "liability",
        currency: "MXN",
        balanceMinor: "12000",
      });
      expect(byName.get("Emergency Savings")).toMatchObject({
        kind: "asset",
        currency: "MXN",
        balanceMinor: "150000",
      });
      expect(byName.get("Expense: Groceries")?.balanceMinor).toBe("27000");
      expect(byName.get("Expense: Software")?.balanceMinor).toBe("10000");
      expect(byName.get("Expense: Cashback")?.balanceMinor).toBe("-2000");
      expect(byName.get("Expense: Books")?.balanceMinor).toBe("12000");
      expect(byName.get("Unassigned payment funding")?.balanceMinor).toBe(
        "-5000",
      );

      // Verify movements and memos.
      const allMovements = listMovements(db, { limit: 100 }).items;
      expect(allMovements).toHaveLength(10); // 4 openings + 6 posted txs (pending t006 excluded)
      const softwareTx = allMovements.find((m) =>
        m.memo?.includes("Cloud Storage"),
      );
      expect(softwareTx).toMatchObject({
        kind: "expense",
        amountMinor: "10000",
        effectiveOn: "2026-11-03",
        memo: "Cloud Storage — Monthly renewal [ref: ext-002]",
      });

      accountCountBeforeRepeat = allAccounts.length;
      movementCountBeforeRepeat = allMovements.length;
      keyCountBeforeRepeat = Number(
        db.$client
          .prepare("SELECT count(*) FROM finance_idempotency_keys")
          .pluck()
          .get(),
      );
    } finally {
      db.$client.close();
    }

    // Repeat apply (human text mode too): 0 new rows, reconciliation printed and passes.
    const repeatText = await runCli(
      ["import", "finance", "--source", source, "--apply"],
      env,
    );
    expect(repeatText.code).toBe(0);
    expect(repeatText.stderr).toBe("");
    expect(repeatText.stdout).toContain("already completed");
    expect(repeatText.stdout).toContain("Reconciliation (OK):");
    expect(repeatText.stdout).toContain("Card North");

    const repeatJson = await runCli(
      ["--json", "import", "finance", "--source", source, "--apply"],
      env,
    );
    expect(repeatJson.code).toBe(0);
    const repeatReport = JSON.parse(repeatJson.stdout) as FinanceImportReport;
    expect(repeatReport.apply).toMatchObject({
      alreadyCompleted: true,
      resumed: false,
      accountsCreated: 0,
      accountsExisting: accountCountBeforeRepeat,
      movementsCreated: 0,
      movementsExisting: movementCountBeforeRepeat,
      reconciliation: { ok: true, checkedAccounts: 5, mismatchedAccounts: 0 },
    });

    const dbAfter = openDatabase(path.join(dataDir, "secondbrain.sqlite"));
    try {
      expect(listAccounts(dbAfter, { limit: 100 }).items).toHaveLength(
        accountCountBeforeRepeat,
      );
      expect(listMovements(dbAfter, { limit: 100 }).items).toHaveLength(
        movementCountBeforeRepeat,
      );
      expect(
        Number(
          dbAfter.$client
            .prepare("SELECT count(*) FROM finance_idempotency_keys")
            .pluck()
            .get(),
        ),
      ).toBe(keyCountBeforeRepeat);
    } finally {
      dbAfter.$client.close();
    }
  });

  it("imports typed legacy finance notes with all movement kinds, closures, exclusions and exact balances", async () => {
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
      accountsClosed: 1,
      accountsAlreadyClosed: 0,
      reconciliation: { ok: true, checkedAccounts: 4, mismatchedAccounts: 0 },
    });
    expect(report.counts.exclusionsByCategory).toMatchObject({
      "pending-transaction": 1,
      statement: 1,
      "recurring-charge": 1,
      tombstone: 1,
    });

    const db = openDatabase(path.join(dataDir, "secondbrain.sqlite"));
    try {
      const accounts = new Map(
        listAccounts(db, { limit: 100 }).items.map((a) => [a.name, a]),
      );
      // Main Checking: 100000 + 50000 - 30000 - 25000 + 5000 = 100000
      expect(accounts.get("Main Checking")).toMatchObject({
        kind: "asset",
        balanceMinor: "100000",
        closedAt: null,
      });
      // Reserve Savings: +30000
      expect(accounts.get("Reserve Savings")).toMatchObject({
        kind: "asset",
        balanceMinor: "30000",
      });
      // Travel Card: 40000 + 12000 - 2000 - 25000 = 25000
      expect(accounts.get("Travel Card")).toMatchObject({
        kind: "liability",
        balanceMinor: "25000",
      });
      // Old Wallet: 5000 - 5000 = 0, closed after movements posted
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

    // Repeat apply on closed account replays cleanly with 0 new closures.
    const repeat = await runCli(
      ["--json", "import", "finance", "--source", source, "--apply"],
      { SB_DATA_DIR: dataDir, SB_IMPORT_STATE_DIR: stateDir },
    );
    expect(repeat.code).toBe(0);
    const repeatReport = JSON.parse(repeat.stdout) as FinanceImportReport;
    expect(repeatReport.apply).toMatchObject({
      alreadyCompleted: true,
      accountsCreated: 0,
      movementsCreated: 0,
      accountsClosed: 0,
      accountsAlreadyClosed: 1,
      reconciliation: { ok: true },
    });
  });

  it("imports disjoint structured and typed finance sources together and warns on overlapping date ranges", async () => {
    const source = await createTempDir("sb-fin-combined-src-");
    const dataDir = await createTempDir("sb-fin-combined-data-");

    await writeFixture(
      source,
      "02-Areas/Finanzas/Datos-financieros.md",
      [
        "---",
        "finance:",
        "  schemaVersion: 1",
        "  currency: MXN",
        '  reconciledAt: "2026-11-05"',
        "  cards:",
        '    - { id: card-a, name: "Card A", balanceMinor: 15000, cycleStart: "2026-10-15", asOf: "2026-11-05" }',
        "  transactions:",
        '    - { id: t1, date: "2026-10-20", card: card-a, desc: "Cafe", category: "Food", amountMinor: 5000, type: charge, status: posted }',
        "---",
      ].join("\n"),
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
    expect(report.apply?.reconciliation).toMatchObject({
      ok: true,
      checkedAccounts: 2,
      mismatchedAccounts: 0,
    });
  });

  it("resumes safely after interruption mid-accounts, mid-movements, and before final manifest, and refuses changed snapshots", async () => {
    const source = await buildStructuredFinanceVault();
    const plan = await scanLegacyFinance(source);

    const actualFinance = await vi.importActual<typeof financeData>(
      "../../src/server/data/finance.js",
    );
    const actualFs = await vi.importActual<typeof fs>("node:fs/promises");

    // Case A: crash after creating 2 accounts -> resume replays those 2 and finishes cleanly.
    const dirA = await createTempDir("sb-fin-crash-acct-");
    let createCalls = 0;
    const stopAccounts = vi
      .spyOn(financeData, "createAccount")
      .mockImplementation((db, input) => {
        createCalls++;
        if (createCalls === 3) {
          throw new Error("simulated crash mid-accounts");
        }
        return actualFinance.createAccount(db, input);
      });
    await expect(applyFinanceImport(plan, { dataDir: dirA })).rejects.toThrow(
      "simulated crash mid-accounts",
    );
    stopAccounts.mockRestore();

    const manifestA = JSON.parse(
      await readFile(path.join(dirA, "finance-import-manifest.json"), "utf8"),
    );
    expect(manifestA).toEqual({
      snapshotDigest: plan.snapshotDigest,
      databasePath: path.join(dirA, "secondbrain.sqlite"),
      completed: false,
    });

    const resumedA = await applyFinanceImport(plan, { dataDir: dirA });
    expect(resumedA).toMatchObject({
      applied: true,
      resumed: true,
      alreadyCompleted: false,
      accountsExisting: 2,
      accountsCreated: plan.accounts.length - 2,
      movementsExisting: 0,
      movementsCreated: plan.movements.length,
      reconciliation: { ok: true, checkedAccounts: 5, mismatchedAccounts: 0 },
    });

    // Case B: crash mid-movements after recording 3 movements -> resume creates 0 duplicates.
    const dirB = await createTempDir("sb-fin-crash-mov-");
    let moveCalls = 0;
    const stopMovements = vi
      .spyOn(financeData, "recordMovement")
      .mockImplementation((db, input) => {
        moveCalls++;
        if (moveCalls === 4) {
          throw new Error("simulated crash mid-movements");
        }
        return actualFinance.recordMovement(db, input);
      });
    await expect(applyFinanceImport(plan, { dataDir: dirB })).rejects.toThrow(
      "simulated crash mid-movements",
    );
    stopMovements.mockRestore();

    const resumedB = await applyFinanceImport(plan, { dataDir: dirB });
    expect(resumedB).toMatchObject({
      applied: true,
      resumed: true,
      alreadyCompleted: false,
      accountsCreated: 0,
      accountsExisting: plan.accounts.length,
      movementsExisting: 3,
      movementsCreated: plan.movements.length - 3,
      reconciliation: { ok: true, checkedAccounts: 5, mismatchedAccounts: 0 },
    });

    // Case C: crash after all DB writes before writing completed=true manifest.
    const dirC = await createTempDir("sb-fin-crash-manifest-");
    const stopManifest = vi
      .spyOn(fs, "writeFile")
      .mockImplementation(async (file, content, opts) => {
        if (
          typeof content === "string" &&
          content.includes('"completed": true')
        ) {
          throw new Error("simulated crash before final manifest");
        }
        return actualFs.writeFile(file, content, opts);
      });
    await expect(applyFinanceImport(plan, { dataDir: dirC })).rejects.toThrow(
      "simulated crash before final manifest",
    );
    stopManifest.mockRestore();

    const resumedC = await applyFinanceImport(plan, { dataDir: dirC });
    expect(resumedC).toMatchObject({
      applied: true,
      resumed: true,
      alreadyCompleted: false,
      accountsCreated: 0,
      accountsExisting: plan.accounts.length,
      movementsCreated: 0,
      movementsExisting: plan.movements.length,
      reconciliation: { ok: true },
    });

    // Case D: changing the source snapshot refuses to resume.
    const dirD = await createTempDir("sb-fin-changed-");
    let firstMove = true;
    const stopBeforeFinish = vi
      .spyOn(financeData, "recordMovement")
      .mockImplementation((db, input) => {
        if (firstMove) {
          firstMove = false;
          throw new Error("interrupted before movements");
        }
        return actualFinance.recordMovement(db, input);
      });
    await expect(applyFinanceImport(plan, { dataDir: dirD })).rejects.toThrow(
      "interrupted before movements",
    );
    stopBeforeFinish.mockRestore();

    const datosPath = path.join(
      source,
      "02-Areas",
      "Finanzas",
      "Datos-financieros.md",
    );
    await writeFile(
      datosPath,
      `${await readFile(datosPath, "utf8")}\n<!-- mutated -->\n`,
    );
    const changedPlan = await scanLegacyFinance(source);
    await expect(
      applyFinanceImport(changedPlan, { dataDir: dirD }),
    ).rejects.toThrow("Source snapshot changed");
  });

  it("detects reconciliation mismatches, prints per-account comparison, and exits 1", async () => {
    // Case A: typed legacy account declares closing balance 999999 vs confirmed tx sum 100000.
    const mismatchSource = await buildTypedFinanceVault({
      mismatchedBalance: 999999,
    });
    const dirA = await createTempDir("sb-fin-mismatch-a-");
    const resA = await runCli(
      ["import", "finance", "--source", mismatchSource, "--apply"],
      { SB_DATA_DIR: dirA },
    );
    expect(resA.code).toBe(1);
    expect(resA.stdout).toContain("Reconciliation (MISMATCH):");
    expect(resA.stdout).toContain("Main Checking");
    expect(resA.stdout).toContain("999999");
    expect(resA.stdout).toContain("100000");
    expect(resA.stdout).toContain("MISMATCH");
    expect(resA.stderr).toContain("Reconciliation failed");

    // Manifest must remain incomplete after reconciliation failure.
    const manifestA = JSON.parse(
      await readFile(path.join(dirA, "finance-import-manifest.json"), "utf8"),
    );
    expect(manifestA.completed).toBe(false);

    // Case B: structured finance applied cleanly, then ledger drifts via an extra movement ->
    // re-running apply detects the exact per-account difference and fails with exit 1.
    const structuredSource = await buildStructuredFinanceVault();
    const dirB = await createTempDir("sb-fin-mismatch-b-");
    const initial = await runCli(
      ["--json", "import", "finance", "--source", structuredSource, "--apply"],
      { SB_DATA_DIR: dirB },
    );
    expect(initial.code).toBe(0);

    const db = openDatabase(path.join(dirB, "secondbrain.sqlite"));
    try {
      const accounts = new Map(
        listAccounts(db, { limit: 100 }).items.map((a) => [a.name, a]),
      );
      const cardNorth = accounts.get("Card North");
      const groceries = accounts.get("Expense: Groceries");
      if (!cardNorth || !groceries) {
        throw new Error("Expected imported accounts");
      }
      recordMovement(db, {
        key: "drift-charge-1",
        kind: "expense",
        debitAccountId: groceries.id,
        creditAccountId: cardNorth.id,
        currency: "MXN",
        amountMinor: "5500",
        effectiveOn: "2026-11-06",
        memo: "Out-of-band ledger drift",
      });
    } finally {
      db.$client.close();
    }

    const drifted = await runCli(
      ["--json", "import", "finance", "--source", structuredSource, "--apply"],
      { SB_DATA_DIR: dirB },
    );
    expect(drifted.code).toBe(1);
    expect(drifted.stderr).toContain("Reconciliation failed");
    const driftedReport = JSON.parse(drifted.stdout) as FinanceImportReport;
    expect(driftedReport.ok).toBe(false);
    expect(driftedReport.apply?.reconciliation.ok).toBe(false);
    expect(driftedReport.apply?.reconciliation.mismatchedAccounts).toBe(1);
    expect(
      driftedReport.apply?.reconciliation.accounts.find(
        (a) => a.name === "Card North",
      ),
    ).toMatchObject({
      legacyClosingMinor: "70000",
      ledgerBalanceMinor: "75500",
      differenceMinor: "5500",
      matched: false,
    });

    // Case C: direct reconcileFinanceLedger detects missing account in SQLite.
    const plan = await scanLegacyFinance(structuredSource);
    const dbMissing = openDatabase(path.join(dirB, "secondbrain.sqlite"));
    try {
      const rec = reconcileFinanceLedger(dbMissing, plan, new Map());
      expect(rec.ok).toBe(false);
      expect(rec.mismatchedAccounts).toBe(5);
    } finally {
      dbMissing.$client.close();
    }
  });

  it("rejects malformed input across structured notes, typed notes, and overlapping sources with exit 1 and zero DB writes", async () => {
    const dataDir = await createTempDir("sb-fin-malformed-data-");
    const dbFile = path.join(dataDir, "secondbrain.sqlite");

    // 1. Broken YAML syntax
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

    // 2. YAML alias bomb & duplicate YAML keys
    const aliasDir = await createTempDir("sb-fin-bad-alias-");
    await writeFixture(
      aliasDir,
      "02-Areas/Finanzas/Datos-financieros.md",
      [
        "---",
        "a: &a [1, 2, 3, 4, 5]",
        "b: &b [*a, *a, *a, *a, *a]",
        "c: &c [*b, *b, *b, *b, *b]",
        "d: &d [*c, *c, *c, *c, *c]",
        "---",
      ].join("\n"),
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

    // 3. Invalid structured fields: schemaVersion, currency, date, amount, wrong sign, unknown card, missing opening date, dup tx id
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
        "    - id: c1",
        '      name: "Card One"',
        "      balanceMinor: 5000",
        "  transactions:",
        "    - id: t1",
        '      date: "2026-02-30"',
        "      card: c1",
        '      desc: "Bad date"',
        "      amountMinor: 100",
        "      type: charge",
        "    - id: t2",
        '      date: "2026-11-01"',
        "      card: missing-card",
        '      desc: "Missing card"',
        "      amountMinor: 100",
        "      type: charge",
        "    - id: t3",
        '      date: "2026-11-01"',
        "      card: c1",
        '      desc: "Wrong sign payment"',
        "      amountMinor: 500",
        "      type: payment",
        "    - id: t4",
        '      date: "2026-11-01"',
        "      card: c1",
        '      desc: "Fractional amount"',
        "      amountMinor: 12.5",
        "      type: charge",
        "    - id: t4",
        '      date: "2026-11-02"',
        "      card: c1",
        '      desc: "Duplicate id"',
        "      amountMinor: 100",
        "      type: charge",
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
    const badCodes = new Set(
      (JSON.parse(badFieldsRes.stdout) as FinanceImportReport).errors.map(
        (e) => e.code,
      ),
    );
    expect(badCodes).toEqual(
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

    // 4. Invalid typed notes: invalid transfer pair (asset -> credit), cross-currency, unknown account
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
      `---\ntype: movimiento\ntitle: Bad transfer to credit\ntransactionType: transfer\namountMinor: 100\naccountId: ${ACC_CHECKING}\notherAccountId: ${ACC_CREDIT}\ndate: "2026-11-01"\nstatus: confirmed\n---\n`,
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
    const badTypedCodes = new Set(
      (JSON.parse(badTypedRes.stdout) as FinanceImportReport).errors.map(
        (e) => e.code,
      ),
    );
    expect(badTypedCodes).toEqual(
      new Set(["invalid-transaction", "invalid-currency"]),
    );

    // 5. Overlap between structured note and typed notes on the same account name
    const overlapDir = await createTempDir("sb-fin-overlap-");
    await writeFixture(
      overlapDir,
      "02-Areas/Finanzas/Datos-financieros.md",
      [
        "---",
        "finance:",
        "  schemaVersion: 1",
        "  currency: MXN",
        '  reconciledAt: "2026-11-05"',
        "  cards:",
        '    - { id: shared, name: "Shared Card", balanceMinor: 1000 }',
        "---",
      ].join("\n"),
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

    // 6. Empty source or secondary-export-only source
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

  it("returns documented CLI exit codes for help, usage, config, and active-ledger safety", async () => {
    const source = await buildStructuredFinanceVault();
    const nonMdFile = path.join(
      source,
      "02-Areas",
      "Finanzas",
      "statement-nov.pdf",
    );

    // Exit 0: help flags work offline without env vars.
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

    // Exit 2: usage errors.
    for (const args of [
      ["import", "finance"],
      ["import", "finance", "--source", "   "],
      ["import", "finance", "--source", path.join(source, "does-not-exist")],
      ["import", "finance", "--source", nonMdFile],
      ["import", "finance", "--source", source, "extra-arg"],
      ["import", "finance", "--source", source, "--unknown"],
    ]) {
      const res = await runCli(args, {});
      expect(res.code, args.join(" ")).toBe(2);
      expect(res.stdout).toBe("");
      expect(res.stderr).toContain("--help");
    }

    // Exit 3: configuration errors on --apply.
    const configCases: [NodeJS.ProcessEnv, string][] = [
      [{}, "SB_DATA_DIR"],
      [{ SB_DATA_DIR: path.join(source, "data") }, "separate from"],
    ];
    for (const [env, expected] of configCases) {
      const res = await runCli(
        ["import", "finance", "--source", source, "--apply"],
        env,
      );
      expect(res.code, expected).toBe(3);
      expect(res.stdout).toBe("");
      expect(res.stderr).toContain(expected);
    }

    // Exit 1: refusing to overwrite an active non-empty finance ledger without a manifest.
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
    expect(activeRes.stdout).toBe("");
    expect(activeRes.stderr).toContain("active finance ledger");

    // Exit 1: manifest pointing to a different database.
    const target = await createTempDir("sb-fin-manifest-diff-");
    const data1 = path.join(target, "data1");
    const data2 = path.join(target, "data2");
    const state = path.join(target, "state");
    const okRes = await runCli(
      ["import", "finance", "--source", source, "--apply"],
      { SB_DATA_DIR: data1, SB_IMPORT_STATE_DIR: state },
    );
    expect(okRes.code).toBe(0);
    const diffRes = await runCli(
      ["import", "finance", "--source", source, "--apply"],
      { SB_DATA_DIR: data2, SB_IMPORT_STATE_DIR: state },
    );
    expect(diffRes.code).toBe(1);
    expect(diffRes.stderr).toContain("different database");
  });
});
