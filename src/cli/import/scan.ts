/** Walks a read-only legacy vault copy and builds a deterministic import plan. */
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { isSafeSegment, normalizePath } from "../../server/notes/paths.js";
import {
  classifyDocument,
  findLinksToMovedDocuments,
  getSecondBrainBlock,
  isLegacyFinancePath,
  type MovedDocumentInfo,
  parseFrontmatter,
  parseInlineTasks,
  parseStandaloneProject,
  parseStandaloneTask,
  sha256Hex,
  splitFrontmatter,
} from "./parse.js";
import {
  type ExcludedEntry,
  ImportUsageError,
  type ImportWarning,
  type PlannedFileCopy,
  type PlannedProject,
  type PlannedTask,
  type VaultImportPlan,
} from "./types.js";

export const LEGACY_EXCLUDED_ROOTS = new Set([
  "apps",
  "skills",
  "tooling",
  "node_modules",
  "artifacts",
  "dist",
  "shared",
  "scratch",
  "library-files",
  "SecondBrain",
  "secrets",
]);

const SECRET_FILENAME_PATTERN =
  /(?:\.(?:pem|key|p12|pfx|sqlite|sqlite-wal|sqlite-shm)$|^(?:id_rsa|id_ed25519)(?:\.pub)?$)/i;

function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isMarkdownFilename(name: string): boolean {
  return name.toLowerCase().endsWith(".md");
}

function computeSnapshotDigest(
  filesToCopy: PlannedFileCopy[],
  projects: PlannedProject[],
  tasks: PlannedTask[],
): string {
  const payload = {
    filesToCopy: filesToCopy.map((file) => ({
      path: file.path,
      kind: file.kind,
      sha256: file.sha256,
      sizeBytes: file.sizeBytes,
    })),
    projects: projects.map((project) => ({
      legacyId: project.legacyId,
      sourcePath: project.sourcePath,
      title: project.title,
      bodyMd: project.bodyMd,
      status: project.status,
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
    })),
    tasks: tasks.map((task) => ({
      legacyId: task.legacyId,
      sourcePath: task.sourcePath,
      sourceKind: task.sourceKind,
      sourceLine: task.sourceLine ?? null,
      title: task.title,
      bodyMd: task.bodyMd,
      status: task.status,
      priority: task.priority,
      dueOn: task.dueOn,
      plannedOn: task.plannedOn,
      recurrence: task.recurrence,
      recurrenceDay: task.recurrenceDay,
      projectLegacyId: task.resolvedProjectLegacyId,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      closedAt: task.closedAt,
    })),
  };
  return sha256Hex(JSON.stringify(payload));
}

