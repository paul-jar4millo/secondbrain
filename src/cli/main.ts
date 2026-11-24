#!/usr/bin/env node
import { constants } from "node:fs";
import { open, readFile } from "node:fs/promises";
import type { Readable } from "node:stream";
import { buffer, text } from "node:stream/consumers";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  type CallToolResult,
  ErrorCode,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import { VERSION } from "../index.js";
import { parseCommand } from "./commands.js";
import {
  renderFinanceImportReport,
  runFinanceImport,
} from "./import/finance.js";
import { renderVaultImportReport, runVaultImport } from "./import/index.js";
import { ImportError } from "./import/types.js";
import { formatResult, terminalMessage } from "./output.js";

type ExitCode = 0 | 1 | 2 | 3;

interface CliIO {
  env: NodeJS.ProcessEnv;
  stdin: Readable;
  stdout: { write: (chunk: string) => unknown };
  stderr: { write: (chunk: string) => unknown };
}

const minTokenLength = 32;
const maxTokenLength = 512;
// Leave room for a trailing CRLF after an ASCII token.
const maxTokenFileBytes = maxTokenLength + 2;

function tokenFileReadError(): never {
  throw new Error("Could not read SB_MCP_TOKEN_FILE.");
}

async function readToken(filePath: string, stderr: CliIO["stderr"]) {
  const file = await open(
    filePath,
    constants.O_RDONLY | constants.O_NONBLOCK,
  ).catch(tokenFileReadError);
  try {
    const info = await file.stat().catch(tokenFileReadError);
    if (!info.isFile())
      throw new Error("SB_MCP_TOKEN_FILE must be a regular file.");
    if (info.size > maxTokenFileBytes)
      throw new Error("SB_MCP_TOKEN_FILE is too large.");

    const contents = await buffer(
      file.createReadStream({
        start: 0,
        end: maxTokenFileBytes,
        autoClose: false,
      }),
    ).catch(tokenFileReadError);
    if (contents.length > maxTokenFileBytes)
      throw new Error("SB_MCP_TOKEN_FILE is too large.");
    const token = contents.toString("utf8").trim();
    if (
      token.length < minTokenLength ||
      token.length > maxTokenLength ||
      !/^[A-Za-z0-9._~+/-]+=*$/.test(token)
    ) {
      throw new Error(
        "SB_MCP_TOKEN_FILE must contain a 32â€“512 character Bearer token.",
      );
    }
    if (process.platform !== "win32" && (info.mode & 0o077) !== 0) {
      stderr.write(
        "Warning: SB_MCP_TOKEN_FILE grants permissions to group or other users. Use chmod 600 to restrict access.\n",
      );
    }
    return token;
  } finally {
    await file.close().catch(tokenFileReadError);
  }
}

async function createTransport({ env, stderr }: CliIO) {
  const url = URL.parse(env.SB_MCP_URL?.trim() ?? "");
  if (
    !url ||
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.hash
  ) {
    throw new Error("Set SB_MCP_URL to the full HTTP(S) MCP endpoint URL.");
  }
  const tokenFile = env.SB_MCP_TOKEN_FILE?.trim();
  if (!tokenFile) {
    throw new Error(
      "Set SB_MCP_TOKEN_FILE to a file containing the Bearer token.",
    );
  }
  const token = await readToken(tokenFile, stderr);
  return new StreamableHTTPClientTransport(url, {
    requestInit: {
      redirect: "error",
      headers: { authorization: `Bearer ${token}` },
    },
  });
}

export async function main(
  argv: string[],
  io: CliIO = process,
): Promise<ExitCode> {
  const fail = (code: 1 | 2 | 3, message: string) => {
    io.stderr.write(`${terminalMessage(message)}\n`);
    return code;
  };
  let invocation: ReturnType<typeof parseCommand>;
  try {
    invocation = parseCommand(argv);
  } catch (error) {
    return fail(2, `${(error as Error).message}\nSee sb --help for usage.`);
  }
  if (invocation.help !== undefined) {
    io.stdout.write(invocation.help);
    return 0;
  }
  if (invocation.kind === "import-vault") {
    try {
      const report = await runVaultImport({
        source: invocation.source,
        apply: invocation.apply,
        env: io.env,
      });
      const output = renderVaultImportReport(report, invocation.json);
      io.stdout.write(output.endsWith("\n") ? output : `${output}\n`);
      return 0;
    } catch (error) {
      if (error instanceof ImportError) {
        const usage =
          error.exitCode === 2 ? "\nSee sb import vault --help for usage." : "";
        return fail(error.exitCode, error.message + usage);
      }
      return fail(
        1,
        error instanceof Error ? error.message : "Vault import failed.",
      );
    }
  }
  if (invocation.kind === "import-finance") {
    try {
      const report = await runFinanceImport({
        source: invocation.source,
        apply: invocation.apply,
        expectedBalances: invocation.expectedBalances,
        env: io.env,
      });
      const output = renderFinanceImportReport(report, invocation.json);
      io.stdout.write(output.endsWith("\n") ? output : `${output}\n`);
      if (!report.ok) {
        return fail(1, report.failureSummary ?? "Finance import failed.");
      }
      return 0;
    } catch (error) {
      if (error instanceof ImportError) {
        const usage =
          error.exitCode === 2
            ? "\nSee sb import finance --help for usage."
            : "";
        return fail(error.exitCode, error.message + usage);
      }
      return fail(
        1,
        error instanceof Error ? error.message : "Finance import failed.",
      );
    }
  }
  const { tool, args, json, file } = invocation;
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
  let transport: StreamableHTTPClientTransport;
  try {
    transport = await createTransport(io);
  } catch (error) {
    return fail(3, (error as Error).message);
  }
  const client = new Client({ name: "sb", version: VERSION });
  let connected = false;
  try {
    await client.connect(transport);
    connected = true;
    const result = await client.callTool({ name: tool, arguments: args });
    const data =
      result.structuredContent as CallToolResult["structuredContent"];
    if (result.isError) {
      const code = typeof data?.code === "string" ? data.code : "TOOL_ERROR";
      const message =
        typeof data?.message === "string"
          ? data.message
          : "The MCP tool failed.";
      return fail(code === "FORBIDDEN" ? 3 : 1, `${code}: ${message}`);
    }
    if (!data) return fail(1, "The MCP tool returned no structured result.");
    const output = json ? JSON.stringify(data) : formatResult(tool, data);
    io.stdout.write(output.endsWith("\n") ? output : `${output}\n`);
    return 0;
  } catch (error) {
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

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
