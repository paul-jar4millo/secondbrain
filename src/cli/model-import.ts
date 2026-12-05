import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { parseArgs } from "node:util";
import {
  DEFAULT_IMPORT_FOLDER,
  type ImportCandidate,
  planImport,
} from "../server/model/import.js";
import { PENDING_CAP_MESSAGE } from "../server/proposals.js";
import type { CliIO } from "./connection.js";
import { terminalMessage } from "./output.js";

/**
 * `sb model import <path...>` (#64): turns ADRs, rule lists and memory files
 * into proposals through `memory_propose`, never into direct writes. The
 * server's `memory_proposals_find` makes a re-run skip what this token
 * already proposed, and an approved note makes `memory_propose` answer
 * `CONFLICT`, reported as "note exists".
 */

export type ToolCall = (
  name: string,
  args: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

/** Runs `work` with a connected MCP client; maps failures to exit codes. */
export type WithServer = (
  work: (call: ToolCall) => Promise<0 | 1>,
) => Promise<ExitCode>;

type ExitCode = 0 | 1 | 2 | 3 | 4;

export const MODEL_IMPORT_USAGE =
  "sb model import <path...> [--folder <folder>] [--dry-run]";

const FIND_BATCH = 200;

/** True when argv names `model import`, after any global flags. */
export function isModelImport(argv: string[]): boolean {
  const words = argv.filter((arg) => !arg.startsWith("-"));
  return words[0] === "model" && words[1] === "import";
}

function help(): string {
  return [
    `Usage: ${MODEL_IMPORT_USAGE}`,
    "",
    "Proposes a decision or principle for each ADR, rule list item (AGENTS.md,",
    "CLAUDE.md) and memory file found in the paths; folders are read for",
    "Markdown files recursively. Nothing reaches the vault until the owner",
    "approves. Items this token already proposed, and notes that exist, are",
    "skipped, so a re-run creates no duplicates.",
    "",
    `--folder <folder>  Vault folder for the new notes (default ${DEFAULT_IMPORT_FOLDER}).`,
    "--dry-run          Print the plan; connect to nothing.",
    "--json             Write the result as JSON.",
    "",
  ].join("\n");
}

class UsageFailure extends Error {}

async function markdownFiles(path: string): Promise<string[]> {
  const info = await stat(path).catch(() => {
    throw new UsageFailure(`Could not read ${path}.`);
  });
  if (info.isFile()) return [path];
  if (!info.isDirectory()) return [];
  const entries = await readdir(path, { withFileTypes: true });
  const nested = await Promise.all(
    entries
      .filter(
        (entry) => !entry.name.startsWith(".") && entry.name !== "node_modules",
      )
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((entry) => {
        const child = join(path, entry.name);
        if (entry.isDirectory()) return markdownFiles(child);
        return Promise.resolve(/\.md$/i.test(entry.name) ? [child] : []);
      }),
  );
  return nested.flat();
}

/**
 * A stable name for a file, whatever the working directory: the repository
 * folder name plus the path inside it, else `~/...`, else the absolute path.
 * It is part of the dedup key, and the home folder never appears in it.
 */
export function sourceName(file: string, home = homedir()): string {
  const absolute = resolve(file);
  const slashes = (path: string) => path.split(sep).join("/");
  for (let dir = dirname(absolute); ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) {
      return `${basename(dir)}/${slashes(relative(dir, absolute))}`;
    }
    if (dirname(dir) === dir) break;
  }
  const fromHome = relative(home, absolute);
  return fromHome !== "" && !fromHome.startsWith("..") && !isAbsolute(fromHome)
    ? `~/${slashes(fromHome)}`
    : slashes(absolute);
}

function today(): string {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

interface Outcome {
  proposed: { path: string; source: string; id: unknown }[];
  skipped: { path?: string; source: string; reason: string }[];
  failed: { path: string; source: string; reason: string }[];
}

function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown })?.code;
  return typeof code === "string" ? code : undefined;
}

/** Item-level failures; anything else (auth, busy, protocol) stops the run. */
const ITEM_ERRORS = new Set(["VALIDATION_ERROR", "NOT_FOUND"]);

