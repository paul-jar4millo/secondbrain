import { createHash, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { ConfigError } from "../config.js";
import type { GitIdentity, NoteFilter } from "../notes/index.js";
import { isSafeSegment } from "../notes/paths.js";

const coreScopes = [
  "notes:read",
  "notes:write",
  "tasks:read",
  "tasks:write",
  "projects:read",
  "projects:write",
  "status:read",
  "notes:sync",
] as const;

export const scopes = [
  ...coreScopes,
  "finance:read",
  "finance:write",
  "checkin:write",
  "memory:propose",
  "memory:approve",
] as const;

/**
 * Scopes only the owner may hold. `checkin:write` records the weekly score
 * that measures the agents, so an agent holding it could grade itself.
 * `memory:approve` decides proposals: an agent holding it could approve its
 * own (#62 design rule 1).
 */
const ownerOnlyScopes = [
  "notes:sync",
  "checkin:write",
  "memory:approve",
] as const;

/**
 * Scopes the owner gets without listing them: the ones that existed before
 * rosters had to list them, so older owner rosters keep working. Frozen on
 * purpose. A new scope, such as an approval scope, is granted only when the
 * owner's roster lists it, so it can never reach an agent that was given the
 * owner token by accident (audit F3).
 */
export const ownerImplicitScopes: readonly Scope[] = Object.freeze([
  "finance:read",
  "finance:write",
] as const);

/**
 * Scopes of the removed server-run agents (ADR-0011). A roster may still list
 * them for one release; they are ignored and reported so the operator can
 * delete them. Drop this list at v0.1.0.
 */
const retiredScopes = ["delegate:run", "runs:read"] as const;

export type Scope = (typeof scopes)[number];
/** The one person the instance belongs to (ADR-0013); ADR-0017 makes this an explicit flag. */
export function isOwner(credential: Pick<Credential, "roleId">): boolean {
  return credential.roleId === "owner";
}

export interface Credential {
  readonly roleId: string;
  readonly scopes: ReadonlySet<Scope>;
  readonly gitAuthor: Readonly<GitIdentity>;
  /** Whether this credential may see a note path (ADR-0012). */
  readonly notesVisible: NoteFilter;
  /**
   * Visible paths this credential may change only through a proposal the
   * owner approves (ADR-0012 `propose`). Absent: no such paths.
   */
  readonly notesProposeOnly?: NoteFilter;
}

/**
 * A vault path prefix, matched by whole segments and case-insensitively:
 * `02-domains/health` covers `02-domains/health/x.md` and
 * `02-domains/HEALTH/x.md`, but not `02-domains/healthcare/x.md`.
 */
const notePrefix = z
  .string()
  .max(512)
  .transform((value) => value.replaceAll("\\", "/").replace(/\/+$/, ""))
  .refine(
    (value) =>
      value !== "" &&
      !value.startsWith("/") &&
      value
        .split("/")
        .every(
          (segment) =>
            isSafeSegment(segment) && segment !== "." && segment !== "",
        ),
    "must be a relative folder or note path inside the notes checkout",
  )
  .transform((value) => value.toLowerCase());

function matchesPrefix(path: string, prefix: string): boolean {
  const lower = path.toLowerCase();
  return lower === prefix || lower.startsWith(`${prefix}/`);
}

function noteFilter(
  include: readonly string[],
  exclude: readonly string[],
): NoteFilter {
  if (include.length === 0 && exclude.length === 0) return () => true;
  return (path) =>
    (include.length === 0 ||
      include.some((prefix) => matchesPrefix(path, prefix))) &&
    !exclude.some((prefix) => matchesPrefix(path, prefix));
}

const bearerToken = /^[A-Za-z0-9._~+/-]+=*$/;
const identity = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .regex(/^[^\p{Cc}<>]+$/u),
  email: z.email().max(254),
});
const roster = z
  .array(
    z
      .strictObject({
        roleId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
        scopes: z.array(z.enum([...scopes, ...retiredScopes])),
        gitAuthor: identity,
        notesInclude: z.array(notePrefix).max(100).optional(),
        notesExclude: z.array(notePrefix).max(100).optional(),
        notesPropose: z.array(notePrefix).max(100).optional(),
        token: z
          .string()
          .min(32, "must have at least 32 characters")
          .max(512)
          .regex(bearerToken, "must use Bearer token characters")
          .optional(),
        tokenSha256: z
          .string()
          .regex(/^[0-9a-f]{64}$/i, "must be 64 hex characters")
          .optional(),
      })
      .refine(
        ({ token, tokenSha256 }) =>
          (token === undefined) !== (tokenSha256 === undefined),
        {
          message: "provide exactly one of token or tokenSha256",
        },
      ),
  )
  .min(1, "must include at least one credential");

function digest(token: string): Buffer {
  return createHash("sha256").update(token).digest();
}

