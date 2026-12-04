/**
 * A full-text index of the notes in SQLite FTS5, ranked with BM25. It is
 * derived data (ADR-0001): the checkout is the source of truth and the table
 * is dropped and rebuilt at boot, so deleting it loses nothing and a schema
 * change needs no migration.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Database } from "../data/db.js";
import type { NotesGit } from "./git.js";
import {
  InvalidNotePathError,
  isMissing,
  listNotes,
  normalizeNotePath,
  noteFilename,
} from "./paths.js";

const table = "notes_fts";

export interface IndexMatch {
  path: string;
  content: string;
}

/**
 * Turns free text into an FTS5 query that cannot use the query syntax: each
 * word becomes a quoted prefix term, and all of them must match. Returns
 * null when the text has no words.
 */
export function ftsQuery(text: string): string | null {
  const words = text.match(/[\p{L}\p{N}]+/gu);
  if (!words) return null;
  return words.map((word) => `"${word}"*`).join(" ");
}

export interface NotesSearchIndexOptions {
  db: Database;
  root: string;
  git: NotesGit;
  /** Called when the index becomes usable (true) or falls back (false). */
  onHealthChange?: (healthy: boolean) => unknown;
}

/**
 * Keeps the index at the checkout's HEAD. The store calls `refresh` under
 * its lock whenever HEAD may have moved (boot, write, sync), with a clean
 * checkout, so the files on disk are the committed notes.
 */
export class NotesSearchIndex {
  readonly #client: Database["$client"];
  readonly #root: string;
  readonly #git: NotesGit;
  readonly #onHealthChange: NotesSearchIndexOptions["onHealthChange"];
  /** The commit the index reflects; null until built, or after a failure. */
  #indexedOid: string | null = null;
  #healthy: boolean | undefined;

  constructor(options: NotesSearchIndexOptions) {
    this.#client = options.db.$client;
    this.#root = options.root;
    this.#git = options.git;
    this.#onHealthChange = options.onHealthChange;
  }

  /** Whether `search` can answer; otherwise the store scans the files. */
  get ready(): boolean {
    return this.#indexedOid !== null;
  }

  /**
   * Brings the index to HEAD: a full rebuild the first time, then only the
   * notes Git reports as changed. Never throws; a failure leaves the index
   * unready, so search falls back to scanning and the next call rebuilds.
   */
  async refresh(): Promise<void> {
    try {
      const head = await this.#git.head();
      if (head === this.#indexedOid) return;
      if (this.#indexedOid === null) {
        await this.#rebuild();
      } else {
        await this.#update(this.#indexedOid, head);
      }
      this.#indexedOid = head;
      this.#setHealthy(true);
    } catch {
      this.#indexedOid = null;
      this.#setHealthy(false);
    }
  }

  /**
   * Notes matching `text`, best BM25 score first. Iterates lazily, so the
   * caller can filter by visibility and stop at its limit.
   */
  *search(text: string): Generator<IndexMatch> {
    const query = ftsQuery(text);
    if (query === null || !this.ready) return;
    yield* this.#client
      .prepare(
        `SELECT path, content FROM ${table} WHERE ${table} MATCH ? ORDER BY bm25(${table}), path`,
      )
      .iterate(query) as Iterable<IndexMatch>;
  }

  async #rebuild(): Promise<void> {
    const notes: [string, string][] = [];
    for (const path of await listNotes(this.#root, "")) {
      notes.push([path, await readFile(join(this.#root, path), "utf8")]);
    }
    const client = this.#client;
    client.transaction(() => {
      // Recreated every time, so a changed definition applies at next boot.
      client.exec(`DROP TABLE IF EXISTS ${table}`);
      // remove_diacritics: "decision" also finds "decisión".
      client.exec(
        `CREATE VIRTUAL TABLE ${table} USING fts5(path UNINDEXED, content, tokenize = 'unicode61 remove_diacritics 2')`,
      );
      const insert = client.prepare(
        `INSERT INTO ${table} (path, content) VALUES (?, ?)`,
      );
      for (const note of notes) insert.run(...note);
    })();
  }

  async #update(from: string, to: string): Promise<void> {
    const output = await this.#git.run([
      "diff",
      "--name-only",
      "--no-renames",
      "-z",
      from,
      to,
    ]);
    const changes: [string, string | null][] = [];
    for (const path of output.split("\0").filter(Boolean)) {
      changes.push([path, await this.#content(path)]);
    }
    const client = this.#client;
    const remove = client.prepare(`DELETE FROM ${table} WHERE path = ?`);
    const insert = client.prepare(
      `INSERT INTO ${table} (path, content) VALUES (?, ?)`,
    );
    client.transaction(() => {
      for (const [path, content] of changes) {
        remove.run(path);
        if (content !== null) insert.run(path, content);
      }
    })();
  }

  /** The note's text, or null when it is gone or is not a note the store serves. */
  async #content(path: string): Promise<string | null> {
    try {
      if (normalizeNotePath(path) !== path) return null;
      return await readFile(await noteFilename(this.#root, path), "utf8");
    } catch (error) {
      if (isMissing(error) || error instanceof InvalidNotePathError)
        return null;
      throw error;
    }
  }

  #setHealthy(healthy: boolean): void {
    if (this.#healthy === healthy) return;
    this.#healthy = healthy;
    try {
      void Promise.resolve(this.#onHealthChange?.(healthy)).catch(() => {});
    } catch {
      // An observer failure must not break notes writes.
    }
  }
}
