/** Parses legacy SecondBrain Markdown frontmatter, tasks, projects and links. */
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

export const UUID_PATTERN =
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
  "finanzas",
  "finance",
]);

export type MetadataObject = Record<string, unknown>;

export interface FrontmatterSplit {
  hasFrontmatter: boolean;
  rawYaml: string | null;
  body: string;
  bodyLineOffset: number;
}

export interface ParsedFrontmatter {
  metadata: MetadataObject;
  errors: string[];
}

export type DocumentClassification =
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

export function isPlainObject(value: unknown): value is MetadataObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function splitFrontmatter(text: string): FrontmatterSplit {
  const match = text.match(FRONTMATTER_PATTERN);
  if (!match) {
    return {
      hasFrontmatter: false,
      rawYaml: null,
      body: text,
      bodyLineOffset: 0,
    };
  }
  const prefix = match[0];
  const body = text.slice(prefix.length);
  const bodyLineOffset = prefix.split(/\r?\n/).length - 1;
  return {
    hasFrontmatter: true,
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

export function getSecondBrainBlock(metadata: MetadataObject): MetadataObject {
  const block = metadata.second_brain;
  return isPlainObject(block) ? block : (Object.create(null) as MetadataObject);
}

function normalizedString(value: unknown): string | null {
  return typeof value === "string" ? value.trim().toLowerCase() : null;
}

export function isLegacyFinancePath(relativePath: string): string | null {
  const lower = relativePath.toLowerCase();
  const base = path.posix.basename(lower);
  if (base === "datos-financieros.md") {
    return "Structured legacy finance document";
  }
  if (lower.startsWith("02-areas/finanzas/app/")) {
    return "Legacy finance app directory";
  }
  if (
    lower.startsWith("02-areas/finanzas/") &&
    /^registro[-_\s]financiero/.test(base)
  ) {
    return "Legacy finance ledger export";
  }
  return null;
}

function isLedgerExportBody(body: string): boolean {
  return (
    /exportado\s+\d{4}-\d{2}-\d{2}/i.test(body) &&
    /^#{2,4}\s+(?:Indicadores|Tarjetas|Movimientos)\b/im.test(body)
  );
}

export function classifyDocument(
  relativePath: string,
  metadata: MetadataObject,
  body: string,
  hasFrontmatterError: boolean,
): DocumentClassification {
  if (relativePath.toLowerCase().startsWith("99-meta/templates/")) {
    return { kind: "template" };
  }

  const financePathDetail = isLegacyFinancePath(relativePath);
  if (financePathDetail) {
    return { kind: "finance", detail: financePathDetail };
  }

  if (hasFrontmatterError) {
    if (isLedgerExportBody(body)) {
      return { kind: "finance", detail: "Legacy finance ledger export" };
    }
    return { kind: "note" };
  }

  const sb = getSecondBrainBlock(metadata);
  const sbKind = normalizedString(sb.kind);
  const topType = normalizedString(metadata.type);

  if (sbKind && LEGACY_FINANCE_KINDS.has(sbKind)) {
    return { kind: "finance", detail: `Legacy finance record (${sbKind})` };
  }
  if (topType && LEGACY_FINANCE_KINDS.has(topType)) {
    return { kind: "finance", detail: `Legacy finance record (${topType})` };
  }
  if (isPlainObject(metadata.finance)) {
    return {
      kind: "finance",
      detail: "Structured legacy finance frontmatter",
    };
  }
  if (isLedgerExportBody(body)) {
    return { kind: "finance", detail: "Legacy finance ledger export" };
  }

  if (sb.deleted === true) {
    return {
      kind: "tombstone",
      detail: "Legacy tombstoned document (second_brain.deleted=true)",
    };
  }

  if (sbKind) {
    if (LEGACY_PROJECT_KINDS.has(sbKind)) return { kind: "project" };
    if (LEGACY_TASK_KINDS.has(sbKind)) return { kind: "task" };
    if (LEGACY_NOTE_KINDS.has(sbKind)) return { kind: "note" };
  }

  if (topType) {
    if (LEGACY_PROJECT_KINDS.has(topType)) return { kind: "project" };
    if (LEGACY_TASK_KINDS.has(topType)) return { kind: "task" };
    if (LEGACY_NOTE_KINDS.has(topType)) return { kind: "note" };
  }

  return { kind: "note" };
}

export function cleanInlineTitle(raw: string): string {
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
      message: "Skipped record with an empty title",
    });
    return null;
  }
  if (cleaned.includes("\0")) {
    warnings.push({
      code: "invalid-title",
      path: sourcePath,
      line,
      message: "Skipped record whose title contains a null character",
    });
    return null;
  }
  if ([...cleaned].length > 500) {
    warnings.push({
      code: "invalid-title",
      path: sourcePath,
      line,
      message: "Skipped record whose title exceeds 500 characters",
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

export function resolveDocumentLegacyId(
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
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    return value;
  }
  return Math.trunc(fallbackMs);
}

function parseProjectStatus(
  raw: unknown,
  sourcePath: string,
  warnings: ImportWarning[],
): ProjectStatus {
  if (raw === undefined || raw === null || raw === "") return "active";
  if (typeof raw !== "string") {
    warnings.push({
      code: "unsupported-status",
      path: sourcePath,
      message: `Unsupported non-string project status; defaulted to "active"`,
    });
    return "active";
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "active") return "active";
  if (normalized === "archived") return "archived";
  if (
    normalized === "done" ||
    normalized === "completed" ||
    normalized === "cancelled"
  ) {
    warnings.push({
      code: "unsupported-status",
      path: sourcePath,
      message: `Unsupported project status "${raw}"; mapped to "archived"`,
    });
    return "archived";
  }
  warnings.push({
    code: "unsupported-status",
    path: sourcePath,
    message: `Unsupported project status "${raw}"; defaulted to "active"`,
  });
  return "active";
}

function parseTaskStatus(
  raw: unknown,
  sourcePath: string,
  warnings: ImportWarning[],
): TaskStatus {
  if (raw === undefined || raw === null || raw === "") return "pending";
  if (typeof raw !== "string") {
    warnings.push({
      code: "unsupported-status",
      path: sourcePath,
      message: `Unsupported non-string task status; defaulted to "pending"`,
    });
    return "pending";
  }
  const normalized = raw.trim().toLowerCase();
  if (
    normalized === "pending" ||
    normalized === "doing" ||
    normalized === "done" ||
    normalized === "cancelled"
  ) {
    return normalized;
  }
  if (normalized === "completed") {
    warnings.push({
      code: "unsupported-status",
      path: sourcePath,
      message: `Unsupported task status "${raw}"; mapped to "done"`,
    });
    return "done";
  }
  if (normalized === "canceled") {
    warnings.push({
      code: "unsupported-status",
      path: sourcePath,
      message: `Unsupported task status "${raw}"; mapped to "cancelled"`,
    });
    return "cancelled";
  }
  if (normalized === "in_progress" || normalized === "in-progress") {
    warnings.push({
      code: "unsupported-status",
      path: sourcePath,
      message: `Unsupported task status "${raw}"; mapped to "doing"`,
    });
    return "doing";
  }
  warnings.push({
    code: "unsupported-status",
    path: sourcePath,
    message: `Unsupported task status "${raw}"; defaulted to "pending"`,
  });
  return "pending";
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
    message: `Invalid ${field} value "${String(raw)}"; cleared to null`,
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
  let recurrence: TaskRecurrence | null = null;
  if (
    rawRecurrence !== undefined &&
    rawRecurrence !== null &&
    rawRecurrence !== ""
  ) {
    if (typeof rawRecurrence === "string") {
      const normalized = rawRecurrence.trim().toLowerCase();
      if (
        normalized === "daily" ||
        normalized === "weekly" ||
        normalized === "monthly"
      ) {
        recurrence = normalized;
      } else {
        warnings.push({
          code: "unsupported-recurrence",
          path: sourcePath,
          line,
          message: `Unsupported recurrence "${rawRecurrence}"; cleared to null`,
        });
      }
    } else {
      warnings.push({
        code: "unsupported-recurrence",
        path: sourcePath,
        line,
        message: `Unsupported non-string recurrence; cleared to null`,
      });
    }
  }

  let recurrenceDay: number | null = null;
  if (rawRecurrenceDay !== undefined && rawRecurrenceDay !== null) {
    if (recurrence === "monthly") {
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
          message: `Invalid monthly recurrenceDay "${String(rawRecurrenceDay)}"; cleared to null`,
        });
      }
    } else if (recurrence !== null) {
      warnings.push({
        code: "invalid-field",
        path: sourcePath,
        line,
        message: `Cleared recurrenceDay for ${recurrence} recurrence (only monthly tasks store a day anchor)`,
      });
    } else {
      warnings.push({
        code: "invalid-field",
        path: sourcePath,
        line,
        message: `Cleared recurrenceDay because task has no valid recurrence`,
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

export interface FileTimestamps {
  birthtimeMs: number;
  mtimeMs: number;
}

export function parseStandaloneProject(
  relativePath: string,
  metadata: MetadataObject,
  body: string,
  timestamps: FileTimestamps,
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
  const status = parseProjectStatus(
    metadata.status ?? sb.status,
    relativePath,
    warnings,
  );
  const fallbackCreated =
    timestamps.birthtimeMs > 0 ? timestamps.birthtimeMs : timestamps.mtimeMs;
  const createdAt = parseTimestamp(
    sb.createdAt ?? metadata.createdAt,
    fallbackCreated,
  );
  const updatedAt = parseTimestamp(sb.updatedAt, timestamps.mtimeMs);

  return {
    legacyId,
    sourcePath: relativePath,
    title,
    bodyMd: body,
    status,
    createdAt,
    updatedAt,
  };
}

export function parseStandaloneTask(
  relativePath: string,
  metadata: MetadataObject,
  body: string,
  timestamps: FileTimestamps,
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
  const status = parseTaskStatus(
    metadata.status ?? sb.status,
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
  const fallbackCreated =
    timestamps.birthtimeMs > 0 ? timestamps.birthtimeMs : timestamps.mtimeMs;
  const createdAt = parseTimestamp(
    sb.createdAt ?? metadata.createdAt,
    fallbackCreated,
  );
  const updatedAt = parseTimestamp(sb.updatedAt, timestamps.mtimeMs);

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
    resolvedProjectLegacyId: null,
    createdAt,
    updatedAt,
    closedAt: null,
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

export interface InlineParseResult {
  tasks: PlannedTask[];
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
  const tasks: PlannedTask[] = [];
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
      resolvedProjectLegacyId: null,
      createdAt,
      updatedAt,
      closedAt: null,
    });
  }

  return { tasks, tombstoneCount };
}

export interface MovedDocumentInfo {
  path: string;
  kind: "project" | "task";
}

function stripMdExtension(value: string): string {
  return value.replace(/\.md$/i, "");
}

function normalizeLinkTarget(raw: string): string {
  let decoded = raw.trim();
  if (decoded.startsWith("<") && decoded.endsWith(">")) {
    decoded = decoded.slice(1, -1).trim();
  }
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    // Keep raw link target if percent-encoding is malformed.
  }
  return decoded.replaceAll("\\", "/");
}

/** Finds wikilinks and Markdown links in copied notes pointing to moved docs. */
export function findLinksToMovedDocuments(
  notePath: string,
  markdown: string,
  movedByNoExt: ReadonlyMap<string, MovedDocumentInfo>,
  movedByBasename: ReadonlyMap<string, MovedDocumentInfo[]>,
): ImportWarning[] {
  const warnings: ImportWarning[] = [];
  const reported = new Set<string>();
  const noteDir = path.posix.dirname(notePath);
  const lines = markdown.split(/\r?\n/);
  let activeFence: { char: "`" | "~"; length: number } | null = null;

  const recordMatch = (
    target: string,
    matched: MovedDocumentInfo,
    lineNumber: number,
  ) => {
    const key = `${lineNumber}:${matched.path}`;
    if (reported.has(key)) return;
    reported.add(key);
    warnings.push({
      code: "link-to-moved-document",
      path: notePath,
      line: lineNumber,
      target,
      message: `Link "${target}" points to moved ${matched.kind} document "${matched.path}" (note bytes preserved)`,
    });
  };

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? "";
    const nextFence = updateFenceState(line, activeFence);
    if (nextFence !== activeFence) {
      activeFence = nextFence;
      continue;
    }
    if (activeFence) continue;

    const lineNumber = index + 1;

    // Obsidian wikilinks: [[target#heading|alias]]
    for (const match of line.matchAll(
      /\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g,
    )) {
      const rawTarget = match[1]?.trim();
      if (!rawTarget) continue;
      const cleaned = stripMdExtension(normalizeLinkTarget(rawTarget)).replace(
        /^\//,
        "",
      );
      const exact = movedByNoExt.get(cleaned.toLowerCase());
      if (exact) {
        recordMatch(rawTarget, exact, lineNumber);
        continue;
      }
      if (!cleaned.includes("/")) {
        const byBase = movedByBasename.get(cleaned.toLowerCase());
        if (byBase && byBase.length === 1 && byBase[0]) {
          recordMatch(rawTarget, byBase[0], lineNumber);
        }
      }
    }

    // Markdown links: [label](target#fragment)
    for (const match of line.matchAll(
      /(?<!!)\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g,
    )) {
      const rawTarget = match[1]?.trim();
      if (!rawTarget) continue;
      if (/^(?:[a-z][a-z0-9+.-]*:|#)/i.test(rawTarget)) continue;
      const withoutAnchor = rawTarget.split("#")[0]?.split("?")[0] ?? "";
      if (!withoutAnchor) continue;
      const normalized = normalizeLinkTarget(withoutAnchor);
      const resolved = normalized.startsWith("/")
        ? normalized.slice(1)
        : path.posix.normalize(
            noteDir === "." ? normalized : path.posix.join(noteDir, normalized),
          );
      if (resolved.startsWith("..")) continue;
      const matched = movedByNoExt.get(
        stripMdExtension(resolved).toLowerCase(),
      );
      if (matched) {
        recordMatch(rawTarget, matched, lineNumber);
      }
    }
  }

  return warnings;
}
