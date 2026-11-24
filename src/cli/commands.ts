import { parseArgs } from "node:util";
import { z } from "zod";
import {
  notesListSchema,
  notesReadSchema,
  notesSearchSchema,
  notesWriteSchema,
} from "../mcp/note-inputs.js";
import {
  createProjectSchema,
  getProjectSchema,
  listProjectsSchema,
  updateProjectSchema,
} from "../server/data/projects.js";
import {
  createTaskSchema,
  getTaskSchema,
  listTasksSchema,
  updateTaskSchema,
} from "../server/data/tasks.js";

const stringOption = { type: "string" } as const;
const options = {
  help: { type: "boolean", short: "h" },
  json: { type: "boolean" },
  prefix: stringOption,
  cursor: stringOption,
  limit: stringOption,
  file: stringOption,
  hash: stringOption,
  revision: stringOption,
  status: stringOption,
  title: stringOption,
  body: stringOption,
  "project-id": stringOption,
  priority: { type: "boolean" },
  "due-on": stringOption,
  "planned-on": stringOption,
  "due-before": stringOption,
  source: stringOption,
  apply: { type: "boolean" },
  "expected-balances": stringOption,
} as const;

function parseOptions(args: string[]) {
  return parseArgs({
    args,
    options,
    allowPositionals: true,
    allowNegative: true,
    tokens: true,
  });
}

type Values = ReturnType<typeof parseOptions>["values"];
type ToolArguments = Record<string, unknown>;

interface Command {
  tool?: string;
  offline?: "import-vault" | "import-finance";
  schema: z.ZodType<ToolArguments>;
  operand?: string;
  flags?: readonly (keyof Values)[];
  usage?: string;
  input?: (values: Values, operand: string | undefined) => ToolArguments;
}

function integer(value: string | undefined) {
  if (value !== undefined) return /^\d+$/.test(value) ? Number(value) : NaN;
}

function nullable(value: string | undefined) {
  return value === "null" ? null : value;
}

function page({ cursor, limit }: Values) {
  return { cursor, limit: integer(limit) };
}

function projectFields({ title, body }: Values) {
  return { title, bodyMd: body };
}

function taskFields(values: Values) {
  return {
    ...projectFields(values),
    projectId:
      values["project-id"] === "null" ? null : integer(values["project-id"]),
    priority: values.priority,
    dueOn: nullable(values["due-on"]),
    plannedOn: nullable(values["planned-on"]),
  };
}

const pageFlags = ["limit", "cursor"] as const;
const pageUsage = "[--limit <count>] [--cursor <cursor>]";
const projectFlags = ["title", "body"] as const;
const taskFlags = [
  ...projectFlags,
  "project-id",
  "priority",
  "due-on",
  "planned-on",
] as const;
const taskUsage =
  "[--project-id <id|null>] [--priority|--no-priority] " +
  "[--due-on <YYYY-MM-DD|null>] [--planned-on <YYYY-MM-DD|null>]";
const noArguments = z.strictObject({});
const importVaultSchema = z.strictObject({
  source: z
    .string()
    .trim()
    .min(1, "--source must be a nonblank directory path"),
  apply: z.boolean().default(false),
});
const importFinanceSchema = z.strictObject({
  source: z.string().trim().min(1, "--source must be a nonblank path"),
  apply: z.boolean().default(false),
  expectedBalances: z
    .string()
    .trim()
    .min(1, "--expected-balances must be a nonblank file path")
    .optional(),
});

