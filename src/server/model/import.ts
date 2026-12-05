import { createHash } from "node:crypto";
import { stringify as stringifyYaml } from "yaml";
import {
  bodyOf,
  frontMatterOf,
  type ModelNote,
  parseModelNote,
} from "./notes.js";

/**
 * Import of existing decisions and rules into the model of the owner (#64).
 *
 * Pure functions: they read Markdown the caller already loaded and return
 * candidate notes. Every candidate passes the decision and principle schema
 * (docs/model-of-you.md) and carries a dedup key, the source path plus a
 * hash of the item's source text, so a second import of unchanged files
 * yields the same keys. The caller turns candidates into proposals; nothing
 * here writes to the vault.
 *
 * Imported text is untrusted (threat model T9): it is copied into the note
 * body for the owner to review, never interpreted.
 */

export type ImportFormat = "adr" | "rules" | "memory";

type Kind = ModelNote["kind"];
type Status = ModelNote["status"];

/** One decision or principle found in a source file. */
export interface ImportedItem {
  format: ImportFormat;
  kind: Kind;
  /** The one-line decision or principle. */
  statement: string;
  status: Status;
  /** Note name, without folder or extension. */
  slug: string;
  sourcePath: string;
  /** The text the dedup hash covers. */
  sourceText: string;
  /** A date found in the source, `YYYY-MM-DD`. */
  updated?: string;
  supersedes?: string;
  /** Markdown that opens the body: heading, provenance, full text. */
  intro: string;
  why: string[];
  rejected: string[];
  howToApply: string[];
  /** Further body sections, kept verbatim. */
  sections: { heading: string; text: string }[];
}

export interface SourceParse {
  format: ImportFormat | null;
  items: ImportedItem[];
  /** Why a file or an entry was left out. */
  skipped: string[];
}

export interface ImportCandidate {
  path: string;
  markdown: string;
  /** `<source path>@sha256:<hash>`: the same item always gets the same key. */
  dedupKey: string;
  sourcePath: string;
  kind: Kind;
  statement: string;
}

export interface ImportOptions {
  /** Vault folder for the new notes. */
  folder: string;
  /** `YYYY-MM-DD`, used when the source has no date. */
  today: string;
}

/** A default, not a rule: the vault layout is the owner's (ADR-0013). */
export const DEFAULT_IMPORT_FOLDER = "model/imported";

const MAX_STATEMENT_LENGTH = 300;
const HASH_LENGTH = 16;

// --- Markdown helpers -------------------------------------------------------

