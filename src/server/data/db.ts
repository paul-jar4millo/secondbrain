import { fileURLToPath } from "node:url";
import SQLite from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";

const migrationsFolder = fileURLToPath(
  new URL("../../../drizzle/", import.meta.url),
);

export function openDatabase(path: string) {
  const client = new SQLite(path);
  try {
    client.pragma("busy_timeout = 5000");
    client.pragma("foreign_keys = ON");
    client.pragma("journal_mode = WAL");
    const db = drizzle(client);
    migrate(db, { migrationsFolder });
    return db;
  } catch (error) {
    client.close();
    throw error;
  }
}

export type Database = ReturnType<typeof openDatabase>;
