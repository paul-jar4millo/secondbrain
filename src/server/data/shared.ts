import { z } from "zod";

export class DataError extends Error {
  readonly code:
    | "NOT_FOUND"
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

// A cursor records the list it belongs to, the last ID and, for lists sorted
// by another column first, that column's value on the last row.
const cursorSchema = z.union([
  z.tuple([z.string(), idSchema]),
  z.tuple([z.string(), idSchema, z.string()]),
]);

export type CursorPosition = { id: number; sortKey: string };

export function decodeCursor(
  cursor: string | undefined,
  scope: string,
  keyed = false,
): CursorPosition | undefined {
  if (cursor === undefined) return undefined;
  try {
    const bytes = Buffer.from(cursor, "base64url");
    if (bytes.toString("base64url") === cursor) {
      const parsed = cursorSchema.safeParse(JSON.parse(bytes.toString("utf8")));
      if (
        parsed.success &&
        parsed.data[0] === scope &&
        (parsed.data.length === 3) === keyed
      ) {
        return { id: parsed.data[1], sortKey: parsed.data[2] ?? "" };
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

export function makePage<T extends { id: number }>(
  rows: T[],
  limit: number,
  scope: string,
  sortKey?: (row: T) => string,
): Page<T> {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  const position = last && [
    scope,
    last.id,
    ...(sortKey ? [sortKey(last)] : []),
  ];
  const nextCursor =
    position && rows.length > limit
      ? Buffer.from(JSON.stringify(position)).toString("base64url")
      : null;
  return { items, nextCursor };
}

export function encodeCursor(scope: string, position: number) {
  return Buffer.from(JSON.stringify([scope, position])).toString("base64url");
}
