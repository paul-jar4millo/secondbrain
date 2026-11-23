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
  const contraAccounts = plan.accounts.length - legacyAccounts;
  const openingMovements = plan.movements.filter(
    (movement) => movement.kind === "opening",
  ).length;
  const regularMovements = plan.movements.length - openingMovements;
  const accountsToClose = plan.accounts.filter(
    (account) => account.closed,
  ).length;

  const exclusionsByCategory: Partial<
    Record<FinanceExclusionCategory, number>
  > = {};
  for (const exclusion of plan.exclusions) {
    exclusionsByCategory[exclusion.category] =
      (exclusionsByCategory[exclusion.category] ?? 0) + 1;
  }

  let ok = plan.errors.length === 0;
  let failureSummary: string | undefined;
  if (plan.errors.length > 0) {
    failureSummary = `Finance import found ${plan.errors.length} blocking error(s). Fix or narrow --source before applying.`;
  } else if (applySummary && !applySummary.reconciliation.ok) {
    ok = false;
    failureSummary = `Reconciliation failed: ${applySummary.reconciliation.mismatchedAccounts} of ${applySummary.reconciliation.checkedAccounts} account(s) did not match legacy closing balances.`;
  }

  return {
    ok,
    mode: applySummary ? "apply" : "dry-run",
    source: plan.sourceRoot,
    snapshotDigest: plan.snapshotDigest,
    ...(failureSummary !== undefined && { failureSummary }),
    counts: {
      sources: plan.sources.length,
      legacyAccounts,
      contraAccounts,
      totalAccounts: plan.accounts.length,
      openingMovements,
      regularMovements,
      totalMovements: plan.movements.length,
      accountsToClose,
      exclusions: plan.exclusions.length,
      exclusionsByCategory,
      warnings: plan.warnings.length,
      errors: plan.errors.length,
    },
    sources: plan.sources,
    accounts: plan.accounts.map(
      ({
        legacyId,
        role,
        sourceKind,
        sourcePath,
        name,
        kind,
        currency,
        expectedClosingMinor,
        openingDate,
        openingMinor,
        asOf,
        closed,
      }) => ({
        legacyId,
        role,
        sourceKind,
        sourcePath,
        name,
        kind,
        currency,
        expectedClosingMinor,
        openingDate,
        openingMinor,
        asOf,
        closed,
      }),
    ),
    movements: plan.movements.map(
      ({
        legacyId,
        sourceKind,
        sourcePath,
        kind,
        debitAccountRef,
        creditAccountRef,
        currency,
        amountMinor,
        effectiveOn,
        memo,
      }) => ({
        legacyId,
        sourceKind,
        sourcePath,
        kind,
        debitAccountName:
          accountNamesByRef.get(debitAccountRef) ?? debitAccountRef,
        creditAccountName:
          accountNamesByRef.get(creditAccountRef) ?? creditAccountRef,
        currency,
        amountMinor,
        effectiveOn,
        memo,
      }),
    ),
    exclusions: plan.exclusions,
    warnings: plan.warnings,
    errors: plan.errors,
    ...(applySummary && { apply: applySummary }),
  };
}

