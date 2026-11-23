import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { z } from "zod";
import type { Credentials } from "../server/auth/credentials.js";
import { ConfigError } from "../server/config.js";
import type { LaunchTarget } from "./launcher.js";

const roleId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
const path = z.string().min(1).max(4096).refine(isAbsolute);
const common = {
  cwd: path,
  agentRef: z
    .string()
    .regex(/^(?:@[\w.-]+\/)?[\w.-]+@\d[\w.+-]{0,63}$/)
    .max(160),
  tokenFile: path,
  model: z.string().min(1).max(128).optional(),
  permission: z.enum(["allow", "reject"]).default("reject"),
};
// A local profile names the command the server starts itself. A sandboxed
// profile names a provider the agents worker maps to its approved executable.
const profile = z.union([
  z.strictObject({
    ...common,
    agentCommand: z.string().min(1).max(4096),
    args: z.array(z.string().max(4096)).max(32).default([]),
  }),
  z.strictObject({ ...common, provider: roleId }),
]);

export type RunnerProfile = LaunchTarget & {
  cwd: string;
  agentRef: string;
  model?: string;
  permission: "allow" | "reject";
  token: string;
};

export async function loadRunnerProfiles(
  filename: string | undefined,
  credentials: Credentials,
  { sandboxed = false }: { sandboxed?: boolean } = {},
) {
  const profiles = new Map<string, RunnerProfile>();
  if (!filename) return profiles;
  let source: unknown;
  try {
    source = JSON.parse(await readFile(filename, "utf8"));
  } catch {
    throw new ConfigError("SB_RUNNER_PROFILES_FILE must be readable JSON");
  }
  const parsed = z.record(roleId, profile).safeParse(source);
  if (!parsed.success)
    throw new ConfigError(
      "SB_RUNNER_PROFILES_FILE contains an invalid launch profile",
    );
  for (const [role, { tokenFile, ...fields }] of Object.entries(parsed.data)) {
    if (role === "owner")
      throw new ConfigError(
        "The owner credential cannot be used by a runner profile",
      );
    if (sandboxed !== "provider" in fields)
      throw new ConfigError(
        sandboxed
          ? `Runner role ${role} needs a provider instead of an agentCommand when SB_RUNNER_SOCKET is set`
          : `Runner role ${role} needs an agentCommand unless SB_RUNNER_SOCKET is set`,
      );
    let token: string;
    try {
      token = (await readFile(tokenFile, "utf8")).trim();
    } catch {
      throw new ConfigError(
        `Could not read the MCP token file for runner role ${role}`,
      );
    }
    if (credentials.authenticate(`Bearer ${token}`)?.roleId !== role) {
      throw new ConfigError(
        `The MCP token for runner role ${role} must match that role's server credential`,
      );
    }
    profiles.set(role, { ...fields, token });
  }
  return profiles;
}
