/** Offline legacy vault importer entrypoint. */
import { applyVaultImport } from "./apply.js";
import { buildVaultImportReport, formatVaultImportReport } from "./report.js";
import { scanLegacyVault } from "./scan.js";
import { ImportError, type VaultImportReport } from "./types.js";

interface RunVaultImportOptions {
  source: string;
  apply: boolean;
  env: NodeJS.ProcessEnv;
}

export async function runVaultImport(
  options: RunVaultImportOptions,
): Promise<VaultImportReport> {
  const plan = await scanLegacyVault(options.source);
  if (!options.apply) {
    return buildVaultImportReport(plan);
  }

  const dataDir = options.env.SB_DATA_DIR?.trim();
  if (!dataDir) {
    throw new ImportError(
      3,
      "Set SB_DATA_DIR to the target SQLite data directory before running --apply.",
    );
  }
  const notesDir = options.env.SB_NOTES_DIR?.trim();
  if (!notesDir) {
    throw new ImportError(
      3,
      "Set SB_NOTES_DIR to the target notes Git checkout before running --apply.",
    );
  }
  const stateDir = options.env.SB_IMPORT_STATE_DIR?.trim() || undefined;

  const summary = await applyVaultImport(plan, {
    dataDir,
    notesDir,
    stateDir,
  });

  return buildVaultImportReport(plan, summary);
}

export function renderVaultImportReport(
  report: VaultImportReport,
  json: boolean,
): string {
  return json ? JSON.stringify(report) : formatVaultImportReport(report);
}
