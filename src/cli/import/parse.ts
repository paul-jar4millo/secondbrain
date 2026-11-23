/** Parses legacy SecondBrain Markdown frontmatter, tasks and projects. */
import { createHash } from "node:crypto";
import path from "node:path";
import { parseDocument } from "yaml";
import type {
  ImportWarning,
  PlannedProject,
  PlannedTask,
  ProjectStatus,
  TaskRecurrence,
  TaskStatus,
} from "./types.js";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const FRONTMATTER_PATTERN =
  /^\uFEFF?---\r?\n(?:([\s\S]*?)\r?\n)?---(?:\r?\n|$)/;

const CHECKBOX_PATTERN = /^(\s*(?:[-*+]|\d+\.)\s+)\[([ xX/-])\]\s+(.*)$/;
const INLINE_TASK_COMMENT_PATTERN = /<!--\s*sb-task:([\s\S]*?)-->/;
const INLINE_ANCHOR_PATTERN = /\s+\^sb-([0-9a-f-]{36})\s*$/i;
const INLINE_DUE_PATTERN = /📅\s*(\d{4}-\d{2}-\d{2})/u;
const INLINE_PLANNED_PATTERN = /⏳\s*(\d{4}-\d{2}-\d{2})/u;

const LEGACY_NOTE_KINDS = new Set([
  "note",
  "inbox",
  "event",
  "review",
  "nota",
  "recurso",
  "moc",
  "meta",
  "evento",
  "revision",
]);

const LEGACY_PROJECT_KINDS = new Set(["project", "proyecto"]);
const LEGACY_TASK_KINDS = new Set(["task", "tarea"]);
const LEGACY_FINANCE_KINDS = new Set([
  "account",
  "transaction",
  "statement",
  "obligation",
  "cuenta",
  "movimiento",
  "corte",
  "compromiso",
]);

type MetadataObject = Record<string, unknown>;

interface FrontmatterSplit {
  rawYaml: string | null;
  body: string;
  bodyLineOffset: number;
}

interface ParsedFrontmatter {
  metadata: MetadataObject;
  errors: string[];
}

type DocumentClassification =
  | { kind: "template" }
  | { kind: "finance"; detail: string }
  | { kind: "tombstone"; detail: string }
  | { kind: "project" }
  | { kind: "task" }
  | { kind: "note" };

export function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Reproduces the legacy SecondBrain deterministic UUID-shaped identifier. */
export function legacyStableId(input: string): string {
  const digest = sha256Hex(input);
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

export function isValidDay(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const timestamp = Date.parse(`${value}T12:00:00Z`);
  if (Number.isNaN(timestamp)) return false;
  return new Date(timestamp).toISOString().slice(0, 10) === value;
}

function isPlainObject(value: unknown): value is MetadataObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function splitFrontmatter(text: string): FrontmatterSplit {
  const match = text.match(FRONTMATTER_PATTERN);
  if (!match) {
    return {
      rawYaml: null,
      body: text,
      bodyLineOffset: 0,
    };
  }
  const prefix = match[0];
  const body = text.slice(prefix.length);
  const bodyLineOffset = prefix.split(/\r?\n/).length - 1;
  return {
    rawYaml: match[1] ?? "",
    body,
    bodyLineOffset,
  };
}

function convertYamlValue(value: unknown, ancestors: WeakSet<object>): unknown {
  if (!value || typeof value !== "object") return value;
  if (ancestors.has(value)) {
    throw new Error("Cyclic YAML metadata");
  }
  ancestors.add(value);
  let output: unknown;
  if (value instanceof Map) {
    const mapObject: MetadataObject = Object.create(null);
    for (const [key, entry] of value) {
      if (typeof key === "string") {
        mapObject[key] = convertYamlValue(entry, ancestors);
      }
    }
    output = mapObject;
  } else if (Array.isArray(value)) {
    output = value.map((item) => convertYamlValue(item, ancestors));
  } else {
    output = value;
  }
  ancestors.delete(value);
  return output;
}

export function parseFrontmatter(rawYaml: string | null): ParsedFrontmatter {
  if (rawYaml === null || rawYaml.trim() === "") {
    return { metadata: Object.create(null) as MetadataObject, errors: [] };
  }
  const doc = parseDocument(rawYaml, { uniqueKeys: true });
  const errors = doc.errors.map((error) => error.message.trim());
  if (errors.length > 0) {
    return { metadata: Object.create(null) as MetadataObject, errors };
  }
  try {
    const raw = doc.toJS({ maxAliasCount: 50, mapAsMap: true });
    if (raw === null || raw === undefined) {
      return { metadata: Object.create(null) as MetadataObject, errors: [] };
    }
    const converted = convertYamlValue(raw, new WeakSet());
    if (!isPlainObject(converted)) {
      return {
        metadata: Object.create(null) as MetadataObject,
        errors: ["Frontmatter YAML root must be a mapping"],
      };
    }
    return { metadata: converted, errors: [] };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      metadata: Object.create(null) as MetadataObject,
      errors: [message],
    };
  }
}

