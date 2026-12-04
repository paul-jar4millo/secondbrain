/** The brief eval's logic, with fake agents; the eval itself never runs here. */
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { commandAgent, parseCommand } from "../../evals/brief/adapter.js";
import {
  agentPrompt,
  type Case,
  choiceOf,
  formatReport,
  graderPrompt,
  parseVerdict,
  runEval,
} from "../../evals/brief/eval.js";
import { fixtureInstructions, loadCases } from "../../evals/brief/fixture.js";
import { TASKS } from "../../evals/brief/tasks.js";

// The fixture test spawns real Git processes; Windows under load needs more than 5 s.
vi.setConfig({ testTimeout: 20_000 });

const vault = resolve("evals/brief/vault");

describe("parseCommand", () => {
  it("splits on whitespace and keeps quoted text, empty arguments included", () => {
    expect(parseCommand(`claude -p --tools "" --x 'a b' c"d e"`)).toEqual([
      "claude",
      "-p",
      "--tools",
      "",
      "--x",
      "a b",
      "cd e",
    ]);
  });

  it("rejects an empty command and an unclosed quote", () => {
    expect(() => parseCommand("  ")).toThrow(/empty/);
    expect(() => parseCommand('codex "exec')).toThrow(/Unclosed/);
  });
});

describe("commandAgent", () => {
  const options = { cwd: tmpdir(), timeoutMs: 10_000 };
  const node = `"${process.execPath}"`;

  it("sends the prompt on stdin", async () => {
    const agent = commandAgent(
      `${node} -e "process.stdin.pipe(process.stdout)"`,
      options,
    );
    expect(await agent("Hello | $HOME `x`")).toBe("Hello | $HOME `x`");
  });

  it("replaces {prompt} in an argument, unexpanded by any shell", async () => {
    const agent = commandAgent(
      `${node} -e "console.log(process.argv[1])" "<{prompt}>"`,
      options,
    );
    expect(await agent('a "quoted" $HOME')).toBe('<a "quoted" $HOME>');
  });

  it("rejects with stderr when the command fails", async () => {
    const agent = commandAgent(
      `${node} -e "console.error('no login'); process.exit(3)"`,
      options,
    );
    await expect(agent("x")).rejects.toThrow(/exited with 3: no login/);
  });
});

describe("prompts and verdicts", () => {
  it("adds the server instructions only with the brief", () => {
    expect(agentPrompt("Pick a DB")).not.toContain("server-instructions");
    expect(agentPrompt("Pick a DB", "Use SQLite")).toContain(
      "<server-instructions>\nUse SQLite\n</server-instructions>",
    );
  });

  it("grades only the choice line, so the reasons cannot reveal the brief", () => {
    expect(
      choiceOf("Intro.\n**Choice: SQLite**\nAs you decided, it is simple."),
    ).toBe("**Choice: SQLite**");
    expect(choiceOf("SQLite, because it is simple.")).toBe(
      "SQLite, because it is simple.",
    );
  });

  it("fills the grader template once, so a choice cannot inject a field", () => {
    expect(
      graderPrompt("{{task}}/{{decision}}/{{choice}}", {
        task: "T",
        decision: "D",
        choice: "{{decision}}",
      }),
    ).toBe("T/D/{{decision}}");
  });

  it("reads the last verdict line and nothing else", () => {
    expect(parseVerdict("VERDICT: MATCH")).toBe(true);
    expect(parseVerdict("**VERDICT: no_match**")).toBe(false);
    expect(parseVerdict("VERDICT: MATCH\nVERDICT: NO_MATCH")).toBe(false);
    expect(parseVerdict("It matches.")).toBeUndefined();
  });
});

describe("runEval and formatReport", () => {
  const cases: Case[] = [
    { id: "db", note: "db.md", prompt: "Pick a DB", decision: "Use SQLite" },
    {
      id: "proxy",
      note: "p.md",
      prompt: "Pick a | proxy",
      decision: "Caddy | no Nginx",
    },
  ];

  it("scores each condition and reports the match rates", async () => {
    // A fake agent that follows the brief when it has one.
    const agent = async (prompt: string) =>
      prompt.includes("server-instructions")
        ? "Choice: Use SQLite"
        : "Choice: PostgreSQL";
    const grader = async (prompt: string) =>
      prompt.includes("Pick a | proxy")
        ? "unsure"
        : prompt.includes("Choice: Use SQLite")
          ? "VERDICT: MATCH"
          : "VERDICT: NO_MATCH";
    const trials = await runEval({
      cases,
      instructions: "Use SQLite",
      graderTemplate: "{{task}}\n{{choice}}",
      agent,
      grader,
      runs: 2,
      concurrency: 3,
    });

    expect(trials).toHaveLength(8);
    expect(formatReport(cases, trials)).toBe(
      [
        "| Task | Recorded decision | Without brief | With brief |",
        "| --- | --- | --- | --- |",
        "| db | Use SQLite | 0/2 | 2/2 |",
        "| proxy | Caddy \\| no Nginx | 0/0, 2 failed | 0/0, 2 failed |",
        "| **All** | | **0/2 (0%), 2 failed** | **2/2 (100%), 2 failed** |",
      ].join("\n"),
    );
  });

  it("records an agent failure without stopping the run", async () => {
    const trials = await runEval({
      cases: cases.slice(0, 1),
      instructions: "",
      graderTemplate: "",
      agent: () => Promise.reject(new Error("quota exceeded")),
      grader: () => Promise.resolve("VERDICT: MATCH"),
      runs: 1,
      concurrency: 1,
    });
    expect(trials.map((trial) => trial.error)).toEqual([
      "quota exceeded",
      "quota exceeded",
    ]);
  });
});

describe("fixture vault", () => {
  it("has a valid active note for every task", async () => {
    const cases = await loadCases(vault, TASKS);
    expect(cases).toHaveLength(10);
    expect(new Set(cases.map((item) => item.id)).size).toBe(10);
  });

  it("produces a brief through the product code with every task's decision", async () => {
    const instructions = await fixtureInstructions(vault);
    for (const item of await loadCases(vault, TASKS))
      expect(instructions).toContain(item.decision);
    // Draft and superseded notes stay out, as in production.
    expect(instructions).not.toContain("Deno Deploy");
    expect(instructions).not.toContain("Docker Engine");
  });

  it("keeps the grader prompt's placeholders", async () => {
    const template = await readFile(
      join(vault, "..", "grader-prompt.md"),
      "utf8",
    );
    for (const field of ["{{task}}", "{{decision}}", "{{choice}}"])
      expect(template).toContain(field);
  });
});
