/** Stores Markdown notes in a Git working copy and synchronizes its branch. */
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { Database } from "../data/db.js";
import {
  getNotesSyncState,
  type PersistedNotesSyncState,
  type SaveNotesSyncStateInput,
  saveNotesSyncState,
} from "../data/sync.js";
import {
  CheckoutError,
  type CheckoutProblem,
  defaultGitTimeoutMs,
  type FetchResult,
  type GitIdentity,
  type GitRemote,
  GitTimeoutError,
  NotesGit,
  type SyncOutcome,
} from "./git.js";
import {
  InvalidNotePathError,
  isMissing,
  listNotes,
  normalizeNotePath,
  noteFilename,
} from "./paths.js";
import { NotesSearchIndex } from "./search-index.js";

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

/** Decides whether a caller may see a note path (ADR-0012). */
export type NoteFilter = (path: string) => boolean;

/** A hidden note fails exactly like a missing one, so its existence never leaks. */
function hiddenNote(): Error {
  return Object.assign(new Error("Note was not found"), { code: "ENOENT" });
}

const everyNote: NoteFilter = () => true;

export interface WriteOptions {
  author: GitIdentity;
  expectedRevision?: string | null;
  message?: string;
  /** Paths outside the filter fail as not found. */
  visible?: NoteFilter;
  /** Visible paths that take proposals instead of writes. */
  proposeOnly?: NoteFilter;
}

/** Store operations bound to one caller's note filter. */
export interface NotesView {
  list(prefix?: string): Promise<string[]>;
  read(path: string): Promise<Note>;
  /** Every visible note, read in one pass under one lock. */
  readAll(): Promise<Note[]>;
  search(query: string, limit: number): Promise<NoteMatch[]>;
  writeWithCommit(
    path: string,
    content: string,
    options: Omit<WriteOptions, "visible">,
  ): Promise<Note & { commitOid: string | null }>;
  appendWithCommit(
    path: string,
    text: string,
    options: Omit<AppendOptions, "visible">,
  ): Promise<Note & { commitOid: string | null }>;
}

export interface AppendOptions extends Omit<WriteOptions, "expectedRevision"> {
  /**
   * Runs under the write lock with the note as it will be and as it was
   * (`null` for a new note); throw to stop the append.
   */
  check?: (next: string, previous: string | null) => void | Promise<void>;
}

/**
 * The part of the store that MCP tools and `/status` may use: filtered views,
 * plus sync resume and the conflicting paths, which only `notes:sync` callers
 * (the owner) reach. It has no unfiltered note access on purpose, so the type
 * checker rejects a tool that forgets the caller's filter.
 */
export type ScopedNotes = Pick<
  NotesStore,
  "view" | "resume" | "conflictingPaths"
>;

export interface MoveOptions {
  author: GitIdentity;
  /** The source's revision; the move fails if it changed. */
  expectedRevision: string;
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
  | "sync_state_unavailable"
  | "sync_failed";

/**
 * The sync state given to observers. `lastError` uses fixed summaries and
 * never carries Git output, remote URLs or note paths, so it can
 * go to `/status`. A conflict adds commit IDs and a path count only;
 * the paths themselves are only available through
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
  /** Timestamp when the current conflict pause started, when persisted. */
  readonly issueSince?: string;
  /** Upstream OID that triggered the latched conflict pause, when persisted. */
  readonly conflictUpstreamOid?: string;
  /** Local HEAD that failed to rebase onto `conflictUpstreamOid`. */
  readonly conflictLocalOid?: string;
  /** Number of conflicting paths; unknown after a restart. */
  readonly conflictingPathCount?: number;
  /** Set when the state change callback threw or rejected for this state. */
  readonly observerFailed?: true;
}