const commands: Record<string, Command> = {
  status: { tool: "status_get", schema: noArguments },
  "notes list": {
    tool: "notes_list",
    schema: notesListSchema,
    flags: [...pageFlags, "prefix"],
    usage: `[--prefix <prefix>] ${pageUsage}`,
    input: (values) => ({ ...page(values), prefix: values.prefix }),
  },
  "notes read": {
    tool: "notes_read",
    schema: notesReadSchema,
    operand: "path",
    input: (_values, path) => ({ path }),
  },
  "notes search": {
    tool: "notes_search",
    schema: notesSearchSchema,
    operand: "query",
    flags: ["limit"],
    usage: "[--limit <count>]",
    input: ({ limit }, query) => ({ query, limit: integer(limit) }),
  },
  "notes write": {
    tool: "notes_write",
    schema: notesWriteSchema.omit({ markdown: true }),
    operand: "path",
    flags: ["file", "hash"],
    usage: "[--hash <hash|null>] [--file <path>]",
    input: (values, path) => ({
      path,
      expectedHash: nullable(values.hash) ?? null,
    }),
  },
  "notes sync resume": { tool: "notes_sync_resume", schema: noArguments },
  "project list": {
    tool: "projects_list",
    schema: listProjectsSchema,
    flags: [...pageFlags, "status"],
    usage: `[--status <active|archived>] ${pageUsage}`,
    input: (values) => ({ ...page(values), status: values.status }),
  },
  "project get": {
    tool: "projects_get",
    schema: getProjectSchema,
    operand: "id",
    input: (_values, id) => ({ id: integer(id) }),
  },
  "project create": {
    tool: "projects_create",
    schema: createProjectSchema,
    flags: projectFlags,
    usage: "--title <title> [--body <markdown>]",
    input: projectFields,
  },
  "project update": {
    tool: "projects_update",
    schema: updateProjectSchema,
    operand: "id",
    flags: [...projectFlags, "revision", "status"],
    usage:
      "--revision <number> [--title <title>] [--body <markdown>] [--status <active|archived>]",
    input: (values, id) => ({
      id: integer(id),
      expectedRevision: integer(values.revision),
      patch: { ...projectFields(values), status: values.status },
    }),
  },
  "task list": {
    tool: "tasks_list",
    schema: listTasksSchema,
    flags: [...pageFlags, "project-id", "status", "due-before"],
    usage: `[--project-id <id>] [--status <pending|doing|done|cancelled>] [--due-before <YYYY-MM-DD>] ${pageUsage}`,
    input: (values) => ({
      ...page(values),
      projectId: integer(values["project-id"]),
      status: values.status,
      dueBefore: values["due-before"],
    }),
  },
  "task get": {
    tool: "tasks_get",
    schema: getTaskSchema,
    operand: "id",
    input: (_values, id) => ({ id: integer(id) }),
  },
  "task create": {
    tool: "tasks_create",
    schema: createTaskSchema,
    flags: taskFlags,
    usage: `--title <title> [--body <markdown>] ${taskUsage}`,
    input: taskFields,
  },
  "task update": {
    tool: "tasks_update",
    schema: updateTaskSchema,
    operand: "id",
    flags: [...taskFlags, "revision", "status"],
    usage: `--revision <number> [--title <title>] [--body <markdown>] [--status <pending|doing|done|cancelled>] ${taskUsage}`,
    input: (values, id) => ({
      id: integer(id),
      expectedRevision: integer(values.revision),
      patch: { ...taskFields(values), status: values.status },
    }),
  },
  "import vault": {
    offline: "import-vault",
    schema: importVaultSchema,
    flags: ["source", "apply"],
    usage: "--source <path> [--apply]",
    input: (values) => ({
      source: values.source,
      apply: values.apply ?? false,
    }),
  },
  "import finance": {
    offline: "import-finance",
    schema: importFinanceSchema,
    flags: ["source", "apply", "expected-balances"],
    usage: "--source <path> [--apply] [--expected-balances <file>]",
    input: (values) => ({
      source: values.source,
      apply: values.apply ?? false,
      ...(values["expected-balances"] !== undefined && {
        expectedBalances: values["expected-balances"],
      }),
    }),
  },
};

function synopsis(name: string, { operand, usage }: Command) {
  return ["  sb", name, operand && `<${operand}>`, usage]
    .filter(Boolean)
    .join(" ");
}

