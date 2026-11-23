import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import type { FastifyRequest } from "fastify";
import type { Credential } from "../server/auth/credentials.js";
import { DataError } from "../server/data/shared.js";
import {
  CheckoutError,
  InvalidNotePathError,
  RevisionConflictError,
  SyncPausedError,
} from "../server/notes/index.js";
import { isMissing } from "../server/notes/paths.js";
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

function mapError(error: unknown) {
  if (error instanceof DataError) {
    return toolError(
      error.code,
      error.code === "VALIDATION_ERROR"
        ? "Invalid tool arguments or filters"
        : error.message,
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
  if (
    error instanceof Error &&
    "code" in error &&
    (error.code === "SQLITE_BUSY" || error.code === "SQLITE_LOCKED")
  ) {
    return toolError("BUSY", "Database is busy. Try again later.");
  }
  return toolError(
    "UNAVAILABLE",
    "The operation failed. Check service status or try again.",
  );
}

export async function handleMcp(
  request: FastifyRequest,
  credential: Credential,
  tools: ReturnType<typeof createTools>,
  version: string,
) {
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
    if (params.task) {
      throw new McpError(
        ErrorCode.InvalidParams,
        "Task-augmented calls are unsupported",
      );
    }
    const tool = tools.get(params.name);
    if (!tool) return toolError("NOT_FOUND", "Unknown tool");
    if (!credential.scopes.has(tool.scope)) {
      return toolError("FORBIDDEN", "The credential lacks the required scope");
    }
    try {
      return toolResult(await tool.execute(params.arguments ?? {}, credential));
    } catch (error) {
      return mapError(error);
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
  try {
    await server.connect(transport);
    return await transport.handleRequest(webRequest, {
      parsedBody: request.body ?? null,
    });
  } finally {
    await server.close();
  }
}
