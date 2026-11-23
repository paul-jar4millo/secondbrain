/** Applies a scanned legacy vault offline to SQLite and the notes checkout. */
import { createHash, randomUUID } from "node:crypto";
import {
  link,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import SQLite from "better-sqlite3";
import { type Database, openDatabase } from "../../server/data/db.js";
import { projects } from "../../server/data/schema/projects.js";
import { tasks } from "../../server/data/schema/tasks.js";
import { defaultGitTimeoutMs, NotesGit } from "../../server/notes/git.js";
import { isMissing, noteFilename } from "../../server/notes/paths.js";
import { sha256Hex } from "./parse.js";
import {
  ImportError,
  type VaultImportApplySummary,
  type VaultImportPlan,
} from "./types.js";

const importAuthor = { name: "import", email: "import@localhost" };
const importCommitter = {
  name: "Second Brain",
  email: "secondbrain@localhost",
};
const gitWithoutEolConversion = [
  "-c",
  "core.autocrlf=false",
  "-c",
  "core.safecrlf=false",
];

interface ApplyVaultOptions {
  dataDir: string;
  notesDir: string;
  stateDir?: string;
}

interface Manifest {
  snapshotDigest: string;
  completed: boolean;
  notesDir: string;
  databasePath: string;
}

async function readManifest(filename: string): Promise<Manifest | null> {
  try {
    const value = JSON.parse(await readFile(filename, "utf8"));
    if (
      typeof value?.snapshotDigest !== "string" ||
      typeof value.completed !== "boolean" ||
      typeof value.notesDir !== "string" ||
      typeof value.databasePath !== "string"
    )
      throw new Error("Invalid manifest fields");
    return value;
  } catch (error) {
    if (isMissing(error)) return null;
    throw new Error(`Could not read import manifest at ${filename}.`, {
      cause: error,
    });
  }
}

async function writeManifest(
  filename: string,
  manifest: Manifest,
): Promise<void> {
  await mkdir(path.dirname(filename), { recursive: true });
  const temp = `${filename}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(manifest, null, 2)}\n`, {
      flag: "wx",
    });
    if (manifest.completed) {
      await rename(temp, filename);
    } else {
      // An overlapping first run must not replace the manifest.
      await link(temp, filename);
    }
  } finally {
    await rm(temp, { force: true });
  }
}

async function headCommit(git: NotesGit): Promise<string | null> {
  try {
    return (await git.run(["rev-parse", "--verify", "--quiet", "HEAD"])).trim();
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === 1)
      return null;
    throw error;
  }
}

async function resolveDestination(directory: string): Promise<string> {
  try {
    return await realpath(directory);
  } catch (error) {
    if (!isMissing(error)) throw error;
    const parent = path.dirname(directory);
    if (parent === directory) throw error;
    return path.join(
      await resolveDestination(parent),
      path.basename(directory),
    );
  }
}

