/** Stores Markdown notes in a Git working copy and synchronizes its branch. */
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  errorMessage,
  type GitIdentity,
  type GitRemote,
  NotesGit,
} from "./git.js";
import {
  isMissing,
  listNotes,
  normalizeNotePath,
  noteFilename,
} from "./paths.js";

export type { GitIdentity, GitRemote } from "./git.js";
export { InvalidNotePathError } from "./paths.js";

export interface Note {
  path: string;
  content: string;
  revision: string;
}

export interface NoteMatch {
  path: string;
  excerpt: string;
}

export interface WriteOptions {
  author: GitIdentity;
  expectedRevision?: string;
  message?: string;
}

export interface DeleteOptions {
  author: GitIdentity;
  expectedRevision: string;
}

export interface SyncState {
  readonly status:
    | "disabled"
    | "idle"
    | "syncing"
    | "ok"
    | "conflict"
    | "error";
  readonly lastSuccessAt: string | null;
  readonly lastError: string | null;
  readonly conflictingPaths?: readonly string[];
}

export interface NotesStoreConfig {
  root: string;
  committer: GitIdentity;
  remote?: GitRemote;
  onStateChange?: (state: SyncState) => void;
}

export class RevisionConflictError extends Error {
  constructor(
    readonly path: string,
    readonly expectedRevision: string,
    readonly actualRevision: string | null,
  ) {
    super(`Revision mismatch for ${path}`);
    this.name = "RevisionConflictError";
  }
}

