/** Stores Markdown notes in a Git working copy and synchronizes its branch. */
import { createHash } from "node:crypto";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  CheckoutError,
  type CheckoutProblem,
  defaultGitTimeoutMs,
  type GitIdentity,
  type GitRemote,
  GitTimeoutError,
  NotesGit,
  type SyncOutcome,
} from "./git.js";
import {
  isMissing,
  listNotes,
  normalizeNotePath,
  noteFilename,
} from "./paths.js";

export type { CheckoutProblem, GitIdentity, GitRemote } from "./git.js";
export { CheckoutError, GitTimeoutError } from "./git.js";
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
  expectedRevision?: string | null;
  message?: string;
}

export interface DeleteOptions {
  author: GitIdentity;
  expectedRevision: string;
}

export type SyncCode =
  | CheckoutProblem
  | "conflict"
  | "fetch_failed"
  | "rebase_failed"
  | "push_failed"
  | "timeout"
  | "sync_failed";

/**
 * The sync state given to observers. `lastError` uses fixed summaries and
 * never carries Git output, remote URLs or note paths, so it can
 * go to `/status` and alerts. Conflicting paths are only available through
 * `NotesStore.conflictingPaths`.
 */
export interface SyncState {
  readonly status:
    | "disabled"
    | "idle"
    | "syncing"
    | "ok"
    | "conflict"
    | "blocked"
    | "error";
  readonly lastSuccessAt: string | null;
  readonly code: SyncCode | null;
  readonly lastError: string | null;
  /** Set when the state change callback threw or rejected for this state. */
  readonly observerFailed?: true;
}

export interface NotesStoreConfig {
  root: string;
  committer: GitIdentity;
  remote?: GitRemote;
  /** Deadline for each Git command, network ones included. */
  gitTimeoutMs?: number;
  /**
   * Called on every state change. It is not awaited, so it must not wait on
   * the store; a throw or rejection only sets `observerFailed`.
   */
  onStateChange?: (state: SyncState) => unknown;
}

export class RevisionConflictError extends Error {
  constructor(
    readonly path: string,
    readonly expectedRevision: string | null,
    readonly actualRevision: string | null,
  ) {
    super(`Revision mismatch for ${path}`);
    this.name = "RevisionConflictError";
  }
}

const summaries: Record<Exclude<SyncCode, CheckoutProblem>, string> = {
  conflict: "Notes sync stopped on a rebase conflict; resolve it, then resume",
  fetch_failed: "Could not fetch the notes remote",
  rebase_failed: "Could not rebase the local notes onto the remote",
  push_failed: "Could not push the notes",
  timeout: "A Git command timed out",
  sync_failed: "Notes sync failed",
};

export class SyncPausedError extends Error {
  constructor() {
    super(
      "Resolve the Git conflict and resume notes sync before changing notes",
    );
    this.name = "SyncPausedError";
  }
}

