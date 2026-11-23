import { ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import Fastify, {
  type FastifyBaseLogger,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "fastify-type-provider-zod";
import pino from "pino";
import { z } from "zod";
import { VERSION } from "../index.js";
import { createFinanceTools } from "../mcp/finance.js";
import { createTools, type ToolDependencies } from "../mcp/tools.js";
import { handleMcp, jsonRpcError, type ToolHealth } from "../mcp/transport.js";
import type { Credential, Credentials, Scope } from "./auth/credentials.js";
import { hostName, type ServerConfig } from "./config.js";
import { NOTES_SYNC_COMPONENT, type StatusRegistry } from "./status.js";

const healthMessages = {
  mcp: "An MCP tool failed unexpectedly; see the server log",
  sqlite: "A database operation failed; see the server log",
} as const;

export const healthResponseSchema = z.object({
  status: z.literal("ok"),
});

export const componentStatusSchema = z.object({
  state: z.enum(["ok", "degraded", "down", "disabled"]),
  code: z.string().optional(),
  message: z.string().optional(),
  details: z.record(z.string(), z.unknown()).optional(),
  since: z.string(),
});

export const statusResponseSchema = z.object({
  overall: z.enum(["ok", "degraded", "down"]),
  components: z.record(z.string(), componentStatusSchema),
  version: z.string(),
  uptime: z.number().nonnegative(),
});

export interface BuildAppOptions {
  config: ServerConfig;
  registry: StatusRegistry;
  credentials: Credentials;
  mcp?: Omit<ToolDependencies, "getStatus">;
  logger?: FastifyBaseLogger;
  startedAt?: number;
  version?: string;
}

export function buildApp(options: BuildAppOptions) {
  const { config, registry, credentials } = options;
  const startedAt = options.startedAt ?? Date.now();
  const version = options.version ?? VERSION;
  const loggerInstance = options.logger ?? pino({ level: config.logLevel });

  const app = Fastify({
    loggerInstance,
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.decorateRequest("credential", null);
  const allowedOrigins = new Set(config.mcpAllowedOrigins);
  const allowedHosts = new Set(
    (config.allowedHosts ?? ["localhost", "127.0.0.1", "[::1]"]).map((entry) =>
      entry.toLowerCase(),
    ),
  );

  function authorize(scope?: Scope) {
    return async (request: FastifyRequest, reply: FastifyReply) => {
      const { authorization, host, origin } = request.headers;
      reply.header("cache-control", "no-store");
      const authority = host?.toLowerCase();
      const hostname = authority && hostName(authority);
      if (
        !authority ||
        !hostname ||
        (!allowedHosts.has(hostname) && !allowedHosts.has(authority)) ||
        (request.raw.headersDistinct?.host?.length ?? 0) > 1
      ) {
        return reply
          .code(403)
          .send({ code: "FORBIDDEN", message: "Untrusted Host" });
      }
      if (origin !== undefined && !allowedOrigins.has(origin)) {
        return reply
          .code(403)
          .send({ code: "FORBIDDEN", message: "Untrusted Origin" });
      }
      const credential = credentials.authenticate(authorization);
      if (!credential) {
        return reply.header("www-authenticate", "Bearer").code(401).send({
          code: "UNAUTHORIZED",
          message: "A valid Bearer credential is required",
        });
      }
      if (scope && !credential.scopes.has(scope)) {
        return reply.code(403).send({
          code: "FORBIDDEN",
          message: "The credential lacks the required scope",
        });
      }
      request.setDecorator("credential", credential);
    };
  }

  /**
   * The owner (the only holder of `notes:sync`) also sees which note paths
   * conflict; nobody else does, and alerts never carry them.
   */
  function getStatus(credential: Credential) {
    const snapshot = registry.snapshot();
    const sync = snapshot.components[NOTES_SYNC_COMPONENT];
    const paths = options.mcp?.notes.conflictingPaths ?? [];
    if (sync && paths.length > 0 && credential.scopes.has("notes:sync")) {
      sync.details = {
        ...sync.details,
        conflictingPathCount: paths.length,
        conflictingPaths: [...paths],
      };
    }
    return {
      ...snapshot,
      version,
      uptime: Math.max(0, (Date.now() - startedAt) / 1000),
    };
  }

  const health: ToolHealth = {
    failed(component, tool, code) {
      void registry.reportFailure(component, tool, {
        code,
        message: healthMessages[component],
      });
    },
    succeeded(tool) {
      void registry.reportSuccess("mcp", tool);
      void registry.reportSuccess("sqlite", tool);
    },
  };

  app.get(
    "/healthz",
    {
      schema: {
        response: {
          200: healthResponseSchema,
        },
      },
    },
    () => ({ status: "ok" as const }),
  );

  app.get(
    "/status",
    {
      onRequest: authorize("status:read"),
      schema: {
        response: {
          200: statusResponseSchema,
        },
      },
    },
    (request) => getStatus(request.getDecorator<Credential>("credential")),
  );

  if (options.mcp) {
    const tools = new Map([
      ...createTools({ ...options.mcp, getStatus }),
      ...createFinanceTools(options.mcp.db),
    ]);
    const onRequest = authorize();
    app.post(
      "/mcp",
      {
        onRequest: [
          onRequest,
          async (request, reply) => {
            const mediaType = request.headers["content-type"]
              ?.split(";", 1)[0]
              ?.trim()
              .toLowerCase();
            if (mediaType !== "application/json") {
              return reply
                .code(415)
                .send(
                  jsonRpcError(
                    ErrorCode.ParseError,
                    "Content-Type must be application/json",
                  ),
                );
            }
          },
        ],
        errorHandler(error, _request, reply) {
          if (
            error.code === "FST_ERR_CTP_INVALID_JSON_BODY" ||
            error.code === "FST_ERR_CTP_EMPTY_JSON_BODY"
          ) {
            return reply
              .code(400)
              .send(jsonRpcError(ErrorCode.ParseError, "Invalid JSON body"));
          }
          throw error;
        },
      },
      async (request, reply) => {
        const credential = request.getDecorator<Credential>("credential");
        const response = await handleMcp(
          request,
          reply.raw,
          credential,
          tools,
          version,
          health,
        );
        if (!response || reply.raw.destroyed) return reply.hijack();
        reply.code(response.status);
        response.headers.forEach((value, name) => {
          reply.header(name, value);
        });
        return reply.send(response.body ? await response.text() : undefined);
      },
    );
    app.route({
      method: ["GET", "DELETE"],
      url: "/mcp",
      onRequest,
      handler: (_request, reply) =>
        reply.header("allow", "POST").code(405).send(),
    });
  }

  return app;
}
