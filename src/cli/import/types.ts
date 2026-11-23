/** Shared types and error classes for the offline legacy vault importer. */

export type ProjectStatus = "active" | "archived";
export type TaskStatus = "pending" | "doing" | "done" | "cancelled";
export type TaskRecurrence = "daily" | "weekly" | "monthly";

export type ImportWarningCode =
  | "malformed-frontmatter"
  | "malformed-inline-metadata"
  | "duplicate-id"
  | "missing-project"
  | "unsupported-status"
  | "unsupported-recurrence"
  | "invalid-field"
  | "invalid-date"
  | "invalid-title"
  | "link-to-moved-document";

export type ExclusionReason =
  | "finance"
  | "hidden"
  | "excluded-root"
  | "symlink"
  | "secret"
  | "unsafe-path"
  | "tombstone"
  | "duplicate-id"
  | "invalid-record";

export interface ImportWarning {
  code: ImportWarningCode;
  path: string;
  line?: number;
  message: string;
  legacyId?: string;
  target?: string;
}

export interface ExcludedEntry {
  path: string;
  reason: ExclusionReason;
  detail: string;
}

export interface PlannedFileCopy {
  path: string;
  kind: "note" | "attachment";
  sha256: string;
  sizeBytes: number;
  sourceAbsolutePath: string;
}

export interface PlannedProject {
  legacyId: string;
  sourcePath: string;
  title: string;
  bodyMd: string;
  status: ProjectStatus;
  createdAt: number;
  updatedAt: number;
}

export interface PlannedTask {
  legacyId: string;
  sourcePath: string;
  sourceKind: "document" | "inline-task";
  sourceLine?: number;
  title: string;
  bodyMd: string;
  status: TaskStatus;
  priority: boolean;
  dueOn: string | null;
  plannedOn: string | null;
  recurrence: TaskRecurrence | null;
  recurrenceDay: number | null;
  projectLegacyId: string | null;
  resolvedProjectLegacyId: string | null;
  createdAt: number;
  updatedAt: number;
  closedAt: number | null;
}

export interface VaultImportPlan {
  sourceRoot: string;
  snapshotDigest: string;
  filesToCopy: PlannedFileCopy[];
  projects: PlannedProject[];
  tasks: PlannedTask[];
  excluded: ExcludedEntry[];
  warnings: ImportWarning[];
}

export type ImportManifestPhase =
  | "started"
  | "notes-copied"
  | "notes-committed"
  | "db-imported"
  | "completed";

export interface VaultImportManifest {
  version: 1;
  snapshotDigest: string;
  phase: ImportManifestPhase;
  startedAt: string;
  updatedAt: string;
  notesDir: string;
  databasePath: string;
  notesCommitOid: string | null;
  copiedFiles: { path: string; sha256: string }[];
  projectLegacyIds: string[];
  taskLegacyIds: string[];
}

export interface VaultImportApplySummary {
  applied: boolean;
  alreadyCompleted: boolean;
  resumed: boolean;
  notesDir: string;
  databasePath: string;
  manifestPath: string;
  commitOid: string | null;
  notesCommitted: boolean;
  filesCopied: number;
  projectsCreated: number;
  projectsExisting: number;
  tasksCreated: number;
  tasksExisting: number;
}

export interface VaultImportReport {
  mode: "dry-run" | "apply";
  source: string;
  snapshotDigest: string;
  counts: {
    notesToCopy: number;
    attachmentsToCopy: number;
    projectsToCreate: number;
    tasksToCreate: number;
    standaloneTasks: number;
    inlineTasks: number;
    excludedFinance: number;
    excludedOther: number;
    warnings: number;
  };
  filesToCopy: { path: string; kind: "note" | "attachment"; sha256: string }[];
  projects: {
    legacyId: string;
    sourcePath: string;
    title: string;
    status: ProjectStatus;
  }[];
  tasks: {
    legacyId: string;
    sourcePath: string;
    sourceKind: "document" | "inline-task";
    sourceLine?: number;
    title: string;
    status: TaskStatus;
    projectLegacyId: string | null;
  }[];
  excludedFinance: ExcludedEntry[];
  excludedOther: ExcludedEntry[];
  warnings: ImportWarning[];
  apply?: VaultImportApplySummary;
}

export class ImportUsageError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ImportUsageError";
  }
}

export class ImportConfigError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ImportConfigError";
  }
}

export class ImportExecutionError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ImportExecutionError";
  }
}
