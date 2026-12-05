#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { text } from "node:stream/consumers";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  type StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  type CallToolResult,
  ErrorCode,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import { VERSION } from "../index.js";
import { type ModuleId, parseModuleList } from "../modules/ids.js";
import { CHECKIN_QUESTION, commandsFor, parseCommand } from "./commands.js";
import {
  type CliIO,
  endpointFrom,
  httpTransport,
  readToken,
} from "./connection.js";
import { InboxError, runInbox } from "./inbox.js";
import { isModelImport, runModelImport } from "./model-import.js";
import { formatResult, terminalMessage } from "./output.js";
import { runProxy, UsageError } from "./proxy.js";

type ExitCode = 0 | 1 | 2 | 3 | 4;
type ToolArguments = Record<string, unknown>;
type ToolResult = Record<string, unknown>;

class ToolFailure extends Error {
  constructor(
    readonly exitCode: 1 | 3 | 4,
    message: string,
    /** The tool's error code, such as `CONFLICT`. */
    readonly code?: string,
  ) {
    super(message);
  }
}

async function createTransport({ env, stderr }: CliIO) {
  const url = endpointFrom(env);
  const tokenFile = env.SB_MCP_TOKEN_FILE?.trim();
  if (!tokenFile) {
    throw new Error(
      "Set SB_MCP_TOKEN_FILE to a file containing the Bearer token.",
    );
  }
  return httpTransport(url, await readToken(tokenFile, stderr));
}

async function callTool(client: Client, name: string, args: ToolArguments) {
  const result = await client.callTool({
    name,
    arguments: args,
  });
  const data = result.structuredContent as CallToolResult["structuredContent"];
  if (result.isError) {
    const code = typeof data?.code === "string" ? data.code : "TOOL_ERROR";
    const message =
      typeof data?.message === "string" ? data.message : "The MCP tool failed.";
    const exit = code === "FORBIDDEN" ? 3 : code === "BUSY" ? 4 : 1;
    throw new ToolFailure(exit, `${code}: ${message}`, code);
  }
  if (!data)
    throw new ToolFailure(1, "The MCP tool returned no structured result.");
  return data;
}

/** Connects, runs `work` with the client, and maps failures to exit codes. */
async function withServer(
  io: CliIO,
  fail: (code: Exclude<ExitCode, 0>, message: string) => ExitCode,
  work: (client: Client) => Promise<ExitCode>,
  /** Runs after the configuration checks; an exit code stops the command. */
  beforeConnect?: () => Promise<ExitCode | undefined>,
): Promise<ExitCode> {
  let transport: StreamableHTTPClientTransport;
  try {
    transport = await createTransport(io);
  } catch (error) {
    return fail(3, (error as Error).message);
  }
  const stopped = await beforeConnect?.();
  if (stopped !== undefined) return stopped;
  const client = new Client({ name: "sb", version: VERSION });
  let connected = false;
  try {
    await client.connect(transport);
    connected = true;
    return await work(client);
  } catch (error) {
    if (error instanceof ToolFailure)
      return fail(error.exitCode, error.message);
    if (error instanceof StreamableHTTPError) {
      return fail(
        3,
        `The MCP endpoint returned HTTP ${error.code}. Check the URL and credentials.`,
      );
    }
    if (
      connected &&
      error instanceof McpError &&
      error.code !== ErrorCode.ConnectionClosed &&
      error.code !== ErrorCode.RequestTimeout
    ) {
      return fail(
        1,
        `The MCP tool call failed (protocol error ${error.code}).`,
      );
    }
    return fail(
      3,
      "Could not connect to or complete the request with the MCP server. Check SB_MCP_URL.",
    );
  } finally {
    await client.close().catch(() => {});
  }
}

export async function main(
  argv: string[],
  io: CliIO = process,
): Promise<ExitCode> {
  const fail = (code: Exclude<ExitCode, 0>, message: string) => {
    io.stderr.write(`${terminalMessage(message)}\n`);
    return code;
  };
  if (argv[0] === "mcp") {
    try {
      return await runProxy(argv.slice(1), io);
    } catch (error) {
      return fail(
        error instanceof UsageError ? 2 : 3,
        `${(error as Error).message}`,
      );
    }
  }
  // The owner's inbox talks to /proposals, not MCP (#63).
  const inbox = argv.indexOf("inbox");
  if (inbox >= 0 && argv.slice(0, inbox).every((arg) => arg === "--json")) {
    try {
      return await runInbox(
        [...argv.slice(0, inbox), ...argv.slice(inbox + 1)],
        io,
      );
    } catch (error) {
      if (error instanceof InboxError)
        return fail(error.exitCode, error.message);
      return fail(1, "The inbox request failed.");
    }
  }
  // Commands of modules left out of SB_MODULES are not offered (ADR-0016).
  let modules: ModuleId[];
  try {
    modules = parseModuleList(io.env.SB_MODULES);
  } catch (error) {
    return fail(3, `Invalid SB_MODULES: ${(error as Error).message}.`);
  }
  // Many calls from local files, so it runs outside the one-tool table.
  // Proposals are core (ADR-0016), so no SB_MODULES value turns it off.
  if (isModelImport(argv)) {
    return runModelImport(argv, io, (work) =>
      withServer(io, fail, (client) =>
        work((name, args) => callTool(client, name, args)),
      ),
    );
  }
  let invocation: ReturnType<typeof parseCommand>;
  try {
    invocation = parseCommand(argv, commandsFor(modules));
  } catch (error) {
    return fail(2, `${(error as Error).message}\nSee sb --help for usage.`);
  }
  if (invocation.help !== undefined) {
    io.stdout.write(invocation.help);
    return 0;
  }
  const { tool, args, json, file } = invocation;
  const writeResult = (name: string, data: ToolResult) => {
    const output = json ? JSON.stringify(data) : formatResult(name, data);
    io.stdout.write(output.endsWith("\n") ? output : `${output}\n`);
  };
  if (tool === "notes_write") {
    try {
      args.markdown =
        file === undefined
          ? await text(io.stdin)
          : await readFile(file, "utf8");
    } catch {
      const source = file === undefined ? "stdin" : "--file";
      return fail(
        2,
        `Could not read note Markdown from ${source}. See sb notes write --help.`,
      );
    }
  }
  // Asked after the configuration checks, so a setup error never costs
  // the owner an answer they already typed.
  const askScore = async () => {
    if (tool !== "checkin_record" || args.score !== undefined) return;
    // The prompt goes to stderr, so stdout stays the result alone.
    const prompt = createInterface({ input: io.stdin, terminal: false });
    io.stderr.write(`${CHECKIN_QUESTION}\n> `);
    const answer = await new Promise<string | undefined>((resolve) => {
      prompt.once("line", resolve);
      prompt.once("close", () => resolve(undefined));
    });
    prompt.close();
    if (!/^\s*[1-5]\s*$/.test(answer ?? "")) {
      return fail(2, "Answer with a whole number from 1 to 5.");
    }
    args.score = Number(answer);
  };
  return withServer(
    io,
    fail,
    async (client) => {
      const data = await callTool(client, tool, args);
      writeResult(tool, data);
      return 0;
    },
    askScore,
  );
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
