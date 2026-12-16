import { parseArgs } from "node:util";
import { z } from "zod";
import {
  briefGetSchema,
  notesListSchema,
  notesReadSchema,
  notesSearchSchema,
  notesWriteSchema,
} from "../mcp/note-inputs.js";
import { type ModuleId, moduleIds } from "../modules/ids.js";
import {
  closeAccountSchema,
  createAccountSchema,
  listAccountsSchema,
  listMovementsSchema,
  recordMovementSchema,
} from "../server/data/finance.js";
import {
  createProjectSchema,
  getProjectSchema,
  listProjectsSchema,
  updateProjectSchema,
} from "../server/data/projects.js";
import { accountKinds, movementKinds } from "../server/data/schema/finance.js";
import { recurrences } from "../server/data/schema/tasks.js";
import {
  createTaskSchema,
  getTaskSchema,
  listTasksSchema,
  updateTaskSchema,
} from "../server/data/tasks.js";
import { checkinSchema } from "../server/usage.js";
import { assertFitsInt64, toMinorUnits } from "./currency.js";

const stringOption = { type: "string" } as const;
const options = {
  help: { type: "boolean", short: "h" },
  json: { type: "boolean" },
  prefix: stringOption,
  tag: { type: "string", multiple: true },
  query: stringOption,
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
  recurrence: stringOption,
  "recurrence-day": stringOption,
  "due-before": stringOption,
  "as-of": stringOption,
  account: stringOption,
  from: stringOption,
  to: stringOption,
  name: stringOption,
  kind: stringOption,
  currency: stringOption,
  "idempotency-key": stringOption,
  "reverses-id": stringOption,
  "debit-account-id": stringOption,
  "credit-account-id": stringOption,
  amount: stringOption,
  "amount-minor": stringOption,
  "effective-on": stringOption,
  memo: stringOption,
  score: stringOption,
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

export interface Command {
  tool?: string;
  schema: z.ZodType<ToolArguments>;
  operand?: string;
  operandField?: string;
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
    recurrence: nullable(values.recurrence),
    recurrenceDay:
      values["recurrence-day"] === "null"
        ? null
        : integer(values["recurrence-day"]),
  };
}

function checkedMinor(minor: string | undefined) {
  if (minor !== undefined) assertFitsInt64(minor, "--amount-minor");
  return minor;
}

