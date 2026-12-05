import { parse as parseYaml } from "yaml";
import { z } from "zod";

/**
 * Decision and principle notes: the model of the owner (ADR-0008).
 *
 * A note is part of the model when its front matter says `type: decision` or
 * `type: principle`, wherever it lives in the vault. The schema is in
 * docs/model-of-you.md.
 */

export const MODEL_NOTE_STATUSES = [
  "active",
  "draft",
  "pending",
  "archived",
  "superseded",
] as const;

export interface ModelNote {
  kind: "decision" | "principle";
  /** The one-line decision or principle that the brief shows. */
  statement: string;
  status: (typeof MODEL_NOTE_STATUSES)[number];
  tags: string[];
  /** Date of the last change, `YYYY-MM-DD`. */
  updated: string;
  /** Name of the note this one replaces. */
  supersedes?: string;
}

/**
 * Never throws: a reader skips invalid notes and reports them, and a writer
 * rejects them. `note` is null for notes outside the model.
 */
export type ModelNoteParse =
  | { ok: true; note: ModelNote | null }
  | { ok: false; issues: string };

const MAX_STATEMENT_LENGTH = 300;

const statement = z
  .string()
  .trim()
  .min(1)
  .max(MAX_STATEMENT_LENGTH)
  .refine((text) => !/[\r\n]/.test(text), "must be a single line");

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "must be a date as YYYY-MM-DD")
  .refine((text) => {
    const date = new Date(`${text}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(text);
  }, "must be a real calendar date");

// YAML reads `tags:` as null and `[2026]` as a number; both are fine tags.
const tags = z.preprocess(
  (value) => value ?? [],
  z.array(
    z
      .union([z.string(), z.number(), z.boolean()])
      .transform((tag) => String(tag)),
  ),
);

const common = {
  status: z.enum(MODEL_NOTE_STATUSES),
  tags,
  updated: isoDate,
  supersedes: z.string().trim().min(1).optional(),
};

// Loose objects: vault notes carry other properties (policy, role...).
const schemas = {
  decision: z.looseObject({ ...common, decision: statement }),
  principle: z.looseObject({ ...common, principle: statement }),
};

const FRONT_MATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

/** A `type:` line that names the model, read without a YAML parser. */
const DECLARES_MODEL = /^\s*type\s*:\s*["']?\s*(?:decision|principle)\b/im;

export type FrontMatter =
  | { kind: "none" }
  | { kind: "unparseable"; declaresModel: boolean }
  | { kind: "data"; data: Record<string, unknown> };

function withoutByteOrderMark(markdown: string): string {
  const BYTE_ORDER_MARK = 0xfeff;
  return markdown.charCodeAt(0) === BYTE_ORDER_MARK
    ? markdown.slice(1)
    : markdown;
}

/** The note's Markdown after its front matter. */
export function bodyOf(markdown: string): string {
  const text = withoutByteOrderMark(markdown);
  const match = FRONT_MATTER.exec(text);
  return match ? text.slice(match[0].length) : text;
}

/** The note's front matter; never throws. */
export function frontMatterOf(markdown: string): FrontMatter {
  const block = FRONT_MATTER.exec(withoutByteOrderMark(markdown))?.[1];
  if (block === undefined) return { kind: "none" };
  try {
    const data: unknown = parseYaml(block);
    return data !== null && typeof data === "object" && !Array.isArray(data)
      ? { kind: "data", data: data as Record<string, unknown> }
      : { kind: "none" };
  } catch {
    return { kind: "unparseable", declaresModel: DECLARES_MODEL.test(block) };
  }
}

function modelKind(type: unknown): ModelNote["kind"] | null {
  const kind = typeof type === "string" ? type.trim().toLowerCase() : null;
  return kind === "decision" || kind === "principle" ? kind : null;
}

export function parseModelNote(markdown: string): ModelNoteParse {
  const frontMatter = frontMatterOf(markdown);
  if (frontMatter.kind === "unparseable") {
    // A note that says it is a decision must not slip past validation just
    // because its YAML is broken (for example, a duplicated key).
    return frontMatter.declaresModel
      ? { ok: false, issues: "Front matter is not valid YAML" }
      : { ok: true, note: null };
  }
  const data = frontMatter.kind === "data" ? frontMatter.data : null;
  const kind = modelKind(data?.type);
  if (data === null || kind === null) {
    return { ok: true, note: null };
  }
  const parsed =
    kind === "decision"
      ? schemas.decision
          .transform((note) => ({ ...note, statement: note.decision }))
          .safeParse(data)
      : schemas.principle
          .transform((note) => ({ ...note, statement: note.principle }))
          .safeParse(data);
  if (!parsed.success) {
    return { ok: false, issues: z.prettifyError(parsed.error) };
  }
  const { statement, status, tags, updated, supersedes } = parsed.data;
  return {
    ok: true,
    note: {
      kind,
      statement,
      status,
      tags,
      updated,
      ...(supersedes !== undefined && { supersedes }),
    },
  };
}