function getSecondBrainBlock(metadata: MetadataObject): MetadataObject {
  const block = metadata.second_brain;
  return isPlainObject(block) ? block : (Object.create(null) as MetadataObject);
}

function normalizedString(value: unknown): string | null {
  return typeof value === "string" ? value.trim().toLowerCase() : null;
}

const financeFolder = "02-areas/finanzas/";

export function isFinancePath(
  relativePath: string,
  markdown: boolean,
): string | null {
  const lower = relativePath.toLowerCase();
  const base = path.posix.basename(lower);
  if (base === "datos-financieros.md")
    return "Structured legacy finance document";
  if (!lower.startsWith(financeFolder)) return null;
  if (lower.startsWith(`${financeFolder}app/`))
    return "Legacy finance app directory";
  if (!markdown) return "Attachment under the legacy finance directory";
  if (/^registro[-_\s]financiero(?:[-_\s]\d{4}-\d{2}-\d{2})?\.md$/.test(base)) {
    return "Legacy finance ledger export";
  }
  return null;
}

export function classifyDocument(
  relativePath: string,
  metadata: MetadataObject,
  body: string,
): DocumentClassification {
  const lower = relativePath.toLowerCase();
  if (lower.startsWith("99-meta/templates/")) return { kind: "template" };

  const sb = getSecondBrainBlock(metadata);
  const sbKind = normalizedString(sb.kind) ?? "";
  const topType = normalizedString(metadata.type) ?? "";
  const explicitKind =
    LEGACY_PROJECT_KINDS.has(sbKind) ||
    LEGACY_TASK_KINDS.has(sbKind) ||
    LEGACY_NOTE_KINDS.has(sbKind);
  if (
    LEGACY_FINANCE_KINDS.has(sbKind) ||
    (lower.startsWith(financeFolder) &&
      !explicitKind &&
      LEGACY_FINANCE_KINDS.has(topType))
  ) {
    return { kind: "finance", detail: "Typed legacy finance record" };
  }
  if (
    /exportado\s+\d{4}-\d{2}-\d{2}/i.test(body) &&
    /^#{2,4}\s+(?:Indicadores|Tarjetas|Movimientos)\b/im.test(body) &&
    /^\s*\|.+\|\s*$/m.test(body)
  ) {
    return { kind: "finance", detail: "Legacy finance ledger export" };
  }

  const kind = explicitKind ? sbKind : topType;
  const project = LEGACY_PROJECT_KINDS.has(kind);
  const task = LEGACY_TASK_KINDS.has(kind);
  if ((project || task) && sb.deleted === true) {
    return { kind: "tombstone", detail: "Legacy tombstoned project or task" };
  }
  if (project) return { kind: "project" };
  if (task) return { kind: "task" };
  return { kind: "note" };
}

function cleanInlineTitle(raw: string): string {
  return raw
    .replace(/<!--\s*sb-task:[\s\S]*?-->/g, "")
    .replace(/\s+\^[\w-]+\s*$/, "")
    .replace(/\s*(?:📅|⏳)\s*\d{4}-\d{2}-\d{2}/gu, "")
    .trim();
}

function validateTitle(
  raw: string,
  sourcePath: string,
  warnings: ImportWarning[],
  line?: number,
): string | null {
  const cleaned = raw.replace(/[\r\n]+/g, " ").trim();
  if (!cleaned) {
    warnings.push({
      code: "invalid-title",
      path: sourcePath,
      line,
      message:
        "Could not import an empty title into SQLite. Original Markdown preserved.",
    });
    return null;
  }
  if (cleaned.includes("\0")) {
    warnings.push({
      code: "invalid-title",
      path: sourcePath,
      line,
      message:
        "Could not import a title containing a null character into SQLite. Original Markdown preserved.",
    });
    return null;
  }
  if ([...cleaned].length > 500) {
    warnings.push({
      code: "invalid-title",
      path: sourcePath,
      line,
      message:
        "Could not import a title over 500 characters into SQLite. Original Markdown preserved.",
    });
    return null;
  }
  return cleaned;
}