function revisionOf(content: Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function noteFrom(path: string, bytes: Buffer): Note {
  return { path, content: bytes.toString("utf8"), revision: revisionOf(bytes) };
}

function failure(error: unknown): { code: SyncCode; lastError: string } {
  if (error instanceof CheckoutError)
    return { code: error.code, lastError: error.message };
  const code = error instanceof GitTimeoutError ? "timeout" : "sync_failed";
  return { code, lastError: summaries[code] };
}

export class NotesStore {
  readonly #root: string;
  readonly #git: NotesGit;
  readonly #remote: GitRemote | undefined;
  readonly #onStateChange: NotesStoreConfig["onStateChange"];
  #tail: Promise<void> = Promise.resolve();
  #state: SyncState;
  #conflictingPaths: readonly string[] = [];
  #syncing: Promise<SyncState> | undefined;
  #timer: NodeJS.Timeout | undefined;

  /** Creates a store and checks its working copy before returning it. */
  static async open(config: NotesStoreConfig): Promise<NotesStore> {
    const store = new NotesStore(config);
    await store.check();
    return store;
  }

  constructor(config: NotesStoreConfig) {
    this.#root = resolve(config.root);
    this.#remote = config.remote && { ...config.remote };
    this.#git = new NotesGit(
      this.#root,
      { ...config.committer },
      this.#remote?.branch,
      config.gitTimeoutMs ?? defaultGitTimeoutMs,
    );
    this.#onStateChange = config.onStateChange;
    this.#state = this.#restingState(null);
  }

  /** Checks the working copy and reports a problem as the `blocked` state. */
  check(): Promise<SyncState> {
    return this.#withLock(async () => {
      await this.#ready().catch(() => undefined);
      return this.#state;
    });
  }

  list(prefix = ""): Promise<string[]> {
    return this.#withLock(async () => {
      await this.#git.assertNoOperation();
      return listNotes(this.#root, prefix);
    });
  }

  read(input: string): Promise<Note> {
    return this.#withLock(async () => {
      const path = normalizeNotePath(input);
      await this.#git.assertNoOperation();
      return noteFrom(
        path,
        await readFile(await noteFilename(this.#root, path)),
      );
    });
  }

  write(input: string, content: string, options: WriteOptions): Promise<Note> {
    return this.#withLock(async () => {
      const { note } = await this.#write(input, content, options);
      return note;
    });
  }

  writeWithCommit(
    input: string,
    content: string,
    options: WriteOptions,
  ): Promise<Note & { commitOid: string | null }> {
    return this.#withLock(async () => {
      const { note, changed } = await this.#write(input, content, options);
      const commitOid = changed ? await this.#git.head() : null;
      return { ...note, commitOid };
    });
  }

  async #write(
    input: string,
    content: string,
    options: WriteOptions,
  ): Promise<{ note: Note; changed: boolean }> {
    const path = normalizeNotePath(input);
    const bytes = Buffer.from(content, "utf8");
    const changed = await this.#mutate(
      path,
      bytes,
      options,
      options.message ?? `Update note ${path}`,
    );
    return { note: noteFrom(path, bytes), changed };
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
      await this.#git.assertNoOperation();

      const literal = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const pattern = new RegExp(literal, "iu");
      const matches: NoteMatch[] = [];
      // listNotes returns the on-disk spelling of plain files only.
      for (const path of await listNotes(this.#root, "")) {
        const content = await readFile(join(this.#root, path), "utf8");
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

  /** Paths of the last rebase conflict, for the authorized conflict tool. */
  get conflictingPaths(): readonly string[] {
    return this.#conflictingPaths;
  }

  syncOnce(): Promise<SyncState> {
    const remote = this.#remote;
    if (!remote || this.#state.status === "conflict")
      return Promise.resolve(this.#state);
    if (this.#syncing) return this.#syncing;

    this.#syncing = this.#withLock(() =>
      this.#syncIfAllowed(remote, false),
    ).finally(() => {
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
    clearInterval(this.#timer);
    this.#timer = setInterval(() => void this.syncOnce(), intervalMs);
    this.#timer.unref();
  }

  /** Stops scheduling sync and waits for work already queued on the store. */
  stop(): Promise<void> {
    clearInterval(this.#timer);
    this.#timer = undefined;
    return this.#tail;
  }

  resume(): Promise<SyncState> {
    const remote = this.#remote;
    if (!remote || this.#state.status !== "conflict")
      return Promise.resolve(this.#state);
    return this.#withLock(() => this.#syncIfAllowed(remote, true));
  }

  /** Runs under the store lock, retaining a conflict pause through the retry. */
  async #syncIfAllowed(remote: GitRemote, resume: boolean): Promise<SyncState> {
    const previous = this.#state;
    const paused = previous.status === "conflict";
    if (paused !== resume) return previous;

    const { lastSuccessAt } = previous;
    let next: SyncState;
    try {
      await this.#git.ready();
      if (!paused) {
        this.#setState({
          status: "syncing",
          lastSuccessAt,
          code: null,
          lastError: null,
        });
      }
      next = this.#outcomeState(await this.#git.sync(remote));
    } catch (error) {
      next = {
        status: error instanceof CheckoutError ? "blocked" : "error",
        lastSuccessAt,
        ...failure(error),
      };
    }
    if (paused && (next.status === "blocked" || next.status === "error")) {
      return this.#setState({
        status: "conflict",
        lastSuccessAt,
        code: "conflict",
        lastError: `Notes sync is paused after a conflict. Retry failed: ${next.lastError}`,
      });
    }
    if (next.status === "ok") this.#conflictingPaths = [];
    return this.#setState(next);
  }

  #outcomeState(outcome: SyncOutcome): SyncState {
    const lastSuccessAt = this.#state.lastSuccessAt;
    if (outcome.kind === "ok") {
      return {
        status: "ok",
        lastSuccessAt: new Date().toISOString(),
        code: null,
        lastError: null,
      };
    }
    if (outcome.kind === "conflict") {
      this.#conflictingPaths = outcome.paths;
      return {
        status: "conflict",
        lastSuccessAt,
        code: "conflict",
        lastError: summaries.conflict,
      };
    }
    const code =
      outcome.cause instanceof GitTimeoutError
        ? "timeout"
        : (`${outcome.step}_failed` as const);
    return { status: "error", lastSuccessAt, code, lastError: summaries[code] };
  }

  #restingState(lastSuccessAt: string | null): SyncState {
    return {
      status: this.#remote ? "idle" : "disabled",
      lastSuccessAt,
      code: null,
      lastError: null,
    };
  }

  /** Checks the working copy, moving into or out of the `blocked` state. */
  async #ready(): Promise<void> {
    try {
      await this.#git.ready();
    } catch (error) {
      if (error instanceof CheckoutError) this.#block(error);
      throw error;
    }
    if (this.#state.status === "blocked") {
      this.#setState(this.#restingState(this.#state.lastSuccessAt));
    }
  }

  #block(error: CheckoutError): void {
    if (this.#state.status === "conflict") return;
    this.#setState({
      status: "blocked",
      lastSuccessAt: this.#state.lastSuccessAt,
      code: error.code,
      lastError: error.message,
    });
  }

  #setState(state: SyncState): SyncState {
    this.#state = state;
    const markFailed = () => {
      if (this.#state === state)
        this.#state = { ...state, observerFailed: true };
    };
    try {
      const result = this.#onStateChange?.(state);
      if (result instanceof Promise) result.catch(markFailed);
    } catch {
      markFailed();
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
  ): Promise<boolean> {
    if (this.#state.status === "conflict") throw new SyncPausedError();
    const filename = await noteFilename(this.#root, path);
    // A clean checkout on the configured branch means the file on disk is
    // the committed note, so its revision is the base the write replaces.
    await this.#ready();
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
    if (next !== null && previous?.equals(next)) return false;

    const head = await this.#git.head();
    await this.#git.beginWrite(path, head);
    try {
      if (next === null) {
        await unlink(filename);
      } else {
        await mkdir(dirname(filename), { recursive: true });
        await writeFile(filename, next);
      }
      await this.#git.run(["add", "--", path]);
      await this.#git.run(
        ["commit", "--allow-empty", "--no-gpg-sign", "-m", message],
        options.author,
      );
    } catch (error) {
      // Git can move HEAD and still fail afterwards. Recovery keeps a landed
      // commit and restores the note from HEAD otherwise.
      try {
        await this.#git.recover();
      } catch (recoveryError) {
        if (recoveryError instanceof CheckoutError) this.#block(recoveryError);
        throw new AggregateError(
          [error, recoveryError],
          `Could not restore ${path} after a failed write`,
        );
      }
      if ((await this.#git.head()) === head) throw error;
      return true;
    }
    await this.#git.endWrite();
    return true;
  }
}
