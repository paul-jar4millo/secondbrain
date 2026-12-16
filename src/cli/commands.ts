import { parseArgs } from "node:util";
import { z } from "zod";
import { briefGetSchema } from "../mcp/note-inputs.js";
import { checkinSchema } from "../server/usage.js";

const options = {
  help: { type: "boolean", short: "h" },
  json: { type: "boolean" },
  tag: { type: "string", multiple: true },
  query: { type: "string" },
  score: { type: "string" },
} as const;

function parseOptions(args: string[]) {
  return parseArgs({ args, options, allowPositionals: true, tokens: true });
}

type Values = ReturnType<typeof parseOptions>["values"];
type ToolArguments = Record<string, unknown>;

interface Command {
  tool: string;
  schema: z.ZodType<ToolArguments>;
  flags?: readonly (keyof Values)[];
  usage?: string;
  input?: (values: Values) => ToolArguments;
}

function integer(value: string | undefined) {
  if (value !== undefined) return /^\d+$/.test(value) ? Number(value) : NaN;
}

const noArguments = z.strictObject({});

/** The weekly question behind the score (#67). */
export const CHECKIN_QUESTION =
  "Did my agents decide my way this week? (1 = not at all, 5 = always)";

/**
 * The owner's commands that call one MCP tool. Notes, projects, tasks and
 * finance have no commands here: agents use the MCP tools for them.
 */
const commands: Readonly<Record<string, Command>> = {
  status: { tool: "status_get", schema: noArguments },
  checkin: {
    tool: "checkin_record",
    // Without --score, sb asks the question and reads the answer.
    schema: checkinSchema.partial(),
    flags: ["score"],
    usage: "[--score <1-5>]",
    input: ({ score }) => ({ score: integer(score) }),
  },
  brief: {
    tool: "brief_get",
    schema: briefGetSchema,
    flags: ["tag", "query"],
    usage: "[--tag <tag>]... [--query <text>]",
    input: ({ tag, query }) => ({ tags: tag, query }),
  },
  "notes sync resume": { tool: "notes_sync_resume", schema: noArguments },
};

function synopsis(name: string, { usage }: Command) {
  return ["  sb", name, usage].filter(Boolean).join(" ");
}

function help(entries: [string, Command][]) {
  return [
    "Usage: sb [--json] <command> [options]",
    "",
    ...entries.map(([name, command]) => synopsis(name, command)),
    "  sb inbox [review|show|approve|reject]   Decide what agents propose.",
    "  sb model import <path...>               Propose decisions from files.",
    "  sb mcp --token-file <path>              Connect an agent over stdio.",
    "",
    "inbox, model import and mcp have their own --help.",
    "--json writes the result as JSON.",
    "",
    "Commands use SB_MCP_URL (full /mcp URL) and SB_MCP_TOKEN_FILE (file with",
    "the owner's Bearer token). sb mcp takes the agent's own token instead.",
    "",
    "Exit codes: 0 success, 1 command or tool error, 2 usage,",
    "3 config/connection/auth, 4 server busy (retry later).",
    "",
  ].join("\n");
}

type ParsedCommand =
  | { help: string }
  | { help?: undefined; tool: string; args: ToolArguments; json: boolean };

export function parseCommand(argv: string[]): ParsedCommand {
  const { values, positionals, tokens } = parseOptions(argv);
  const entries = Object.entries(commands);
  const typed = positionals.join(" ");
  const match = entries.find(([name]) => name === typed);
  const allowed = new Set(["help", "json", ...(match?.[1].flags ?? [])]);
  for (const token of tokens) {
    if (token.kind === "option" && !allowed.has(token.name)) {
      throw new Error(
        `Unexpected option ${token.rawName}${match ? ` for ${match[0]}` : ""}.`,
      );
    }
  }
  if (!match) {
    const listed = entries.filter(
      ([name]) => !typed || name.startsWith(`${typed} `),
    );
    if (values.help && listed.length > 0) return { help: help(listed) };
    throw new Error("Missing or unknown command.");
  }
  const [, command] = match;
  if (values.help) return { help: help([match]) };
  const data = command.schema.safeParse(command.input?.(values) ?? {});
  if (!data.success) {
    throw new Error(
      data.error.issues
        .map(({ path, message }) => {
          const flag = path[0] === "tags" ? "tag" : String(path[0]);
          return `Invalid --${flag}. ${message}`;
        })
        .join("\n"),
    );
  }
  return { tool: command.tool, args: data.data, json: values.json ?? false };
}
