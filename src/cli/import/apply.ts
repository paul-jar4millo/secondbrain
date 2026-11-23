/** Applies a scanned legacy vault import offline to SQLite and the notes Git checkout. */
import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { inArray, sql } from "drizzle-orm";
import { type Database, openDatabase } from "../../server/data/db.js";
import { projects } from "../../server/data/schema/projects.js";
import { tasks } from "../../server/data/schema/tasks.js";
import { NotesGit } from "../../server/notes/git.js";
import { isMissing, noteFilename } from "../../server/notes/paths.js";
import { sha256Hex } from "./parse.js";
import {
  ImportConfigError,
  ImportExecutionError,
  type ImportManifestPhase,
  type VaultImportApplySummary,
  type VaultImportManifest,
  type VaultImportPlan,
} from "./types.js";

export const IMPORT_GIT_AUTHOR = {
  name: "import",
  email: "import@localhost",
};

const IMPORT_GIT_COMMITTER = {
  name: "Second Brain",
  email: "secondbrain@localhost",
};

const MANIFEST_FILENAME = "vault-import-manifest.json";
const GIT_ADD_BATCH_SIZE = 100;

export interface ApplyVaultOptions {
  dataDir: string;
  notesDir: string;
  stateDir?: string;
  /** Internal hook for simulating crashes during interruption tests. */
  onPhase?: (
    phase: "after-copy-file" | "after-copy" | "after-commit" | "after-db",
    detail?: string,
  ) => void | Promise<void>;
}

function parsePorcelainZ(output: string): string[] {
  const tokens = output.split("\0");
  const paths: string[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const entry = tokens[index];
    if (!entry) continue;
    const status = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (filePath) paths.push(filePath);
    if (status.includes("R") || status.includes("C")) {
      const oldPath = tokens[index + 1];
      if (oldPath) paths.push(oldPath);
      index++;
    }
  }
  return paths;
}

async function readManifest(
  manifestPath: string,
): Promise<VaultImportManifest | null> {
  try {
    const raw = await readFile(manifestPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed !== "object" ||
      !("version" in parsed) ||
      parsed.version !== 1 ||
      !("snapshotDigest" in parsed) ||
      typeof parsed.snapshotDigest !== "string" ||
      !("phase" in parsed) ||
      typeof parsed.phase !== "string"
    ) {
      throw new ImportExecutionError(
        `Import manifest at ${manifestPath} is corrupted.`,
      );
    }
    return parsed as VaultImportManifest;
  } catch (error) {
    if (isMissing(error)) return null;
    if (error instanceof ImportExecutionError) throw error;
    throw new ImportExecutionError(
      `Could not read import manifest at ${manifestPath}.`,
      { cause: error },
    );
  }
}

