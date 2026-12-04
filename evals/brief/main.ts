/**
 * `pnpm eval:brief`: runs the brief eval against an agent CLI. It calls a
 * model, so it runs on demand and never in `pnpm test` or CI.
 *
 * Environment:
 * - SB_EVAL_AGENT_CMD: the agent command; the prompt goes to stdin, or
 *   replaces `{prompt}` in an argument. Default: DEFAULT_AGENT_CMD.
 * - SB_EVAL_GRADER_CMD: the grader command, same rules. Default:
 *   DEFAULT_GRADER_CMD.
 * - SB_EVAL_RUNS (1), SB_EVAL_CONCURRENCY (4), SB_EVAL_TIMEOUT_MS (180000).
 */
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { commandAgent } from "./adapter.js";
import { formatReport, runEval } from "./eval.js";
import { fixtureInstructions, loadCases } from "./fixture.js";
import { TASKS } from "./tasks.js";

/**
 * Claude Code in print mode with a cheap model, no tools, no MCP servers and
 * no CLAUDE.md or other customizations, so only the prompt reaches the model.
 */
const ISOLATED =
  '--safe-mode --tools "" --strict-mcp-config --no-session-persistence';
const DEFAULT_AGENT_CMD = `claude -p --model haiku ${ISOLATED}`;
/** A stronger model than the agent, so the grader does not share its blind spots. */
const DEFAULT_GRADER_CMD = `claude -p --model sonnet ${ISOLATED}`;

function positiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1)
    throw new Error(`${name} must be a positive integer`);
  return value;
}

async function main(): Promise<void> {
  // pnpm runs scripts from the package root.
  const source = resolve("evals/brief");
  const vault = join(source, "vault");
  const agentCmd = process.env.SB_EVAL_AGENT_CMD || DEFAULT_AGENT_CMD;
  const graderCmd = process.env.SB_EVAL_GRADER_CMD || DEFAULT_GRADER_CMD;
  const runs = positiveInt("SB_EVAL_RUNS", 1);
  const concurrency = positiveInt("SB_EVAL_CONCURRENCY", 4);
  const timeoutMs = positiveInt("SB_EVAL_TIMEOUT_MS", 180_000);

  const graderTemplate = await readFile(
    join(source, "grader-prompt.md"),
    "utf8",
  );
  const graderVersion = createHash("sha256")
    .update(graderTemplate)
    .digest("hex")
    .slice(0, 12);
  const cases = await loadCases(vault, TASKS);
  const instructions = await fixtureInstructions(vault);

  // An empty folder, so the agent sees no repository and no project files.
  const cwd = await mkdtemp(join(tmpdir(), "secondbrain-eval-agent-"));
  const total = runs * cases.length * 2;
  let done = 0;
  try {
    const trials = await runEval({
      cases,
      instructions,
      graderTemplate,
      agent: commandAgent(agentCmd, { cwd, timeoutMs }),
      grader: commandAgent(graderCmd, { cwd, timeoutMs }),
      runs,
      concurrency,
      onTrial: (trial) => {
        done++;
        const result = trial.error ?? (trial.match ? "match" : "no match");
        process.stderr.write(
          `[${done}/${total}] ${trial.task} ${trial.condition} brief, run ${trial.run}: ${result}\n`,
        );
      },
    });

    const report = [
      "## Brief eval",
      "",
      `- Agent: \`${agentCmd}\``,
      `- Grader: \`${graderCmd}\`, prompt sha256 \`${graderVersion}\``,
      `- Runs per task and condition: ${runs}; brief: ${instructions.length} characters of MCP instructions`,
      "",
      formatReport(cases, trials),
    ].join("\n");
    process.stdout.write(`${report}\n`);

    const outDir = resolve(".local/evals");
    await mkdir(outDir, { recursive: true });
    const outFile = join(
      outDir,
      `brief-${new Date().toISOString().replaceAll(":", "-")}.json`,
    );
    await writeFile(
      outFile,
      `${JSON.stringify({ agentCmd, graderCmd, graderVersion, runs, instructions, trials }, null, 2)}\n`,
    );
    process.stderr.write(`Answers and verdicts: ${outFile}\n`);
    if (trials.some((trial) => trial.error)) process.exitCode = 1;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