export async function scanLegacyVault(
  sourceInput: string,
): Promise<VaultImportPlan> {
  const sourceRoot = path.resolve(sourceInput);
  let rootInfo: Awaited<ReturnType<typeof stat>>;
  try {
    rootInfo = await stat(sourceRoot);
  } catch {
    throw new ImportUsageError(
      `--source does not exist or cannot be read: ${sourceInput}`,
    );
  }
  if (!rootInfo.isDirectory()) {
    throw new ImportUsageError(
      `--source must point to a directory: ${sourceInput}`,
    );
  }

  const filesToCopy: PlannedFileCopy[] = [];
  const copiedMarkdownTexts: { path: string; markdown: string }[] = [];
  const projects: PlannedProject[] = [];
  const tasks: PlannedTask[] = [];
  const excluded: ExcludedEntry[] = [];
  const warnings: ImportWarning[] = [];

  // Track seen legacy IDs across projects and tasks to catch duplicates.
  const seenLegacyIds = new Map<
    string,
    { path: string; line?: number; kind: "project" | "task" }
  >();
  const movedDocuments: MovedDocumentInfo[] = [];

  async function walk(relativeDir: string): Promise<void> {
    const absoluteDir = relativeDir
      ? path.join(sourceRoot, ...relativeDir.split("/"))
      : sourceRoot;
    const entries = (await readdir(absoluteDir, { withFileTypes: true })).sort(
      (a, b) => compareCodePoints(a.name, b.name),
    );

    for (const entry of entries) {
      const relative = relativeDir
        ? `${relativeDir}/${entry.name}`
        : entry.name;
      const fullPath = path.join(absoluteDir, entry.name);

      if (entry.isSymbolicLink()) {
        excluded.push({
          path: relative,
          reason: "symlink",
          detail: "Symbolic links are excluded from vault import",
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

      if (
        relativeDir === "" &&
        entry.isDirectory() &&
        LEGACY_EXCLUDED_ROOTS.has(entry.name)
      ) {
        excluded.push({
          path: relative,
          reason: "excluded-root",
          detail: `Legacy non-vault directory "${entry.name}" excluded`,
        });
        continue;
      }

      if (entry.isDirectory() && entry.name.toLowerCase() === "secrets") {
        excluded.push({
          path: relative,
          reason: "secret",
          detail: "Secrets directory excluded",
        });
        continue;
      }

      if (!isSafeSegment(entry.name)) {
        excluded.push({
          path: relative,
          reason: "unsafe-path",
          detail: "Path segment is not safe across filesystems",
        });
        continue;
      }

      let normalizedRelative: string;
      try {
        normalizedRelative = normalizePath(relative);
      } catch {
        excluded.push({
          path: relative,
          reason: "unsafe-path",
          detail: "Path is not valid for the notes repository",
        });
        continue;
      }

      const info = await lstat(fullPath);
      if (info.isSymbolicLink()) {
        excluded.push({
          path: normalizedRelative,
          reason: "symlink",
          detail: "Symbolic links are excluded from vault import",
        });
        continue;
      }

      if (info.isDirectory()) {
        await walk(normalizedRelative);
        continue;
      }

      if (!info.isFile()) {
        excluded.push({
          path: normalizedRelative,
          reason: "unsafe-path",
          detail: "Special filesystem entry excluded",
        });
        continue;
      }

      if (SECRET_FILENAME_PATTERN.test(entry.name)) {
        excluded.push({
          path: normalizedRelative,
          reason: "secret",
          detail: "Secret or database file excluded",
        });
        continue;
      }

      const rawBytes = await readFile(fullPath);
      const digest = sha256Hex(rawBytes);

      if (!isMarkdownFilename(entry.name)) {
        const financePathDetail = isLegacyFinancePath(normalizedRelative);
        if (financePathDetail) {
          excluded.push({
            path: normalizedRelative,
            reason: "finance",
            detail: financePathDetail,
          });
          continue;
        }
        filesToCopy.push({
          path: normalizedRelative,
          kind: "attachment",
          sha256: digest,
          sizeBytes: rawBytes.length,
          sourceAbsolutePath: fullPath,
        });
        continue;
      }

      const markdown = rawBytes.toString("utf8");
      const split = splitFrontmatter(markdown);
      const parsedFrontmatter = parseFrontmatter(split.rawYaml);
      const hasFrontmatterError = parsedFrontmatter.errors.length > 0;
      if (hasFrontmatterError) {
        warnings.push({
          code: "malformed-frontmatter",
          path: normalizedRelative,
          message: `Malformed YAML frontmatter: ${parsedFrontmatter.errors.join("; ")}`,
        });
      }

      const classification = classifyDocument(
        normalizedRelative,
        parsedFrontmatter.metadata,
        split.body,
        hasFrontmatterError,
      );

      if (classification.kind === "finance") {
        excluded.push({
          path: normalizedRelative,
          reason: "finance",
          detail: classification.detail,
        });
        continue;
      }

      if (classification.kind === "tombstone") {
        excluded.push({
          path: normalizedRelative,
          reason: "tombstone",
          detail: classification.detail,
        });
        continue;
      }

      if (classification.kind === "template") {
        filesToCopy.push({
          path: normalizedRelative,
          kind: "note",
          sha256: digest,
          sizeBytes: rawBytes.length,
          sourceAbsolutePath: fullPath,
        });
        copiedMarkdownTexts.push({ path: normalizedRelative, markdown });
        continue;
      }

      const timestamps = {
        birthtimeMs: info.birthtimeMs,
        mtimeMs: info.mtimeMs,
      };
      const sb = getSecondBrainBlock(parsedFrontmatter.metadata);
      const fallbackCreated =
        timestamps.birthtimeMs > 0
          ? timestamps.birthtimeMs
          : timestamps.mtimeMs;
      const docCreatedAt =
        typeof sb.createdAt === "string" &&
        Number.isSafeInteger(Date.parse(sb.createdAt))
          ? Date.parse(sb.createdAt)
          : Math.trunc(fallbackCreated);
      const docUpdatedAt = Math.trunc(timestamps.mtimeMs);

      let parentProjectLegacyId: string | null = null;

      if (classification.kind === "project") {
        const project = parseStandaloneProject(
          normalizedRelative,
          parsedFrontmatter.metadata,
          split.body,
          timestamps,
          warnings,
        );
        if (!project) {
          excluded.push({
            path: normalizedRelative,
            reason: "invalid-record",
            detail: "Skipped invalid standalone project document",
          });
          continue;
        }
        const existing = seenLegacyIds.get(project.legacyId);
        if (existing) {
          warnings.push({
            code: "duplicate-id",
            path: normalizedRelative,
            legacyId: project.legacyId,
            message: `Duplicate legacy id ${project.legacyId} (already defined at ${existing.path}); skipping duplicate project`,
          });
          excluded.push({
            path: normalizedRelative,
            reason: "duplicate-id",
            detail: `Duplicate legacy id ${project.legacyId} (first seen at ${existing.path})`,
          });
          continue;
        }
        seenLegacyIds.set(project.legacyId, {
          path: normalizedRelative,
          kind: "project",
        });
        projects.push(project);
        movedDocuments.push({ path: normalizedRelative, kind: "project" });
        parentProjectLegacyId = project.legacyId;
      } else if (classification.kind === "task") {
        const task = parseStandaloneTask(
          normalizedRelative,
          parsedFrontmatter.metadata,
          split.body,
          timestamps,
          warnings,
        );
        if (!task) {
          excluded.push({
            path: normalizedRelative,
            reason: "invalid-record",
            detail: "Skipped invalid standalone task document",
          });
          continue;
        }
        const existing = seenLegacyIds.get(task.legacyId);
        if (existing) {
          warnings.push({
            code: "duplicate-id",
            path: normalizedRelative,
            legacyId: task.legacyId,
            message: `Duplicate legacy id ${task.legacyId} (already defined at ${existing.path}); skipping duplicate task`,
          });
          excluded.push({
            path: normalizedRelative,
            reason: "duplicate-id",
            detail: `Duplicate legacy id ${task.legacyId} (first seen at ${existing.path})`,
          });
          continue;
        }
        seenLegacyIds.set(task.legacyId, {
          path: normalizedRelative,
          kind: "task",
        });
        tasks.push(task);
        movedDocuments.push({ path: normalizedRelative, kind: "task" });
      } else {
        filesToCopy.push({
          path: normalizedRelative,
          kind: "note",
          sha256: digest,
          sizeBytes: rawBytes.length,
          sourceAbsolutePath: fullPath,
        });
        copiedMarkdownTexts.push({ path: normalizedRelative, markdown });
      }

      // Parse inline checkboxes outside code fences for non-template, non-finance docs.
      const inlineResult = parseInlineTasks({
        relativePath: normalizedRelative,
        body: split.body,
        bodyLineOffset: split.bodyLineOffset,
        parentProjectLegacyId,
        createdAt: docCreatedAt,
        updatedAt: docUpdatedAt,
        warnings,
      });

      if (inlineResult.tombstoneCount > 0) {
        excluded.push({
          path: normalizedRelative,
          reason: "tombstone",
          detail: `Skipped ${inlineResult.tombstoneCount} tombstoned inline task(s)`,
        });
      }

      for (const inlineTask of inlineResult.tasks) {
        const existing = seenLegacyIds.get(inlineTask.legacyId);
        if (existing) {
          const firstLocation = existing.line
            ? `${existing.path}:${existing.line}`
            : existing.path;
          warnings.push({
            code: "duplicate-id",
            path: normalizedRelative,
            line: inlineTask.sourceLine,
            legacyId: inlineTask.legacyId,
            message: `Duplicate legacy id ${inlineTask.legacyId} (already defined at ${firstLocation}); skipping duplicate inline task`,
          });
          excluded.push({
            path: inlineTask.sourceLine
              ? `${normalizedRelative}:${inlineTask.sourceLine}`
              : normalizedRelative,
            reason: "duplicate-id",
            detail: `Duplicate legacy id ${inlineTask.legacyId} (first seen at ${firstLocation})`,
          });
          continue;
        }
        seenLegacyIds.set(inlineTask.legacyId, {
          path: normalizedRelative,
          line: inlineTask.sourceLine,
          kind: "task",
        });
        tasks.push(inlineTask);
      }
    }
  }

  await walk("");

  // Second pass: resolve task -> project references against imported projects.
  const projectLegacyIds = new Set(projects.map((project) => project.legacyId));
  for (const task of tasks) {
    if (!task.projectLegacyId) continue;
    if (projectLegacyIds.has(task.projectLegacyId)) {
      task.resolvedProjectLegacyId = task.projectLegacyId;
    } else {
      warnings.push({
        code: "missing-project",
        path: task.sourcePath,
        line: task.sourceLine,
        legacyId: task.legacyId,
        target: task.projectLegacyId,
        message: `Task "${task.title}" references missing project ${task.projectLegacyId}; imported without project`,
      });
      task.resolvedProjectLegacyId = null;
    }
  }

  // Report links inside copied notes that point to moved project/task documents.
  if (movedDocuments.length > 0) {
    const movedByNoExt = new Map<string, MovedDocumentInfo>();
    const movedByBasename = new Map<string, MovedDocumentInfo[]>();
    for (const moved of movedDocuments) {
      const noExt = moved.path.replace(/\.md$/i, "").toLowerCase();
      movedByNoExt.set(noExt, moved);
      const base = path.posix
        .basename(moved.path)
        .replace(/\.md$/i, "")
        .toLowerCase();
      const list = movedByBasename.get(base) ?? [];
      list.push(moved);
      movedByBasename.set(base, list);
    }
    for (const copied of copiedMarkdownTexts) {
      warnings.push(
        ...findLinksToMovedDocuments(
          copied.path,
          copied.markdown,
          movedByNoExt,
          movedByBasename,
        ),
      );
    }
  }

  filesToCopy.sort((a, b) => compareCodePoints(a.path, b.path));
  projects.sort((a, b) => compareCodePoints(a.legacyId, b.legacyId));
  tasks.sort((a, b) => compareCodePoints(a.legacyId, b.legacyId));

  const snapshotDigest = computeSnapshotDigest(filesToCopy, projects, tasks);

  return {
    sourceRoot,
    snapshotDigest,
    filesToCopy,
    projects,
    tasks,
    excluded,
    warnings,
  };
}