function normalize(markdown: string): string {
  return markdown.replace(/^﻿/, "").replace(/\r\n?/g, "\n").trim();
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** A single line of at most 300 characters, cut at a sentence if possible. */
function statementOf(text: string): string {
  const line = oneLine(text);
  if (line.length <= MAX_STATEMENT_LENGTH) return line;
  const sentence = /^(.{20,}?[.!?])\s/.exec(line)?.[1];
  if (sentence !== undefined && sentence.length <= MAX_STATEMENT_LENGTH)
    return sentence;
  return `${line.slice(0, MAX_STATEMENT_LENGTH - 1).trimEnd()}…`;
}

export function slugify(text: string, maxLength = 60): string {
  const slug = text
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (slug.length <= maxLength) return slug;
  const cut = slug.slice(0, maxLength);
  const lastHyphen = cut.lastIndexOf("-");
  return lastHyphen > 0 ? cut.slice(0, lastHyphen) : cut;
}

function fileStem(path: string): string {
  const name = path.replace(/\\/g, "/").split("/").pop() ?? path;
  return name.replace(/\.md$/i, "");
}

const FENCE = /^\s*(```|~~~)/;

interface Section {
  heading: string | null;
  body: string;
}

/** Splits Markdown at headings of the given levels, outside code fences. */
function splitSections(markdown: string, levels: RegExp): Section[] {
  const sections: Section[] = [{ heading: null, body: "" }];
  let inFence = false;
  for (const line of markdown.split("\n")) {
    if (FENCE.test(line)) inFence = !inFence;
    const heading = inFence ? null : levels.exec(line);
    if (heading?.[1] !== undefined) {
      sections.push({ heading: heading[1].trim(), body: "" });
    } else {
      const current = sections[sections.length - 1] as Section;
      current.body += `${line}\n`;
    }
  }
  return sections.map((section) => ({ ...section, body: section.body.trim() }));
}

interface ListItem {
  /** The number of an ordered item, or the position of a bullet. */
  ordinal: number;
  text: string;
  children: string[];
}

const LIST_ITEM = /^(\s*)(?:([-*+])|(\d+)[.)])\s+(.*)$/;

/** Top-level list items with their nested items flattened. */
function listItems(markdown: string): ListItem[] {
  const items: (ListItem & { indent: number })[] = [];
  let current: (ListItem & { indent: number }) | null = null;
  let inFence = false;
  for (const line of markdown.split("\n")) {
    if (FENCE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = LIST_ITEM.exec(line);
    if (match) {
      const indent = (match[1] ?? "").length;
      const text = match[4] ?? "";
      if (current && indent > current.indent) {
        current.children.push(text);
      } else {
        current = {
          indent,
          ordinal: match[3] ? Number(match[3]) : items.length + 1,
          text,
          children: [],
        };
        items.push(current);
      }
    } else if (line.trim() === "") {
      // A blank line may separate paragraphs of one item.
    } else if (current && /^\s/.test(line)) {
      const last = current.children.length - 1;
      if (last >= 0)
        current.children[last] = `${current.children[last]} ${line.trim()}`;
      else current.text = `${current.text} ${line.trim()}`;
    } else {
      current = null;
    }
  }
  return items.map(({ ordinal, text, children }) => ({
    ordinal,
    text: oneLine(text),
    children: children.map(oneLine),
  }));
}

const WHY = /^\s*(?:[-*+]\s+)?\*\*Why:?\*\*:?\s*(.*)$/i;
const HOW = /^\s*(?:[-*+]\s+)?\*\*How to apply:?\*\*:?\s*(.*)$/i;
const INLINE_LABEL = /\s*\*\*(Why|How to apply):?\*\*:?\s*/i;

/** Splits `rule **Why:** reason **How to apply:** steps` into its parts. */
function splitInlineReasons(text: string): {
  rule: string;
  why: string[];
  howToApply: string[];
} {
  const parts = text.split(INLINE_LABEL);
  const result = { rule: oneLine(parts[0] ?? ""), why: [] as string[] };
  const howToApply: string[] = [];
  for (let index = 1; index + 1 < parts.length; index += 2) {
    const label = (parts[index] ?? "").toLowerCase();
    const value = oneLine(parts[index + 1] ?? "");
    if (value === "") continue;
    if (label === "why") result.why.push(value);
    else howToApply.push(value);
  }
  return { ...result, howToApply };
}

function isRealDate(text: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const date = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(text);
}

// --- Format detection -------------------------------------------------------

const MEMORY_TYPES = new Set(["user", "feedback", "project", "reference"]);

/**
 * The parser for a file, or null when it holds no decisions: `README.md`
 * (an index or an introduction) and `MEMORY.md` (the index of memory files).
 */
export function detectFormat(
  sourcePath: string,
  markdown: string,
): ImportFormat | null {
  const name = fileStem(sourcePath).toLowerCase();
  if (name === "readme" || name === "memory") return null;
  const frontMatter = frontMatterOf(markdown);
  const data = frontMatter.kind === "data" ? frontMatter.data : null;
  if (
    data !== null &&
    (MEMORY_TYPES.has(String(data.type).toLowerCase()) ||
      (typeof data.name === "string" && typeof data.description === "string"))
  ) {
    return "memory";
  }
  const headings = splitSections(normalize(bodyOf(markdown)), /^##\s+(.+)$/)
    .map((section) => section.heading?.toLowerCase())
    .filter((heading) => heading !== undefined);
  const hasDecision = headings.some(
    (heading) => heading === "decision" || heading === "decision outcome",
  );
  const hasOptions = headings.includes("considered options");
  return hasDecision && (hasOptions || /^\d{3,}/.test(name)) ? "adr" : "rules";
}

// --- ADRs (MADR) -------------------------------------------------------------

function adrStatus(text: string): Status {
  const status = text.trim().toLowerCase();
  if (status.startsWith("accepted")) return "active";
  if (status.startsWith("superseded")) return "superseded";
  if (status.startsWith("deprecated") || status.startsWith("rejected"))
    return "archived";
  if (status.startsWith("deferred")) return "pending";
  return "draft";
}

/** `[ADR-0006](0006-name.md)` at the start of a value names the old note. */
function supersededNote(value: string): string | undefined {
  const target = /^\[[^\]]*\]\(([^)#\s]+\.md)[^)]*\)/i.exec(value.trim())?.[1];
  return target === undefined ? undefined : `adr-${slugify(fileStem(target))}`;
}

interface Option {
  ordinal: number;
  text: string;
}

function consideredOptions(body: string): Option[] {
  const listed = listItems(body);
  if (listed.length > 0)
    return listed.map(({ ordinal, text, children }) => ({
      ordinal,
      text: [text, ...children].join(" "),
    }));
  // Table rows whose first cell is numbered: `| 1. Name | What | Cost |`.
  return body.split("\n").flatMap((line) => {
    const cells = line
      .split("|")
      .map((cell) => cell.trim())
      .filter((cell) => cell !== "");
    const match = /^(\d+)\.\s*(.*)$/.exec(cells[0] ?? "");
    if (!match) return [];
    return [
      {
        ordinal: Number(match[1]),
        text: [match[2], ...cells.slice(1)].filter(Boolean).join(" — "),
      },
    ];
  });
}

function chosenOption(decision: string, options: Option[]): Option | null {
  const byNumber = /\boption\s+(\d+)\b/i.exec(decision.slice(0, 300))?.[1];
  if (byNumber !== undefined)
    return (
      options.find((option) => option.ordinal === Number(byNumber)) ?? null
    );
  const byName = /chosen option:\s*"?([^"\n]+?)"?(?:,|\n|$)/i.exec(
    decision,
  )?.[1];
  if (byName === undefined) return null;
  const plain = (text: string) => oneLine(text.replace(/[*_`"]/g, ""));
  const wanted = plain(byName).toLowerCase();
  return (
    options.find((option) =>
      plain(option.text).toLowerCase().startsWith(wanted),
    ) ?? null
  );
}

export function parseAdr(sourcePath: string, markdown: string): SourceParse {
  const text = normalize(markdown);
  const frontMatter = frontMatterOf(text);
  const data = frontMatter.kind === "data" ? frontMatter.data : {};
  const [preamble, ...sections] = splitSections(
    normalize(bodyOf(text)),
    /^##\s+(.+)$/,
  );
  const titleLine = /^#\s+(.+)$/m.exec(preamble?.body ?? "")?.[1] ?? "";
  const titleMatch = /^(?:ADR[-\s]?)?(\d+)[.:]?\s+(.+)$/i.exec(titleLine);
  const number =
    titleMatch?.[1] ?? /^(\d+)/.exec(fileStem(sourcePath))?.[1] ?? null;
  const title = oneLine(titleMatch?.[2] ?? titleLine);
  if (title === "") {
    return { format: "adr", items: [], skipped: ["ADR without a title"] };
  }

  // Metadata: `- Status: ...` lines under the title, or MADR front matter.
  const metadata = new Map<string, string>();
  for (const [key, value] of Object.entries(data))
    if (typeof value === "string" || value instanceof Date)
      metadata.set(key.toLowerCase(), String(value));
  const metadataLines: string[] = [];
  for (const line of (preamble?.body ?? "").split("\n")) {
    const match = /^\s*[-*]\s+([A-Za-z-]+):\s*(.+)$/.exec(line);
    if (match?.[1] && match[2]) {
      metadata.set(match[1].toLowerCase(), match[2].trim());
      metadataLines.push(line.trim());
    }
  }
  const status = adrStatus(metadata.get("status") ?? "");
  const dates = [metadata.get("date"), metadata.get("edited")]
    .flatMap((value) => value?.match(/\d{4}-\d{2}-\d{2}/g) ?? [])
    .filter(isRealDate)
    .sort();
  const supersedes = supersededNote(metadata.get("supersedes") ?? "");

  const section = (...names: string[]) =>
    sections.find((candidate) =>
      names.includes(candidate.heading?.toLowerCase() ?? ""),
    )?.body ?? "";
  const decision = section("decision", "decision outcome");
  const options = consideredOptions(section("considered options"));
  const chosen = chosenOption(decision, options);
  const why = listItems(section("decision drivers")).map(({ text, children }) =>
    [text, ...children].join(" "),
  );

  const label = number === null ? "ADR" : `ADR-${number}`;
  const kept: ImportedItem["sections"] = [];
  const context = section(
    "context and problem",
    "context and problem statement",
    "context",
  );
  if (context !== "") kept.push({ heading: "Context", text: context });
  // Without a named choice, the owner sees every option as written.
  const allOptions = section("considered options");
  if (chosen === null && allOptions !== "")
    kept.push({ heading: "Considered options", text: allOptions });
  if (decision !== "") kept.push({ heading: "Decision", text: decision });
  const consequences = section("consequences");
  if (consequences !== "")
    kept.push({ heading: "Consequences", text: consequences });

  const item: ImportedItem = {
    format: "adr",
    kind: "decision",
    statement: statementOf(title),
    status,
    slug: `adr-${slugify(fileStem(sourcePath))}`,
    sourcePath,
    sourceText: text,
    intro: [
      `# ${label}. ${title}`,
      `Imported from \`${sourcePath}\`.`,
      metadataLines.join("\n"),
    ]
      .filter(Boolean)
      .join("\n\n"),
    why,
    rejected:
      chosen === null
        ? []
        : options.filter((option) => option !== chosen).map((o) => o.text),
    howToApply: [],
    sections: kept,
    ...(dates.length > 0 && { updated: dates[dates.length - 1] }),
    ...(supersedes !== undefined && { supersedes }),
  };
  return { format: "adr", items: [item], skipped: [] };
}

// --- Rule lists (AGENTS.md, CLAUDE.md) ---------------------------------------

/** "Use X, not Y" or "X instead of Y" names a choice; other rules apply broadly. */
function ruleKind(rule: string): Kind {
  return /\b(instead of|rather than)\b|,\s+not\s/i.test(rule)
    ? "decision"
    : "principle";
}

export function parseRuleList(
  sourcePath: string,
  markdown: string,
): SourceParse {
  const items: ImportedItem[] = [];
  const skipped: string[] = [];
  const sections = splitSections(
    normalize(bodyOf(markdown)),
    /^#{1,6}\s+(.+)$/,
  );
  for (const { heading, body } of sections) {
    for (const entry of listItems(body)) {
      const { rule, why, howToApply } = splitInlineReasons(entry.text);
      const steps = [...howToApply];
      for (const child of entry.children) {
        const reasons = splitInlineReasons(child);
        if (reasons.rule !== "") steps.push(reasons.rule);
        why.push(...reasons.why);
        steps.push(...reasons.howToApply);
      }
      if (/^\[[ xX]\]\s/.test(rule)) {
        skipped.push(`Task item, not a rule: ${statementOf(rule)}`);
        continue;
      }
      if (rule.split(" ").length < 3) {
        skipped.push(`Too short to be a rule: ${rule}`);
        continue;
      }
      const statement = statementOf(rule);
      items.push({
        format: "rules",
        kind: ruleKind(rule),
        statement,
        status: "active",
        slug: slugify(statement),
        sourcePath,
        sourceText: oneLine([entry.text, ...entry.children].join(" ")),
        intro: [
          `Imported from \`${sourcePath}\`${heading ? `, section "${heading}"` : ""}.`,
          statement === rule ? "" : rule,
        ]
          .filter(Boolean)
          .join("\n\n"),
        why,
        rejected: [],
        howToApply: steps,
        sections: [],
      });
    }
  }
  return { format: "rules", items, skipped };
}

// --- Claude-style memory files -----------------------------------------------

/** Feedback reads as a rule, a project fact as a choice; the rest is context. */
const MEMORY_KIND: Record<string, Kind | null> = {
  feedback: "principle",
  project: "decision",
  user: null,
  reference: null,
};

export function parseMemoryFile(
  sourcePath: string,
  markdown: string,
): SourceParse {
  const text = normalize(markdown);
  const frontMatter = frontMatterOf(text);
  const data = frontMatter.kind === "data" ? frontMatter.data : {};
  const type = typeof data.type === "string" ? data.type.toLowerCase() : "";
  const why: string[] = [];
  const howToApply: string[] = [];
  const content: string[] = [];
  for (const line of normalize(bodyOf(text)).split("\n")) {
    const reason = WHY.exec(line)?.[1];
    const step = HOW.exec(line)?.[1];
    if (reason !== undefined) why.push(oneLine(reason));
    else if (step !== undefined) howToApply.push(oneLine(step));
    else content.push(line);
  }
  const kind = Object.hasOwn(MEMORY_KIND, type)
    ? (MEMORY_KIND[type] ?? null)
    : why.length > 0
      ? "principle"
      : null;
  if (kind === null) {
    return {
      format: "memory",
      items: [],
      skipped: [
        `Memory of type "${type || "unknown"}" holds no decision or principle`,
      ],
    };
  }
  const paragraphs = content
    .join("\n")
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph !== "" && !paragraph.startsWith("#"));
  const description =
    typeof data.description === "string" ? data.description : "";
  const first = paragraphs[0] ?? description;
  if (oneLine(first) === "") {
    return { format: "memory", items: [], skipped: ["Empty memory file"] };
  }
  const name = typeof data.name === "string" ? oneLine(data.name) : "";
  const item: ImportedItem = {
    format: "memory",
    kind,
    statement: statementOf(first),
    status: "active",
    slug: slugify(fileStem(sourcePath)),
    sourcePath,
    sourceText: text,
    intro: [
      name === "" ? "" : `# ${name}`,
      `Imported from \`${sourcePath}\`.`,
      paragraphs.join("\n\n"),
    ]
      .filter(Boolean)
      .join("\n\n"),
    why,
    rejected: [],
    howToApply,
    sections: [],
  };
  return { format: "memory", items: [item], skipped: [] };
}