function revisionOf(content: Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function noteFrom(path: string, bytes: Buffer): Note {
  return { path, content: bytes.toString("utf8"), revision: revisionOf(bytes) };
}

export class NotesStore {
  readonly #root: string;
  readonly #git: NotesGit;
  readonly #remote: GitRemote | undefined;
  readonly #onStateChange: NotesStoreConfig["onStateChange"];
  #tail: Promise<void> = Promise.resolve();
  #state: SyncState;
  #syncing: Promise<SyncState> | undefined;
  #timer: NodeJS.Timeout | undefined;

  constructor(config: NotesStoreConfig) {
    this.#root = resolve(config.root);
    this.#git = new NotesGit(this.#root, { ...config.committer });
    this.#remote = config.remote && { ...config.remote };
    this.#onStateChange = config.onStateChange;
    this.#state = {
      status: this.#remote ? "idle" : "disabled",
      lastSuccessAt: null,
      lastError: null,
    };
  }

  list(prefix = ""): Promise<string[]> {
    return this.#withLock(() => listNotes(this.#root, prefix));
  }

  read(input: string): Promise<Note> {
    return this.#withLock(async () => {
      const path = normalizeNotePath(input);
      return noteFrom(
        path,
        await readFile(await noteFilename(this.#root, path)),
      );
    });
  }

  write(input: string, content: string, options: WriteOptions): Promise<Note> {
    return this.#withLock(async () => {
      const path = normalizeNotePath(input);
      const bytes = Buffer.from(content, "utf8");
      await this.#mutate(
        path,
        bytes,
        options,
        options.message ?? `Update note ${path}`,
      );
      return noteFrom(path, bytes);
    });
  }

  delete(input: string, options: DeleteOptions): Promise<void> {
    return this.#withLock(async () => {
      const path = normalizeNotePath(input);
      await this.#mutate(path, null, options, `Delete note ${path}`);
    });
  }

  search(query: string, limit: number): Promise<NoteMatch[]> {
    return this.#withLock(async () => {
      if (!Number.isInteger(limit) || limit < 0)
        throw new RangeError("Invalid search limit");
      if (!query || limit === 0) return [];

      const literal = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const pattern = new RegExp(literal, "iu");
      const matches: NoteMatch[] = [];
      for (const path of await listNotes(this.#root, "")) {
        const content = await readFile(
          await noteFilename(this.#root, path),
          "utf8",
        );
        const match = pattern.exec(content);
        if (!match) continue;
        const excerpt = content.slice(
          Math.max(0, match.index - 60),
          match.index + match[0].length + 60,
        );
        matches.push({ path, excerpt });
        if (matches.length === limit) break;
      }
      return matches;
    });
  }

  get syncState(): SyncState {
    return this.#state;
  }

  syncOnce(): Promise<SyncState> {
    const remote = this.#remote;
    if (!remote || this.#state.status === "conflict")
      return Promise.resolve(this.#state);
    if (this.#syncing) return this.#syncing;

    this.#syncing = this.#withLock(async () => {
      try {
        this.#setState({
          status: "syncing",
          lastSuccessAt: this.#state.lastSuccessAt,
          lastError: null,
        });
        const conflict = await this.#git.sync(remote);
        if (conflict) {
          return this.#setState({
            status: "conflict",
            lastSuccessAt: this.#state.lastSuccessAt,
            lastError: conflict.message,
            conflictingPaths: conflict.paths,
          });
        }
        return this.#setState({
          status: "ok",
          lastSuccessAt: new Date().toISOString(),
          lastError: null,
        });
      } catch (error) {
        return this.#setState({
          status: "error",
          lastSuccessAt: this.#state.lastSuccessAt,
          lastError: errorMessage(error),
        });
      }
    }).finally(() => {
      this.#syncing = undefined;
    });
    return this.#syncing;
  }

  startPeriodicSync(intervalMs: number): void {
    if (!this.#remote) return;
    if (
      !Number.isInteger(intervalMs) ||
      intervalMs < 1 ||
      intervalMs > 2_147_483_647
    ) {
      throw new RangeError("Invalid sync interval");
    }
    this.stop();
    this.#timer = setInterval(() => void this.syncOnce(), intervalMs);
    this.#timer.unref();
  }

  stop(): void {
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  resume(): void {
    if (this.#state.status === "conflict") {
      this.#setState({
        status: "idle",
        lastSuccessAt: this.#state.lastSuccessAt,
        lastError: null,
      });
    }
  }

  #setState(state: SyncState): SyncState {
    this.#state = state;
    try {
      this.#onStateChange?.(state);
    } catch (error) {
      const observerError = `Sync state callback failed: ${errorMessage(error)}`;
      this.#state = {
        ...state,
        lastError: state.lastError
          ? `${state.lastError}\n${observerError}`
          : observerError,
      };
    }
    return this.#state;
  }

  #withLock<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(operation);
    this.#tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async #mutate(
    path: string,
    next: Buffer | null,
    options: WriteOptions,
    message: string,
  ): Promise<void> {
    const filename = await noteFilename(this.#root, path);
    const previous = await readFile(filename).catch((error: unknown) => {
      if (isMissing(error) && next !== null) return null;
      if (isMissing(error))
        throw new RevisionConflictError(
          path,
          options.expectedRevision ?? "",
          null,
        );
      throw error;
    });
    const revision = previous === null ? null : revisionOf(previous);
    if (
      options.expectedRevision !== undefined &&
      options.expectedRevision !== revision
    ) {
      throw new RevisionConflictError(path, options.expectedRevision, revision);
    }

    await this.#git.ready();
    if (
      await this.#git.run(["diff", "--cached", "--name-only", "-z", "--", path])
    ) {
      throw new Error(
        `Commit or unstage the staged changes to ${path} before updating the note`,
      );
    }
    const indexed = Boolean(
      await this.#git.run(["ls-files", "-z", "--", path]),
    );
    const previousMode =
      next === null ? (await stat(filename)).mode : undefined;
    let addedToIndex = false;

    try {
      if (next === null) {
        await unlink(filename);
      } else {
        await mkdir(dirname(filename), { recursive: true });
        await writeFile(filename, next);
        if (!indexed) {
          await this.#git.run(["add", "--intent-to-add", "--", path]);
          addedToIndex = true;
        }
      }
      const paths = next === null && !indexed ? [] : [path];
      await this.#git.run(
        [
          "commit",
          "--only",
          "--allow-empty",
          "--no-gpg-sign",
          "-m",
          message,
          "--",
          ...paths,
        ],
        options.author,
      );
    } catch (error) {
      const rollback = await Promise.allSettled([
        previous === null
          ? rm(filename, { force: true })
          : writeFile(filename, previous, { mode: previousMode }),
        addedToIndex
          ? this.#git.run(["update-index", "--force-remove", "--", path])
          : Promise.resolve(),
      ]);
      const failures = rollback.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );
      if (failures.length)
        throw new AggregateError(
          [error, ...failures],
          `Could not restore ${path} after commit failure`,
        );
      throw error;
    }
  }
}