export interface CredentialOptions {
  /**
   * Scopes of disabled modules (ADR-0016). A roster may list them; they are
   * granted to no one and reported, so turning a module off needs no roster
   * edit.
   */
  disabledScopes?: ReadonlySet<Scope>;
}

export function parseCredentials(
  input: unknown,
  { disabledScopes = new Set() }: CredentialOptions = {},
) {
  const parsed = roster.safeParse(input);
  if (!parsed.success) {
    const details = parsed.error.issues.map((issue) => {
      const field = issue.path.join(".");
      // Unknown field names in a secret file may contain secrets.
      const message =
        issue.code === "unrecognized_keys"
          ? "unexpected fields"
          : issue.message;
      return field ? `${field}: ${message}` : message;
    });
    throw new ConfigError(
      `Invalid SB_MCP_CREDENTIALS_FILE: ${details.join("; ")}`,
    );
  }
  const roleIds = new Set<string>();
  const digests = new Set<string>();
  const ignoredScopes = new Set<string>();
  const unusedScopes = new Set<Scope>();
  const entries: { credential: Credential; hash: Buffer }[] = [];
  for (const {
    roleId,
    scopes: allowed,
    gitAuthor,
    token,
    tokenSha256,
    notesInclude = [],
    notesExclude = [],
    notesPropose = [],
  } of parsed.data) {
    const hash =
      token === undefined
        ? Buffer.from(tokenSha256 ?? "", "hex")
        : digest(token);
    const key = hash.toString("hex");
    if (digests.has(key)) {
      throw new ConfigError(
        "Invalid SB_MCP_CREDENTIALS_FILE: duplicate bearer token",
      );
    }
    if (roleIds.has(roleId)) {
      throw new ConfigError(
        "Invalid SB_MCP_CREDENTIALS_FILE: duplicate role ID",
      );
    }
    const allowedScopes = new Set<Scope>();
    for (const scope of allowed) {
      if ((retiredScopes as readonly string[]).includes(scope)) {
        ignoredScopes.add(scope);
      } else if (disabledScopes.has(scope as Scope)) {
        unusedScopes.add(scope as Scope);
      } else {
        allowedScopes.add(scope as Scope);
      }
    }
    const reserved = ownerOnlyScopes.find((scope) => allowedScopes.has(scope));
    if (roleId !== "owner" && reserved) {
      throw new ConfigError(
        `Invalid SB_MCP_CREDENTIALS_FILE: ${reserved} is reserved for the owner credential`,
      );
    }
    if (roleId === "owner") {
      if (
        notesInclude.length > 0 ||
        notesExclude.length > 0 ||
        notesPropose.length > 0
      ) {
        throw new ConfigError(
          "Invalid SB_MCP_CREDENTIALS_FILE: the owner credential cannot have note path rules",
        );
      }
      if (
        coreScopes.some(
          (scope) => !allowedScopes.has(scope) && !disabledScopes.has(scope),
        )
      ) {
        throw new ConfigError(
          "Invalid SB_MCP_CREDENTIALS_FILE: owner credential requires all core scopes",
        );
      }
      for (const scope of ownerImplicitScopes) {
        if (!disabledScopes.has(scope)) allowedScopes.add(scope);
      }
    }
    digests.add(key);
    roleIds.add(roleId);
    entries.push({
      credential: {
        roleId,
        scopes: allowedScopes,
        gitAuthor,
        notesVisible: noteFilter(notesInclude, notesExclude),
        ...(notesPropose.length > 0 && {
          notesProposeOnly: (path: string) =>
            notesPropose.some((prefix) => matchesPrefix(path, prefix)),
        }),
      },
      hash,
    });
  }

  return {
    /** Retired scopes found in the roster, which grant nothing. */
    ignoredScopes: [...ignoredScopes].sort(),
    /** Scopes in the roster that belong to disabled modules. */
    disabledScopes: [...unusedScopes].sort(),
    authenticate(authorization: string | undefined): Credential | undefined {
      const token = authorization?.match(/^Bearer ([^ ]{32,512})$/i)?.[1];
      if (!token || !bearerToken.test(token)) return undefined;
      const hash = digest(token);
      let credential: Credential | undefined;
      for (const entry of entries) {
        if (timingSafeEqual(hash, entry.hash)) credential = entry.credential;
      }
      return credential;
    },
  };
}

export type Credentials = ReturnType<typeof parseCredentials>;

export async function loadCredentials(
  filename: string,
  options?: CredentialOptions,
): Promise<Credentials> {
  let file: string;
  try {
    file = await readFile(filename, "utf8");
  } catch {
    throw new ConfigError("Could not read SB_MCP_CREDENTIALS_FILE");
  }
  let rows: unknown;
  try {
    rows = JSON.parse(file);
  } catch {
    throw new ConfigError("SB_MCP_CREDENTIALS_FILE must contain valid JSON");
  }
  return parseCredentials(rows, options);
}
