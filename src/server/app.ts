import Fastify, { type FastifyBaseLogger } from "fastify";
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "fastify-type-provider-zod";
import pino from "pino";
import { z } from "zod";
import { VERSION } from "../index.js";
import type { ServerConfig } from "./config.js";
import type { StatusRegistry } from "./status.js";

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
  logger?: FastifyBaseLogger;
  startedAt?: number;
  version?: string;
}

export function buildApp(options: BuildAppOptions) {
  const { config, registry } = options;
  const startedAt = options.startedAt ?? Date.now();
  const version = options.version ?? VERSION;
  const loggerInstance = options.logger ?? pino({ level: config.logLevel });

  const app = Fastify({
    loggerInstance,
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