async function propose(
  call: ToolCall,
  candidates: ImportCandidate[],
): Promise<Outcome> {
  const outcome: Outcome = { proposed: [], skipped: [], failed: [] };
  const existing = new Map<string, string>();
  for (let start = 0; start < candidates.length; start += FIND_BATCH) {
    const sources = candidates
      .slice(start, start + FIND_BATCH)
      .map((candidate) => candidate.dedupKey);
    const found = await call("memory_proposals_find", { sources });
    for (const row of (found.proposals ?? []) as {
      source: string;
      status: string;
    }[])
      existing.set(row.source, row.status);
  }
  for (const candidate of candidates) {
    const { path, dedupKey: source, markdown } = candidate;
    const status = existing.get(source);
    if (status !== undefined) {
      outcome.skipped.push({
        path,
        source,
        reason: `already proposed (${status})`,
      });
      continue;
    }
    try {
      const row = await call("memory_propose", {
        path,
        markdown,
        expectedHash: null,
        source,
      });
      outcome.proposed.push({ path, source, id: row.id });
    } catch (error) {
      const code = errorCode(error);
      const message = (error as Error).message;
      if (code === "CONFLICT" && message.includes(PENDING_CAP_MESSAGE)) {
        // The token's role is at its pending cap (#137); a re-run after
        // the owner decides proposes the rest.
        outcome.failed.push({ path, source, reason: message });
      } else if (code === "CONFLICT") {
        outcome.skipped.push({ path, source, reason: "note exists" });
      } else if (code !== undefined && ITEM_ERRORS.has(code)) {
        outcome.failed.push({ path, source, reason: (error as Error).message });
      } else {
        throw error;
      }
    }
  }
  return outcome;
}

function line(label: string, text: string): string {
  return terminalMessage(`${label.padEnd(9)} ${text}`).replaceAll("\n", " ");
}

export async function runModelImport(
  argv: string[],
  io: CliIO,
  withServer: WithServer,
): Promise<ExitCode> {
  const fail = (code: ExitCode, message: string) => {
    io.stderr.write(`${terminalMessage(message)}\n`);
    return code;
  };
  let values: {
    json?: boolean;
    help?: boolean;
    folder?: string;
    "dry-run"?: boolean;
  };
  let paths: string[];
  try {
    const parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
        folder: { type: "string" },
        "dry-run": { type: "boolean" },
      },
    });
    values = parsed.values;
    paths = parsed.positionals.slice(2);
  } catch (error) {
    return fail(2, `${(error as Error).message}\nUsage: ${MODEL_IMPORT_USAGE}`);
  }
  if (values.help) {
    io.stdout.write(help());
    return 0;
  }
  const folder = values.folder ?? DEFAULT_IMPORT_FOLDER;
  if (paths.length === 0 || !folder.trim()) {
    return fail(2, `Usage: ${MODEL_IMPORT_USAGE}`);
  }

  let sources: { path: string; markdown: string }[];
  try {
    const files = (await Promise.all(paths.map(markdownFiles))).flat();
    sources = await Promise.all(
      [...new Set(files.map((file) => resolve(file)))].map(async (file) => ({
        path: sourceName(file),
        markdown: await readFile(file, "utf8"),
      })),
    );
  } catch (error) {
    return fail(
      2,
      error instanceof UsageFailure
        ? error.message
        : "Could not read the import files.",
    );
  }
  const plan = planImport(sources, { folder, today: today() });
  const notIncluded = plan.skipped.map(({ sourcePath, reason }) => ({
    source: sourcePath,
    reason,
  }));
  const write = (text: string) =>
    io.stdout.write(text.endsWith("\n") ? text : `${text}\n`);

  if (values["dry-run"]) {
    if (values.json) {
      write(
        JSON.stringify({ candidates: plan.candidates, skipped: notIncluded }),
      );
      return 0;
    }
    const lines = [
      ...plan.candidates.map((candidate) =>
        line(
          "propose",
          `${candidate.path} [${candidate.kind}] ${candidate.statement} (from ${candidate.sourcePath})`,
        ),
      ),
      ...notIncluded.map(({ source, reason }) =>
        line("skip", `${source}: ${reason}`),
      ),
      `Dry run: ${plan.candidates.length} to propose, ${notIncluded.length} skipped.`,
    ];
    write(lines.join("\n"));
    return 0;
  }

  return withServer(async (call) => {
    const outcome = await propose(call, plan.candidates);
    outcome.skipped.push(...notIncluded);
    if (values.json) {
      write(JSON.stringify(outcome));
    } else {
      write(
        [
          ...outcome.proposed.map(({ path, source }) =>
            line("proposed", `${path} (from ${source})`),
          ),
          ...outcome.skipped.map(({ path, source, reason }) =>
            line("skipped", `${path ?? source}: ${reason}`),
          ),
          ...outcome.failed.map(({ path, reason }) =>
            line("failed", `${path}: ${reason}`),
          ),
          `Proposed ${outcome.proposed.length}, skipped ${outcome.skipped.length}, failed ${outcome.failed.length}.`,
        ].join("\n"),
      );
    }
    return outcome.failed.length > 0 ? 1 : 0;
  });
}