function inside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return (
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function tableHasRows(db: SQLite.Database, table: string): boolean {
  const quoted = `"${table.replaceAll('"', '""')}"`;
  return db.prepare(`SELECT 1 FROM main.${quoted} LIMIT 1`).get() !== undefined;
}

async function inspectDatabaseFile(databasePath: string) {
  const info = await lstat(databasePath).catch((error: unknown) => {
    if (!isMissing(error)) throw error;
  });
  if (!info) return;
  if (!info.isFile() || info.nlink > 1) {
    throw new Error(
      "SB_DATA_DIR must hold a regular, unlinked SQLite database.",
    );
  }
  return info;
}

function assertEmptyDatabase(databasePath: string): void {
  const db = new SQLite(databasePath, { readonly: true, fileMustExist: true });
  try {
    const tables = db
      .prepare<[], { name: string }>(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*' AND name != '__drizzle_migrations'",
      )
      .all();
    for (const { name } of tables) {
      if (tableHasRows(db, name)) {
        throw new Error(
          `Refusing to overwrite an active SQLite database (table "${name}" has rows). Use a fresh SB_DATA_DIR.`,
        );
      }
    }
  } finally {
    db.close();
  }
}

async function gitTree(git: NotesGit, commit: string | null): Promise<string> {
  return commit ? git.run(["ls-tree", "-rz", "--full-tree", commit]) : "";
}

function verifyBlobs(
  entries: string,
  expected: Map<string, string>,
  objectIdField: number,
  allowAdditionalFiles = false,
) {
  const actual = new Map<string, string>();
  for (const entry of entries.split("\0").filter(Boolean)) {
    const tab = entry.indexOf("\t");
    const oid = entry.slice(0, tab).split(" ")[objectIdField];
    if (oid) actual.set(entry.slice(tab + 1), oid);
  }
  for (const [file, oid] of expected) {
    if (actual.get(file) !== oid) {
      throw new Error(
        `Git blob differs for "${file}". Check the notes checkout and Git attributes or filters.`,
      );
    }
  }
  if (!allowAdditionalFiles && actual.size !== expected.size) {
    throw new Error("Unexpected files in the import Git tree or index.");
  }
}

async function writeNotes(
  git: NotesGit,
  notesDir: string,
  plan: VaultImportPlan,
  completed: boolean,
) {
  const objectFormat = (
    await git.run(["rev-parse", "--show-object-format"])
  ).trim();
  const expected = new Map<string, string>();
  let filesCopied = 0;
  for (const file of plan.filesToCopy) {
    const destination = await noteFilename(notesDir, file.path);
    const existing = await readFile(destination).catch((error: unknown) => {
      if (!isMissing(error)) throw error;
    });
    let bytes = existing;
    if (!bytes || sha256Hex(bytes) !== file.sha256) {
      if (completed)
        throw new Error(`Imported file changed or is missing: ${file.path}.`);
      bytes = await readFile(path.join(plan.sourceRoot, file.path));
      if (sha256Hex(bytes) !== file.sha256) {
        throw new Error(
          `Source file changed during import: ${file.path}. Re-run on a frozen copy.`,
        );
      }
      await mkdir(path.dirname(destination), { recursive: true });
      await writeFile(destination, bytes);
      filesCopied++;
    }
    const oid = createHash(objectFormat)
      .update(`blob ${bytes.length}\0`)
      .update(bytes)
      .digest("hex");
    expected.set(file.path, oid);
  }

  let commitOid = await headCommit(git);
  let notesCommitted = false;
  if (!completed) {
    const paths = [...expected.keys()];
    for (let i = 0; i < paths.length; i += 100) {
      const chunk = paths.slice(i, i + 100);
      // A refused earlier run leaves index entries whose stat data still matches
      // the files; Git would trust them instead of hashing the bytes again.
      await git.run([
        "rm",
        "--cached",
        "--force",
        "--quiet",
        "--ignore-unmatch",
        "--",
        ...chunk,
      ]);
      await git.run([
        ...gitWithoutEolConversion,
        "add",
        "--force",
        "--",
        ...chunk,
      ]);
    }
    verifyBlobs(await git.run(["ls-files", "--stage", "-z"]), expected, 1);
    if (await git.run(["diff", "--cached", "--name-only", "-z"])) {
      await git.run(
        [
          ...gitWithoutEolConversion,
          "commit",
          "--no-gpg-sign",
          "-m",
          `Import legacy vault (${paths.length} files)`,
        ],
        importAuthor,
      );
      commitOid = await git.head();
      notesCommitted = true;
    }
  }
  verifyBlobs(await gitTree(git, commitOid), expected, 2, completed);
  return { commitOid, notesCommitted, filesCopied };
}

function importStructuredData(db: Database, plan: VaultImportPlan) {
  return db.transaction(
    (tx) => {
      const projectIds = new Map(
        tx
          .select({ id: projects.id, legacyId: projects.legacyId })
          .from(projects)
          .all()
          .map(({ id, legacyId }) => [legacyId, id]),
      );
      let projectsCreated = 0;
      for (const {
        legacyId,
        title,
        bodyMd,
        status,
        createdAt,
        updatedAt,
      } of plan.projects) {
        if (projectIds.has(legacyId)) continue;
        const { id } = tx
          .insert(projects)
          .values({ legacyId, title, bodyMd, status, createdAt, updatedAt })
          .returning({ id: projects.id })
          .get();
        projectIds.set(legacyId, id);
        projectsCreated++;
      }

      let tasksCreated = 0;
      for (const {
        legacyId,
        projectLegacyId,
        title,
        bodyMd,
        status,
        priority,
        dueOn,
        plannedOn,
        recurrence,
        recurrenceDay,
        createdAt,
        updatedAt,
      } of plan.tasks) {
        tasksCreated += tx
          .insert(tasks)
          .values({
            legacyId,
            projectId: projectLegacyId
              ? (projectIds.get(projectLegacyId) ?? null)
              : null,
            title,
            bodyMd,
            status,
            priority,
            dueOn,
            plannedOn,
            recurrence,
            recurrenceDay,
            createdAt,
            updatedAt,
          })
          .onConflictDoNothing({ target: tasks.legacyId })
          .run().changes;
      }
      return { projectsCreated, tasksCreated };
    },
    { behavior: "immediate" },
  );
}

function verifyImportedData(databasePath: string, plan: VaultImportPlan) {
  const db = new SQLite(databasePath, { readonly: true, fileMustExist: true });
  try {
    for (const [table, records] of [
      ["projects", plan.projects],
      ["tasks", plan.tasks],
    ] as const) {
      const ids = new Set(
        db
          .prepare<[], { legacy_id: string | null }>(
            `SELECT legacy_id FROM ${table}`,
          )
          .all()
          .map((row) => row.legacy_id),
      );
      if (records.some(({ legacyId }) => !ids.has(legacyId))) {
        throw new Error(
          `Verification failed: imported ${table} are missing from SQLite.`,
        );
      }
    }
  } finally {
    db.close();
  }
}

export async function applyVaultImport(
  plan: VaultImportPlan,
  options: ApplyVaultOptions,
): Promise<VaultImportApplySummary> {
  const [dataDir, notesDir, stateDir, sourceRoot] = await Promise.all([
    resolveDestination(path.resolve(options.dataDir)),
    realpath(path.resolve(options.notesDir)).catch((cause: unknown) => {
      throw new ImportError(
        3,
        "SB_NOTES_DIR must point to an existing Git working copy.",
        { cause },
      );
    }),
    resolveDestination(path.resolve(options.stateDir ?? options.dataDir)),
    realpath(plan.sourceRoot),
  ]);
  if (inside(dataDir, notesDir) || inside(stateDir, notesDir)) {
    throw new ImportError(
      3,
      "SB_DATA_DIR and SB_IMPORT_STATE_DIR must be outside SB_NOTES_DIR.",
    );
  }
  if (
    [notesDir, dataDir, stateDir].some((dir) => inside(dir, sourceRoot)) ||
    inside(sourceRoot, notesDir)
  ) {
    throw new ImportError(
      3,
      "Use a source copy separate from the notes checkout, database and import state.",
    );
  }
  const databasePath = path.join(dataDir, "secondbrain.sqlite");
  const databaseFile = await inspectDatabaseFile(databasePath);
  const manifestPath = path.join(stateDir, "vault-import-manifest.json");
  const manifest = await readManifest(manifestPath);
  if (
    manifest &&
    (manifest.notesDir !== notesDir || manifest.databasePath !== databasePath)
  ) {
    throw new Error(
      "Import manifest belongs to a different destination. Check SB_NOTES_DIR and SB_DATA_DIR.",
    );
  }
  if (manifest && manifest.snapshotDigest !== plan.snapshotDigest) {
    throw new Error(
      "Source snapshot changed since the destination was used. Restore the original snapshot or use a fresh destination.",
    );
  }

  const git = new NotesGit(
    notesDir,
    importCommitter,
    undefined,
    defaultGitTimeoutMs,
  );
  try {
    await git.assertNoOperation();
    await git.run(["symbolic-ref", "--quiet", "HEAD"]);
  } catch (error) {
    throw new ImportError(
      3,
      "SB_NOTES_DIR must point to the root of a Git working copy on a branch without an active Git operation.",
      { cause: error },
    );
  }

  if (!manifest) {
    const entries = await readdir(notesDir);
    if (
      entries.some((entry) => entry !== ".git") ||
      (await git.run(["status", "--porcelain", "--untracked-files=all"])) ||
      (await gitTree(git, await headCommit(git)))
    ) {
      throw new Error(
        "Refusing to overwrite an existing or dirty notes checkout. Use an empty notes checkout.",
      );
    }
    if (databaseFile) assertEmptyDatabase(databasePath);
    await writeManifest(manifestPath, {
      snapshotDigest: plan.snapshotDigest,
      notesDir,
      databasePath,
      completed: false,
    });
  } else if (!manifest.completed) {
    const planned = new Set(plan.filesToCopy.map((file) => file.path));
    const dirty = await git.run([
      "status",
      "--porcelain",
      "-z",
      "--untracked-files=all",
      "--no-renames",
    ]);
    if (
      dirty.split("\0").some((entry) => entry && !planned.has(entry.slice(3)))
    ) {
      throw new Error(
        "Cannot resume import with unrelated uncommitted changes in SB_NOTES_DIR.",
      );
    }
  }

  const alreadyCompleted = manifest?.completed ?? false;
  const notes = await writeNotes(git, notesDir, plan, alreadyCompleted);
  let projectsCreated = 0;
  let tasksCreated = 0;
  if (alreadyCompleted) {
    verifyImportedData(databasePath, plan);
  } else {
    await mkdir(dataDir, { recursive: true });
    const db = openDatabase(databasePath);
    try {
      ({ projectsCreated, tasksCreated } = importStructuredData(db, plan));
    } finally {
      db.$client.close();
    }
    await writeManifest(manifestPath, {
      snapshotDigest: plan.snapshotDigest,
      notesDir,
      databasePath,
      completed: true,
    });
  }

  return {
    applied: true,
    alreadyCompleted,
    resumed: manifest !== null && !alreadyCompleted,
    notesDir,
    databasePath,
    manifestPath,
    ...notes,
    projectsCreated,
    projectsExisting: plan.projects.length - projectsCreated,
    tasksCreated,
    tasksExisting: plan.tasks.length - tasksCreated,
  };
}
