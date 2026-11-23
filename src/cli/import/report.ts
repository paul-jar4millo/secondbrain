/** Formats dry-run and apply reports for `sb import vault`. */
import { terminalMessage } from "../output.js";
import type { VaultImportPlan, VaultImportReport } from "./types.js";

export function buildVaultImportReport(
  plan: VaultImportPlan,
  applySummary?: VaultImportReport["apply"],
): VaultImportReport {
  const notesToCopy = plan.filesToCopy.filter(
    (file) => file.kind === "note",
  ).length;
  const attachmentsToCopy = plan.filesToCopy.length - notesToCopy;
  const standaloneTasks = plan.tasks.filter(
    (task) => task.sourceKind === "document",
  ).length;
  const inlineTasks = plan.tasks.length - standaloneTasks;
  const excludedFinance = plan.excluded.filter(
    (entry) => entry.reason === "finance",
  );
  const excludedOther = plan.excluded.filter(
    (entry) => entry.reason !== "finance",
  );

  return {
    mode: applySummary ? "apply" : "dry-run",
    source: plan.sourceRoot,
    snapshotDigest: plan.snapshotDigest,
    counts: {
      notesToCopy,
      attachmentsToCopy,
      projectsToCreate: plan.projects.length,
      tasksToCreate: plan.tasks.length,
      standaloneTasks,
      inlineTasks,
      excludedFinance: excludedFinance.length,
      excludedOther: excludedOther.length,
      warnings: plan.warnings.length,
    },
    filesToCopy: plan.filesToCopy.map(({ path, kind, sha256 }) => ({
      path,
      kind,
      sha256,
    })),
    projects: plan.projects.map(({ legacyId, sourcePath, title, status }) => ({
      legacyId,
      sourcePath,
      title,
      status,
    })),
    tasks: plan.tasks.map(
      ({
        legacyId,
        sourcePath,
        sourceKind,
        sourceLine,
        title,
        status,
        resolvedProjectLegacyId,
      }) => ({
        legacyId,
        sourcePath,
        sourceKind,
        ...(sourceLine !== undefined && { sourceLine }),
        title,
        status,
        projectLegacyId: resolvedProjectLegacyId,
      }),
    ),
    excludedFinance,
    excludedOther,
    warnings: plan.warnings,
    ...(applySummary && { apply: applySummary }),
  };
}

export function formatVaultImportReport(report: VaultImportReport): string {
  const lines: string[] = [];
  const header =
    report.mode === "apply"
      ? report.apply?.alreadyCompleted
        ? "Vault import (apply — already completed, no changes)"
        : report.apply?.resumed
          ? "Vault import (apply — resumed)"
          : "Vault import (apply)"
      : "Vault import (dry-run — no changes written)";

  lines.push(header);
  lines.push(`Source: ${terminalMessage(report.source)}`);
  lines.push(`Snapshot: ${report.snapshotDigest.slice(0, 16)}`);
  lines.push("");
  lines.push("Summary:");
  lines.push(`  Notes to copy: ${report.counts.notesToCopy}`);
  if (report.counts.attachmentsToCopy > 0) {
    lines.push(`  Attachments to copy: ${report.counts.attachmentsToCopy}`);
  }
  lines.push(`  Projects to create: ${report.counts.projectsToCreate}`);
  lines.push(
    `  Tasks to create: ${report.counts.tasksToCreate} (${report.counts.standaloneTasks} standalone, ${report.counts.inlineTasks} inline)`,
  );
  lines.push(
    `  Excluded finance sources: ${report.counts.excludedFinance} (finance import is handled in a later PR)`,
  );
  lines.push(
    `  Skipped/excluded other entries: ${report.counts.excludedOther}`,
  );
  lines.push(`  Warnings: ${report.counts.warnings}`);

  if (report.apply) {
    lines.push("");
    lines.push("Apply result:");
    lines.push(`  Notes checkout: ${terminalMessage(report.apply.notesDir)}`);
    lines.push(`  Database: ${terminalMessage(report.apply.databasePath)}`);
    lines.push(`  Manifest: ${terminalMessage(report.apply.manifestPath)}`);
    lines.push(
      `  Files copied: ${report.apply.filesCopied} (commit: ${report.apply.commitOid ?? "none"}${report.apply.notesCommitted ? ", new commit" : ", no new commit"})`,
    );
    lines.push(
      `  Projects: ${report.apply.projectsCreated} created, ${report.apply.projectsExisting} already present`,
    );
    lines.push(
      `  Tasks: ${report.apply.tasksCreated} created, ${report.apply.tasksExisting} already present`,
    );
  }

  if (report.excludedFinance.length > 0) {
    lines.push("");
    lines.push("Excluded finance sources (excluded — imported separately):");
    for (const entry of report.excludedFinance) {
      lines.push(
        `  - ${terminalMessage(entry.path)} (${terminalMessage(entry.detail)})`,
      );
    }
  }

  if (report.excludedOther.length > 0) {
    lines.push("");
    lines.push("Skipped/excluded entries:");
    for (const entry of report.excludedOther) {
      lines.push(
        `  - [${entry.reason}] ${terminalMessage(entry.path)}: ${terminalMessage(entry.detail)}`,
      );
    }
  }

  if (report.warnings.length > 0) {
    lines.push("");
    lines.push("Warnings:");
    for (const warning of report.warnings) {
      const location =
        warning.line !== undefined
          ? `${warning.path}:${warning.line}`
          : warning.path;
      lines.push(
        `  - [${warning.code}] ${terminalMessage(location)}: ${terminalMessage(warning.message)}`,
      );
    }
  }

  if (report.mode === "dry-run") {
    lines.push("");
    lines.push(
      "Re-run with --apply when ready to write to SB_NOTES_DIR and SB_DATA_DIR.",
    );
  }

  return `${lines.join("\n")}\n`;
}
