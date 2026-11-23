import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { isAbsolute } from "node:path";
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
  credentialsFile?: string;
  allowedHosts?: string[];
  mcpAllowedOrigins?: string[];
  mcpUrl?: string;
  runnerProfilesFile?: string;
  runnerSocket?: string;
  notesDir?: string;
  notesRemote?: string;
  notesBranch?: string;
  notesSyncIntervalMs?: number;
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

const notesSyncIntervalSchema = z.preprocess(
  emptyToUndefined,
  z
    .string()
    .trim()
    .regex(/^\d+$/, "must be an integer")
    .transform(Number)
    .pipe(z.int().min(1).max(2_147_483_647))
    .optional(),
);

const allowedOriginsSchema = z.preprocess(
  emptyToUndefined,
  z
    .string()
    .transform((value) => value.split(",").map((origin) => origin.trim()))
    .pipe(
      z.array(
        z
          .string()
          .refine(
            (origin) =>
              /^https?:\/\//.test(origin) &&
              URL.canParse(origin) &&
              new URL(origin).origin === origin,
            "must be an HTTP(S) origin without a path",
          ),
      ),
    )
    .optional(),
);

/** Extracts the hostname from a DNS name, IPv4 or bracketed IPv6 authority. */
export function hostName(authority: string): string | undefined {
  const name = /^([a-z0-9.-]+|\[[a-f0-9:.]+\])(?::[0-9]{1,5})?$/i.exec(
    authority,
  )?.[1];
  return name && URL.canParse(`http://${authority}`)
    ? name.toLowerCase()
    : undefined;
}

const allowedHostsSchema = z.preprocess(
  emptyToUndefined,
  z
    .string()
    .transform((value) =>
      value.split(",").map((entry) => entry.trim().toLowerCase()),
    )
    .pipe(
      z.array(
        z
          .string()
          .refine(
            (entry) => hostName(entry) !== undefined,
            "must be a hostname or IP address with an optional port",
          ),
      ),
    )
    .optional(),
);

const maxWebhookSecretBytes = 8192;

function readWebhookUrlFile(
  envVar: "SB_NTFY_URL_FILE" | "SB_DISCORD_WEBHOOK_URL_FILE",
  filePath: string,
  issues: string[],
): string | undefined {
  let fd: number;
  try {
    fd = openSync(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    issues.push(
      code === "EISDIR"
        ? `  - ${envVar}: must be a regular file`
        : `  - ${envVar}: could not read file`,
    );
    return undefined;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) {
      issues.push(`  - ${envVar}: must be a regular file`);
      return undefined;
    }
    if (info.size > maxWebhookSecretBytes) {
      issues.push(`  - ${envVar}: file is too large`);
      return undefined;
    }
    const buffer = Buffer.allocUnsafe(maxWebhookSecretBytes + 1);
    let total = 0;
    for (;;) {
      const bytesRead = readSync(
        fd,
        buffer,
        total,
        buffer.length - total,
        null,
      );
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxWebhookSecretBytes) {
        issues.push(`  - ${envVar}: file is too large`);
        return undefined;
      }
    }
    const trimmed = buffer.subarray(0, total).toString("utf8").trim();
    const parsed = httpUrlSchema.safeParse(trimmed);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        issues.push(`  - ${envVar}: ${issue.message}`);
      }
      return undefined;
    }
    return parsed.data;
  } catch {
    issues.push(`  - ${envVar}: could not read file`);
    return undefined;
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Ignore close errors after read completion or failure.
    }
  }
}

const envSchema = z.object({
  SB_HOST: optionalTrimmedString,
  SB_PORT: portSchema,
  SB_DATA_DIR: optionalTrimmedString,
  SB_CREDENTIALS_FILE: optionalTrimmedString,
  SB_ALLOWED_HOSTS: allowedHostsSchema,
  SB_MCP_ALLOWED_ORIGINS: allowedOriginsSchema,
  SB_MCP_URL: httpUrlSchema.refine((value) => {
    if (value === undefined || !URL.canParse(value)) return true;
    const url = new URL(value);
    return url.pathname === "/mcp" && !url.search && !url.hash;
  }, "must point to /mcp without query parameters or a fragment"),
  SB_RUNNER_PROFILES_FILE: optionalTrimmedString,
  SB_RUNNER_SOCKET: optionalTrimmedString.refine(
    (value) => value === undefined || isAbsolute(value),
    "must be an absolute path",
  ),
  SB_NOTES_DIR: optionalTrimmedString,
  SB_NOTES_REMOTE: optionalTrimmedString,
  SB_NOTES_BRANCH: optionalTrimmedString,
  SB_NOTES_SYNC_INTERVAL_MS: notesSyncIntervalSchema,
  SB_NTFY_URL: httpUrlSchema,
  SB_NTFY_URL_FILE: optionalTrimmedString,
  SB_DISCORD_WEBHOOK_URL: httpUrlSchema,
  SB_DISCORD_WEBHOOK_URL_FILE: optionalTrimmedString,
  SB_LOG_LEVEL: logLevelSchema,
});

