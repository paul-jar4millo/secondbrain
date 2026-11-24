/** Formats dry-run, apply, exclusion and reconciliation reports for `sb import finance`. */
import { terminalMessage } from "../output.js";
import type {
  FinanceExclusionCategory,
  FinanceImportApplySummary,
  FinanceImportPlan,
  FinanceImportReport,
} from "./finance-types.js";

function table(headers: string[], rows: string[][]): string[] {
  const widths = headers.map((header) => header.length);
  for (const row of rows) {
    for (const [column, value] of row.entries()) {
      widths[column] = Math.max(widths[column] ?? 0, value.length);
    }
  }
  return [headers, ...rows].map((row) =>
    row
      .map((value, i) =>
        i === row.length - 1 ? value : value.padEnd(widths[i] ?? 0),
      )
      .join("  "),
  );
}

export function buildFinanceImportReport(
  plan: FinanceImportPlan,
  applySummary?: FinanceImportApplySummary,
): FinanceImportReport {
  const accountNamesByRef = new Map(
    plan.accounts.map((account) => [account.ref, account.name]),
  );
  const legacyAccounts = plan.accounts.filter(
    (account) => account.role === "legacy",
  ).length;
  const openingMovements = plan.movements.filter(
    (movement) => movement.kind === "opening",
  ).length;
  const exclusionsByCategory: Partial<
    Record<FinanceExclusionCategory, number>
  > = {};
  for (const exclusion of plan.exclusions) {
    exclusionsByCategory[exclusion.category] =
      (exclusionsByCategory[exclusion.category] ?? 0) + 1;
  }

  const activeRecords = { installment: 0, recurring: 0, pending: 0 };
  for (const record of plan.activeRecords) activeRecords[record.kind]++;
  let ok = plan.errors.length === 0;
  let failureSummary: string | undefined;
  if (plan.errors.length > 0) {
    failureSummary = `Finance import found ${plan.errors.length} blocking error(s). Fix or narrow --source before applying.`;
  } else if (applySummary?.reconciliation && !applySummary.reconciliation.ok) {
    ok = false;
    failureSummary = `Reconciliation failed: ${applySummary.reconciliation.mismatchedAccounts} of ${applySummary.reconciliation.checkedAccounts} account(s) did not match expected balances. All ledger writes were rolled back.`;
  }

  return {
    ok,
    mode: applySummary ? "apply" : "dry-run",
    source: plan.sourceRoot,
    defaultCurrency: plan.defaultCurrency,
    snapshotDigest: plan.snapshotDigest,
    ...(failureSummary !== undefined && { failureSummary }),
    counts: {
      sources: plan.sources.length,
      legacyAccounts,
      contraAccounts: plan.accounts.length - legacyAccounts,
      totalAccounts: plan.accounts.length,
      openingMovements,
      regularMovements: plan.movements.length - openingMovements,
      totalMovements: plan.movements.length,
      activeRecords,
      accountsToClose: plan.accounts.filter((account) => account.closed).length,
      exclusions: plan.exclusions.length,
      exclusionsByCategory,
      warnings: plan.warnings.length,
      errors: plan.errors.length,
    },
    sources: plan.sources,
    accounts: plan.accounts.map(
      ({ ref: _, idempotencyKey: _k, closeIdempotencyKey: _c, ...rest }) =>
        rest,
    ),
    movements: plan.movements.map(
      ({ idempotencyKey: _, debitAccountRef, creditAccountRef, ...rest }) => ({
        ...rest,
        debitAccountName:
          accountNamesByRef.get(debitAccountRef) ?? debitAccountRef,
        creditAccountName:
          accountNamesByRef.get(creditAccountRef) ?? creditAccountRef,
      }),
    ),
    exclusions: plan.exclusions,
    warnings: plan.warnings,
    errors: plan.errors,
    ...(applySummary && { apply: applySummary }),
  };
}

