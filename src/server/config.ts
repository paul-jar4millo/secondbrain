import { readFileSync } from "node:fs";
import { z } from "zod";
import { type ModuleId, parseModuleList } from "../modules/ids.js";
import type { GitIdentity, GitRemote } from "./notes/index.js";
import { canonicalTimeZone } from "./timezone.js";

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

export const DEFAULT_NOTES_BRANCH = "main";
export const DEFAULT_NOTES_SYNC_INTERVAL_MS = 60_000;
export const DEFAULT_GIT_COMMITTER: GitIdentity = {
  name: "SecondBrain",
  email: "secondbrain@local",
};

export interface NotesConfig {
  dir: string;
  committer: GitIdentity;
  remote?: GitRemote;
  syncIntervalMs: number;
}

export interface ServerConfig {
  host: string;
  credentialsFile?: string;
  allowedHosts?: string[];
  mcpAllowedOrigins?: string[];
  port: number;
  dataDir: string;
  notes?: NotesConfig;
  logLevel: LogLevel;
  /** IANA time zone that defines a "day" for the usage metric. */
  timeZone: string;
  /** Pending proposals one role may have (#137). */
  maxPendingProposals: number;
  /** Enabled modules, core included (ADR-0016). Unset enables every module. */
  modules?: readonly ModuleId[];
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

const syncIntervalSchema = z.preprocess(
  emptyToUndefined,
  z
    .string()
    .trim()
    .regex(/^\d+$/, "must be an integer between 1 and 2147483647")
    .transform((value) => Number.parseInt(value, 10))
    .pipe(
      z
        .number()
        .int()
        .min(1, "must be an integer between 1 and 2147483647")
        .max(2_147_483_647, "must be an integer between 1 and 2147483647"),
    )
    .optional(),
);

/**
 * Default for `SB_PROPOSALS_MAX_PENDING`: the most pending proposals one
 * role may have, so an agent cannot bury the owner in an inbox they approve
 * without reading (#137, threat model T21).
 */
export const DEFAULT_MAX_PENDING_PROPOSALS = 20;

const maxPendingSchema = z.preprocess(
  emptyToUndefined,
  z
    .string()
    .trim()
    .regex(/^\d+$/, "must be an integer between 1 and 1000")
    .transform((value) => Number.parseInt(value, 10))
    .pipe(
      z
        .number()
        .int()
        .min(1, "must be an integer between 1 and 1000")
        .max(1000, "must be an integer between 1 and 1000"),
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

const gitIdentitySchema = z.strictObject({
  name: z.string().trim().min(1, "must be a non-empty string"),
  email: z.string().trim().min(1, "must be a non-empty string"),
});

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

const timeZoneSchema = z.preprocess(
  emptyToUndefined,
  z
    .string()
    .trim()
    .transform((value, context) => {
      try {
        return canonicalTimeZone(value);
      } catch {
        context.addIssue({
          code: "custom",
          message: "must be an IANA time zone, such as America/Mexico_City",
        });
        return z.NEVER;
      }
    })
    .optional(),
);

const modulesSchema = z.preprocess(
  emptyToUndefined,
  z
    .string()
    .transform((value, context) => {
      try {
        return parseModuleList(value);
      } catch (error) {
        context.addIssue({ code: "custom", message: (error as Error).message });
        return z.NEVER;
      }
    })
    .optional(),
);

const envSchema = z.object({
  SB_HOST: optionalTrimmedString,
  SB_MCP_CREDENTIALS_FILE: optionalTrimmedString,
  SB_ALLOWED_HOSTS: allowedHostsSchema,
  SB_MCP_ALLOWED_ORIGINS: allowedOriginsSchema,
  SB_PORT: portSchema,
  SB_DATA_DIR: optionalTrimmedString,
  SB_NOTES_DIR: optionalTrimmedString,
  SB_NOTES_REMOTE: optionalTrimmedString,
  SB_NOTES_BRANCH: optionalTrimmedString,
  SB_NOTES_SYNC_INTERVAL_MS: syncIntervalSchema,
  SB_LOG_LEVEL: logLevelSchema,
  SB_TIMEZONE: timeZoneSchema,
  SB_MODULES: modulesSchema,
  SB_PROPOSALS_MAX_PENDING: maxPendingSchema,
});

function resolveEnvOrFile(
  env: NodeJS.ProcessEnv,
  varName: string,
  fileVarName: string,
  errors: string[],
): { value: string | undefined; sourceName: string } {
  const rawValue = env[varName]?.trim();
  const rawFile = env[fileVarName]?.trim();
  const hasValue = rawValue !== undefined && rawValue !== "";
  const hasFile = rawFile !== undefined && rawFile !== "";

  if (hasValue && hasFile) {
    errors.push(`  - ${varName}: cannot be set alongside ${fileVarName}`);
    return { value: undefined, sourceName: varName };
  }
  if (hasFile) {
    let contents: string;
    try {
      contents = readFileSync(rawFile, "utf8").trim();
    } catch {
      errors.push(`  - ${fileVarName}: file could not be read`);
      return { value: undefined, sourceName: fileVarName };
    }
    if (contents === "") {
      errors.push(`  - ${fileVarName}: file is empty`);
      return { value: undefined, sourceName: fileVarName };
    }
    return { value: contents, sourceName: fileVarName };
  }
  return { value: hasValue ? rawValue : undefined, sourceName: varName };
}

function loadGitIdentityFile(
  env: NodeJS.ProcessEnv,
  errors: string[],
): GitIdentity | undefined {
  const rawFile = env.SB_GIT_IDENTITY_FILE?.trim();
  if (!rawFile) return undefined;
  let rawJson: string;
  try {
    rawJson = readFileSync(rawFile, "utf8");
  } catch {
    errors.push("  - SB_GIT_IDENTITY_FILE: file could not be read");
    return undefined;
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawJson);
  } catch {
    errors.push("  - SB_GIT_IDENTITY_FILE: must contain valid JSON");
    return undefined;
  }
  const result = gitIdentitySchema.safeParse(parsedJson);
  if (!result.success) {
    errors.push(
      "  - SB_GIT_IDENTITY_FILE: must be a JSON object with non-empty name and email",
    );
    return undefined;
  }
  return result.data;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const preErrors: string[] = [];

  const dataDir = resolveEnvOrFile(
    env,
    "SB_DATA_DIR",
    "SB_DATA_DIR_FILE",
    preErrors,
  );
  const notesDir = resolveEnvOrFile(
    env,
    "SB_NOTES_DIR",
    "SB_NOTES_DIR_FILE",
    preErrors,
  );
  const gitIdentity = loadGitIdentityFile(env, preErrors);

  const sourceNames: Record<string, string> = {
    SB_DATA_DIR: dataDir.sourceName,
    SB_NOTES_DIR: notesDir.sourceName,
  };

  const result = envSchema.safeParse({
    SB_HOST: env.SB_HOST,
    SB_MCP_CREDENTIALS_FILE: env.SB_MCP_CREDENTIALS_FILE,
    SB_ALLOWED_HOSTS: env.SB_ALLOWED_HOSTS,
    SB_MCP_ALLOWED_ORIGINS: env.SB_MCP_ALLOWED_ORIGINS,
    SB_PORT: env.SB_PORT,
    SB_DATA_DIR: dataDir.value,
    SB_NOTES_DIR: notesDir.value,
    SB_NOTES_REMOTE: env.SB_NOTES_REMOTE,
    SB_NOTES_BRANCH: env.SB_NOTES_BRANCH,
    SB_NOTES_SYNC_INTERVAL_MS: env.SB_NOTES_SYNC_INTERVAL_MS,
    SB_LOG_LEVEL: env.SB_LOG_LEVEL,
    SB_TIMEZONE: env.SB_TIMEZONE,
    SB_MODULES: env.SB_MODULES,
    SB_PROPOSALS_MAX_PENDING: env.SB_PROPOSALS_MAX_PENDING,
  });

  const allErrors = [...preErrors];
  if (!result.success) {
    for (const issue of result.error.issues) {
      const rawKey = issue.path.join(".") || "config";
      const key = sourceNames[rawKey] ?? rawKey;
      allErrors.push(`  - ${key}: ${issue.message}`);
    }
  }

  if (allErrors.length > 0 || !result.success) {
    throw new ConfigError(`Invalid configuration:\n${allErrors.join("\n")}`);
  }

  const parsed = result.data;
  const config: ServerConfig = {
    host: parsed.SB_HOST ?? "127.0.0.1",
    port: parsed.SB_PORT ?? 8787,
    dataDir: parsed.SB_DATA_DIR ?? "./data",
    logLevel: parsed.SB_LOG_LEVEL ?? "info",
    timeZone: parsed.SB_TIMEZONE ?? "UTC",
    maxPendingProposals:
      parsed.SB_PROPOSALS_MAX_PENDING ?? DEFAULT_MAX_PENDING_PROPOSALS,
    ...(parsed.SB_MCP_CREDENTIALS_FILE && {
      credentialsFile: parsed.SB_MCP_CREDENTIALS_FILE,
    }),
    ...(parsed.SB_ALLOWED_HOSTS && { allowedHosts: parsed.SB_ALLOWED_HOSTS }),
    ...(parsed.SB_MCP_ALLOWED_ORIGINS && {
      mcpAllowedOrigins: parsed.SB_MCP_ALLOWED_ORIGINS,
    }),
    ...(parsed.SB_MODULES && { modules: parsed.SB_MODULES }),
  };

  if (parsed.SB_NOTES_DIR !== undefined) {
    const notes: NotesConfig = {
      dir: parsed.SB_NOTES_DIR,
      committer: gitIdentity ?? { ...DEFAULT_GIT_COMMITTER },
      syncIntervalMs:
        parsed.SB_NOTES_SYNC_INTERVAL_MS ?? DEFAULT_NOTES_SYNC_INTERVAL_MS,
    };
    if (parsed.SB_NOTES_REMOTE !== undefined) {
      notes.remote = {
        name: parsed.SB_NOTES_REMOTE,
        branch: parsed.SB_NOTES_BRANCH ?? DEFAULT_NOTES_BRANCH,
      };
    }
    config.notes = notes;
  }

  return config;
}