export function formatFinanceImportReport(report: FinanceImportReport): string {
  const lines: string[] = [];

  const header =
    report.mode === "apply"
      ? !report.ok
        ? "Finance import (apply — reconciliation mismatch)"
        : report.apply?.alreadyCompleted
          ? "Finance import (apply — already completed, no changes)"
          : report.apply?.resumed
            ? "Finance import (apply — resumed)"
            : "Finance import (apply)"
      : report.ok
        ? "Finance import (dry-run — no changes written)"
        : "Finance import (dry-run — blocked by errors)";

  lines.push(header);
  lines.push(`Source: ${terminalMessage(report.source)}`);
  lines.push(`Snapshot: ${report.snapshotDigest.slice(0, 16)}`);
  lines.push("");
  lines.push("Summary:");
  lines.push(`  Finance sources discovered: ${report.counts.sources}`);
  lines.push(
    `  Accounts: ${report.counts.totalAccounts} (${report.counts.legacyAccounts} legacy, ${report.counts.contraAccounts} ledger contra)`,
  );
  lines.push(
    `  Movements: ${report.counts.totalMovements} (${report.counts.openingMovements} opening, ${report.counts.regularMovements} regular)`,
  );
  if (report.counts.accountsToClose > 0) {
    lines.push(`  Accounts to close: ${report.counts.accountsToClose}`);
  }
  lines.push(`  Excluded items: ${report.counts.exclusions}`);
  lines.push(`  Warnings: ${report.counts.warnings}`);
  lines.push(`  Errors: ${report.counts.errors}`);

  const legacyAccounts = report.accounts.filter((a) => a.role === "legacy");
  if (legacyAccounts.length > 0 && report.mode === "dry-run") {
    lines.push("");
    lines.push("Legacy accounts (planned):");
    const rows = legacyAccounts.map((account) => [
      terminalMessage(account.name),
      account.kind,
      account.currency,
      account.openingDate ?? "-",
      account.openingMinor ?? "-",
      account.expectedClosingMinor ?? "-",
      account.asOf ?? "-",
    ]);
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
      rows,
    )) {
      lines.push(`  ${row}`);
    }
  }

  if (report.apply) {
    lines.push("");
    lines.push("Apply result:");
    lines.push(`  Database: ${terminalMessage(report.apply.databasePath)}`);
    lines.push(`  Manifest: ${terminalMessage(report.apply.manifestPath)}`);
    lines.push(
      `  Accounts: ${report.apply.accountsCreated} created, ${report.apply.accountsExisting} already present`,
    );
    lines.push(
      `  Movements: ${report.apply.movementsCreated} created, ${report.apply.movementsExisting} already present`,
    );
    if (
      report.apply.accountsClosed > 0 ||
      report.apply.accountsAlreadyClosed > 0
    ) {
      lines.push(
        `  Account closures: ${report.apply.accountsClosed} closed, ${report.apply.accountsAlreadyClosed} already closed`,
      );
    }

    lines.push("");
    lines.push(
      `Reconciliation (${report.apply.reconciliation.ok ? "OK" : "MISMATCH"}):`,
    );
    if (report.apply.reconciliation.accounts.length === 0) {
      lines.push("  No legacy accounts to reconcile.");
    } else {
      const rows = report.apply.reconciliation.accounts.map((row) => [
        terminalMessage(row.name),
        row.kind,
        row.currency,
        row.legacyClosingMinor,
        row.ledgerBalanceMinor ?? "missing",
        row.differenceMinor ?? "-",
        row.matched ? "OK" : "MISMATCH",
      ]);
      for (const row of table(
        [
          "Account",
          "Kind",
          "Currency",
          "Legacy Closing",
          "Ledger Balance",
          "Diff",
          "Status",
        ],
        rows,
      )) {
        lines.push(`  ${row}`);
      }
    }
  }

  if (report.exclusions.length > 0) {
    lines.push("");
    lines.push("Excluded non-representable items:");
    for (const exclusion of report.exclusions) {
      const idPart = exclusion.legacyId
        ? ` (${terminalMessage(exclusion.legacyId)})`
        : "";
      const labelPart = exclusion.label
        ? ` ${terminalMessage(exclusion.label)}:`
        : ":";
      lines.push(
        `  - [${exclusion.category}] ${terminalMessage(exclusion.sourcePath)}${idPart}${labelPart} ${terminalMessage(exclusion.detail)}`,
      );
    }
  }

  if (report.warnings.length > 0) {
    lines.push("");
    lines.push("Warnings:");
    for (const warning of report.warnings) {
      const idPart = warning.legacyId
        ? ` (${terminalMessage(warning.legacyId)})`
        : "";
      lines.push(
        `  - [${warning.code}] ${terminalMessage(warning.sourcePath)}${idPart}: ${terminalMessage(warning.message)}`,
      );
    }
  }

  if (report.errors.length > 0) {
    lines.push("");
    lines.push("Blocking errors:");
    for (const error of report.errors) {
      const idPart = error.legacyId
        ? ` (${terminalMessage(error.legacyId)})`
        : "";
      lines.push(
        `  - [${error.code}] ${terminalMessage(error.sourcePath)}${idPart}: ${terminalMessage(error.message)}`,
      );
    }
  }

  if (report.mode === "dry-run" && report.ok) {
    lines.push("");
    lines.push(
      "Re-run with --apply and SB_DATA_DIR set when ready to write to SQLite.",
    );
  }

  return `${lines.join("\n")}\n`;
}
