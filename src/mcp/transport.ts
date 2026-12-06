import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
  ErrorCode,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type { FastifyBaseLogger, FastifyReply, FastifyRequest } from "fastify";
import type { Credential } from "../server/auth/credentials.js";
import { DataError } from "../server/data/shared.js";
import {
  CheckoutError,
  GitTimeoutError,
  InvalidNotePathError,
  ProposalRequiredError,
  RevisionConflictError,
  SyncPausedError,
} from "../server/notes/index.js";
import { isMissing } from "../server/notes/paths.js";
import type { StatusRegistry } from "../server/status.js";
import type { createTools } from "./tools.js";

function toolResult(
  structuredContent: Record<string, unknown>,
  isError = false,
): CallToolResult {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(structuredContent),
      },
    ],
    structuredContent,
    ...(isError && { isError }),
  };
}

type ToolErrorCode =
  | "VALIDATION_ERROR"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "BUSY"
  | "SYNC_PAUSED"
  | "UNAVAILABLE";

function toolError(code: ToolErrorCode, message: string) {
  return toolResult({ code, message }, true);
}

export const MCP_COMPONENT = "mcp";
export const SQLITE_COMPONENT = "sqlite";

function errorCode(error: unknown): string | undefined {
  return error instanceof Error &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : undefined;
}

function mapError(
  error: unknown,
  logger: FastifyBaseLogger,
  tool: string,
  registry?: StatusRegistry,
) {
  if (error instanceof DataError) {
    return toolError(
      error.code,
      error.expose ? error.message : "Invalid tool arguments or filters",
    );
  }
  if (error instanceof InvalidNotePathError) {
    return toolError(
      "VALIDATION_ERROR",
      "Path must refer to a Markdown note in the checkout",
    );
  }
  if (error instanceof RevisionConflictError) {
    return toolError(
      "CONFLICT",
      "Note revision differs. Read the note again before retrying.",
    );
  }
  if (error instanceof ProposalRequiredError) {
    return toolError("FORBIDDEN", error.message);
  }
  if (error instanceof SyncPausedError) {
    return toolError("SYNC_PAUSED", error.message);
  }
  if (error instanceof CheckoutError) {
    // Checkout messages are fixed and carry no paths or Git output.
    return toolError("UNAVAILABLE", error.message);
  }
  if (isMissing(error)) {
    return toolError("NOT_FOUND", "Note was not found");
  }
  const code = errorCode(error);
  // better-sqlite3 reports extended codes such as SQLITE_BUSY_SNAPSHOT.
  if (/^SQLITE_(BUSY|LOCKED)(_|$)/.test(code ?? "")) {
    return toolError("BUSY", "Database is busy. Try again later.");
  }
  if (code === "ENAMETOOLONG") {
    return toolError("VALIDATION_ERROR", "Path is too long");
  }
  // Error objects can contain Git output, paths, tool inputs or credentials.
  const errorType =
    error instanceof AggregateError
      ? "AggregateError"
      : error instanceof GitTimeoutError
        ? "GitTimeoutError"
        : error instanceof TypeError
          ? "TypeError"
          : "UnexpectedError";
  logger.error({ tool, errorType }, "Tool execution failed");
  if (code?.startsWith("SQLITE_")) {
    void registry?.reportFailure(
      SQLITE_COMPONENT,
      code.toLowerCase().slice(0, 64),
      tool,
    );
  } else {
    void registry?.reportFailure(MCP_COMPONENT, "tool_failed", tool);
  }
  return toolError(
    "UNAVAILABLE",
    "The operation failed. Check service status or try again.",
  );
}

export function jsonRpcError(code: ErrorCode, message: string) {
  return { jsonrpc: "2.0", id: null, error: { code, message } };
}

export async function handleMcp(
  request: FastifyRequest,
  response: FastifyReply["raw"],
  credential: Credential,
  tools: ReturnType<typeof createTools>,
  version: string,
  registry?: StatusRegistry,
  instructions?: (credential: Credential) => Promise<string | undefined>,
) {
  if (Array.isArray(request.body)) {
    return Response.json(
      jsonRpcError(
        ErrorCode.InvalidRequest,
        "JSON-RPC batches are unsupported",
      ),
      { status: 400 },
    );
  }
  // The server is rebuilt for every request, so the brief is built only for
  // the request that starts a session (ADR-0014).
  const starting =
    typeof request.body === "object" &&
    request.body !== null &&
    "method" in request.body &&
    request.body.method === "initialize";
  const server = new Server(
    { name: "secondbrain-mcp", version },
    {
      capabilities: { tools: {} },
      ...(starting && {
        instructions: await instructions?.(credential),
      }),
    },
  );
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [...tools].flatMap(
      ([name, { scope, title, annotations, description, inputSchema }]) =>
        credential.scopes.has(scope)
          ? [{ name, title, description, inputSchema, annotations }]
          : [],
    ),
  }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const tool = tools.get(params.name);
    if (!tool) return toolError("NOT_FOUND", "Unknown tool");
    if (!credential.scopes.has(tool.scope)) {
      return toolError("FORBIDDEN", "The credential lacks the required scope");
    }
    try {
      const result = toolResult(
        await tool.execute(params.arguments ?? {}, credential),
      );
      void registry?.reportSuccess(MCP_COMPONENT, params.name);
      void registry?.reportSuccess(SQLITE_COMPONENT, params.name);
      return result;
    } catch (error) {
      return mapError(error, request.log, params.name, registry);
    }
  });

  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  const headers = new Headers();
  for (const name of ["accept", "content-type", "mcp-protocol-version"]) {
    const value = request.headers[name];
    if (typeof value === "string") headers.set(name, value);
  }
  // Fastify has already parsed and size-limited the body. The SDK handles
  // protocol negotiation using only the headers it needs.
  const webRequest = new Request("http://localhost/mcp", {
    method: "POST",
    headers,
  });
  const disconnected = Promise.withResolvers<undefined>();
  const onClose = () => disconnected.resolve(undefined);
  response.once("close", onClose);
  try {
    await server.connect(transport);
    if (response.destroyed) return undefined;
    return await Promise.race([
      transport.handleRequest(webRequest, { parsedBody: request.body ?? null }),
      disconnected.promise,
    ]);
  } finally {
    response.off("close", onClose);
    await server.close();
  }
}