export interface NotesStoreConfig {
  root: string;
  committer: GitIdentity;
  remote?: GitRemote;
  /** SQLite database used to persist sync pause state across restarts. */
  db?: Database;
  /** Deadline for each Git command, network ones included. */
  gitTimeoutMs?: number;
  /**
   * Called on every state change. It is not awaited, so it must not wait on
   * the store; a throw or rejection only sets `observerFailed`.
   */
  onStateChange?: (state: SyncState) => unknown;
  /**
   * Called when the search index (built when `db` is set) becomes usable or
   * falls back to scanning files. Not awaited; failures are ignored.
   */
  onSearchIndexChange?: (healthy: boolean) => unknown;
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

/** The caller may change this note only by proposing it (ADR-0012). */
export class ProposalRequiredError extends Error {
  constructor() {
    super(
      "This note takes proposals: send the change with memory_propose for the owner to approve",
    );
    this.name = "ProposalRequiredError";
  }
}

/** The commit trailer that ties an applied proposal to its commit (#62). */
export const PROPOSAL_TRAILER = "Proposal-Id";

export const APPROVED_BY_TRAILER = "Approved-By";
export const APPROVED_VIA_TRAILER = "Approved-Via";

/** A genuine commit that applied a proposal, with its approval trailers. */
export interface ProposalCommit {
  oid: string;
  approvedBy?: string;
  approvedVia?: string;
}

/** What a genuine commit for a proposal must contain and who wrote it. */
export interface ProposalTarget {
  id: string;
  path: string;
  /** The content revision the commit must leave at `path`. */
  revision: string;
  /** For a move: the source, which the commit must have removed. */
  fromPath?: string | null;
  author: GitIdentity;
}

export class SyncPausedError extends Error {
  constructor() {
    super(
      "Resolve the Git conflict and resume notes sync before changing notes",
    );
    this.name = "SyncPausedError";
  }
}

const summaries: Record<Exclude<SyncCode, CheckoutProblem>, string> = {
  conflict: "Notes sync stopped on a rebase conflict; resolve it, then resume",
  fetch_failed: "Could not fetch the notes remote",
  rebase_failed: "Could not rebase the local notes onto the remote",
  push_failed: "Could not push the notes",
  timeout: "A Git command timed out",
  sync_state_unavailable: "Could not save notes sync state to SQLite",
  sync_failed: "Notes sync failed",
};

function revisionOf(content: Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function noteFrom(path: string, bytes: Buffer): Note {
  return { path, content: bytes.toString("utf8"), revision: revisionOf(bytes) };
}

/**
 * About 120 characters around the earliest query word in `content`, or its
 * start when only a folded form matched (accents, case of other scripts).
 */
function excerptFor(content: string, query: string): string {
  const lower = content.toLowerCase();
  const hits = (query.match(/[\p{L}\p{N}]+/gu) ?? [])
    .map((word) => lower.indexOf(word.toLowerCase()))
    .filter((index) => index >= 0);
  const start = hits.length ? Math.max(0, Math.min(...hits) - 60) : 0;
  return content.slice(start, start + 120);
}

function failure(error: unknown): { code: SyncCode; lastError: string } {
  if (error instanceof CheckoutError)
    return { code: error.code, lastError: error.message };
  const code = error instanceof GitTimeoutError ? "timeout" : "sync_failed";
  return { code, lastError: summaries[code] };
}

class SyncPersistenceError extends Error {}

export class NotesStore {
  readonly #root: string;
  readonly #committer: GitIdentity;
  readonly #git: NotesGit;
  readonly #remote: GitRemote | undefined;
  readonly #db: Database | undefined;
  readonly #onStateChange: NotesStoreConfig["onStateChange"];
  readonly #index: NotesSearchIndex | undefined;
  #persisted: PersistedNotesSyncState | null = null;
  #tail: Promise<void> = Promise.resolve();
  #state: SyncState;
  #conflictingPaths: readonly string[] = [];
  #syncing: Promise<SyncState> | undefined;
  /** The first sync attempt since boot; the first write waits for it. */
  #firstSync: Promise<void> | undefined;
  readonly #fetches = new Set<Promise<void>>();
  #timer: NodeJS.Timeout | undefined;

  /** Creates a store and checks its working copy before returning it. */
  static async open(config: NotesStoreConfig): Promise<NotesStore> {
    const store = new NotesStore(config);
    await store.check();
    return store;
  }

  constructor(config: NotesStoreConfig) {
    this.#root = resolve(config.root);
    this.#committer = { ...config.committer };
    this.#remote = config.remote && { ...config.remote };
    this.#db = config.db;
    this.#git = new NotesGit(
      this.#root,
      { ...config.committer },
      this.#remote?.branch,
      config.gitTimeoutMs ?? defaultGitTimeoutMs,
    );
    this.#onStateChange = config.onStateChange;
    this.#index =
      config.db &&
      new NotesSearchIndex({
        db: config.db,
        root: this.#root,
        git: this.#git,
        onHealthChange: config.onSearchIndexChange,
      });
    if (this.#db) {
      this.#persisted = getNotesSyncState(this.#db);
    }
    this.#state = this.#initialState();
  }

  /** Checks the working copy and reports a problem as the `blocked` state. */
  check(): Promise<SyncState> {
    return this.#withLock(async () => {
      try {
        await this.#ready();
        await this.#index?.refresh();
      } catch (error) {
        if (!(error instanceof CheckoutError)) throw error;
      }
      return this.#state;
    });
  }

  /**
   * The store as one caller sees it (ADR-0012). MCP tools receive only views,
   * so no tool can list, read, search or write a note without the caller's
   * filter. The unfiltered methods below are for trusted code and tests.
   */
  view(visible: NoteFilter, proposeOnly: NoteFilter = () => false): NotesView {
    return {
      list: (prefix) => this.list(prefix, visible),
      read: (path) => this.read(path, visible),
      readAll: () => this.readAll(visible),
      search: (query, limit) => this.search(query, limit, visible),
      writeWithCommit: (path, content, options) =>
        this.writeWithCommit(path, content, {
          ...options,
          visible,
          proposeOnly,
        }),
      appendWithCommit: (path, text, options) =>
        this.appendWithCommit(path, text, {
          ...options,
          visible,
          proposeOnly,
        }),
    };
  }

  /**
   * Finds the commits that applied `proposals`, newest first. Git history is
   * the outbox: a commit that landed before its row was marked applied is
   * found here. A trailer alone proves nothing, since anyone who can push to
   * the remote can write one (threat model T20). A commit counts only when
   * the server committed it, the proposer authored it, and its tree holds
   * the proposed content at the proposal's path. Commits that name a wanted
   * proposal but fail these checks are returned as `suspicious`.
   */
  findProposalCommits(proposals: readonly ProposalTarget[]): Promise<{
    applied: Map<string, ProposalCommit>;
    suspicious: string[];
  }> {
    const wanted = new Map(proposals.map((target) => [target.id, target]));
    const empty = {
      applied: new Map<string, ProposalCommit>(),
      suspicious: [],
    };
    const trailer = (key: string) =>
      `%(trailers:key=${key},valueonly=true,separator=%x2C)`;
    if (wanted.size === 0) return Promise.resolve(empty);
    return this.#withLock(async () => {
      await this.#git.assertNoOperation();
      const output = await this.#git.run([
        "log",
        "-E",
        `--grep=^${PROPOSAL_TRAILER}: `,
        `--format=%H%x1f%an%x1f%ae%x1f%cn%x1f%ce%x1f${trailer(PROPOSAL_TRAILER)}%x1f${trailer(APPROVED_BY_TRAILER)}%x1f${trailer(APPROVED_VIA_TRAILER)}`,
      ]);
      const applied = new Map<string, ProposalCommit>();
      const suspicious: string[] = [];
      for (const line of output.split("\n")) {
        const [
          oid,
          authorName,
          authorEmail,
          committerName,
          committerEmail,
          values = "",
          by = "",
          via = "",
        ] = line.split("\x1f");
        if (!oid) continue;
        for (const id of values.split(",").map((value) => value.trim())) {
          const target = wanted.get(id);
          if (!target || applied.has(id)) continue;
          const genuine =
            committerName === this.#committer.name &&
            committerEmail === this.#committer.email &&
            authorName === target.author.name &&
            authorEmail === target.author.email &&
            (await this.#revisionAt(oid, target.path)) === target.revision &&
            (!target.fromPath ||
              (await this.#revisionAt(oid, target.fromPath)) === null);
          // Newest first: the first genuine commit for an id wins.
          // The server wrote these trailers itself, so they can be trusted.
          if (genuine)
            applied.set(id, {
              oid,
              ...(by.trim() && { approvedBy: by.trim() }),
              ...(via.trim() && { approvedVia: via.trim() }),
            });
          else suspicious.push(oid);
        }
      }
      return { applied, suspicious: [...new Set(suspicious)] };
    });
  }

  /** The revision of `path` in commit `oid`, or null when it is absent. */
  async #revisionAt(oid: string, path: string): Promise<string | null> {
    try {
      const bytes = await this.#git.runBuffer([
        "cat-file",
        "blob",
        `${oid}:${path}`,
      ]);
      return revisionOf(bytes);
    } catch {
      return null;
    }
  }

  list(prefix = "", visible: NoteFilter = everyNote): Promise<string[]> {
    return this.#withLock(async () => {
      await this.#git.assertNoOperation();
      return (await listNotes(this.#root, prefix)).filter(visible);
    });
  }

  read(input: string, visible: NoteFilter = everyNote): Promise<Note> {
    return this.#withLock(async () => {
      const path = normalizeNotePath(input);
      if (!visible(path)) throw hiddenNote();
      await this.#git.assertNoOperation();
      return noteFrom(
        path,
        await readFile(await noteFilename(this.#root, path)),
      );
    });
  }

  /**
   * Every visible note in path order, read under one lock so no write lands
   * halfway through (a consistent snapshot, with no request per note).
   */
  readAll(visible: NoteFilter = everyNote): Promise<Note[]> {
    return this.#withLock(async () => {
      await this.#git.assertNoOperation();
      const notes: Note[] = [];
      for (const path of (await listNotes(this.#root, "")).filter(visible)) {
        notes.push(noteFrom(path, await readFile(join(this.#root, path))));
      }
      return notes;
    });
  }

  write(input: string, content: string, options: WriteOptions): Promise<Note> {
    return this.writeWithCommit(input, content, options).then(
      ({ path, content, revision }) => ({ path, content, revision }),
    );
  }

  writeWithCommit(
    input: string,
    content: string,
    options: WriteOptions,
  ): Promise<Note & { commitOid: string | null }> {
    return this.#syncBeforeFirstWrite(async () => {
      const path = normalizeNotePath(input);
      if (!(options.visible ?? everyNote)(path)) throw hiddenNote();
      if (options.proposeOnly?.(path)) throw new ProposalRequiredError();
      const bytes = Buffer.from(content, "utf8");
      const commitOid = await this.#mutate(
        path,
        bytes,
        options,
        options.message ?? `Update note ${path}`,
      );
      await this.#index?.refresh();
      return { ...noteFrom(path, bytes), commitOid };
    });
  }

  /**
   * Adds `text` to the end of a note, or creates it, in one commit. The
   * server reads and writes under one lock, so callers send only the new
   * text and no hash: two appends never overwrite each other. A missing
   * final newline is added before the text.
   */
  appendWithCommit(
    input: string,
    text: string,
    options: AppendOptions,
  ): Promise<Note & { commitOid: string | null }> {
    return this.#syncBeforeFirstWrite(async () => {
      const path = normalizeNotePath(input);
      if (!(options.visible ?? everyNote)(path)) throw hiddenNote();
      if (options.proposeOnly?.(path)) throw new ProposalRequiredError();
      if (this.#state.status === "conflict") throw new SyncPausedError();
      const filename = await noteFilename(this.#root, path);
      const previous = await readFile(filename).catch((error: unknown) => {
        if (isMissing(error)) return null;
        throw error;
      });
      const separator =
        previous === null || previous.length === 0 || previous.at(-1) === 0x0a
          ? ""
          : "\n";
      const bytes = Buffer.concat([
        previous ?? Buffer.alloc(0),
        Buffer.from(separator + text, "utf8"),
      ]);
      await options.check?.(
        bytes.toString("utf8"),
        previous?.toString("utf8") ?? null,
      );
      // #mutate checks that the checkout is clean and the file is still the
      // one read above, so the append never lands on a dirty base.
      const commitOid = await this.#mutate(
        path,
        bytes,
        {
          ...options,
          expectedRevision: previous === null ? null : revisionOf(previous),
        },
        options.message ?? `Append to note ${path}`,
      );
      await this.#index?.refresh();
      return { ...noteFrom(path, bytes), commitOid };
    });
  }

  /**
   * Moves a note in one commit that changes nothing else, so Git's rename
   * detection keeps its history (`git log --follow`, ADR-0020). For trusted
   * code only: approval of a move proposal. Fails with RevisionConflictError
   * when the source changed or the destination exists.
   */
  move(
    fromInput: string,
    toInput: string,
    options: MoveOptions,
  ): Promise<{ commitOid: string }> {
    return this.#syncBeforeFirstWrite(async () => {
      const from = normalizeNotePath(fromInput);
      const to = normalizeNotePath(toInput);
      if (from.toLowerCase() === to.toLowerCase())
        throw new InvalidNotePathError(to);
      if (this.#state.status === "conflict") throw new SyncPausedError();
      const source = await noteFilename(this.#root, from);
      const target = await noteFilename(this.#root, to);
      await this.#ready();
      const previous = await readFile(source).catch((error: unknown) => {
        if (isMissing(error)) return null;
        throw error;
      });
      if (previous !== null && !(await this.#git.isTracked(from)))
        throw new InvalidNotePathError(from);
      const revision = previous === null ? null : revisionOf(previous);
      if (revision !== options.expectedRevision)
        throw new RevisionConflictError(
          from,
          options.expectedRevision,
          revision,
        );
      const existing = await readFile(target).catch((error: unknown) => {
        if (isMissing(error)) return null;
        throw error;
      });
      if (existing !== null)
        throw new RevisionConflictError(to, null, revisionOf(existing));

      const head = await this.#git.head();
      await this.#git.beginWrite([from, to], head);
      try {
        await mkdir(dirname(target), { recursive: true });
        await rename(source, target);
        await this.#git.run(["add", "--", from, to]);
        await this.#git.run(
          [
            "commit",
            "--no-gpg-sign",
            "-m",
            options.message ?? `Move note ${from} to ${to}`,
          ],
          options.author,
        );
      } catch (error) {
        try {
          await this.#git.recover();
        } catch (recoveryError) {
          if (recoveryError instanceof CheckoutError)
            this.#block(recoveryError);
          throw new AggregateError(
            [error, recoveryError],
            `Could not restore ${from} after a failed move`,
          );
        }
        const landed = await this.#git.head();
        if (landed === head) throw error;
        await this.#index?.refresh();
        return { commitOid: landed };
      }
      await this.#git.endWrite();
      await this.#index?.refresh();
      return { commitOid: await this.#git.head() };
    });
  }

  delete(input: string, options: DeleteOptions): Promise<void> {
    return this.#syncBeforeFirstWrite(async () => {
      const path = normalizeNotePath(input);
      await this.#mutate(path, null, options, `Delete note ${path}`);
      await this.#index?.refresh();
    });
  }

  search(
    query: string,
    limit: number,
    visible: NoteFilter = everyNote,
  ): Promise<NoteMatch[]> {
    return this.#withLock(async () => {
      if (!Number.isInteger(limit) || limit < 0)
        throw new RangeError("Invalid search limit");
      if (!query || limit === 0) return [];
      await this.#git.assertNoOperation();

      if (this.#index?.ready) {
        const matches: NoteMatch[] = [];
        // The caller's filter applies before the limit, inside the store.
        for (const { path, content } of this.#index.search(query)) {
          if (!visible(path)) continue;
          matches.push({ path, excerpt: excerptFor(content, query) });
          if (matches.length === limit) break;
        }
        return matches;
      }

      // No index (no database, or it failed): scan for the literal text.
      const literal = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const pattern = new RegExp(literal, "iu");
      const matches: NoteMatch[] = [];
      // listNotes returns the on-disk spelling of plain files only.
      for (const path of (await listNotes(this.#root, "")).filter(visible)) {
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

    this.#syncing = this.#fetchThenLock(remote, (fetched) =>
      this.#syncIfAllowed(remote, false, fetched),
    ).finally(() => {
      this.#syncing = undefined;
    });
    this.#firstSync ??= this.#syncing.then(
      () => undefined,
      () => undefined,
    );
    return this.#syncing;
  }

  /**
   * Runs a write under the lock once one sync attempt since boot has
   * finished, so the first write after a restart commits on top of the
   * remote instead of on a stale checkout and a likely conflict. A failed
   * attempt does not block writes: an unreachable remote still allows
   * local work, and `/status` reports the failure.
   */
  #syncBeforeFirstWrite<T>(operation: () => Promise<T>): Promise<T> {
    if (!this.#remote || this.#state.status === "conflict")
      return this.#withLock(operation);
    if (!this.#firstSync) void this.syncOnce();
    return (this.#firstSync ?? Promise.resolve()).then(() =>
      this.#withLock(operation),
    );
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

  /** Stops periodic sync and waits for any in-flight operation to finish. */
  async close(): Promise<void> {
    this.stop();
    await Promise.all(this.#fetches);
    await this.#tail;
  }

  /** Retries sync after a conflict; the pause ends only if it succeeds. */
  resume(): Promise<SyncState> {
    const remote = this.#remote;
    if (!remote || this.#state.status !== "conflict")
      return Promise.resolve(this.#state);
    return this.#fetchThenLock(remote, (fetched) =>
      this.#syncIfAllowed(remote, true, fetched),
    );
  }

  /**
   * Fetches without the lock, so reads and writes do not wait on the network,
   * then runs `operation` under it. `close()` waits for these fetches too.
   */
  #fetchThenLock<T>(
    remote: GitRemote,
    operation: (fetched: FetchResult) => Promise<T>,
  ): Promise<T> {
    const result = this.#git
      .fetch(remote)
      .then((fetched) => this.#withLock(() => operation(fetched)));
    const settled = result.then(
      () => undefined,
      () => undefined,
    );
    this.#fetches.add(settled);
    void settled.then(() => this.#fetches.delete(settled));
    return result;
  }

  /** Runs under the store lock, retaining a conflict pause through the retry. */
  async #syncIfAllowed(
    remote: GitRemote,
    resume: boolean,
    fetched: FetchResult,
  ): Promise<SyncState> {
    const previous = this.#state;
    const paused = previous.status === "conflict";
    if (paused !== resume) return previous;

    try {
      return await this.#runSync(remote, previous, paused, fetched);
    } catch (error) {
      if (!(error instanceof SyncPersistenceError)) throw error;
      return this.#setState({
        ...previous,
        status: paused ? "conflict" : "error",
        code: paused ? "conflict" : "sync_state_unavailable",
        lastError: summaries.sync_state_unavailable,
      });
    } finally {
      // A blocked checkout may differ from HEAD; index it once it is clean.
      if (this.#state.status !== "blocked") await this.#index?.refresh();
    }
  }

  async #runSync(
    remote: GitRemote,
    previous: SyncState,
    paused: boolean,
    fetched: FetchResult,
  ): Promise<SyncState> {
    const attemptAt = Date.now();
    const { lastSuccessAt } = previous;
    let next: SyncState;
    let conflictState: SyncState | undefined;
    let outcome: SyncOutcome | undefined;
    try {
      await this.#git.ready();
      if (previous.status === "idle" || previous.status === "ok") {
        this.#setState({
          status: "syncing",
          lastSuccessAt,
          code: null,
          lastError: null,
        });
      }
      outcome = await this.#git.sync(
        remote,
        {
          fetched: ({ preRebaseOid, upstreamOid }) => {
            if (paused) {
              this.#persist({
                phase: "paused",
                lastAttemptAt: attemptAt,
                lastSuccessAt: this.#persisted?.lastSuccessAt ?? null,
                lastPushedOid: this.#persisted?.lastPushedOid ?? null,
                preRebaseOid,
                upstreamOid,
                conflictUpstreamOid:
                  this.#persisted?.conflictUpstreamOid ?? upstreamOid,
                issueCode: "conflict",
                issueSince: this.#persisted?.issueSince ?? attemptAt,
              });
            } else {
              this.#persist({
                phase: "syncing",
                lastAttemptAt: attemptAt,
                lastSuccessAt: this.#persisted?.lastSuccessAt ?? null,
                lastPushedOid: this.#persisted?.lastPushedOid ?? null,
                preRebaseOid,
                upstreamOid,
                conflictUpstreamOid: null,
                issueCode: null,
                issueSince: null,
              });
            }
          },
          conflict: (conflict) => {
            if (!this.#db) return;
            conflictState = this.#outcomeState(conflict);
            this.#persistOutcome(conflictState, conflict, attemptAt);
          },
        },
        fetched,
      );
      if (conflictState) return this.#setState(conflictState);
      next = this.#outcomeState(outcome);
    } catch (error) {
      if (error instanceof SyncPersistenceError) throw error;
      if (conflictState) {
        return this.#setState({
          ...conflictState,
          lastError: `${summaries.conflict} ${failure(error).lastError}`,
        });
      }
      next = {
        status: error instanceof CheckoutError ? "blocked" : "error",
        lastSuccessAt,
        ...failure(error),
      };
    }
    if (paused && (next.status === "blocked" || next.status === "error")) {
      const issueSince = this.#persisted?.issueSince ?? attemptAt;
      const conflictUpstreamOid =
        this.#persisted?.conflictUpstreamOid ??
        previous.conflictUpstreamOid ??
        null;
      if (conflictUpstreamOid !== null) {
        this.#persist({
          phase: "paused",
          lastAttemptAt: attemptAt,
          lastSuccessAt: this.#persisted?.lastSuccessAt ?? null,
          lastPushedOid: this.#persisted?.lastPushedOid ?? null,
          preRebaseOid:
            outcome?.kind === "error"
              ? (outcome.preRebaseOid ?? this.#persisted?.preRebaseOid ?? null)
              : (this.#persisted?.preRebaseOid ?? null),
          upstreamOid:
            outcome?.kind === "error"
              ? (outcome.upstreamOid ?? this.#persisted?.upstreamOid ?? null)
              : (this.#persisted?.upstreamOid ?? null),
          conflictUpstreamOid,
          issueCode: "conflict",
          issueSince,
        });
      }
      return this.#setState({
        status: "conflict",
        lastSuccessAt,
        code: "conflict",
        lastError: `Notes sync is paused after a conflict. Retry failed: ${next.lastError}`,
        ...(previous.issueSince !== undefined && {
          issueSince: previous.issueSince,
        }),
        ...(previous.conflictUpstreamOid !== undefined && {
          conflictUpstreamOid: previous.conflictUpstreamOid,
        }),
        ...(previous.conflictLocalOid !== undefined && {
          conflictLocalOid: previous.conflictLocalOid,
        }),
        ...(previous.conflictingPathCount !== undefined && {
          conflictingPathCount: previous.conflictingPathCount,
        }),
      });
    }
    this.#persistOutcome(next, outcome, attemptAt);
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
      const issueSince =
        this.#persisted?.phase === "paused" &&
        this.#persisted.issueCode === "conflict" &&
        this.#persisted.issueSince !== null
          ? new Date(this.#persisted.issueSince).toISOString()
          : new Date().toISOString();
      return {
        status: "conflict",
        lastSuccessAt,
        code: "conflict",
        lastError: summaries.conflict,
        conflictLocalOid: outcome.preRebaseOid,
        conflictingPathCount: outcome.paths.length,
        ...(this.#db !== undefined && {
          issueSince,
          conflictUpstreamOid: outcome.upstreamOid,
        }),
      };
    }
    const code =
      outcome.cause instanceof GitTimeoutError
        ? "timeout"
        : (`${outcome.step}_failed` as const);
    return { status: "error", lastSuccessAt, code, lastError: summaries[code] };
  }

  #initialState(): SyncState {
    const lastSuccessAt =
      this.#persisted?.lastSuccessAt !== null &&
      this.#persisted?.lastSuccessAt !== undefined
        ? new Date(this.#persisted.lastSuccessAt).toISOString()
        : null;
    if (
      this.#remote &&
      this.#persisted?.phase === "paused" &&
      this.#persisted.issueCode === "conflict"
    ) {
      return {
        status: "conflict",
        lastSuccessAt,
        code: "conflict",
        lastError: summaries.conflict,
        ...(this.#persisted.issueSince !== null && {
          issueSince: new Date(this.#persisted.issueSince).toISOString(),
        }),
        ...(this.#persisted.conflictUpstreamOid !== null && {
          conflictUpstreamOid: this.#persisted.conflictUpstreamOid,
        }),
        ...(this.#persisted.preRebaseOid !== null && {
          conflictLocalOid: this.#persisted.preRebaseOid,
        }),
      };
    }
    return this.#restingState(lastSuccessAt);
  }

  #persist(input: SaveNotesSyncStateInput): void {
    if (!this.#db) return;
    try {
      this.#persisted = saveNotesSyncState(this.#db, input);
    } catch (cause) {
      throw new SyncPersistenceError("Could not save notes sync state", {
        cause,
      });
    }
  }

  #persistOutcome(
    next: SyncState,
    outcome: SyncOutcome | undefined,
    attemptAt: number,
  ): void {
    if (!this.#db) return;
    if (next.status === "ok" && outcome?.kind === "ok") {
      const successAt = next.lastSuccessAt
        ? Date.parse(next.lastSuccessAt)
        : Date.now();
      this.#persist({
        phase: "idle",
        lastAttemptAt: attemptAt,
        lastSuccessAt: successAt,
        lastPushedOid: outcome.pushedOid,
        preRebaseOid: outcome.preRebaseOid,
        upstreamOid: outcome.upstreamOid,
        conflictUpstreamOid: null,
        issueCode: null,
        issueSince: null,
      });
      return;
    }
    if (next.status === "conflict" && outcome?.kind === "conflict") {
      const issueSince = next.issueSince
        ? Date.parse(next.issueSince)
        : Date.now();
      this.#persist({
        phase: "paused",
        lastAttemptAt: attemptAt,
        lastSuccessAt: this.#persisted?.lastSuccessAt ?? null,
        lastPushedOid: this.#persisted?.lastPushedOid ?? null,
        preRebaseOid: outcome.preRebaseOid,
        upstreamOid: outcome.upstreamOid,
        conflictUpstreamOid: outcome.upstreamOid,
        issueCode: "conflict",
        issueSince,
      });
      return;
    }
    const phase = next.status === "blocked" ? "paused" : "degraded";
    const issueCode = next.code ?? "sync_failed";
    const issueSince =
      this.#persisted?.phase === phase &&
      this.#persisted.issueCode === issueCode &&
      this.#persisted.issueSince !== null
        ? this.#persisted.issueSince
        : Date.now();
    this.#persist({
      phase,
      lastAttemptAt: attemptAt,
      lastSuccessAt: this.#persisted?.lastSuccessAt ?? null,
      lastPushedOid: this.#persisted?.lastPushedOid ?? null,
      preRebaseOid:
        outcome?.kind === "error"
          ? (outcome.preRebaseOid ?? this.#persisted?.preRebaseOid ?? null)
          : (this.#persisted?.preRebaseOid ?? null),
      upstreamOid:
        outcome?.kind === "error"
          ? (outcome.upstreamOid ?? this.#persisted?.upstreamOid ?? null)
          : (this.#persisted?.upstreamOid ?? null),
      conflictUpstreamOid: null,
      issueCode,
      issueSince,
    });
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
      if (
        this.#db &&
        this.#persisted?.phase === "paused" &&
        this.#persisted.issueCode !== "conflict"
      ) {
        this.#persist({
          phase: "idle",
          lastAttemptAt: this.#persisted.lastAttemptAt,
          lastSuccessAt: this.#persisted.lastSuccessAt,
          lastPushedOid: this.#persisted.lastPushedOid,
          preRebaseOid: this.#persisted.preRebaseOid,
          upstreamOid: this.#persisted.upstreamOid,
          conflictUpstreamOid: null,
          issueCode: null,
          issueSince: null,
        });
      }
      this.#setState(this.#restingState(this.#state.lastSuccessAt));
    }
  }

  #block(error: CheckoutError): void {
    // A conflict pause outlives a blocked checkout; only resume ends it.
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
  ): Promise<string | null> {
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
    // An ignored or submodule file looks clean but Git cannot restore it.
    if (previous !== null && !(await this.#git.isTracked(path)))
      throw new InvalidNotePathError(path);
    const revision = previous === null ? null : revisionOf(previous);
    if (
      options.expectedRevision !== undefined &&
      options.expectedRevision !== revision
    ) {
      throw new RevisionConflictError(path, options.expectedRevision, revision);
    }

    if (next !== null && previous?.equals(next)) return null;

    const head = await this.#git.head();
    await this.#git.beginWrite([path], head);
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
      const landed = await this.#git.head();
      if (landed === head) throw error;
      return landed;
    }
    await this.#git.endWrite();
    return this.#git.head();
  }
}
