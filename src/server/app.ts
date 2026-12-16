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
import { z } from "zod";
import { VERSION } from "../index.js";
import {
  INSTRUCTIONS_BRIEF_CHARS,
  instructionsFor,
  loadModel,
} from "../mcp/brief.js";
import type { ToolDependencies } from "../mcp/tools.js";
import { handleMcp, jsonRpcError } from "../mcp/transport.js";
import { enabledModules, moduleTools } from "../modules/index.js";
import {
  type Credential,
  type Credentials,
  isOwner,
  type Scope,
} from "./auth/credentials.js";
import { hostName, type ServerConfig } from "./config.js";
import { type InboxNotes, registerInboxRoutes } from "./inbox-routes.js";
import { createLogger } from "./logger.js";
import { renderBrief } from "./model/brief.js";
import { PROPOSALS_COMPONENT, rolesAtProposalCap } from "./proposals.js";
import {
  NOTES_COMPONENT,
  type StatusRegistry,
  type StatusSnapshot,
} from "./status.js";
import { type UsageSummary, usageRecorder, usageSummary } from "./usage.js";

export const DEFAULT_BODY_LIMIT = 1_048_576;
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_CONNECTION_TIMEOUT_MS = 10_000;
export const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 5_000;
/** How long /status waits for the notes, which a running sync locks. */
const BRIEF_COUNT_TIMEOUT_MS = 1_000;

export const healthResponseSchema = z.object({
  status: z.literal("ok"),
});

export const componentStatusSchema = z.object({
  state: z.enum(["ok", "degraded", "paused", "down", "disabled"]),
  code: z.string().optional(),
  message: z.string().optional(),
  details: z.record(z.string(), z.unknown()).optional(),
  since: z.string(),
});

const windowSchema = z.object({
  last7: z.number().int(),
  last14: z.number().int(),
});

export const usageSummarySchema = z.object({
  timeZone: z.string(),
  usedDays: windowSchema,
  briefDays: windowSchema,
  checkin: z.object({ score: z.number().int(), at: z.string() }).nullable(),
  /** Notes in the session brief and active ones that did not fit. */
  brief: z
    .object({ included: z.number().int(), omitted: z.number().int() })
    .optional(),
});

export const statusResponseSchema = z.object({
  overall: z.enum(["ok", "degraded", "paused", "down"]),
  components: z.record(z.string(), componentStatusSchema),
  usage: usageSummarySchema.optional(),
  version: z.string(),
  uptime: z.number().nonnegative(),
});

export interface BuildAppOptions {
  config: ServerConfig;
  registry: StatusRegistry;
  credentials?: Credentials;
  mcp?: Omit<ToolDependencies, "getStatus">;
  /** The unfiltered store for the owner's inbox routes (#63). */
  inbox?: { notes: InboxNotes };
  logger?: FastifyBaseLogger;
  startedAt?: number;
  version?: string;
  bodyLimit?: number;
  requestTimeout?: number;
  connectionTimeout?: number;
  keepAliveTimeout?: number;
}

