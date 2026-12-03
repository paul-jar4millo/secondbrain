import { describe, expect, it } from "vitest";
import { parseModelNote } from "./notes.js";

const decision = (frontMatter: string, body = "\n## Why\n- Reason\n") =>
  `---\n${frontMatter}\n---\n${body}`;

const validDecision = [
  "type: decision",
  "status: active",
  "tags: [engineering]",
  "updated: 2026-12-03",
  "decision: Use SQLite for one-user apps",
].join("\n");

describe("parseModelNote", () => {
  it("parses a decision note", () => {
    expect(parseModelNote(decision(validDecision))).toEqual({
      ok: true,
      note: {
        kind: "decision",
        statement: "Use SQLite for one-user apps",
        status: "active",
        tags: ["engineering"],
        updated: "2026-12-03",
      },
    });
  });

  it("parses a principle note with CRLF line endings and a BOM", () => {
    const markdown = `﻿${decision(
      [
        "type: principle",
        "status: active",
        "tags: []",
        "updated: 2026-12-03",
        "principle: Prefer boring technology",
      ].join("\n"),
    )}`.replaceAll("\n", "\r\n");
    expect(parseModelNote(markdown)).toMatchObject({
      ok: true,
      note: { kind: "principle", statement: "Prefer boring technology" },
    });
  });

  it("keeps supersedes and ignores extra vault properties", () => {
    const result = parseModelNote(
      decision(
        `${validDecision.replace("active", "superseded")}\nsupersedes: Old-Choice\npolicy: propose`,
      ),
    );
    expect(result).toMatchObject({
      ok: true,
      note: { status: "superseded", supersedes: "Old-Choice" },
    });
  });

  it.each([
    ["no front matter", "# Just a note\n"],
    ["another type", decision("type: journal\nstatus: active")],
    ["an unclosed front matter block", "---\ntype: decision\n"],
    ["front matter that is not YAML", "---\ntitle: [unclosed\n---\n"],
    ["front matter after a blank line", `\n${decision("type: decision")}`],
  ])("treats a note with %s as outside the model", (_case, markdown) => {
    expect(parseModelNote(markdown)).toEqual({ ok: true, note: null });
  });

  it.each([
    ["a duplicated key", `${validDecision}\ntags: [other]`],
    [
      "an unclosed list",
      validDecision.replace("[engineering]", "[engineering"),
    ],
  ])(
    "reports a decision whose front matter is not YAML (%s)",
    (_case, frontMatter) => {
      expect(parseModelNote(decision(frontMatter))).toEqual({
        ok: false,
        issues: expect.stringContaining("YAML"),
      });
    },
  );

  it("accepts a type written with other case or spaces", () => {
    expect(
      parseModelNote(
        decision(validDecision.replace("type: decision", 'type: " Decision "')),
      ),
    ).toMatchObject({ ok: true, note: { kind: "decision" } });
  });

  it("reads empty and numeric tags as strings", () => {
    expect(
      parseModelNote(decision(validDecision.replace("[engineering]", ""))),
    ).toMatchObject({ ok: true, note: { tags: [] } });
    expect(
      parseModelNote(
        decision(validDecision.replace("[engineering]", "[2026, x]")),
      ),
    ).toMatchObject({ ok: true, note: { tags: ["2026", "x"] } });
  });

  it.each([
    ["decision", validDecision.replace(/\ndecision: .*/, ""), "decision"],
    ["status", validDecision.replace("active", "maybe"), "status"],
    ["updated", validDecision.replace("2026-12-03", "2026-02-30"), "updated"],
    ["tags", validDecision.replace("[engineering]", "engineering"), "tags"],
    [
      "a multi-line statement",
      validDecision.replace(
        "decision: Use SQLite for one-user apps",
        'decision: "Line one\\nline two"',
      ),
      "decision",
    ],
    [
      "a principle field on a decision",
      validDecision.replace("decision: ", "principle: "),
      "decision",
    ],
  ])(
    "reports an invalid decision (%s) with the field name",
    (_case, frontMatter, field) => {
      const result = parseModelNote(decision(frontMatter));
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.issues).toContain(field);
    },
  );
});