// --- Mapping to notes ---------------------------------------------------------

export function parseSource(sourcePath: string, markdown: string): SourceParse {
  const path = sourcePath.replace(/\\/g, "/");
  switch (detectFormat(path, markdown)) {
    case "adr":
      return parseAdr(path, markdown);
    case "memory":
      return parseMemoryFile(path, markdown);
    case "rules":
      return parseRuleList(path, markdown);
    default:
      return {
        format: null,
        items: [],
        skipped: ["Index or introduction file, not decisions"],
      };
  }
}

export function dedupKey(
  item: Pick<ImportedItem, "sourcePath" | "sourceText">,
) {
  const hash = createHash("sha256")
    .update(item.sourceText)
    .digest("hex")
    .slice(0, HASH_LENGTH);
  return `${item.sourcePath}@sha256:${hash}`;
}

function bulletSection(heading: string, lines: string[]): string {
  return lines.length === 0
    ? ""
    : `## ${heading}\n\n${lines.map((line) => `- ${line}`).join("\n")}`;
}

/** The note for one item, checked with the same validator as `notes_write`. */
export function toNote(
  item: ImportedItem,
  options: ImportOptions,
): { ok: true; candidate: ImportCandidate } | { ok: false; issues: string } {
  const frontMatter = {
    type: item.kind,
    status: item.status,
    tags: [],
    updated: item.updated ?? options.today,
    [item.kind]: item.statement,
    ...(item.supersedes !== undefined && { supersedes: item.supersedes }),
    "imported-from": item.sourcePath,
  };
  const body = [
    item.intro,
    bulletSection("Why", item.why),
    bulletSection("Rejected", item.rejected),
    bulletSection("How to apply", item.howToApply),
    ...item.sections.map(({ heading, text }) => `## ${heading}\n\n${text}`),
  ]
    .filter(Boolean)
    .join("\n\n");
  const markdown = `---\n${stringifyYaml(frontMatter, { lineWidth: 0 })}---\n\n${body}\n`;
  const checked = parseModelNote(markdown);
  if (!checked.ok) return { ok: false, issues: checked.issues };
  const folder = options.folder.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  return {
    ok: true,
    candidate: {
      path: `${folder === "" ? "" : `${folder}/`}${item.slug || "item"}.md`,
      markdown,
      dedupKey: dedupKey(item),
      sourcePath: item.sourcePath,
      kind: item.kind,
      statement: item.statement,
    },
  };
}