function appendBulletSection(
  lines: string[],
  title: string,
  items: { tag: string; sourcePath: string; legacyId?: string; text: string }[],
) {
  if (items.length === 0) return;
  lines.push("", title);
  for (const item of items) {
    const idPart = item.legacyId ? ` (${terminalMessage(item.legacyId)})` : "";
    lines.push(
      `  - [${item.tag}] ${terminalMessage(item.sourcePath)}${idPart}: ${terminalMessage(item.text)}`,
    );
  }
}

export function formatFinanceImportReport(report: FinanceImportReport): string {
  const header =
    report.mode === "apply"
      ? !report.ok
        ? "Finance import (apply — reconciliation mismatch, rolled back)"
        : report.apply?.alreadyCompleted
          ? "Finance import (apply — already completed, no changes)"
          : "Finance import (apply)"
      : report.ok
        ? "Finance import (dry-run — no changes written)"
        : "Finance import (dry-run — blocked by errors)";

  const lines: string[] = [
    header,
    `Source: ${terminalMessage(report.source)}`,
    `Snapshot: ${report.snapshotDigest.slice(0, 16)}`,
    `Default currency: ${report.defaultCurrency}`,
    "",
    "Summary:",
    `  Finance sources discovered: ${report.counts.sources}`,
    `  Accounts: ${report.counts.totalAccounts} (${report.counts.legacyAccounts} legacy, ${report.counts.contraAccounts} ledger contra)`,
    `  Movements: ${report.counts.totalMovements} (${report.counts.openingMovements} opening, ${report.counts.regularMovements} regular)`,
  ];
  const active = report.counts.activeRecords;
  lines.push(
    `  Active records: ${active.installment} installments, ${active.recurring} recurring charges, ${active.pending} pending movements`,
  );
  if (report.counts.accountsToClose > 0) {
    lines.push(`  Accounts to close: ${report.counts.accountsToClose}`);
  }
  lines.push(
    `  Excluded items: ${report.counts.exclusions}`,
    `  Warnings: ${report.counts.warnings}`,
    `  Errors: ${report.counts.errors}`,
  );

  const legacyAccounts = report.accounts.filter((a) => a.role === "legacy");
  if (legacyAccounts.length > 0 && report.mode === "dry-run") {
    lines.push("", "Legacy accounts (planned):");
    for (const row of table(
      [
        "Account",
        "Kind",
        "Currency",
        "Opening Date",
        "Opening (minor)",
        "Closing (minor)",
        "As Of",
      ],
      legacyAccounts.map((a) => [
        terminalMessage(a.name),
        a.kind,
        a.currency,
        a.openingDate ?? "-",
        a.openingMinor ?? "-",
        a.expectedClosingMinor ?? "-",
        a.asOf ?? "-",
      ]),
    )) {
      lines.push(`  ${row}`);
    }

    const plugs = legacyAccounts.filter(
      (a) =>
        a.sourceKind === "structured-card" &&
        a.openingMinor !== null &&
        a.openingMinor !== "0",
    );
    if (plugs.length > 0) {
      lines.push("", "Derived opening balances (plugs):");
      for (const row of table(
        [
          "Account",
          "Opening Date",
          "Plug (minor)",
          "Posted Txs (minor)",
          "Stated Closing (minor)",
        ],
        plugs.map((a) => [
          terminalMessage(a.name),
          a.openingDate ?? "-",
          a.openingMinor ?? "0",
          a.postedDeltaMinor ?? "0",
          a.expectedClosingMinor ?? "-",
        ]),
      )) {
        lines.push(`  ${row}`);
      }
      lines.push(
        "  Plugs equal stated card closing minus imported posted transactions; verify against prior statements.",
      );
    }

    const decisions: string[] = [];
    if ((report.counts.exclusionsByCategory["cash-flow-projection"] ?? 0) > 0) {
      decisions.push(
        "finance.cash[] rows are excluded as projections, not asset balances (owner option: add real cash balances explicitly).",
      );
    }
    if (
      (report.counts.exclusionsByCategory["unfunded-card-payment"] ?? 0) > 0
    ) {
      decisions.push(
        "Structured card payments are skipped because legacy notes omit the funding bank account and closing balances already reflect them (owner option: map each card to a funding account).",
      );
    }
    if (
      report.movements.some(
        (m) => m.sourceKind === "structured-tx" && m.kind === "refund",
      )
    ) {
      decisions.push(
        "Structured cashback/reversals are booked as refund movements crediting Expense:<category> because ledger income only debits asset accounts (owner option: extend ledger income to liabilities).",
      );
    }
    if (decisions.length > 0) {
      lines.push("", "Owner decisions (defaults applied):");
      for (const decision of decisions) lines.push(`  - ${decision}`);
    }
  }

  if (report.apply) {
    lines.push(
      "",
      "Apply result:",
      `  Database: ${terminalMessage(report.apply.databasePath)}`,
      `  Manifest: ${terminalMessage(report.apply.manifestPath)}`,
    );
    if (report.apply.alreadyCompleted) {
      lines.push(
        "  Status: already completed (no writes performed; post-cutover balances not re-reconciled).",
      );
    } else {
      lines.push(
        `  Accounts created: ${report.apply.accountsCreated}`,
        `  Movements created: ${report.apply.movementsCreated}`,
        `  Active records created: ${report.apply.activeRecordsCreated}`,
      );
      if (report.apply.accountsClosed > 0) {
        lines.push(`  Accounts closed: ${report.apply.accountsClosed}`);
      }
      if (report.apply.rolledBack) {
        lines.push(
          "  Status: rolled back (zero ledger rows committed; manifest not written).",
        );
      }
    }

    const rec = report.apply.reconciliation;
    if (rec) {
      const scope =
        rec.oracle === "expected-balances"
          ? `verified against --expected-balances ${terminalMessage(rec.oraclePath ?? "")}`
          : "engine consistency check only: stated card closing / movement sum vs SQLite ledger; pass --expected-balances <file> for an independent check";
      lines.push(
        "",
        `Reconciliation (${rec.ok ? "OK" : "MISMATCH"} — ${scope}):`,
      );
      if (rec.accounts.length === 0) {
        lines.push("  No accounts to reconcile.");
      } else {
        for (const row of table(
          [
            "Account",
            "Kind",
            "Currency",
            "Expected Closing",
            "Ledger Balance",
            "Diff",
            "Status",
          ],
          rec.accounts.map((r) => [
            terminalMessage(r.name),
            r.kind ?? "-",
            r.currency ?? "-",
            r.expectedClosingMinor,
            r.ledgerBalanceMinor ?? "missing",
            r.differenceMinor ?? "-",
            r.matched ? "OK" : "MISMATCH",
          ]),
        )) {
          lines.push(`  ${row}`);
        }
      }
    }
  }

  appendBulletSection(
    lines,
    "Excluded items:",
    report.exclusions.map((e) => ({
      tag: e.category,
      sourcePath: e.sourcePath,
      legacyId: e.legacyId,
      text: e.label ? `${e.label}: ${e.detail}` : e.detail,
    })),
  );
  appendBulletSection(
    lines,
    "Warnings:",
    report.warnings.map((w) => ({
      tag: w.code,
      sourcePath: w.sourcePath,
      legacyId: w.legacyId,
      text: w.message,
    })),
  );
  appendBulletSection(
    lines,
    "Blocking errors:",
    report.errors.map((e) => ({
      tag: e.code,
      sourcePath: e.sourcePath,
      legacyId: e.legacyId,
      text: e.message,
    })),
  );

  if (report.mode === "dry-run" && report.ok) {
    lines.push(
      "",
      "Re-run with --apply and SB_DATA_DIR set when ready to write to SQLite.",
    );
  }
  return `${lines.join("\n")}\n`;
}
