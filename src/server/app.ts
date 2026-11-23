import Fastify, { type FastifyBaseLogger } from "fastify";
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "fastify-type-provider-zod";
import { z } from "zod";
import { VERSION } from "../index.js";
import type { ServerConfig } from "./config.js";
import { createLogger } from "./logger.js";
import type { StatusRegistry } from "./status.js";

export const DEFAULT_BODY_LIMIT = 1_048_576;
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_CONNECTION_TIMEOUT_MS = 10_000;
export const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 5_000;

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

export const statusResponseSchema = z.object({
  overall: z.enum(["ok", "degraded", "paused", "down"]),
  components: z.record(z.string(), componentStatusSchema),
  version: z.string(),
  uptime: z.number().nonnegative(),
});

export interface BuildAppOptions {
  config: ServerConfig;
  registry: StatusRegistry;
  logger?: FastifyBaseLogger;
  startedAt?: number;
  version?: string;
  bodyLimit?: number;
  requestTimeout?: number;
  connectionTimeout?: number;
  keepAliveTimeout?: number;
}

export function buildApp(options: BuildAppOptions) {
  const { config, registry } = options;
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
      schema: {
        response: {
          200: statusResponseSchema,
        },
      },
    },
    () => {
      const snapshot = registry.snapshot();
      const uptime = Math.max(0, (Date.now() - startedAt) / 1000);
      return {
        overall: snapshot.overall,
        components: snapshot.components,
        version,
        uptime,
      };
    },
  );

  return app;
}