export interface ImportPlan {
  candidates: ImportCandidate[];
  skipped: { sourcePath: string; reason: string }[];
}

/**
 * Candidates for a batch of files. Items with the same dedup key appear once,
 * and a note path already taken in the batch gets the item's hash appended,
 * so the plan is the same for the same input.
 */
export function planImport(
  sources: { path: string; markdown: string }[],
  options: ImportOptions,
): ImportPlan {
  const candidates: ImportCandidate[] = [];
  const skipped: ImportPlan["skipped"] = [];
  const keys = new Set<string>();
  const paths = new Set<string>();
  for (const source of sources) {
    const parsed = parseSource(source.path, source.markdown);
    const sourcePath = source.path.replace(/\\/g, "/");
    for (const reason of parsed.skipped) skipped.push({ sourcePath, reason });
    for (const item of parsed.items) {
      const result = toNote(item, options);
      if (!result.ok) {
        skipped.push({ sourcePath, reason: `Invalid note: ${result.issues}` });
        continue;
      }
      const { candidate } = result;
      if (keys.has(candidate.dedupKey)) continue;
      keys.add(candidate.dedupKey);
      if (paths.has(candidate.path)) {
        // The key covers the source path, so the same rule in two files
        // gets two different suffixes.
        const suffix = createHash("sha256")
          .update(candidate.dedupKey)
          .digest("hex")
          .slice(0, 8);
        candidate.path = candidate.path.replace(/\.md$/, `-${suffix}.md`);
      }
      paths.add(candidate.path);
      candidates.push(candidate);
    }
  }
  return { candidates, skipped };
}
