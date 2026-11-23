import { fileURLToPath } from "node:url";
import SQLite from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";

const defaultMigrationsFolder = fileURLToPath(
  new URL("../../../drizzle/", import.meta.url),
);

export function openDatabase(
  path: string,
  { migrationsFolder = defaultMigrationsFolder } = {},
) {
  const client = new SQLite(path);
  try {
    client.pragma("busy_timeout = 5000");
    client.pragma("journal_mode = WAL");
    const db = drizzle(client);
    // Migrations rebuild tables to change CHECK constraints. They run in one
    // transaction, where the PRAGMA inside them has no effect, so foreign keys
    // stay off here and are checked afterwards, as SQLite documents for
    // table rebuilds.
    client.pragma("foreign_keys = OFF");
    migrate(db, { migrationsFolder });
    const violations = client.pragma("foreign_key_check") as unknown[];
    if (violations.length > 0) {
      throw new Error(
        `The database has ${violations.length} foreign key violations after migrating`,
      );
    }
    client.pragma("foreign_keys = ON");
    return db;
  } catch (error) {
    client.close();
    throw error;
  }
}

export type Database = ReturnType<typeof openDatabase>;

/**
 * Returns a status code such as `sqlite_busy` for a SQLite failure, or
 * undefined for other errors. SQLite codes are fixed names without data.
 */
export function sqliteFailureCode(error: unknown): string | undefined {
  if (!(error instanceof Error) || !("code" in error)) return undefined;
  const { code } = error;
  if (typeof code !== "string" || !/^SQLITE_[A-Z_]{1,50}$/.test(code))
    return undefined;
  return code.toLowerCase();
}
