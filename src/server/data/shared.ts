import { z } from "zod";

export class DataError extends Error {
  readonly code:
    | "NOT_FOUND"
    | "FORBIDDEN"
    | "CONFLICT"
    | "VALIDATION_ERROR"
    | "BUSY"
    | "UNAVAILABLE";
  readonly expose: boolean;

  constructor(
    code: DataError["code"],
    message: string,
    options?: { expose?: boolean },
  ) {
    super(message);
    this.name = "DataError";
    this.code = code;
    this.expose = options?.expose ?? true;
  }
}

export const idSchema = z.int().positive();
export const getByIdSchema = z.strictObject({ id: idSchema });
export const titleSchema = z
  .string()
  .refine(
    (title) =>
      title.trim().length > 0 &&
      !title.includes("\0") &&
      [...title].length <= 500,
    "Title must be nonblank and contain at most 500 characters with no null character",
  );
export const pagingShape = {
  cursor: z.string().min(1).max(256).optional(),
  limit: z.int().min(1).max(100).default(50),
};

export function hasDefinedFields(patch: Record<string, unknown>) {
  return Object.values(patch).some((value) => value !== undefined);
}

export function parseInput<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new DataError("VALIDATION_ERROR", z.prettifyError(parsed.error), {
      expose: false,
    });
  }
  return parsed.data;
}

export type Page<T> = { items: T[]; nextCursor: string | null };

// A cursor is base64url JSON: `[scope, ...position]`. The scope names the list
// and its filters, so a cursor from one list is refused by another.
export function encodeCursor(scope: string, ...position: unknown[]) {
  return Buffer.from(JSON.stringify([scope, ...position])).toString(
    "base64url",
  );
}

/** Decodes a cursor for `scope`, returning its position parts. */
export function decodeCursorParts<T extends unknown[]>(
  cursor: string | undefined,
  scope: string,
  position: z.ZodType<T>,
): T | undefined {
  if (cursor === undefined) return undefined;
  try {
    const bytes = Buffer.from(cursor, "base64url");
    if (bytes.toString("base64url") === cursor) {
      const parts: unknown = JSON.parse(bytes.toString("utf8"));
      if (Array.isArray(parts) && parts[0] === scope) {
        const parsed = position.safeParse(parts.slice(1));
        if (parsed.success) return parsed.data;
      }
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  throw new DataError(
    "VALIDATION_ERROR",
    "Cursor must match the requested list and filters",
  );
}

export type CursorPosition = { id: number; sortKey: string };

// Table lists page by the last ID and, when sorted by another column first,
// that column's value on the last row.
const byId = z.tuple([idSchema]);
const byKeyThenId = z.tuple([idSchema, z.string()]);

export function decodeCursor(
  cursor: string | undefined,
  scope: string,
  keyed = false,
): CursorPosition | undefined {
  const position = keyed
    ? decodeCursorParts(cursor, scope, byKeyThenId)
    : decodeCursorParts(cursor, scope, byId);
  return position && { id: position[0], sortKey: position[1] ?? "" };
}

export function makePage<T extends { id: number }>(
  rows: T[],
  limit: number,
  scope: string,
  sortKey?: (row: T) => string,
): Page<T> {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  const nextCursor =
    last && rows.length > limit
      ? encodeCursor(scope, last.id, ...(sortKey ? [sortKey(last)] : []))
      : null;
  return { items, nextCursor };
}