function resolveDocumentTitle(
  relativePath: string,
  metadata: MetadataObject,
  sb: MetadataObject,
  body: string,
  warnings: ImportWarning[],
): string | null {
  const heading = body.match(/^#\s+(.+)$/m)?.[1]?.trim();
  const fallback = path.posix.basename(relativePath).replace(/\.md$/i, "");
  const rawMetaTitle = metadata.title ?? sb.title;

  let candidate: string;
  if (rawMetaTitle !== undefined && rawMetaTitle !== null) {
    if (typeof rawMetaTitle === "string" && rawMetaTitle.trim()) {
      candidate = rawMetaTitle;
    } else {
      warnings.push({
        code: "invalid-field",
        path: relativePath,
        message:
          "Non-string or blank title metadata; falling back to heading or filename",
      });
      candidate = heading || fallback;
    }
  } else {
    candidate = heading || fallback;
  }

  return validateTitle(candidate, relativePath, warnings);
}

function resolveDocumentLegacyId(
  relativePath: string,
  metadata: MetadataObject,
  sb: MetadataObject,
  warnings: ImportWarning[],
): string {
  const rawId = sb.id ?? metadata.id;
  if (typeof rawId === "string" && UUID_PATTERN.test(rawId.trim())) {
    return rawId.trim().toLowerCase();
  }
  if (rawId !== undefined && rawId !== null) {
    warnings.push({
      code: "invalid-field",
      path: relativePath,
      message: "Non-UUID embedded id; falling back to legacy path-derived id",
    });
  }
  return legacyStableId(relativePath);
}

function parseTimestamp(value: unknown, fallbackMs: number): number {
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed;
  }
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    return value;
  }
  return Math.max(0, Math.trunc(fallbackMs));
}

function parseStatus<T extends string>(
  kind: "project" | "task",
  raw: unknown,
  allowed: readonly T[],
  fallback: T,
  sourcePath: string,
  warnings: ImportWarning[],
): T {
  const normalized = normalizedString(raw);
  const status = allowed.find((candidate) => candidate === normalized);
  if (status) return status;
  if (raw !== undefined && raw !== null && raw !== "") {
    warnings.push({
      code: "unsupported-status",
      path: sourcePath,
      message: `Unsupported ${kind} status; defaulted to "${fallback}"`,
    });
  }
  return fallback;
}

function parseOptionalDay(
  raw: unknown,
  field: string,
  sourcePath: string,
  warnings: ImportWarning[],
  line?: number,
): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (isValidDay(raw)) return raw;
  warnings.push({
    code: "invalid-date",
    path: sourcePath,
    line,
    message: `Invalid ${field} value; cleared to null`,
  });
  return null;
}

function parseOptionalBoolean(
  raw: unknown,
  field: string,
  sourcePath: string,
  warnings: ImportWarning[],
  line?: number,
): boolean {
  if (raw === undefined || raw === null) return false;
  if (typeof raw === "boolean") return raw;
  warnings.push({
    code: "invalid-field",
    path: sourcePath,
    line,
    message: `Invalid ${field} value; expected boolean, defaulted to false`,
  });
  return false;
}

function parseRecurrence(
  rawRecurrence: unknown,
  rawRecurrenceDay: unknown,
  sourcePath: string,
  warnings: ImportWarning[],
  line?: number,
): { recurrence: TaskRecurrence | null; recurrenceDay: number | null } {
  const normalized = normalizedString(rawRecurrence);
  const recurrence =
    normalized === "daily" ||
    normalized === "weekly" ||
    normalized === "monthly"
      ? normalized
      : null;
  if (
    !recurrence &&
    rawRecurrence !== undefined &&
    rawRecurrence !== null &&
    rawRecurrence !== ""
  ) {
    warnings.push({
      code: "unsupported-recurrence",
      path: sourcePath,
      line,
      message: "Unsupported recurrence; cleared to null",
    });
  }

  let recurrenceDay: number | null = null;
  if (
    recurrence === "monthly" &&
    rawRecurrenceDay !== undefined &&
    rawRecurrenceDay !== null
  ) {
    if (
      typeof rawRecurrenceDay === "number" &&
      Number.isInteger(rawRecurrenceDay) &&
      rawRecurrenceDay >= 1 &&
      rawRecurrenceDay <= 31
    ) {
      recurrenceDay = rawRecurrenceDay;
    } else {
      warnings.push({
        code: "invalid-field",
        path: sourcePath,
        line,
        message: "Invalid monthly recurrenceDay; cleared to null",
      });
    }
  }

  return { recurrence, recurrenceDay };
}