function movementFields(values: Values) {
  const { amount, kind, currency, memo, "amount-minor": minor } = values;
  if (amount !== undefined && minor !== undefined) {
    throw new Error("Use only one of --amount and --amount-minor.");
  }
  if (amount !== undefined && kind === "reversal") {
    throw new Error(
      "Reversals take their amount from --reverses-id. Omit --amount.",
    );
  }
  if (
    amount !== undefined &&
    currency !== undefined &&
    !/^[A-Z]{3}$/.test(currency)
  ) {
    throw new Error(
      "Invalid --currency. Currency must be a three-letter uppercase code",
    );
  }
  return {
    key: values["idempotency-key"],
    kind,
    currency,
    memo,
    amountMinor:
      amount === undefined
        ? checkedMinor(minor)
        : toMinorUnits(amount, currency),
    debitAccountId: integer(values["debit-account-id"]),
    creditAccountId: integer(values["credit-account-id"]),
    reversesId: integer(values["reverses-id"]),
    effectiveOn: values["effective-on"],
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
  "recurrence",
  "recurrence-day",
] as const;
const taskUsage =
  "[--project-id <id|null>] [--priority|--no-priority] " +
  "[--due-on <YYYY-MM-DD|null>] [--planned-on <YYYY-MM-DD|null>] " +
  `[--recurrence <${recurrences.join("|")}|null>] [--recurrence-day <1-31|null>]`;
const noArguments = z.strictObject({});

/** The weekly question behind the score (#67). */
export const CHECKIN_QUESTION =
  "Did my agents decide my way this week? (1 = not at all, 5 = always)";

export type CommandTable = Readonly<Record<string, Command>>;

const statusCommands: CommandTable = {
  status: { tool: "status_get", schema: noArguments },
  checkin: {
    tool: "checkin_record",
    // Without --score, sb asks the question and reads the answer.
    schema: checkinSchema.partial(),
    flags: ["score"],
    usage: "[--score <1-5>]",
    input: ({ score }) => ({ score: integer(score) }),
  },
};

const noteCommands: CommandTable = {
  brief: {
    tool: "brief_get",
    schema: briefGetSchema,
    flags: ["tag", "query"],
    usage: "[--tag <tag>]... [--query <text>]",
    input: ({ tag, query }) => ({ tags: tag, query }),
  },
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
};

const projectCommands: CommandTable = {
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
};

const taskCommands: CommandTable = {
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
};

const financeCommands: CommandTable = {
  "finance accounts": {
    tool: "finance_accounts",
    schema: listAccountsSchema,
    flags: [...pageFlags, "as-of"],
    usage: `[--as-of <YYYY-MM-DD>] ${pageUsage}`,
    input: (values) => ({ ...page(values), asOf: values["as-of"] }),
  },
  "finance movements": {
    tool: "finance_movements",
    schema: listMovementsSchema,
    flags: [...pageFlags, "account", "from", "to"],
    usage: `[--account <id>] [--from <YYYY-MM-DD>] [--to <YYYY-MM-DD>] ${pageUsage}`,
    input: (values) => {
      const { account, from, to } = values;
      return {
        ...page(values),
        accountId: integer(account),
        from,
        through: to,
      };
    },
  },
  "finance account create": {
    tool: "finance_create_account",
    schema: createAccountSchema,
    flags: ["name", "kind", "currency", "idempotency-key"],
    usage: `--name <name> --kind <${accountKinds.join("|")}> --currency <code> --idempotency-key <key>`,
    input: ({ name, kind, currency, "idempotency-key": key }) => ({
      name,
      kind,
      currency,
      key,
    }),
  },
  "finance account close": {
    tool: "finance_close_account",
    schema: closeAccountSchema,
    operand: "id",
    operandField: "accountId",
    flags: ["idempotency-key"],
    usage: "--idempotency-key <key>",
    input: ({ "idempotency-key": key }, id) => ({
      accountId: integer(id),
      key,
    }),
  },
  "finance record": {
    tool: "finance_record_movement",
    schema: recordMovementSchema,
    flags: [
      "kind",
      "reverses-id",
      "currency",
      "amount",
      "amount-minor",
      "debit-account-id",
      "credit-account-id",
      "effective-on",
      "memo",
      "idempotency-key",
    ],
    usage:
      `--kind <${movementKinds.join("|")}> --effective-on <YYYY-MM-DD> --idempotency-key <key> [--memo <text>]\n` +
      "    Reversal: --reverses-id <id>\n" +
      "    Other kinds: --debit-account-id <id> --credit-account-id <id> --currency <code> (--amount <decimal> | --amount-minor <integer>)",
    input: movementFields,
  },
};

/**
 * CLI commands by module (ADR-0016), in the order help lists them. A command
 * belongs to the module whose tool it calls; `notes sync resume` sits with the
 * notes commands, which are always on like the status module.
 */
export const commandsByModule: Readonly<Record<ModuleId, CommandTable>> = {
  status: statusCommands,
  notes: noteCommands,
  projects: projectCommands,
  tasks: taskCommands,
  finance: financeCommands,
  // `sb inbox` (#63) lands here.
  proposals: {},
};

/** The commands of the enabled modules, in help order. */
export function commandsFor(modules: readonly ModuleId[]): CommandTable {
  return Object.fromEntries(
    Object.entries(commandsByModule).flatMap(([id, table]) =>
      modules.includes(id as ModuleId) ? Object.entries(table) : [],
    ),
  );
}

const allCommands = commandsFor(moduleIds);

function synopsis(name: string, { operand, usage }: Command) {
  const argument = operand && `<${operand}>`;
  return ["  sb", name, argument, usage].filter(Boolean).join(" ");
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
    "sb inbox lists proposals with a diff; sb inbox review asks about each",
    "one; sb inbox approve|reject <id> decides one (sb inbox --help).",
    "",
    "sb mcp --token-file <path> runs a stdio MCP server for an agent, with",
    "that agent's role token. It never reads SB_MCP_TOKEN_FILE.",
    "",
    "sb model import <path...> [--folder <folder>] [--dry-run] proposes",
    "decisions and principles from ADRs, rule lists and memory files.",
    "See sb model import --help.",
    "",
    'sb checkin records the weekly score for: "Did my agents decide my way',
    'this week?" Without --score, it asks and reads the answer from stdin.',
    "",
    "Notes write reads stdin unless --file is supplied. Omit --hash or pass",
    "--hash null to create a note. For edits, use the hash from notes read.",
    "",
    "Exit codes: 0 success, 1 command or tool error, 2 usage,",
    "3 config/connection/auth, 4 server busy (retry later).",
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
  accountId: "--account",
  through: "--to",
  key: "--idempotency-key",
};

function validationMessage(
  error: z.ZodError,
  command: Command,
  values: Values,
) {
  return error.issues
    .map(({ path, message }) => {
      const field = path.at(-1);
      if (message === "from must not be later than through") {
        return "--from must be on or before --to.";
      }
      if (typeof field !== "string" || field === "patch") return message;
      const label =
        field === (command.operandField ?? command.operand)
          ? `<${command.operand}>`
          : field === "amountMinor"
            ? values.amount !== undefined
              ? "--amount"
              : values["amount-minor"] === undefined
                ? "--amount or --amount-minor"
                : "--amount-minor"
            : (flagByField[field] ??
              `--${field.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`);
      const detail =
        message === `${field} is required` ||
        message === "A reversal requires reversesId"
          ? "Required."
          : message === "Only a reversal takes reversesId"
            ? "Only a reversal accepts this option."
            : message;
      return `Invalid ${label}. ${detail}`;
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
    };

export function parseCommand(
  argv: string[],
  commands: CommandTable = allCommands,
): ParsedCommand {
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
    throw new Error(validationMessage(data.error, command, values));
  return {
    kind: "mcp",
    tool: command.tool ?? "",
    args: data.data,
    json: values.json ?? false,
    file: values.file,
  };
}