async function writeManifest(
  manifestPath: string,
  manifest: VaultImportManifest,
): Promise<void> {
  await mkdir(path.dirname(manifestPath), { recursive: true });
  const tempPath = `${manifestPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tempPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    await rename(tempPath, manifestPath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function headCommitOid(git: NotesGit): Promise<string | null> {
  try {
    return (await git.run(["rev-parse", "--verify", "HEAD"])).trimEnd();
  } catch {
    return null;
  }
}

async function trackedPathsInHead(git: NotesGit): Promise<Set<string>> {
  const head = await headCommitOid(git);
  if (!head) return new Set();
  const raw = await git.run(["ls-tree", "-r", "--name-only", "-z", "HEAD"]);
  return new Set(raw.split("\0").filter(Boolean));
}

async function dirtyPaths(git: NotesGit): Promise<string[]> {
  const raw = await git.run([
    "-c",
    "core.autocrlf=false",
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
  ]);
  return parsePorcelainZ(raw);
}

async function verifyCopiedFiles(
  notesDir: string,
  plan: VaultImportPlan,
): Promise<void> {
  for (const file of plan.filesToCopy) {
    const targetPath = await noteFilename(notesDir, file.path);
    let bytes: Buffer;
    try {
      bytes = await readFile(targetPath);
    } catch {
      throw new ImportExecutionError(
        `Verification failed: expected copied file is missing at ${file.path}.`,
      );
    }
    const actualSha = sha256Hex(bytes);
    if (actualSha !== file.sha256) {
      throw new ImportExecutionError(
        `Verification failed: byte hash mismatch for ${file.path}.`,
      );
    }
  }
}

async function verifyNotesCommitted(
  git: NotesGit,
  notesDir: string,
  plan: VaultImportPlan,
): Promise<void> {
  await verifyCopiedFiles(notesDir, plan);
  if (plan.filesToCopy.length === 0) return;

  const dirty = await dirtyPaths(git);
  const plannedSet = new Set(plan.filesToCopy.map((file) => file.path));
  const dirtyPlanned = dirty.filter((entry) => plannedSet.has(entry));
  if (dirtyPlanned.length > 0) {
    throw new ImportExecutionError(
      `Verification failed: imported files are not cleanly committed (${dirtyPlanned.slice(0, 5).join(", ")}).`,
    );
  }

  const tracked = await trackedPathsInHead(git);
  for (const file of plan.filesToCopy) {
    if (!tracked.has(file.path)) {
      throw new ImportExecutionError(
        `Verification failed: ${file.path} is not tracked in Git HEAD.`,
      );
    }
  }
}

function verifyDatabaseRows(db: Database, plan: VaultImportPlan): void {
  if (plan.projects.length > 0) {
    const projectIds = plan.projects.map((project) => project.legacyId);
    const existing = new Set<string>();
    for (let i = 0; i < projectIds.length; i += 500) {
      const batch = projectIds.slice(i, i + 500);
      const rows = db
        .select({ legacyId: projects.legacyId })
        .from(projects)
        .where(inArray(projects.legacyId, batch))
        .all();
      for (const row of rows) {
        if (row.legacyId) existing.add(row.legacyId);
      }
    }
    if (existing.size !== projectIds.length) {
      throw new ImportExecutionError(
        `Verification failed: expected ${projectIds.length} imported projects, found ${existing.size}.`,
      );
    }
  }

  if (plan.tasks.length > 0) {
    const taskIds = plan.tasks.map((task) => task.legacyId);
    const existing = new Set<string>();
    for (let i = 0; i < taskIds.length; i += 500) {
      const batch = taskIds.slice(i, i + 500);
      const rows = db
        .select({ legacyId: tasks.legacyId })
        .from(tasks)
        .where(inArray(tasks.legacyId, batch))
        .all();
      for (const row of rows) {
        if (row.legacyId) existing.add(row.legacyId);
      }
    }
    if (existing.size !== taskIds.length) {
      throw new ImportExecutionError(
        `Verification failed: expected ${taskIds.length} imported tasks, found ${existing.size}.`,
      );
    }
  }
}

function assertWalMode(db: Database): void {
  const mode = String(
    db.$client.pragma("journal_mode", { simple: true }),
  ).toLowerCase();
  if (mode !== "wal") {
    throw new ImportExecutionError(
      `Expected SQLite WAL journal mode, got "${mode}".`,
    );
  }
}

function countTableRows(db: Database): { projects: number; tasks: number } {
  const projectCount =
    db.select({ count: sql<number>`count(*)` }).from(projects).get()?.count ??
    0;
  const taskCount =
    db.select({ count: sql<number>`count(*)` }).from(tasks).get()?.count ?? 0;
  return { projects: Number(projectCount), tasks: Number(taskCount) };
}

async function copyFilesToNotesCheckout(
  notesDir: string,
  plan: VaultImportPlan,
  onPhase?: ApplyVaultOptions["onPhase"],
): Promise<number> {
  let copied = 0;
  for (const file of plan.filesToCopy) {
    const targetPath = await noteFilename(notesDir, file.path);
    const sourceBytes = await readFile(file.sourceAbsolutePath);
    if (sha256Hex(sourceBytes) !== file.sha256) {
      throw new ImportExecutionError(
        `Source file changed during import: ${file.path}. Re-run on a frozen copy.`,
      );
    }

    const existingBytes = await readFile(targetPath).catch((error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    });
    if (!existingBytes || sha256Hex(existingBytes) !== file.sha256) {
      await mkdir(path.dirname(targetPath), { recursive: true });
      await writeFile(targetPath, sourceBytes);
      copied++;
      await onPhase?.("after-copy-file", file.path);
    }
  }
  return copied;
}

async function commitCopiedFiles(
  git: NotesGit,
  plan: VaultImportPlan,
): Promise<{ commitOid: string | null; committed: boolean }> {
  if (plan.filesToCopy.length === 0) {
    return { commitOid: null, committed: false };
  }

  const paths = plan.filesToCopy.map((file) => file.path);
  for (let i = 0; i < paths.length; i += GIT_ADD_BATCH_SIZE) {
    const batch = paths.slice(i, i + GIT_ADD_BATCH_SIZE);
    await git.run([
      "-c",
      "core.autocrlf=false",
      "-c",
      "core.safecrlf=false",
      "add",
      "--",
      ...batch,
    ]);
  }

  const staged = (
    await git.run([
      "-c",
      "core.autocrlf=false",
      "diff",
      "--cached",
      "--name-only",
      "-z",
    ])
  )
    .split("\0")
    .filter(Boolean);

  if (staged.length === 0) {
    return { commitOid: await headCommitOid(git), committed: false };
  }

  const fileLabel = paths.length === 1 ? "1 file" : `${paths.length} files`;
  await git.run(
    [
      "-c",
      "core.autocrlf=false",
      "-c",
      "core.safecrlf=false",
      "commit",
      "--no-gpg-sign",
      "-m",
      `Import legacy vault (${fileLabel})`,
    ],
    IMPORT_GIT_AUTHOR,
  );

  const oid = await headCommitOid(git);
  return { commitOid: oid, committed: true };
}

function importStructuredData(
  db: Database,
  plan: VaultImportPlan,
): {
  projectsCreated: number;
  projectsExisting: number;
  tasksCreated: number;
  tasksExisting: number;
} {
  return db.transaction(
    (tx) => {
      const legacyProjectToId = new Map<string, number>();
      let projectsCreated = 0;
      let projectsExisting = 0;

      // Load any existing legacy projects first so retries reuse their SQLite IDs.
      const existingProjects = tx
        .select({ id: projects.id, legacyId: projects.legacyId })
        .from(projects)
        .all();
      for (const row of existingProjects) {
        if (row.legacyId) legacyProjectToId.set(row.legacyId, row.id);
      }

      for (const project of plan.projects) {
        if (legacyProjectToId.has(project.legacyId)) {
          projectsExisting++;
          continue;
        }
        const inserted = tx
          .insert(projects)
          .values({
            legacyId: project.legacyId,
            title: project.title,
            bodyMd: project.bodyMd,
            status: project.status,
            createdAt: project.createdAt,
            updatedAt: project.updatedAt,
          })
          .returning({ id: projects.id })
          .get();
        legacyProjectToId.set(project.legacyId, inserted.id);
        projectsCreated++;
      }

      const existingTaskLegacyIds = new Set<string>();
      const existingTasks = tx
        .select({ legacyId: tasks.legacyId })
        .from(tasks)
        .all();
      for (const row of existingTasks) {
        if (row.legacyId) existingTaskLegacyIds.add(row.legacyId);
      }

      let tasksCreated = 0;
      let tasksExisting = 0;
      for (const task of plan.tasks) {
        if (existingTaskLegacyIds.has(task.legacyId)) {
          tasksExisting++;
          continue;
        }
        const projectId = task.resolvedProjectLegacyId
          ? (legacyProjectToId.get(task.resolvedProjectLegacyId) ?? null)
          : null;
        tx.insert(tasks)
          .values({
            legacyId: task.legacyId,
            projectId,
            title: task.title,
            bodyMd: task.bodyMd,
            status: task.status,
            priority: task.priority,
            dueOn: task.dueOn,
            plannedOn: task.plannedOn,
            recurrence: task.recurrence,
            recurrenceDay: task.recurrenceDay,
            createdAt: task.createdAt,
            updatedAt: task.updatedAt,
            closedAt: task.closedAt,
          })
          .run();
        existingTaskLegacyIds.add(task.legacyId);
        tasksCreated++;
      }

      return {
        projectsCreated,
        projectsExisting,
        tasksCreated,
        tasksExisting,
      };
    },
    { behavior: "immediate" },
  );
}

function isInsideDirectory(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
}

export async function applyVaultImport(
  plan: VaultImportPlan,
  options: ApplyVaultOptions,
): Promise<VaultImportApplySummary> {
  const dataDir = path.resolve(options.dataDir);
  const notesDir = path.resolve(options.notesDir);
  const stateDir = path.resolve(options.stateDir ?? dataDir);
  if (
    isInsideDirectory(dataDir, notesDir) ||
    isInsideDirectory(stateDir, notesDir)
  ) {
    throw new ImportConfigError(
      "SB_DATA_DIR and SB_IMPORT_STATE_DIR must be outside SB_NOTES_DIR.",
    );
  }
  const databasePath = path.join(dataDir, "secondbrain.sqlite");
  const manifestPath = path.join(stateDir, MANIFEST_FILENAME);

  const git = new NotesGit(notesDir, IMPORT_GIT_COMMITTER);
  try {
    await git.ready();
  } catch (error) {
    throw new ImportConfigError(
      `SB_NOTES_DIR must point to the root of a Git working copy without an active Git operation (${notesDir}).`,
      { cause: error },
    );
  }

  const existingManifest = await readManifest(manifestPath);
  const plannedPaths = new Set(plan.filesToCopy.map((file) => file.path));

  if (existingManifest) {
    if (existingManifest.snapshotDigest !== plan.snapshotDigest) {
      if (existingManifest.phase === "completed") {
        throw new ImportExecutionError(
          "Destination already holds a completed import from a different vault snapshot. Use a fresh destination.",
        );
      }
      throw new ImportExecutionError(
        "Cannot resume an interrupted import because the source snapshot changed. Restore the original snapshot or use a fresh destination.",
      );
    }

    if (existingManifest.phase === "completed") {
      await verifyNotesCommitted(git, notesDir, plan);
      await mkdir(dataDir, { recursive: true });
      const db = openDatabase(databasePath);
      try {
        assertWalMode(db);
        verifyDatabaseRows(db, plan);
      } finally {
        db.$client.close();
      }
      return {
        applied: true,
        alreadyCompleted: true,
        resumed: false,
        notesDir,
        databasePath,
        manifestPath,
        commitOid: existingManifest.notesCommitOid,
        notesCommitted: false,
        filesCopied: 0,
        projectsCreated: 0,
        projectsExisting: plan.projects.length,
        tasksCreated: 0,
        tasksExisting: plan.tasks.length,
      };
    }

    // Resuming an interrupted apply for the exact same snapshot.
    const dirty = await dirtyPaths(git);
    const unexpectedDirty = dirty.filter((entry) => !plannedPaths.has(entry));
    if (unexpectedDirty.length > 0) {
      throw new ImportExecutionError(
        `Cannot resume import: unrelated uncommitted changes exist in SB_NOTES_DIR (${unexpectedDirty.slice(0, 5).join(", ")}).`,
      );
    }
  } else {
    // Fresh apply: refuse to overwrite an active notes checkout or active DB.
    const dirty = await dirtyPaths(git);
    if (dirty.length > 0) {
      throw new ImportExecutionError(
        `Refusing to import into a dirty notes checkout (${dirty.slice(0, 5).join(", ")}). Clean or use a fresh checkout.`,
      );
    }
    for (const file of plan.filesToCopy) {
      const targetPath = await noteFilename(notesDir, file.path);
      const exists = await lstat(targetPath).then(
        () => true,
        (error: unknown) => {
          if (isMissing(error)) return false;
          throw error;
        },
      );
      if (exists) {
        throw new ImportExecutionError(
          `Refusing to overwrite existing destination file "${file.path}" in SB_NOTES_DIR.`,
        );
      }
    }

    const dbExists = await lstat(databasePath).then(
      () => true,
      (error: unknown) => {
        if (isMissing(error)) return false;
        throw error;
      },
    );
    if (dbExists) {
      const checkDb = openDatabase(databasePath);
      try {
        assertWalMode(checkDb);
        const counts = countTableRows(checkDb);
        if (counts.projects > 0 || counts.tasks > 0) {
          throw new ImportExecutionError(
            `Refusing to overwrite an active SQLite database (${counts.projects} projects, ${counts.tasks} tasks). Use a fresh SB_DATA_DIR.`,
          );
        }
      } finally {
        checkDb.$client.close();
      }
    }
  }

  const resumed = existingManifest !== null;
  const now = new Date().toISOString();
  const manifest: VaultImportManifest = existingManifest ?? {
    version: 1,
    snapshotDigest: plan.snapshotDigest,
    phase: "started",
    startedAt: now,
    updatedAt: now,
    notesDir,
    databasePath,
    notesCommitOid: null,
    copiedFiles: plan.filesToCopy.map((file) => ({
      path: file.path,
      sha256: file.sha256,
    })),
    projectLegacyIds: plan.projects.map((project) => project.legacyId),
    taskLegacyIds: plan.tasks.map((task) => task.legacyId),
  };

  const advance = async (phase: ImportManifestPhase) => {
    manifest.phase = phase;
    manifest.updatedAt = new Date().toISOString();
    await writeManifest(manifestPath, manifest);
  };

  if (!existingManifest) {
    await writeManifest(manifestPath, manifest);
  }

  let filesCopied = 0;
  let notesCommitted = false;

  if (manifest.phase === "started" || manifest.phase === "notes-copied") {
    filesCopied = await copyFilesToNotesCheckout(
      notesDir,
      plan,
      options.onPhase,
    );
    await verifyCopiedFiles(notesDir, plan);
    await advance("notes-copied");
    await options.onPhase?.("after-copy");

    const commitResult = await commitCopiedFiles(git, plan);
    manifest.notesCommitOid = commitResult.commitOid;
    notesCommitted = commitResult.committed;
    await verifyNotesCommitted(git, notesDir, plan);
    await advance("notes-committed");
    await options.onPhase?.("after-commit");
  } else {
    await verifyNotesCommitted(git, notesDir, plan);
  }

  await mkdir(dataDir, { recursive: true });
  const db = openDatabase(databasePath);
  let dbResult = {
    projectsCreated: 0,
    projectsExisting: plan.projects.length,
    tasksCreated: 0,
    tasksExisting: plan.tasks.length,
  };
  try {
    assertWalMode(db);
    dbResult = importStructuredData(db, plan);
    await advance("db-imported");
    await options.onPhase?.("after-db");
    verifyDatabaseRows(db, plan);
  } finally {
    db.$client.close();
  }

  await verifyNotesCommitted(git, notesDir, plan);
  await advance("completed");

  return {
    applied: true,
    alreadyCompleted: false,
    resumed,
    notesDir,
    databasePath,
    manifestPath,
    commitOid: manifest.notesCommitOid,
    notesCommitted,
    filesCopied,
    projectsCreated: dbResult.projectsCreated,
    projectsExisting: dbResult.projectsExisting,
    tasksCreated: dbResult.tasksCreated,
    tasksExisting: dbResult.tasksExisting,
  };
}
