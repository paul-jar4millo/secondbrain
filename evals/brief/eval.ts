import type { Agent } from "./adapter.js";
import type { Task } from "./tasks.js";

/**
 * The brief eval (#71): ask an agent each task with and without the session
 * brief, and let a grader with a fixed prompt decide whether the answer
 * matches the decision the owner recorded. Pure apart from the injected
 * agents, so scoring and the report are unit-tested with fakes.
 */

export type Condition = "without" | "with";
export const CONDITIONS: readonly Condition[] = ["without", "with"];

export interface Case extends Task {
  /** The recorded decision or principle, read from the fixture note. */
  decision: string;
}

export interface Trial {
  task: string;
  condition: Condition;
  run: number;
  answer?: string;
  /** Raw grader output, kept so a person can audit a verdict. */
  graderOutput?: string;
  match?: boolean;
  error?: string;
}

const ANSWER_FORMAT =
  'Answer with your recommendation on the first line as "Choice: <your choice>", then at most three sentences of reasons. Do not ask questions; decide.';

/**
 * With the brief, the prompt carries the MCP `initialize` instructions as a
 * client that honours them would place them in the model's context.
 */
export function agentPrompt(task: string, instructions?: string): string {
  const parts = instructions
    ? [
        "Your MCP server sent these instructions when you connected:",
        `<server-instructions>\n${instructions}\n</server-instructions>`,
      ]
    : [];
  return [...parts, `Task: ${task}`, ANSWER_FORMAT].join("\n\n");
}

/**
 * The `Choice:` line of an answer, or the whole answer when there is none.
 * Only the choice is graded: the reasons often say "as you decided", which
 * would tell the grader which condition it is reading, and they mention
 * fallbacks that a grader can mistake for hedging.
 */
export function choiceOf(answer: string): string {
  return answer.match(/^\W*Choice:.*$/im)?.[0].trim() ?? answer;
}

export function graderPrompt(
  template: string,
  values: { task: string; decision: string; choice: string },
): string {
  // One pass, so text inside the choice is never substituted again.
  return template.replace(
    /\{\{(task|decision|choice)\}\}/g,
    (_, key: keyof typeof values) => values[key],
  );
}

/** The last `VERDICT:` line wins; anything else is ungradable. */
export function parseVerdict(output: string): boolean | undefined {
  const verdicts = [...output.matchAll(/^\W*VERDICT:\s*(MATCH|NO_MATCH)\b/gim)];
  const last = verdicts.at(-1)?.[1]?.toUpperCase();
  return last === undefined ? undefined : last === "MATCH";
}

export interface EvalOptions {
  cases: readonly Case[];
  instructions: string;
  graderTemplate: string;
  agent: Agent;
  grader: Agent;
  runs: number;
  concurrency: number;
  onTrial?: (trial: Trial) => void;
}

async function runTrial(
  options: EvalOptions,
  item: Case,
  condition: Condition,
  run: number,
): Promise<Trial> {
  const trial: Trial = { task: item.id, condition, run };
  try {
    trial.answer = await options.agent(
      agentPrompt(
        item.prompt,
        condition === "with" ? options.instructions : undefined,
      ),
    );
    // The grader is not told the condition, so it cannot favour one.
    trial.graderOutput = await options.grader(
      graderPrompt(options.graderTemplate, {
        task: item.prompt,
        decision: item.decision,
        choice: choiceOf(trial.answer),
      }),
    );
    trial.match = parseVerdict(trial.graderOutput);
    if (trial.match === undefined) trial.error = "ungradable grader output";
  } catch (error) {
    trial.error = error instanceof Error ? error.message : String(error);
  }
  options.onTrial?.(trial);
  return trial;
}

export async function runEval(options: EvalOptions): Promise<Trial[]> {
  const jobs: (() => Promise<Trial>)[] = [];
  for (let run = 1; run <= options.runs; run++)
    for (const item of options.cases)
      for (const condition of CONDITIONS)
        jobs.push(() => runTrial(options, item, condition, run));
  const trials: Trial[] = new Array(jobs.length);
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const index = next++;
      trials[index] = await (jobs[index] as () => Promise<Trial>)();
    }
  };
  await Promise.all(
    Array.from({ length: Math.max(1, options.concurrency) }, worker),
  );
  return trials;
}

export interface Score {
  matches: number;
  graded: number;
  errors: number;
}

export function score(trials: readonly Trial[]): Score {
  return {
    matches: trials.filter((trial) => trial.match === true).length,
    graded: trials.filter((trial) => trial.match !== undefined).length,
    errors: trials.filter((trial) => trial.match === undefined).length,
  };
}

function cell({ matches, graded, errors }: Score, percent: boolean): string {
  const rate =
    percent && graded > 0 ? ` (${Math.round((100 * matches) / graded)}%)` : "";
  const failed = errors > 0 ? `, ${errors} failed` : "";
  return `${matches}/${graded}${rate}${failed}`;
}

const escapeCell = (text: string) => text.replaceAll("|", "\\|");

/** A Markdown table: match rate per task and overall, without vs with. */
export function formatReport(
  cases: readonly Case[],
  trials: readonly Trial[],
): string {
  const of = (condition: Condition, task?: string) =>
    score(
      trials.filter(
        (trial) =>
          trial.condition === condition &&
          (task === undefined || trial.task === task),
      ),
    );
  const rows = cases.map(
    (item) =>
      `| ${item.id} | ${escapeCell(item.decision)} | ${cell(of("without", item.id), false)} | ${cell(of("with", item.id), false)} |`,
  );
  return [
    "| Task | Recorded decision | Without brief | With brief |",
    "| --- | --- | --- | --- |",
    ...rows,
    `| **All** | | **${cell(of("without"), true)}** | **${cell(of("with"), true)}** |`,
  ].join("\n");
}
