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
import { sqliteFailureCode } from "../server/data/db.js";
import { DataError } from "../server/data/shared.js";
import {
  CheckoutError,
  GitTimeoutError,
  InvalidNotePathError,
  RevisionConflictError,
  SyncPausedError,
} from "../server/notes/index.js";
import { isMissing, isPathTooLong } from "../server/notes/paths.js";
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

/** Where tool outcomes go, so failures reach `/status` and alerts. */
export interface ToolHealth {
  failed(component: "mcp" | "sqlite", tool: string, code: string): void;
  succeeded(tool: string): void;
}

interface MappedError {
  result: CallToolResult;
  /** Set for failures the owner should see, not for caller mistakes. */
  failure?: { component: "mcp" | "sqlite"; code: string };
}

function mapError(
  error: unknown,
  logger: FastifyBaseLogger,
  tool: string,
): MappedError {
  if (error instanceof DataError) {
    return {
      result: toolError(
        error.code,
        error.expose ? error.message : "Invalid tool arguments or filters",
      ),
    };
  }
  // The checkout root counts towards the filesystem limit, so a path within
  // the schema limits can still be too long there; it is still bad input.
  if (error instanceof InvalidNotePathError || isPathTooLong(error)) {
    return {
      result: toolError(
        "VALIDATION_ERROR",
        "Path must refer to a Markdown note in the checkout",
      ),
    };
  }
  if (error instanceof RevisionConflictError) {
    return {
      result: toolError(
        "CONFLICT",
        "Note revision differs. Read the note again before retrying.",
      ),
    };
  }
  if (error instanceof SyncPausedError) {
    return { result: toolError("SYNC_PAUSED", error.message) };
  }
  if (error instanceof CheckoutError) {
    // Checkout messages are fixed and carry no paths or Git output. The
    // notes-sync component already reports the checkout problem.
    return { result: toolError("UNAVAILABLE", error.message) };
  }
  if (isMissing(error)) {
    return { result: toolError("NOT_FOUND", "Note was not found") };
  }
  const sqlite = sqliteFailureCode(error);
  if (sqlite) {
    logger.error(
      { tool, errorType: "SqliteError", code: sqlite },
      "Tool execution failed",
    );
    const busy = sqlite === "sqlite_busy" || sqlite === "sqlite_locked";
    return {
      result: busy
        ? toolError("BUSY", "Database is busy. Try again later.")
        : toolError(
            "UNAVAILABLE",
            "A database operation failed. Check service status.",
          ),
      failure: { component: "sqlite", code: sqlite },
    };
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
  return {
    result: toolError(
      "UNAVAILABLE",
      "The operation failed. Check service status or try again.",
    ),
    failure: { component: "mcp", code: "tool_failed" },
  };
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
  health?: ToolHealth,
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
  const server = new Server(
    { name: "secondbrain-mcp", version },
    {
      capabilities: { tools: {} },
    },
  );
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [...tools].flatMap(([name, { scope, description, inputSchema }]) =>
      credential.scopes.has(scope) ? [{ name, description, inputSchema }] : [],
    ),
  }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const tool = tools.get(params.name);
    if (!tool) return toolError("NOT_FOUND", "Unknown tool");
    if (!credential.scopes.has(tool.scope)) {
      return toolError("FORBIDDEN", "The credential lacks the required scope");
    }
    let result: Record<string, unknown>;
    try {
      result = await tool.execute(params.arguments ?? {}, credential);
    } catch (error) {
      const mapped = mapError(error, request.log, params.name);
      if (mapped.failure)
        health?.failed(
          mapped.failure.component,
          params.name,
          mapped.failure.code,
        );
      return mapped.result;
    }
    health?.succeeded(params.name);
    return toolResult(result);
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