function parseOptionalProjectRef(
  raw: unknown,
  sourcePath: string,
  warnings: ImportWarning[],
  line?: number,
): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed ? trimmed.toLowerCase() : null;
  }
  warnings.push({
    code: "invalid-field",
    path: sourcePath,
    line,
    message: `Invalid projectId value; expected string, ignored`,
  });
  return null;
}

interface RecordTimestamps {
  createdAt: number;
  updatedAt: number;
}

export function documentTimestamps(
  metadata: MetadataObject,
  { birthtimeMs, mtimeMs }: { birthtimeMs: number; mtimeMs: number },
): RecordTimestamps {
  const sb = getSecondBrainBlock(metadata);
  return {
    createdAt: parseTimestamp(
      sb.createdAt ?? metadata.createdAt,
      birthtimeMs > 0 ? birthtimeMs : mtimeMs,
    ),
    updatedAt: parseTimestamp(sb.updatedAt, mtimeMs),
  };
}

export function parseStandaloneProject(
  relativePath: string,
  metadata: MetadataObject,
  body: string,
  timestamps: RecordTimestamps,
  warnings: ImportWarning[],
): PlannedProject | null {
  const sb = getSecondBrainBlock(metadata);
  const title = resolveDocumentTitle(
    relativePath,
    metadata,
    sb,
    body,
    warnings,
  );
  if (!title) return null;

  const legacyId = resolveDocumentLegacyId(
    relativePath,
    metadata,
    sb,
    warnings,
  );
  const status = parseStatus<ProjectStatus>(
    "project",
    metadata.status ?? sb.status,
    ["active", "archived"],
    "active",
    relativePath,
    warnings,
  );

  return {
    legacyId,
    sourcePath: relativePath,
    title,
    bodyMd: body,
    status,
    ...timestamps,
  };
}

export function parseStandaloneTask(
  relativePath: string,
  metadata: MetadataObject,
  body: string,
  timestamps: RecordTimestamps,
  warnings: ImportWarning[],
): PlannedTask | null {
  const sb = getSecondBrainBlock(metadata);
  const title = resolveDocumentTitle(
    relativePath,
    metadata,
    sb,
    body,
    warnings,
  );
  if (!title) return null;

  const legacyId = resolveDocumentLegacyId(
    relativePath,
    metadata,
    sb,
    warnings,
  );
  const status = parseStatus<TaskStatus>(
    "task",
    metadata.status ?? sb.status,
    ["pending", "doing", "done", "cancelled"],
    "pending",
    relativePath,
    warnings,
  );
  const priority = parseOptionalBoolean(
    metadata.priority ?? sb.priority,
    "priority",
    relativePath,
    warnings,
  );
  const dueOn = parseOptionalDay(
    metadata.date ?? sb.date,
    "date",
    relativePath,
    warnings,
  );
  const plannedOn = parseOptionalDay(
    metadata.plannedDate ?? sb.plannedDate,
    "plannedDate",
    relativePath,
    warnings,
  );
  const { recurrence, recurrenceDay } = parseRecurrence(
    metadata.recurrence ?? sb.recurrence,
    metadata.recurrenceDay ?? sb.recurrenceDay,
    relativePath,
    warnings,
  );
  const projectLegacyId = parseOptionalProjectRef(
    metadata.projectId ?? sb.projectId,
    relativePath,
    warnings,
  );

  return {
    legacyId,
    sourcePath: relativePath,
    sourceKind: "document",
    title,
    bodyMd: body,
    status,
    priority,
    dueOn,
    plannedOn,
    recurrence,
    recurrenceDay,
    projectLegacyId,
    ...timestamps,
  };
}

