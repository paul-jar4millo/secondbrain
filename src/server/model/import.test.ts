import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  detectFormat,
  type ImportCandidate,
  parseSource,
  planImport,
  toNote,
} from "./import.js";
import { bodyOf, parseModelNote } from "./notes.js";

const options = { folder: "model/imported", today: "2026-12-04" };

// This repository's own ADRs are public, so they serve as a real fixture.
const adrFolder = new URL("../../../docs/adr/", import.meta.url);
const repoAdrs = readdirSync(adrFolder).map((name) => ({
  path: `docs/adr/${name}`,
  markdown: readFileSync(new URL(name, adrFolder), "utf8"),
}));

function candidateFor(plan: ImportCandidate[], fragment: string) {
  const candidate = plan.find((item) => item.path.includes(fragment));
  if (candidate === undefined) throw new Error(`No candidate ${fragment}`);
  return candidate;
}

function frontMatter(candidate: ImportCandidate) {
  const parsed = parseModelNote(candidate.markdown);
  if (!parsed.ok || parsed.note === null) throw new Error("Not a model note");
  return parsed.note;
}

describe("importing this repository's ADRs", () => {
  const plan = planImport(repoAdrs, options);
  const adrFiles = repoAdrs.filter(({ path }) => /\/\d{4}-/.test(path));

  it("creates one valid decision per ADR and skips the index", () => {
    expect(plan.candidates).toHaveLength(adrFiles.length);
    for (const candidate of plan.candidates) {
      expect(candidate.kind).toBe("decision");
      expect(parseModelNote(candidate.markdown).ok).toBe(true);
    }
    expect(plan.skipped).toEqual([
      expect.objectContaining({ sourcePath: "docs/adr/README.md" }),
    ]);
  });

  it("keeps the reasons and the rejected options", () => {
    const adr = candidateFor(plan.candidates, "adr-0006-");
    expect(adr.statement).toBe(
      "Build the agent governance layer, not a notes app",
    );
    const body = bodyOf(adr.markdown);
    expect(body).toContain("## Why\n\n- A single maintainer");
    expect(body).toContain(
      "## Rejected\n\n- Keep the current scope: memory, note tools and agents as one product.\n- Personal and learning project only",
    );
    expect(body).not.toMatch(/## Rejected[\s\S]*- Governance layer:/);
    expect(body).toContain("## Consequences");
  });

  it("imports a superseded ADR as superseded, and links the new one", () => {
    expect(frontMatter(candidateFor(plan.candidates, "adr-0006-"))).toEqual(
      expect.objectContaining({ status: "superseded", updated: "2026-12-03" }),
    );
    expect(frontMatter(candidateFor(plan.candidates, "adr-0008-"))).toEqual(
      expect.objectContaining({
        status: "active",
        supersedes: "adr-0006-governance-layer-not-notes-app",
      }),
    );
    expect(frontMatter(candidateFor(plan.candidates, "adr-0005-")).status).toBe(
      "pending",
    );
  });

  it("reads options from a numbered table", () => {
    const body = bodyOf(candidateFor(plan.candidates, "adr-0012-").markdown);
    expect(body).toContain("- Cedar — A policy language");
    expect(body).not.toMatch(/## Rejected\n\n- Path effects/);
  });

  it("keeps all options when the chosen one is not named", () => {
    const body = bodyOf(candidateFor(plan.candidates, "adr-0005-").markdown);
    expect(body).not.toContain("## Rejected");
    expect(body).toContain("## Considered options");
  });

  it("is idempotent: the same files give the same plan", () => {
    expect(planImport(repoAdrs, options)).toEqual(plan);
    const crlf = repoAdrs.map((file) => ({
      ...file,
      markdown: `${file.markdown.replaceAll("\n", "\r\n")}\r\n`,
    }));
    expect(
      planImport(crlf, options).candidates.map((item) => item.dedupKey),
    ).toEqual(plan.candidates.map((item) => item.dedupKey));
  });
});

const madr = `---
status: superseded by ADR-0009
date: 2026-01-15
---

# Use a message queue for imports

## Context and Problem Statement

Imports block the request.

## Decision Drivers

* Fast responses
* Few moving parts

## Considered Options

* Background worker with a queue
* Synchronous import
* Cron job

## Decision Outcome

Chosen option: "Background worker with a queue", because it keeps responses fast.
`;

describe("MADR files", () => {
  it("reads front matter status and a chosen option by name", () => {
    const [item] = parseSource("adr/0003-queue.md", madr).items;
    expect(item).toMatchObject({
      kind: "decision",
      statement: "Use a message queue for imports",
      status: "superseded",
      updated: "2026-01-15",
      why: ["Fast responses", "Few moving parts"],
      rejected: ["Synchronous import", "Cron job"],
    });
  });

  it.each([
    ["Proposed", "draft"],
    ["Accepted", "active"],
    ["Deprecated", "archived"],
    ["Deferred to v0.4", "pending"],
  ])("maps status %s to %s", (status, expected) => {
    const markdown = `# 0001. Pick a thing\n\n- Status: ${status}\n- Date: 2026-01-01\n\n## Considered options\n\n1. A\n2. B\n\n## Decision\n\nOption 1.\n`;
    expect(parseSource("0001-pick.md", markdown).items[0]?.status).toBe(
      expected,
    );
  });
});

const rules = `# Agent rules

Some intro text that is not a rule.

## Code

- Prefer small pull requests that do one thing.
  **Why:** big ones hide bugs.
  - Split refactors from features.
- Use SQLite, not PostgreSQL, for one-user apps.
- Short item
- [ ] Write the docs for the import command
1. Write tests first. **Why:** they pin behavior. **How to apply:** red, green, refactor.

\`\`\`sh
- not a rule inside a fence
\`\`\`

## Long

- ${"Every rule needs a reason that a reviewer can check later. ".repeat(8)}
`;

describe("rule lists", () => {
  const parsed = parseSource("CLAUDE.md", rules);

  it("turns each top-level list item into a candidate", () => {
    expect(parsed.format).toBe("rules");
    expect(parsed.items.map((item) => [item.kind, item.statement])).toEqual([
      ["principle", "Prefer small pull requests that do one thing."],
      ["decision", "Use SQLite, not PostgreSQL, for one-user apps."],
      ["principle", "Write tests first."],
      [
        "principle",
        "Every rule needs a reason that a reviewer can check later.",
      ],
    ]);
    expect(parsed.skipped).toEqual([
      "Too short to be a rule: Short item",
      expect.stringContaining("Task item"),
    ]);
  });

  it("reads reasons and nested steps", () => {
    expect(parsed.items[0]).toMatchObject({
      why: ["big ones hide bugs."],
      howToApply: ["Split refactors from features."],
    });
    expect(parsed.items[2]).toMatchObject({
      why: ["they pin behavior."],
      howToApply: ["red, green, refactor."],
    });
  });

  it("keeps a long rule whole in the body", () => {
    const [candidate] = planImport(
      [{ path: "CLAUDE.md", markdown: rules }],
      options,
    ).candidates.slice(-1);
    expect(candidate?.statement.length).toBeLessThanOrEqual(300);
    expect(candidate?.markdown).toContain(
      "check later. Every rule needs a reason",
    );
  });

  it("gives an unchanged rule the same key after other rules change", () => {
    const before = planImport(
      [{ path: "AGENTS.md", markdown: rules }],
      options,
    );
    const after = planImport(
      [{ path: "AGENTS.md", markdown: `${rules}\n- A brand new rule here.\n` }],
      options,
    );
    expect(after.candidates.slice(0, -1)).toEqual(before.candidates);
    expect(after.candidates).toHaveLength(before.candidates.length + 1);
  });
});

const feedbackMemory = `---
name: Small pull requests
description: Keep pull requests small
type: feedback
---

Keep every pull request under 400 changed lines.

**Why:** reviews of big diffs miss bugs.
**How to apply:** split by layer when a change grows.
`;

describe("memory files", () => {
  it("turns feedback into a principle with its reasons", () => {
    const parsed = parseSource("memory/small-prs.md", feedbackMemory);
    expect(parsed.format).toBe("memory");
    expect(parsed.items[0]).toMatchObject({
      kind: "principle",
      statement: "Keep every pull request under 400 changed lines.",
      slug: "small-prs",
      why: ["reviews of big diffs miss bugs."],
      howToApply: ["split by layer when a change grows."],
    });
  });

  it("turns a project memory into a decision", () => {
    const markdown = feedbackMemory.replace("type: feedback", "type: project");
    expect(parseSource("memory/x.md", markdown).items[0]?.kind).toBe(
      "decision",
    );
  });

  it.each(["user", "reference"])("skips a %s memory", (type) => {
    const markdown = feedbackMemory.replace("feedback", type);
    expect(parseSource("memory/x.md", markdown)).toMatchObject({
      items: [],
      skipped: [expect.stringContaining(type)],
    });
  });

  it("skips the memory index", () => {
    expect(detectFormat("memory/MEMORY.md", "- [A](a.md) — a rule\n")).toBe(
      null,
    );
  });
});

describe("mapping to notes", () => {
  it("quotes statements that YAML would misread", () => {
    const markdown = '- `!` marks a breaking change: "explain" it # always\n';
    const [candidate] = planImport(
      [{ path: "AGENTS.md", markdown }],
      options,
    ).candidates;
    expect(candidate && frontMatter(candidate).statement).toBe(
      '`!` marks a breaking change: "explain" it # always',
    );
  });

  it("rejects an item that breaks the schema", () => {
    const [item] = parseSource(
      "AGENTS.md",
      "- Always write tests first.\n",
    ).items;
    if (item === undefined) throw new Error("No item");
    expect(toNote(item, { ...options, today: "2026-02-30" })).toEqual({
      ok: false,
      issues: expect.stringContaining("updated"),
    });
  });

  it("keeps note paths unique and drops repeated items in one batch", () => {
    const markdown = "- Always write tests first.\n";
    const plan = planImport(
      [
        { path: "AGENTS.md", markdown },
        { path: "AGENTS.md", markdown },
        { path: "CLAUDE.md", markdown },
      ],
      options,
    );
    expect(plan.candidates.map((item) => item.path)).toEqual([
      "model/imported/always-write-tests-first.md",
      expect.stringMatching(
        /^model\/imported\/always-write-tests-first-[0-9a-f]{8}\.md$/,
      ),
    ]);
    expect(plan.candidates[1]?.dedupKey).toMatch(/^CLAUDE\.md@sha256:/);
  });
});
