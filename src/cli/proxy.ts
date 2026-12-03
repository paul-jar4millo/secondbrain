import { Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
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
const help = `${usage}

Runs a stdio MCP server for one agent and forwards every message to
SB_MCP_URL with that agent's role token. It never reads SB_MCP_TOKEN_FILE,
which usually holds the owner's token. Exits when the agent closes stdin.
`;

/** How long replies may take after the agent closes stdin. */
const DRAIN_TIMEOUT_MS = 30_000;

/** Errors talking to the server. Never includes the error message: it can carry the URL or headers. */
function describeUpstream(error: unknown): string {
  if (error instanceof StreamableHTTPError) {
    return `The SecondBrain server answered HTTP ${error.code ?? "error"}`;
  }
  return `Could not reach the SecondBrain server (${nameOf(error)})`;
}

function nameOf(error: unknown): string {
  return error instanceof Error ? error.name : "unknown error";
}

type Request = Extract<JSONRPCMessage, { method: string; id: unknown }>;

function asRequest(message: JSONRPCMessage): Request | undefined {
  return "method" in message && "id" in message ? message : undefined;
}

function parse(argv: string[]) {
  try {
    return parseArgs({
      args: argv,
      options: {
        "token-file": { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
      allowPositionals: false,
    }).values;
  } catch (error) {
    throw new UsageError(`${(error as Error).message}\n${usage}`);
  }
}

/**
 * `sb mcp`: a stdio MCP server that forwards every JSON-RPC message, both
 * ways, to the Streamable HTTP endpoint (ADR-0018). It never interprets the
 * protocol beyond the negotiated version, so the brief in `initialize`
 * instructions and later protocol features pass through unchanged.
 *
 * Messages are sent as they arrive, each in its own HTTP request, not one at
 * a time: a queue would let one slow tool call block every later message,
 * including the `notifications/cancelled` meant to stop it.
 *
 * It takes the agent's role token from `--token-file` only, never from
 * SB_MCP_TOKEN_FILE, which usually holds the owner's token. Stdout carries
 * the protocol, so diagnostics go to stderr. Resolves once stdin has closed
 * and every reply in flight has been written.
 */
export async function runProxy(argv: string[], io: CliIO): Promise<0> {
  const values = parse(argv);
  if (values.help) {
    io.stdout.write(help);
    return 0;
  }
  const tokenFile = values["token-file"]?.trim();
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
  const warn = (text: string) => {
    io.stderr.write(`sb mcp: ${text}\n`);
  };

  // Every send and write still running, so closing stdin does not drop
  // replies that are on their way.
  const inFlight = new Set<Promise<unknown>>();
  const track = (work: Promise<unknown>) => {
    inFlight.add(work);
    void work.finally(() => inFlight.delete(work));
  };
  const toAgent = (message: JSONRPCMessage) =>
    track(
      downstream
        .send(message)
        .catch((error: unknown) =>
          warn(`could not write to the agent (${nameOf(error)})`),
        ),
    );

  const initializeIds = new Set<string | number>();
  const done = Promise.withResolvers<0>();
  let closing = false;
  // Closing aborts open HTTP requests on purpose; reporting that on every
  // clean exit would teach the user to ignore the warnings that matter.
  const expectedAbort = (error: unknown) =>
    closing && error instanceof Error && error.name === "AbortError";
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    const deadline = delay(DRAIN_TIMEOUT_MS, "timeout", { ref: false });
    while (inFlight.size > 0) {
      if (
        (await Promise.race([Promise.allSettled([...inFlight]), deadline])) ===
        "timeout"
      ) {
        warn("gave up waiting for replies after stdin closed");
        break;
      }
    }
    await Promise.allSettled([upstream.close(), downstream.close()]);
    done.resolve(0);
  };

  downstream.onmessage = (message) => {
    const request = asRequest(message);
    if (request?.method === "initialize") initializeIds.add(request.id);
    track(
      upstream.send(message).catch((error: unknown) => {
        if (!expectedAbort(error)) warn(describeUpstream(error));
        // A request must get an answer, or the agent waits forever.
        if (request) {
          toAgent({
            jsonrpc: "2.0",
            id: request.id,
            error: {
              code: ErrorCode.InternalError,
              message: describeUpstream(error),
            },
          });
        }
      }),
    );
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
    toAgent(message);
  };
  upstream.onerror = (error) => {
    if (!expectedAbort(error)) warn(describeUpstream(error));
  };
  // The stdio transport reports lines it cannot parse as JSON-RPC.
  downstream.onerror = (error) =>
    warn(`invalid message from the agent (${nameOf(error)})`);
  downstream.onclose = () => void shutdown();
  io.stdin.once("end", () => void shutdown());
  io.stdin.once("close", () => void shutdown());

  await upstream.start();
  await downstream.start();
  return done.promise;
}