function updateFenceState(
  line: string,
  activeFence: { char: "`" | "~"; length: number } | null,
): { char: "`" | "~"; length: number } | null {
  if (!activeFence) {
    const backtickOpen = line.match(/^\s*(`{3,})[^`]*$/);
    if (backtickOpen?.[1]) {
      return { char: "`", length: backtickOpen[1].length };
    }
    const tildeOpen = line.match(/^\s*(~{3,}).*$/);
    if (tildeOpen?.[1]) {
      return { char: "~", length: tildeOpen[1].length };
    }
    return null;
  }

  const closeMatch =
    activeFence.char === "`"
      ? line.match(/^\s*(`{3,})\s*$/)
      : line.match(/^\s*(~{3,})\s*$/);
  if (closeMatch?.[1] && closeMatch[1].length >= activeFence.length) {
    return null;
  }
  return activeFence;
}

interface InlineParseResult {
  tasks: (PlannedTask & { sourceLine: number })[];
  tombstoneCount: number;
}

export function parseInlineTasks(options: {
  relativePath: string;
  body: string;
  bodyLineOffset: number;
  parentProjectLegacyId: string | null;
  createdAt: number;
  updatedAt: number;
  warnings: ImportWarning[];
}): InlineParseResult {
  const {
    relativePath,
    body,
    bodyLineOffset,
    parentProjectLegacyId,
    createdAt,
    updatedAt,
    warnings,
  } = options;
  const lines = body.split(/\r?\n/);
  const tasks: InlineParseResult["tasks"] = [];
  let tombstoneCount = 0;
  let activeFence: { char: "`" | "~"; length: number } | null = null;
  const seenTitleCount = new Map<string, number>();

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? "";
    const nextFence = updateFenceState(line, activeFence);
    if (nextFence !== activeFence) {
      activeFence = nextFence;
      continue;
    }
    if (activeFence) continue;

    const match = line.match(CHECKBOX_PATTERN);
    if (!match) continue;
    const marker = match[2] ?? " ";
    const rest = match[3] ?? "";
    const sourceLine = bodyLineOffset + index + 1;

    let extra: MetadataObject = Object.create(null);
    const rawComment = rest.match(INLINE_TASK_COMMENT_PATTERN)?.[1];
    if (rawComment !== undefined) {
      try {
        const parsed: unknown = JSON.parse(rawComment);
        if (isPlainObject(parsed)) {
          extra = parsed;
        } else {
          warnings.push({
            code: "malformed-inline-metadata",
            path: relativePath,
            line: sourceLine,
            message: `Invalid sb-task metadata on line ${sourceLine}: expected JSON object`,
          });
        }
      } catch {
        warnings.push({
          code: "malformed-inline-metadata",
          path: relativePath,
          line: sourceLine,
          message: `Invalid sb-task JSON metadata on line ${sourceLine}`,
        });
      }
    }

    if (extra.deleted === true) {
      tombstoneCount++;
      continue;
    }

    const cleanedTitle = cleanInlineTitle(rest);
    const occurrence = seenTitleCount.get(cleanedTitle) ?? 0;
    seenTitleCount.set(cleanedTitle, occurrence + 1);

    const title = validateTitle(
      cleanedTitle,
      relativePath,
      warnings,
      sourceLine,
    );
    if (!title) continue;

    const anchor = rest.match(INLINE_ANCHOR_PATTERN)?.[1];
    const legacyId =
      anchor && UUID_PATTERN.test(anchor)
        ? anchor.toLowerCase()
        : legacyStableId(`${relativePath}:task:${cleanedTitle}:${occurrence}`);

    const status: TaskStatus =
      marker === "x" || marker === "X"
        ? "done"
        : marker === "-"
          ? "cancelled"
          : marker === "/"
            ? "doing"
            : "pending";

    const rawDue = rest.match(INLINE_DUE_PATTERN)?.[1] ?? extra.date;
    const rawPlanned =
      rest.match(INLINE_PLANNED_PATTERN)?.[1] ?? extra.plannedDate;

    const dueOn = parseOptionalDay(
      rawDue,
      "date",
      relativePath,
      warnings,
      sourceLine,
    );
    const plannedOn = parseOptionalDay(
      rawPlanned,
      "plannedDate",
      relativePath,
      warnings,
      sourceLine,
    );
    const priority = parseOptionalBoolean(
      extra.priority,
      "priority",
      relativePath,
      warnings,
      sourceLine,
    );
    const { recurrence, recurrenceDay } = parseRecurrence(
      extra.recurrence,
      extra.recurrenceDay,
      relativePath,
      warnings,
      sourceLine,
    );
    const explicitProject = parseOptionalProjectRef(
      extra.projectId,
      relativePath,
      warnings,
      sourceLine,
    );
    let bodyMd = "";
    if (extra.body !== undefined && extra.body !== null) {
      if (typeof extra.body === "string") {
        bodyMd = extra.body;
      } else {
        warnings.push({
          code: "invalid-field",
          path: relativePath,
          line: sourceLine,
          message: `Invalid inline task body on line ${sourceLine}; expected string`,
        });
      }
    }

    tasks.push({
      legacyId,
      sourcePath: relativePath,
      sourceKind: "inline-task",
      sourceLine,
      title,
      bodyMd,
      status,
      priority,
      dueOn,
      plannedOn,
      recurrence,
      recurrenceDay,
      projectLegacyId: explicitProject ?? parentProjectLegacyId,
      createdAt,
      updatedAt,
    });
  }

  return { tasks, tombstoneCount };
}
