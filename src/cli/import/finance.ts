/** Offline legacy finance importer entrypoint. */
import { applyFinanceImport, loadExpectedBalances } from "./finance-apply.js";
import {
  buildFinanceImportReport,
  formatFinanceImportReport,
} from "./finance-report.js";
import { scanLegacyFinance } from "./finance-scan.js";
import type { FinanceImportReport } from "./finance-types.js";
import { ImportError } from "./types.js";

export interface RunFinanceImportOptions {
  source: string;
  apply: boolean;
  expectedBalances?: string;
  env: NodeJS.ProcessEnv;
}

export async function runFinanceImport(
  options: RunFinanceImportOptions,
): Promise<FinanceImportReport> {
  const expectedBalances = options.expectedBalances
    ? await loadExpectedBalances(options.expectedBalances)
    : undefined;
  const plan = await scanLegacyFinance(options.source);
  if (!options.apply || plan.errors.length > 0) {
    return buildFinanceImportReport(plan);
  }

  const dataDir = options.env.SB_DATA_DIR?.trim();
  if (!dataDir) {
    throw new ImportError(
      3,
      "Set SB_DATA_DIR to the target SQLite data directory before running --apply.",
    );
  }
  const stateDir = options.env.SB_IMPORT_STATE_DIR?.trim() || undefined;

  const summary = await applyFinanceImport(plan, {
    dataDir,
    stateDir,
    expectedBalances,
  });

  return buildFinanceImportReport(plan, summary);
}

export function renderFinanceImportReport(
  report: FinanceImportReport,
  json: boolean,
): string {
  return json ? JSON.stringify(report) : formatFinanceImportReport(report);
}
