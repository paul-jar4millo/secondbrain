/** Offline legacy vault importer entrypoint. */
import { type ApplyVaultOptions, applyVaultImport } from "./apply.js";
import { buildVaultImportReport, formatVaultImportReport } from "./report.js";
import { scanLegacyVault } from "./scan.js";
import { ImportConfigError, type VaultImportReport } from "./types.js";

export { applyVaultImport, IMPORT_GIT_AUTHOR } from "./apply.js";
export {
  cleanInlineTitle,
  legacyStableId,
  parseFrontmatter,
  splitFrontmatter,
} from "./parse.js";
export { buildVaultImportReport, formatVaultImportReport } from "./report.js";
export { LEGACY_EXCLUDED_ROOTS, scanLegacyVault } from "./scan.js";
export {
  type ExcludedEntry,
  type ExclusionReason,
  ImportConfigError,
  ImportExecutionError,
  ImportUsageError,
  type ImportWarning,
  type ImportWarningCode,
  type PlannedFileCopy,
  type PlannedProject,
  type PlannedTask,
  type VaultImportApplySummary,
  type VaultImportManifest,
  type VaultImportPlan,
  type VaultImportReport,
} from "./types.js";

export interface RunVaultImportOptions {
  source: string;
  apply: boolean;
  env: NodeJS.ProcessEnv;
  onPhase?: ApplyVaultOptions["onPhase"];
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
    throw new ImportConfigError(
      "Set SB_DATA_DIR to the target SQLite data directory before running --apply.",
    );
  }
  const notesDir = options.env.SB_NOTES_DIR?.trim();
  if (!notesDir) {
    throw new ImportConfigError(
      "Set SB_NOTES_DIR to the target notes Git checkout before running --apply.",
    );
  }
  const stateDir = options.env.SB_IMPORT_STATE_DIR?.trim() || undefined;

  const summary = await applyVaultImport(plan, {
    dataDir,
    notesDir,
    stateDir,
    onPhase: options.onPhase,
  });

  return buildVaultImportReport(plan, summary);
}

export function renderVaultImportReport(
  report: VaultImportReport,
  json: boolean,
): string {
  return json ? JSON.stringify(report) : formatVaultImportReport(report);
}
