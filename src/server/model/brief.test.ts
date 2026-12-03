import { describe, expect, it } from "vitest";
import type { Note } from "../notes/index.js";
import { modelFrom, renderBrief } from "./brief.js";

function note(
  path: string,
  type: "decision" | "principle",
  statement: string,
  { status = "active", updated = "2026-12-01", tags = "[]", body = "" } = {},
): Note {
  return {
    path,
    revision: "0".repeat(64),
    content: `---\ntype: ${type}\nstatus: ${status}\ntags: ${tags}\nupdated: ${updated}\n${type}: ${statement}\n---\n${body}`,
  };
}

describe("modelFrom", () => {
  it("keeps model notes, ignores other notes and lists invalid ones", () => {
    const model = modelFrom([
      note("a.md", "decision", "Use SQLite"),
      { path: "plain.md", revision: "0".repeat(64), content: "# Plain\n" },
      note("broken.md", "decision", "Bad date", { updated: "yesterday" }),
    ]);
    expect(model.entries.map((entry) => entry.path)).toEqual(["a.md"]);
    expect(model.invalidPaths).toEqual(["broken.md"]);
  });
});

describe("renderBrief", () => {
  const model = modelFrom([
    note("d-old.md", "decision", "Old choice", { updated: "2026-01-01" }),
    note("d-new.md", "decision", "New choice", {
      updated: "2026-12-01",
      tags: "[database]",
      body: "## Why\n- PostgreSQL costs too much to run\n",
    }),
    note("p.md", "principle", "Prefer boring technology"),
    note("gone.md", "decision", "Replaced choice", { status: "superseded" }),
    note("draft.md", "principle", "Half-formed idea", { status: "draft" }),
  ]);

  it("lists active principles first, then decisions newest first", () => {
    const brief = renderBrief(model, { maxChars: 2000 });
    expect(brief.markdown).toBe(
      [
        "Principles:",
        "- Prefer boring technology",
        "",
        "Decisions:",
        "- New choice (2026-12-01)",
        "- Old choice (2026-01-01)",
      ].join("\n"),
    );
    expect(brief).toMatchObject({ included: 3, omitted: 0 });
  });

  it("adds note paths when asked, so agents can read the reasons", () => {
    expect(
      renderBrief(model, { maxChars: 2000, withPaths: true }).markdown,
    ).toContain("- New choice (2026-12-01, d-new.md)");
  });

  it("filters by tag or by text in the note, case-insensitively", () => {
    expect(
      renderBrief(model, { maxChars: 2000, tags: ["DATABASE"] }),
    ).toMatchObject({ included: 1, markdown: expect.stringContaining("New") });
    expect(
      renderBrief(model, { maxChars: 2000, query: "postgresql" }),
    ).toMatchObject({ included: 1, markdown: expect.stringContaining("New") });
  });

  it("searches the statement, tags and body, not the front matter", () => {
    expect(
      renderBrief(model, { maxChars: 2000, query: "active" }),
    ).toMatchObject({ included: 0 });
    expect(
      renderBrief(model, { maxChars: 2000, query: "database" }),
    ).toMatchObject({ included: 1 });
  });

  it("skips a line that does not fit and keeps filling with shorter ones", () => {
    const mixed = modelFrom([
      note("long.md", "principle", "L".repeat(280), { updated: "2026-12-02" }),
      note("short.md", "decision", "Short one"),
    ]);
    const brief = renderBrief(mixed, { maxChars: 120 });
    expect(brief.markdown).toContain("- Short one");
    expect(brief.markdown).toContain(
      "(1 more: call brief_get with tags or a query)",
    );
    expect(
      renderBrief(mixed, { maxChars: 150, withPaths: true }).markdown,
    ).toContain("(1 more: narrow with tags or a query)");
  });

  it("stays within the budget and says how many were left out", () => {
    const large = modelFrom(
      Array.from({ length: 200 }, (_, index) =>
        note(
          `d${index}.md`,
          "decision",
          `Synthetic decision ${index} ${"x".repeat(80)}`,
        ),
      ),
    );
    const brief = renderBrief(large, { maxChars: 1600 });
    expect(brief.markdown.length).toBeLessThanOrEqual(1600);
    expect(brief.included).toBeGreaterThan(0);
    expect(brief.included + brief.omitted).toBe(200);
    expect(brief.markdown).toContain(
      `(${brief.omitted} more: call brief_get with tags or a query)`,
    );
  });

  it("says so when the model is empty", () => {
    expect(renderBrief(modelFrom([]), { maxChars: 1600 })).toEqual({
      markdown: "No decisions or principles are recorded yet.",
      included: 0,
      omitted: 0,
    });
  });
});
