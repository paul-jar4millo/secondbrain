import type { Note } from "../notes/index.js";
import { bodyOf, type ModelNote, parseModelNote } from "./notes.js";

/**
 * The session brief: a short text about the owner's decisions and principles
 * that agents receive at connect time and through `brief_get` (ADR-0014).
 * Pure functions over a snapshot of notes, so the budget and the ranking are
 * tested without a server.
 */

export interface ModelEntry extends ModelNote {
  path: string;
  /** Lower-cased statement, tags and body (no front matter), for queries. */
  text: string;
}

export interface Model {
  entries: ModelEntry[];
  /** Model notes whose front matter is invalid; skipped, never fatal. */
  invalidPaths: string[];
}

export interface BriefOptions {
  maxChars: number;
  /** Keep notes with at least one of these tags (case-insensitive). */
  tags?: string[];
  /** Keep notes whose text contains this (case-insensitive). */
  query?: string;
  /** Add each note's path, so an agent can read its reasons. */
  withPaths?: boolean;
}

export interface Brief {
  markdown: string;
  included: number;
  omitted: number;
}

export function modelFrom(notes: readonly Note[]): Model {
  const model: Model = { entries: [], invalidPaths: [] };
  for (const { path, content } of notes) {
    const parsed = parseModelNote(content);
    if (!parsed.ok) model.invalidPaths.push(path);
    else if (parsed.note)
      model.entries.push({
        ...parsed.note,
        path,
        text: [parsed.note.statement, ...parsed.note.tags, bodyOf(content)]
          .join("\n")
          .toLowerCase(),
      });
  }
  return model;
}

const newestFirst = (a: ModelEntry, b: ModelEntry) =>
  b.updated.localeCompare(a.updated) || a.path.localeCompare(b.path);

function matches(entry: ModelEntry, { tags, query }: BriefOptions): boolean {
  if (tags?.length) {
    const wanted = new Set(tags.map((tag) => tag.toLowerCase()));
    if (!entry.tags.some((tag) => wanted.has(tag.toLowerCase()))) return false;
  }
  return !query || entry.text.includes(query.toLowerCase());
}

function line(entry: ModelEntry, withPaths: boolean): string {
  const details = [
    ...(entry.kind === "decision" ? [entry.updated] : []),
    ...(withPaths ? [entry.path] : []),
  ];
  return details.length
    ? `- ${entry.statement} (${details.join(", ")})`
    : `- ${entry.statement}`;
}

function render(
  principles: string[],
  decisions: string[],
  omitted: number,
  hint: string,
) {
  const sections: string[] = [];
  if (principles.length)
    sections.push(["Principles:", ...principles].join("\n"));
  if (decisions.length) sections.push(["Decisions:", ...decisions].join("\n"));
  if (omitted > 0) sections.push(`(${omitted} more: ${hint})`);
  return sections.join("\n\n");
}

/**
 * Active principles first (they apply everywhere), then active decisions,
 * newest first, until `maxChars` is reached.
 */
export function renderBrief(model: Model, options: BriefOptions): Brief {
  const active = model.entries.filter((entry) => entry.status === "active");
  if (active.length === 0) {
    return {
      markdown: "No decisions or principles are recorded yet.",
      included: 0,
      omitted: 0,
    };
  }
  const selected = active.filter((entry) => matches(entry, options));
  if (selected.length === 0) {
    return {
      markdown: "No decisions or principles match.",
      included: 0,
      omitted: 0,
    };
  }
  const ordered = [
    ...selected.filter((entry) => entry.kind === "principle").sort(newestFirst),
    ...selected.filter((entry) => entry.kind === "decision").sort(newestFirst),
  ];
  const principles: string[] = [];
  const decisions: string[] = [];
  // brief_get adds paths; its callers narrow with filters instead.
  const hint = options.withPaths
    ? "narrow with tags or a query"
    : "call brief_get with tags or a query";
  const omitted = () => ordered.length - principles.length - decisions.length;
  for (const entry of ordered) {
    const target = entry.kind === "principle" ? principles : decisions;
    target.push(line(entry, options.withPaths ?? false));
    // The footer counts every line not yet in, so its space is reserved.
    if (
      render(principles, decisions, omitted(), hint).length > options.maxChars
    ) {
      // Skip a line that does not fit; a shorter one after it may.
      target.pop();
    }
  }
  return {
    markdown: render(principles, decisions, omitted(), hint),
    included: principles.length + decisions.length,
    omitted: omitted(),
  };
}
