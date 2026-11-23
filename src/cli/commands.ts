import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { z } from "zod";
import {
  notesListSchema,
  notesReadSchema,
  notesSearchSchema,
  notesWriteSchema,
} from "../mcp/note-inputs.js";
import { delegateSchema, runGetSchema } from "../runner/store.js";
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
import { taskRecurrences } from "../server/data/schema/tasks.js";
import {
  createTaskSchema,
  getTaskSchema,
  listTasksSchema,
  updateTaskSchema,
} from "../server/data/tasks.js";
import { assertFitsInt64, toMinorUnits } from "./currency.js";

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
  recurrence: stringOption,
  "recurrence-day": stringOption,
  "due-before": stringOption,
  "task-id": stringOption,
  role: stringOption,
  "start-key": stringOption,
  follow: { type: "boolean" },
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
  operandField?: string;
  optionalOperand?: boolean;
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
  `[--recurrence <${taskRecurrences.join("|")}|null>] [--recurrence-day <1-31|null>]`;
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
  "task run": {
    tool: "delegate",
    schema: delegateSchema,
    operand: "id",
    operandField: "taskId",
    flags: ["role", "start-key", "follow"],
    usage: "--role <role> [--start-key <key>] [--follow]",
    input: ({ role, "start-key": startKey }, id) => ({
      taskId: integer(id),
      role,
      startKey: startKey ?? randomUUID(),
    }),
  },
  "task log": {
    tool: "run_get",
    schema: runGetSchema,
    operand: "run-id",
    operandField: "runId",
    optionalOperand: true,
    flags: ["task-id", "follow"],
    usage: "[--task-id <id>] [--follow]",
    input: (values, runId) => ({
      runId: integer(runId),
      taskId: integer(values["task-id"]),
    }),
  },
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

function synopsis(name: string, { operand, optionalOperand, usage }: Command) {
  const argument =
    operand && (optionalOperand ? `[${operand}]` : `<${operand}>`);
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
    "Offline import (`sb import vault`, `sb import finance`) runs with the server",
    "stopped. Dry-run is the default; pass --apply with SB_DATA_DIR (and SB_NOTES_DIR",
    "for vault import) set.",
    "",
    "Notes write reads stdin unless --file is supplied. Omit --hash or pass",
    "--hash null to create a note. For edits, use the hash from notes read.",
    "",
    "Task log defaults to the latest run, or pass <run-id> or --task-id <id>.",
    "--follow streams events until the run ends and emits JSON Lines with --json.",
    "",
    "Exit codes: 0 success, 1 command/tool error or failed/interrupted run,",
    "2 usage, 3 config/connection/auth, 4 agent slot busy.",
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
  recurrenceDay: "--recurrence-day",
  dueBefore: "--due-before",
  taskId: "--task-id",
  accountId: "--account",
  through: "--to",
  key: "--idempotency-key",
  expectedBalances: "--expected-balances",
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
      if (message === "Specify either runId or taskId, not both") {
        return "Specify either <run-id> or --task-id, not both.";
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
      follow: boolean;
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
    (!values.help && !command.optionalOperand && operands.length < operandCount)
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
    follow: values.follow ?? false,
    file: values.file,
  };
}