function resolveWebhookUrl(
  urlVar: "SB_NTFY_URL" | "SB_DISCORD_WEBHOOK_URL",
  fileVar: "SB_NTFY_URL_FILE" | "SB_DISCORD_WEBHOOK_URL_FILE",
  rawUrl: string | undefined,
  parsedUrl: string | undefined,
  filePath: string | undefined,
  issues: string[],
): string | undefined {
  const hasRawUrl = rawUrl !== undefined && rawUrl.trim() !== "";
  if (hasRawUrl && filePath !== undefined) {
    issues.push(`  - ${fileVar}: must not be set together with ${urlVar}`);
    return undefined;
  }
  if (filePath !== undefined) {
    return readWebhookUrlFile(fileVar, filePath, issues);
  }
  return parsedUrl;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const result = envSchema.safeParse(env);
  const issues: string[] = [];

  if (!result.success) {
    for (const issue of result.error.issues) {
      const key = issue.path.join(".") || "config";
      issues.push(`  - ${key}: ${issue.message}`);
    }
  }

  const parsed = result.success ? result.data : undefined;
  const ntfyFile = parsed
    ? parsed.SB_NTFY_URL_FILE
    : optionalTrimmedString.safeParse(env.SB_NTFY_URL_FILE).data;
  const discordFile = parsed
    ? parsed.SB_DISCORD_WEBHOOK_URL_FILE
    : optionalTrimmedString.safeParse(env.SB_DISCORD_WEBHOOK_URL_FILE).data;

  const ntfyUrl = resolveWebhookUrl(
    "SB_NTFY_URL",
    "SB_NTFY_URL_FILE",
    env.SB_NTFY_URL,
    parsed?.SB_NTFY_URL,
    ntfyFile,
    issues,
  );
  const discordWebhookUrl = resolveWebhookUrl(
    "SB_DISCORD_WEBHOOK_URL",
    "SB_DISCORD_WEBHOOK_URL_FILE",
    env.SB_DISCORD_WEBHOOK_URL,
    parsed?.SB_DISCORD_WEBHOOK_URL,
    discordFile,
    issues,
  );

  if (!parsed || issues.length > 0) {
    throw new ConfigError(`Invalid configuration:\n${issues.join("\n")}`);
  }

  const config: ServerConfig = {
    host: parsed.SB_HOST ?? "127.0.0.1",
    port: parsed.SB_PORT ?? 8787,
    dataDir: parsed.SB_DATA_DIR ?? "./data",
    logLevel: parsed.SB_LOG_LEVEL ?? "info",
    ...(parsed.SB_CREDENTIALS_FILE && {
      credentialsFile: parsed.SB_CREDENTIALS_FILE,
    }),
    ...(parsed.SB_ALLOWED_HOSTS && { allowedHosts: parsed.SB_ALLOWED_HOSTS }),
    ...(parsed.SB_MCP_ALLOWED_ORIGINS && {
      mcpAllowedOrigins: parsed.SB_MCP_ALLOWED_ORIGINS,
    }),
    ...(parsed.SB_MCP_URL && { mcpUrl: parsed.SB_MCP_URL }),
    ...(parsed.SB_RUNNER_SOCKET && { runnerSocket: parsed.SB_RUNNER_SOCKET }),
    ...(parsed.SB_RUNNER_PROFILES_FILE && {
      runnerProfilesFile: parsed.SB_RUNNER_PROFILES_FILE,
    }),
    ...(parsed.SB_NOTES_DIR && { notesDir: parsed.SB_NOTES_DIR }),
    ...(parsed.SB_NOTES_REMOTE && { notesRemote: parsed.SB_NOTES_REMOTE }),
    ...(parsed.SB_NOTES_BRANCH && { notesBranch: parsed.SB_NOTES_BRANCH }),
    ...(parsed.SB_NOTES_SYNC_INTERVAL_MS && {
      notesSyncIntervalMs: parsed.SB_NOTES_SYNC_INTERVAL_MS,
    }),
  };

  if (ntfyUrl !== undefined) {
    config.ntfyUrl = ntfyUrl;
  }
  if (discordWebhookUrl !== undefined) {
    config.discordWebhookUrl = discordWebhookUrl;
  }

  return config;
}
