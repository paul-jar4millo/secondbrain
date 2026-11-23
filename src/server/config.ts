import { z } from "zod";

export const LOG_LEVELS = [
  "fatal",
  "error",
  "warn",
  "info",
  "debug",
  "trace",
  "silent",
] as const;

export type LogLevel = (typeof LOG_LEVELS)[number];

export interface ServerConfig {
  host: string;
  port: number;
  dataDir: string;
  ntfyUrl?: string;
  discordWebhookUrl?: string;
  logLevel: LogLevel;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

function emptyToUndefined(value: unknown): unknown {
  if (typeof value === "string" && value.trim() === "") {
    return undefined;
  }
  return value;
}

const optionalTrimmedString = z.preprocess(
  emptyToUndefined,
  z.string().trim().min(1).optional(),
);

const httpUrlSchema = z.preprocess(
  emptyToUndefined,
  z
    .url({
      protocol: /^https?$/,
      error: "must be a valid http:// or https:// URL",
    })
    .refine((value) => {
      if (!URL.canParse(value)) return true;
      const url = new URL(value);
      return url.username === "" && url.password === "";
    }, "must not contain a user name or password")
    .optional(),
);

const portSchema = z.preprocess(
  emptyToUndefined,
  z
    .string()
    .trim()
    .regex(/^\d+$/, "must be an integer between 1 and 65535")
    .transform((value) => Number.parseInt(value, 10))
    .pipe(
      z
        .number()
        .int()
        .min(1, "must be an integer between 1 and 65535")
        .max(65535, "must be an integer between 1 and 65535"),
    )
    .optional(),
);

const logLevelSchema = z.preprocess(
  emptyToUndefined,
  z
    .enum(LOG_LEVELS, {
      error: `must be one of: ${LOG_LEVELS.join(", ")}`,
    })
    .optional(),
);

const envSchema = z.object({
  SB_HOST: optionalTrimmedString,
  SB_PORT: portSchema,
  SB_DATA_DIR: optionalTrimmedString,
  SB_NTFY_URL: httpUrlSchema,
  SB_DISCORD_WEBHOOK_URL: httpUrlSchema,
  SB_LOG_LEVEL: logLevelSchema,
});

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const result = envSchema.safeParse({
    SB_HOST: env.SB_HOST,
    SB_PORT: env.SB_PORT,
    SB_DATA_DIR: env.SB_DATA_DIR,
    SB_NTFY_URL: env.SB_NTFY_URL,
    SB_DISCORD_WEBHOOK_URL: env.SB_DISCORD_WEBHOOK_URL,
    SB_LOG_LEVEL: env.SB_LOG_LEVEL,
  });

  if (!result.success) {
    const details = result.error.issues
      .map((issue) => {
        const key = issue.path.join(".") || "config";
        return `  - ${key}: ${issue.message}`;
      })
      .join("\n");
    throw new ConfigError(`Invalid configuration:\n${details}`);
  }

  const parsed = result.data;
  const config: ServerConfig = {
    host: parsed.SB_HOST ?? "127.0.0.1",
    port: parsed.SB_PORT ?? 8787,
    dataDir: parsed.SB_DATA_DIR ?? "./data",
    logLevel: parsed.SB_LOG_LEVEL ?? "info",
  };

  if (parsed.SB_NTFY_URL !== undefined) {
    config.ntfyUrl = parsed.SB_NTFY_URL;
  }
  if (parsed.SB_DISCORD_WEBHOOK_URL !== undefined) {
    config.discordWebhookUrl = parsed.SB_DISCORD_WEBHOOK_URL;
  }

  return config;
}