export function buildApp(options: BuildAppOptions) {
  const { config, registry, credentials } = options;
  const startedAt = options.startedAt ?? Date.now();
  const version = options.version ?? VERSION;
  const loggerInstance = options.logger ?? createLogger(config.logLevel);

  const app = Fastify({
    loggerInstance,
    bodyLimit: options.bodyLimit ?? DEFAULT_BODY_LIMIT,
    requestTimeout: options.requestTimeout ?? DEFAULT_REQUEST_TIMEOUT_MS,
    connectionTimeout:
      options.connectionTimeout ?? DEFAULT_CONNECTION_TIMEOUT_MS,
    keepAliveTimeout: options.keepAliveTimeout ?? DEFAULT_KEEP_ALIVE_TIMEOUT_MS,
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
      const credential = credentials?.authenticate(authorization);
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

  const db = options.mcp?.db;
  const usage =
    db &&
    usageRecorder(db, (error) =>
      app.log.warn(
        { errorType: (error as Error)?.name },
        "Could not record a usage event",
      ),
    );

  /** The usage metric is a report: when it fails, health still answers. */
  function usageNow(): UsageSummary | undefined {
    if (!db) return undefined;
    try {
      return usageSummary(db, { timeZone: config.timeZone });
    } catch (error) {
      app.log.warn(
        { errorType: (error as Error)?.name },
        "Could not summarize usage",
      );
      return undefined;
    }
  }

  /**
   * How full the session brief is, so the owner notices an empty one. It is
   * not a health problem: a new install has no decisions yet. Left out when
   * the notes cannot be read, which degrades `model`, or when a sync holds
   * them for too long: health must answer exactly then.
   */
  async function briefNow(caller: Credential) {
    const notes = options.mcp?.notes;
    if (!notes) return undefined;
    let timer: NodeJS.Timeout | undefined;
    try {
      const model = await Promise.race([
        loadModel(notes.view(caller.notesVisible), caller, registry),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), BRIEF_COUNT_TIMEOUT_MS);
        }),
      ]);
      if (!model) return undefined;
      const { included, omitted } = renderBrief(model, {
        maxChars: INSTRUCTIONS_BRIEF_CHARS,
      });
      return { included, omitted };
    } catch (error) {
      app.log.warn(
        { errorType: (error as Error)?.name },
        "Could not count the notes in the session brief",
      );
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Roles at their pending proposal cap (#137), derived on every read so a
   * decision clears it at once. The owner must decide proposals before those
   * agents can propose again, so it degrades `proposals` unless that already
   * reports a problem, which it never hides.
   */
  function addProposalCap(snapshot: StatusSnapshot): void {
    if (!db) return;
    let roles: string[];
    try {
      roles = rolesAtProposalCap(db, config.maxPendingProposals);
    } catch (error) {
      app.log.warn(
        { errorType: (error as Error)?.name },
        "Could not count pending proposals",
      );
      return;
    }
    if (roles.length === 0) return;
    const current = snapshot.components[PROPOSALS_COMPONENT];
    if (current && current.state !== "ok") {
      current.details = { ...current.details, rolesAtCap: roles };
      return;
    }
    snapshot.components[PROPOSALS_COMPONENT] = {
      state: "degraded",
      code: "pending_cap_reached",
      message: `${roles.length} role(s) reached the pending proposal cap; decide their proposals with sb inbox`,
      details: { rolesAtCap: roles, maxPending: config.maxPendingProposals },
      since: current?.since ?? new Date().toISOString(),
    };
    if (snapshot.overall === "ok") snapshot.overall = "degraded";
  }

  /**
   * Health for any `status:read` caller; the usage metric and the weekly
   * score only for the owner, whose agents are the ones being measured.
   */
  async function getStatus(caller: Credential) {
    const summary = isOwner(caller) ? usageNow() : undefined;
    const brief = summary && (await briefNow(caller));
    const snapshot = registry.snapshot();
    // Note paths can be private, so they go only to the credential that can
    // resolve the conflict; monitors and agents see the count alone.
    const paths = options.mcp?.notes?.conflictingPaths ?? [];
    const notes = snapshot.components[NOTES_COMPONENT];
    if (
      caller.scopes.has("notes:sync") &&
      notes?.code === "conflict" &&
      paths.length > 0
    ) {
      notes.details = { ...notes.details, conflictingPaths: [...paths] };
    }
    addProposalCap(snapshot);
    return {
      ...snapshot,
      ...(summary && { usage: { ...summary, ...(brief && { brief }) } }),
      version,
      uptime: Math.max(0, (Date.now() - startedAt) / 1000),
    };
  }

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
    // Disabled modules contribute no tools (ADR-0016).
    const tools = moduleTools(enabledModules(config.modules), {
      ...options.mcp,
      getStatus,
      registry,
      usage,
    });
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
          registry,
          async (caller) => {
            const instructions = await instructionsFor(
              caller,
              options.mcp?.notes,
              request.log,
              registry,
              // Logged to compare sessions with used days; never counted.
              () => usage?.record("session_brief", caller),
            );
            return instructions;
          },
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

  if (options.mcp && options.inbox) {
    registerInboxRoutes(app, {
      db: options.mcp.db,
      notes: options.inbox.notes,
      authorize: authorize("memory:approve"),
    });
  }

  return app;
}
