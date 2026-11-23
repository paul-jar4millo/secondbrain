/** Scans the legacy vault copy without modifying it. */
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { isSafeSegment } from "../../server/notes/paths.js";
import {
  classifyDocument,
  documentTimestamps,
  isFinancePath,
  legacyStableId,
  parseFrontmatter,
  parseInlineTasks,
  parseStandaloneProject,
  parseStandaloneTask,
  sha256Hex,
  splitFrontmatter,
} from "./parse.js";
import {
  ImportError,
  type PlannedProject,
  type PlannedTask,
  type VaultImportPlan,
} from "./types.js";

const excludedRoots = new Set([
  "apps",
  "skills",
  "tooling",
  "node_modules",
  "artifacts",
  "dist",
  "shared",
  "scratch",
  "library-files",
  "secondbrain",
]);
const secretFilename =
  /(?:\.(?:pem|key|p12|pfx|sqlite|sqlite-wal|sqlite-shm)$|^(?:id_rsa|id_ed25519)(?:\.pub)?$)/i;

function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export async function scanLegacyVault(
  sourceInput: string,
): Promise<VaultImportPlan> {
  const sourceRoot = path.resolve(sourceInput);
  const rootInfo = await stat(sourceRoot).catch(() => {
    throw new ImportError(
      2,
      `--source does not exist or cannot be read: ${sourceInput}`,
    );
  });
  if (!rootInfo.isDirectory()) {
    throw new ImportError(
      2,
      `--source must point to a directory: ${sourceInput}`,
    );
  }

  const plan: VaultImportPlan = {
    sourceRoot,
    snapshotDigest: "",
    filesToCopy: [],
    projects: [],
    tasks: [],
    excluded: [],
    warnings: [],
  };
  const { filesToCopy, projects, tasks, excluded, warnings } = plan;
  const usedIds = new Map<string, PlannedProject | PlannedTask>();
  const copiedPaths = new Map<string, string>();

  function keepRecord(
    record: PlannedProject | PlannedTask,
    fallbackKey: string,
  ) {
    const legacyId = record.legacyId;
    const existing = usedIds.get(legacyId);
    if (existing) {
      record.legacyId = legacyStableId(fallbackKey);
      for (let suffix = 1; usedIds.has(record.legacyId); suffix++) {
        record.legacyId = legacyStableId(`${fallbackKey}:${suffix}`);
      }
      const firstLocation =
        "sourceLine" in existing && existing.sourceLine !== undefined
          ? `${existing.sourcePath}:${existing.sourceLine}`
          : existing.sourcePath;
      warnings.push({
        code: "duplicate-id",
        path: record.sourcePath,
        line: "sourceKind" in record ? record.sourceLine : undefined,
        legacyId,
        message: `Duplicate legacy id ${legacyId} (first seen at ${firstLocation}); imported as ${record.legacyId}`,
      });
    }
    usedIds.set(record.legacyId, record);
  }

  function planCopy(
    relative: string,
    kind: "note" | "attachment",
    bytes: Buffer,
  ) {
    // Compare every prefix so directory aliases cannot split the checkout.
    const segments = relative.split("/");
    for (let depth = 1; depth <= segments.length; depth++) {
      const prefix = segments.slice(0, depth).join("/");
      const folded = prefix.normalize("NFC").toLowerCase();
      const previous = copiedPaths.get(folded);
      if (previous !== undefined && previous !== prefix) {
        throw new Error(
          `Source paths collide in the notes checkout: "${previous}" and "${prefix}".`,
        );
      }
      copiedPaths.set(folded, prefix);
    }
    filesToCopy.push({ path: relative, kind, sha256: sha256Hex(bytes) });
  }

  async function walk(relativeDir: string): Promise<void> {
    const absoluteDir = path.join(sourceRoot, relativeDir);
    const entries = await readdir(absoluteDir, { withFileTypes: true });
    entries.sort((a, b) => compare(a.name, b.name));
    for (const entry of entries) {
      const relative = relativeDir
        ? `${relativeDir}/${entry.name}`
        : entry.name;
      const lowerName = entry.name.toLowerCase();
      const fullPath = path.join(absoluteDir, entry.name);
      if (entry.isSymbolicLink()) {
        excluded.push({
          path: relative,
          reason: "symlink",
          detail: "Symbolic link excluded",
        });
        continue;
      }
      if (entry.name.startsWith(".")) {
        excluded.push({
          path: relative,
          reason: "hidden",
          detail: "Hidden metadata or dotfile excluded",
        });
        continue;
      }
      if (entry.isDirectory() && !relativeDir && excludedRoots.has(lowerName)) {
        excluded.push({
          path: relative,
          reason: "excluded-root",
          detail: "Legacy non-vault directory excluded",
        });
        continue;
      }
      if (
        (entry.isDirectory() && lowerName === "secrets") ||
        secretFilename.test(entry.name)
      ) {
        excluded.push({
          path: relative,
          reason: "secret",
          detail: "Secret or database entry excluded",
        });
        continue;
      }
      if (
        !isSafeSegment(entry.name) ||
        (!relativeDir && /^[A-Za-z]:/.test(entry.name))
      ) {
        excluded.push({
          path: relative,
          reason: "unsafe-path",
          detail: "Path is invalid for the notes checkout",
        });
        continue;
      }

      const info = await lstat(fullPath);
      if (info.isSymbolicLink()) {
        excluded.push({
          path: relative,
          reason: "symlink",
          detail: "Symbolic link excluded",
        });
        continue;
      }
      if (info.isDirectory()) {
        await walk(relative);
        continue;
      }
      if (!info.isFile()) {
        excluded.push({
          path: relative,
          reason: "unsafe-path",
          detail: "Special filesystem entry excluded",
        });
        continue;
      }

      const markdown = lowerName.endsWith(".md");
      const financePath = isFinancePath(relative, markdown);
      if (financePath) {
        excluded.push({
          path: relative,
          reason: "finance",
          detail: financePath,
        });
        continue;
      }
      const bytes = await readFile(fullPath);
      if (!markdown) {
        planCopy(relative, "attachment", bytes);
        continue;
      }

      const { rawYaml, body, bodyLineOffset } = splitFrontmatter(
        bytes.toString("utf8"),
      );
      const { metadata, errors } = parseFrontmatter(rawYaml);
      if (errors.length) {
        warnings.push({
          code: "malformed-frontmatter",
          path: relative,
          message: `Malformed YAML frontmatter. Preserved original Markdown. ${errors.join("; ")}`,
        });
      }

      const classification = classifyDocument(relative, metadata, body);
      if (
        classification.kind === "finance" ||
        classification.kind === "tombstone"
      ) {
        excluded.push({
          path: relative,
          reason: classification.kind,
          detail: classification.detail,
        });
        continue;
      }

      // Standalone documents retain their original bytes and links as archival notes.
      planCopy(relative, "note", bytes);
      if (classification.kind === "template") continue;

      const timestamps = documentTimestamps(metadata, info);
      const project =
        classification.kind === "project"
          ? parseStandaloneProject(
              relative,
              metadata,
              body,
              timestamps,
              warnings,
            )
          : null;
      const standaloneTask =
        classification.kind === "task"
          ? parseStandaloneTask(relative, metadata, body, timestamps, warnings)
          : null;
      if (project) {
        keepRecord(project, `duplicate:${relative}`);
        projects.push(project);
      }
      if (standaloneTask) {
        keepRecord(standaloneTask, `duplicate:${relative}`);
        tasks.push(standaloneTask);
      }

      const inline = parseInlineTasks({
        relativePath: relative,
        body,
        bodyLineOffset,
        parentProjectLegacyId: project?.legacyId ?? null,
        ...timestamps,
        warnings,
      });
      if (inline.tombstoneCount) {
        excluded.push({
          path: relative,
          reason: "tombstone",
          detail: `Skipped ${inline.tombstoneCount} tombstoned inline task(s)`,
        });
      }
      for (const task of inline.tasks) {
        keepRecord(
          task,
          `duplicate-task:${relative}:${task.sourceLine - bodyLineOffset - 1}`,
        );
        tasks.push(task);
      }
    }
  }

  await walk("");
  const projectIds = new Set(projects.map((project) => project.legacyId));
  for (const task of tasks) {
    if (!task.projectLegacyId || projectIds.has(task.projectLegacyId)) continue;
    warnings.push({
      code: "missing-project",
      path: task.sourcePath,
      line: task.sourceLine,
      legacyId: task.legacyId,
      target: task.projectLegacyId,
      message: `Task "${task.title}" references missing project ${task.projectLegacyId}; imported without project`,
    });
    task.projectLegacyId = null;
  }

  filesToCopy.sort((a, b) => compare(a.path, b.path));
  projects.sort((a, b) => compare(a.legacyId, b.legacyId));
  tasks.sort((a, b) => compare(a.legacyId, b.legacyId));
  plan.snapshotDigest = sha256Hex(
    JSON.stringify(filesToCopy.map((file) => [file.path, file.sha256])),
  );
  return plan;
}
