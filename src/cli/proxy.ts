import { Writable } from "node:stream";
import { parseArgs } from "node:util";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  ErrorCode,
  type JSONRPCMessage,
} from "@modelcontextprotocol/sdk/types.js";
import {
  type CliIO,
  endpointFrom,
  httpTransport,
  readToken,
} from "./connection.js";

/** Bad arguments: the CLI exits with code 2. */
export class UsageError extends Error {}

const usage = "Usage: sb mcp --token-file <path>";

function describe(error: unknown): string {
  if (error instanceof StreamableHTTPError) {
    return `The SecondBrain server answered HTTP ${error.code ?? "error"}`;
  }
  // Never include the error message: it can carry the URL or headers.
  return `Could not reach the SecondBrain server (${
    error instanceof Error ? error.name : "unknown error"
  })`;
}

type Request = Extract<JSONRPCMessage, { method: string; id: unknown }>;

function asRequest(message: JSONRPCMessage): Request | undefined {
  return "method" in message && "id" in message ? message : undefined;
}

/**
 * `sb mcp`: a stdio MCP server that forwards every JSON-RPC message, both
 * ways, to the Streamable HTTP endpoint (ADR-0018). It never interprets the
 * protocol beyond the negotiated version, so the brief in `initialize`
 * instructions and later protocol features pass through unchanged.
 *
 * It takes the agent's role token from `--token-file` only, never from
 * SB_MCP_TOKEN_FILE, which usually holds the owner's token. Stdout carries
 * the protocol, so diagnostics go to stderr. Resolves when stdin closes.
 */
export async function runProxy(argv: string[], io: CliIO): Promise<0> {
  let tokenFile: string | undefined;
  try {
    const { values } = parseArgs({
      args: argv,
      options: { "token-file": { type: "string" } },
      strict: true,
      allowPositionals: false,
    });
    tokenFile = values["token-file"]?.trim();
  } catch (error) {
    throw new UsageError(`${(error as Error).message}\n${usage}`);
  }
  if (!tokenFile) {
    throw new UsageError(
      `sb mcp needs --token-file with the agent's role token. It never uses SB_MCP_TOKEN_FILE, which usually holds the owner's token.\n${usage}`,
    );
  }
  if (!(io.stdout instanceof Writable)) {
    throw new Error("sb mcp needs a writable stdout.");
  }
  const url = endpointFrom(io.env);
  const token = await readToken(tokenFile, io.stderr, "--token-file");

  const upstream = httpTransport(url, token);
  const downstream = new StdioServerTransport(io.stdin, io.stdout);
  const report = (error: unknown) => {
    io.stderr.write(`sb mcp: ${describe(error)}\n`);
  };
  const initializeIds = new Set<string | number>();
  const done = Promise.withResolvers<0>();
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    await Promise.allSettled([upstream.close(), downstream.close()]);
    done.resolve(0);
  };

  downstream.onmessage = (message) => {
    const request = asRequest(message);
    if (request?.method === "initialize") initializeIds.add(request.id);
    upstream.send(message).catch((error: unknown) => {
      report(error);
      // A request must get an answer, or the agent waits forever.
      if (request) {
        void downstream
          .send({
            jsonrpc: "2.0",
            id: request.id,
            error: { code: ErrorCode.InternalError, message: describe(error) },
          })
          .catch(report);
      }
    });
  };
  upstream.onmessage = (message) => {
    // Later HTTP requests must carry the negotiated protocol version.
    if (
      "id" in message &&
      message.id !== undefined &&
      initializeIds.delete(message.id)
    ) {
      const version =
        "result" in message ? message.result.protocolVersion : undefined;
      if (typeof version === "string") upstream.setProtocolVersion(version);
    }
    void downstream.send(message).catch(report);
  };
  upstream.onerror = report;
  downstream.onerror = report;
  downstream.onclose = () => void shutdown();
  io.stdin.once("end", () => void shutdown());
  io.stdin.once("close", () => void shutdown());

  await upstream.start();
  await downstream.start();
  return done.promise;
}