function help(entries: [string, Command][]) {
  return [
    "Usage: sb [--json] <command> [options]",
    "",
    ...entries.map(([name, command]) => synopsis(name, command)),
    "",
    "--help, -h  Show usage.",
    "--json      Write the result as JSON.",
    "",
    "Online commands use SB_MCP_URL (full /mcp URL) and SB_MCP_TOKEN_FILE",
    "(file containing the role's Bearer token).",
    "",
    "Offline import (`sb import vault`, `sb import finance`) runs with the server",
    "stopped. Dry-run is the default; pass --apply with SB_DATA_DIR (and SB_NOTES_DIR",
    "for vault import) set.",
    "",
    "Notes write reads stdin unless --file is supplied. Omit --hash or pass",
    "--hash null to create a note. For edits, use the hash from notes read.",
    "",
    "Exit codes: 0 success, 1 command/tool error, 2 usage, 3 config/connection/auth.",
    "",
  ].join("\n");
}

const flagByField: Record<string, string> = {
  expectedHash: "--hash",
  expectedRevision: "--revision",
  bodyMd: "--body",
  projectId: "--project-id",
  dueOn: "--due-on",
  plannedOn: "--planned-on",
  dueBefore: "--due-before",
  expectedBalances: "--expected-balances",
};

function validationMessage(error: z.ZodError, operand: string | undefined) {
  return error.issues
    .map(({ path, message }) => {
      const field = path.at(-1);
      if (typeof field !== "string" || field === "patch") return message;
      const label =
        field === operand ? `<${field}>` : (flagByField[field] ?? `--${field}`);
      return `Invalid ${label}. ${message}`;
    })
    .join("\n");
}

type ParsedCommand =
  | { help: string }
  | {
      help?: undefined;
      kind: "mcp";
      tool: string;
      args: ToolArguments;
      json: boolean;
      file?: string;
    }
  | {
      help?: undefined;
      kind: "import-vault";
      source: string;
      apply: boolean;
      json: boolean;
    }
  | {
      help?: undefined;
      kind: "import-finance";
      source: string;
      apply: boolean;
      expectedBalances?: string;
      json: boolean;
    };

export function parseCommand(argv: string[]): ParsedCommand {
  const { values, positionals, tokens } = parseOptions(argv);
  const entries = Object.entries(commands);
  const match = entries.find(([name]) =>
    name.split(" ").every((part, i) => part === positionals[i]),
  );
  const allowed = new Set(["help", "json", ...(match?.[1].flags ?? [])]);
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    const negated = token.rawName.startsWith("--no-");
    if (!allowed.has(token.name) || (negated && token.name !== "priority")) {
      throw new Error(
        `Unexpected option ${token.rawName}${match ? ` for ${match[0]}` : ""}.`,
      );
    }
  }
  if (!match && values.help) {
    const prefix = positionals.join(" ");
    const listed = entries.filter(
      ([name]) => !prefix || name.startsWith(`${prefix} `),
    );
    if (listed.length) return { help: help(listed) };
  }
  if (!match) throw new Error("Missing or unknown command.");
  const [name, command] = match;
  const operands = positionals.slice(name.split(" ").length);
  const operandCount = command.operand ? 1 : 0;
  if (
    operands.length > operandCount ||
    (!values.help && operands.length < operandCount)
  ) {
    throw new Error(`Usage: ${synopsis(name, command).trim()}`);
  }
  if (values.file !== undefined && !values.file.trim()) {
    throw new Error("--file requires a nonblank path.");
  }
  if (values.help) return { help: help([match]) } as const;
  const data = command.schema.safeParse(
    command.input?.(values, operands[0]) ?? {},
  );
  if (!data.success)
    throw new Error(validationMessage(data.error, command.operand));
  if (command.offline === "import-finance") {
    return {
      kind: "import-finance",
      source: String(data.data.source),
      apply: Boolean(data.data.apply),
      ...(data.data.expectedBalances !== undefined && {
        expectedBalances: String(data.data.expectedBalances),
      }),
      json: values.json ?? false,
    };
  }
  if (command.offline) {
    return {
      kind: command.offline,
      source: String(data.data.source),
      apply: Boolean(data.data.apply),
      json: values.json ?? false,
    };
  }
  return {
    kind: "mcp",
    tool: command.tool ?? "",
    args: data.data,
    json: values.json ?? false,
    file: values.file,
  };
}
