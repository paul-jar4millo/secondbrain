/** Runs Git commands for the notes working copy, checks it and recovers writes. */
import { execFile } from "node:child_process";
import { lstat, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { isMissing } from "./paths.js";

const exec = promisify(execFile);

/** Fallback when no timeout is configured; a stalled transport frees the lock after this. */
export const defaultGitTimeoutMs = 60_000;

/** Marks a write between touching the file and committing it, for crash recovery. */
export const pendingWriteFile = "secondbrain-pending-write.json";

export interface GitIdentity {
  name: string;
  email: string;
}

export interface GitRemote {
  name: string;
  branch: string;
}

/**
 * Codes for problems with the working copy. Their messages are fixed and
 * never contain paths, URLs or Git output, so they are safe to show anywhere.
 */
export type CheckoutProblem =
  | "not_repository"
  | "no_commits"
  | "detached_head"
  | "wrong_branch"
  | "dirty"
  | "operation_in_progress"
  | "recovery_failed";

const checkoutMessages: Record<CheckoutProblem, string> = {
  not_repository: "The notes root is not the root of a Git working copy",
  no_commits: "The notes repository needs an initial commit",
  detached_head:
    "The notes working copy has a detached HEAD; check out the notes branch",
  wrong_branch:
    "The notes working copy is on a different branch than the configured one",
  dirty:
    "The notes working copy has uncommitted or untracked changes; commit or discard them",
  operation_in_progress:
    "A Git operation (rebase, merge, cherry-pick or revert) is in progress in the notes working copy; finish or abort it",
  recovery_failed:
    "Could not restore the notes working copy after a failed Git operation; fix it by hand",
};

export class CheckoutError extends Error {
  constructor(
    readonly code: CheckoutProblem,
    options?: ErrorOptions,
  ) {
    super(checkoutMessages[code], options);
    this.name = "CheckoutError";
  }
}

export class GitTimeoutError extends Error {
  constructor(options?: ErrorOptions) {
    super("A Git command timed out", options);
    this.name = "GitTimeoutError";
  }
}

export type SyncOutcome =
  | {
      kind: "ok";
      preRebaseOid: string;
      upstreamOid: string;
      pushedOid: string;
    }
  | {
      kind: "conflict";
      paths: string[];
      preRebaseOid: string;
      upstreamOid: string;
    }
  | {
      kind: "error";
      step: "fetch" | "rebase" | "push";
      cause: unknown;
      preRebaseOid?: string;
      upstreamOid?: string;
    };

/** The result of fetching the notes branch, taken before the store lock. */
export type FetchResult =
  | { ok: true; upstreamOid: string }
  | { ok: false; cause: unknown };

export class NotesGit {
  #gitDir: string | undefined;

  constructor(
    private readonly root: string,
    private readonly committer: GitIdentity,
    private readonly branch: string | undefined,
    private readonly timeoutMs: number,
  ) {}

  async run(args: string[], author?: GitIdentity): Promise<string> {
    const env = {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_COMMITTER_NAME: this.committer.name,
      GIT_COMMITTER_EMAIL: this.committer.email,
      ...(author && {
        GIT_AUTHOR_NAME: author.name,
        GIT_AUTHOR_EMAIL: author.email,
      }),
    };
    try {
      const { stdout } = await exec("git", ["--literal-pathspecs", ...args], {
        cwd: this.root,
        env,
        timeout: this.timeoutMs,
        killSignal: "SIGKILL",
        maxBuffer: 64 * 1024 * 1024,
      });
      return stdout;
    } catch (error) {
      if (error instanceof Error && "killed" in error && error.killed) {
        throw new GitTimeoutError({ cause: error });
      }
      throw error;
    }
  }

  /** Runs a read-only Git command and returns its raw stdout bytes. */
  async runBuffer(args: string[]): Promise<Buffer> {
    try {
      const { stdout } = await exec("git", ["--literal-pathspecs", ...args], {
        cwd: this.root,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        timeout: this.timeoutMs,
        killSignal: "SIGKILL",
        maxBuffer: 64 * 1024 * 1024,
        encoding: "buffer",
      });
      return stdout;
    } catch (error) {
      if (error instanceof Error && "killed" in error && error.killed) {
        throw new GitTimeoutError({ cause: error });
      }
      throw error;
    }
  }

  async head(): Promise<string> {
    return (await this.run(["rev-parse", "--verify", "HEAD"])).trimEnd();
  }

  /** Throws a CheckoutError while an in-progress Git operation would expose unresolved files. */
  async assertNoOperation(): Promise<void> {
    if (!this.#gitDir) {
      const prefix = await this.run([
        "rev-parse",
        "--is-inside-work-tree",
        "--show-prefix",
      ]).catch((error: unknown) => {
        throw new CheckoutError("not_repository", { cause: error });
      });
      if (prefix.trimEnd() !== "true")
        throw new CheckoutError("not_repository");
      this.#gitDir = (
        await this.run(["rev-parse", "--absolute-git-dir"])
      ).trimEnd();
    }
    for (const operation of [
      "rebase-merge",
      "rebase-apply",
      "MERGE_HEAD",
      "CHERRY_PICK_HEAD",
      "REVERT_HEAD",
      "sequencer",
    ]) {
      if (await this.#exists(join(this.#gitDir, operation))) {
        throw new CheckoutError("operation_in_progress");
      }
    }
  }

  /**
   * Checks that the working copy can be written and synchronized: no Git
   * operation in progress, on the configured branch, and with no changes
   * outside Git. Finishes or undoes a write a crash interrupted first.
   */
  async ready(): Promise<void> {
    await this.assertNoOperation();
    await this.recover();
    const ref = await this.run(["symbolic-ref", "-q", "HEAD"]).catch(
      (error: unknown) => {
        throw new CheckoutError("detached_head", { cause: error });
      },
    );
    if (
      this.branch !== undefined &&
      ref.trimEnd() !== `refs/heads/${this.branch}`
    ) {
      throw new CheckoutError("wrong_branch");
    }
    await this.head().catch((error: unknown) => {
      throw new CheckoutError("no_commits", { cause: error });
    });
    if (
      await this.run(["status", "--porcelain", "-z", "--untracked-files=all"])
    ) {
      throw new CheckoutError("dirty");
    }
  }

  /** Whether Git has `path` in its index; ignored and submodule files are not. */
  async isTracked(path: string): Promise<boolean> {
    const files = await this.run(["ls-files", "-z", "--", path]);
    return files === `${path}\0`;
  }

  /** Records that `paths` are about to change while HEAD is `head`. */
  async beginWrite(paths: readonly string[], head: string): Promise<void> {
    await writeFile(this.#pendingFile(), JSON.stringify({ paths, head }));
  }

  async endWrite(): Promise<void> {
    await unlink(this.#pendingFile());
  }

  /**
   * Brings a pending write to a consistent state. If HEAD still points at the
   * recorded commit the write never landed, so the note is restored from
   * HEAD. If HEAD moved, the commit landed and only the index is refreshed.
   */
  async recover(): Promise<void> {
    const pending = await readFile(this.#pendingFile(), "utf8").catch(
      (error: unknown) => {
        if (isMissing(error)) return null;
        throw error;
      },
    );
    if (pending === null) return;
    try {
      // `path` is the format before moves (ADR-0020) wrote `paths`.
      const record = JSON.parse(pending) as {
        path?: string;
        paths?: string[];
        head: string;
      };
      const paths = record.paths ?? (record.path ? [record.path] : []);
      const landed = (await this.head()) !== record.head;
      for (const path of paths) {
        if (landed) {
          await this.run(["reset", "-q", "--", path]);
        } else if (await this.run(["ls-tree", "-z", "HEAD", "--", path])) {
          await this.run(["checkout", "HEAD", "--", path]);
        } else {
          await this.run([
            "rm",
            "-q",
            "--cached",
            "--ignore-unmatch",
            "--",
            path,
          ]);
          await rm(join(this.root, path), { force: true });
        }
      }
      await this.endWrite();
    } catch (error) {
      throw new CheckoutError("recovery_failed", { cause: error });
    }
  }

  /**
   * Fetches the notes branch and returns its commit ID. It only adds objects
   * and updates FETCH_HEAD, never HEAD, the index or the working tree, so it
   * can run outside the store lock while notes are read and written. Auto
   * maintenance is left to commits, which run under the lock.
   */
  async fetch(remote: GitRemote): Promise<FetchResult> {
    try {
      const branch = `refs/heads/${remote.branch}`;
      await this.run(["check-ref-format", branch]);
      await this.run([
        "fetch",
        "--no-tags",
        "--no-auto-maintenance",
        "--",
        remote.name,
        branch,
      ]);
      const upstreamOid = (
        await this.run(["rev-parse", "--verify", "FETCH_HEAD^{commit}"])
      ).trimEnd();
      return { ok: true, upstreamOid };
    } catch (cause) {
      return { ok: false, cause };
    }
  }

  async sync(
    remote: GitRemote,
    observer: {
      fetched(oids: { preRebaseOid: string; upstreamOid: string }): void;
      conflict(outcome: Extract<SyncOutcome, { kind: "conflict" }>): void;
    },
    prefetched?: FetchResult,
  ): Promise<SyncOutcome> {
    const branch = `refs/heads/${remote.branch}`;
    await this.run(["check-ref-format", branch]);
    const preRebaseOid = await this.head();
    const fetched = prefetched ?? (await this.fetch(remote));
    if (!fetched.ok) {
      return {
        kind: "error",
        step: "fetch",
        cause: fetched.cause,
        preRebaseOid,
      };
    }
    // Rebase onto the captured ID: a later fetch may move FETCH_HEAD.
    const { upstreamOid } = fetched;
    observer.fetched({ preRebaseOid, upstreamOid });
    try {
      // Replaying every local commit, even when upstream already has the same
      // change, keeps one commit per agent write and so its authorship.
      await this.run([
        "rebase",
        "--no-autostash",
        "--no-update-refs",
        "--no-gpg-sign",
        "--reapply-cherry-picks",
        "--empty=keep",
        upstreamOid,
      ]);
    } catch (cause) {
      let paths: string[];
      try {
        paths = (
          await this.run(["diff", "--name-only", "--diff-filter=U", "-z"])
        )
          .split("\0")
          .filter(Boolean);
      } catch (error) {
        await this.#abortRebase();
        throw error;
      }
      if (paths.length > 0) {
        const conflict = {
          kind: "conflict" as const,
          paths,
          preRebaseOid,
          upstreamOid,
        };
        // Keep the rebase in progress if the conflict cannot be recorded.
        observer.conflict(conflict);
        await this.#abortRebase();
        return conflict;
      }
      await this.#abortRebase();
      return {
        kind: "error",
        step: "rebase",
        cause,
        preRebaseOid,
        upstreamOid,
      };
    }
    try {
      await this.run(["push", "--", remote.name, `HEAD:${branch}`]);
    } catch (cause) {
      return { kind: "error", step: "push", cause, preRebaseOid, upstreamOid };
    }
    const pushedOid = await this.head();
    return { kind: "ok", preRebaseOid, upstreamOid, pushedOid };
  }

  async #abortRebase(): Promise<void> {
    const gitDir = this.#gitDir as string;
    if (
      !(await this.#exists(join(gitDir, "rebase-merge"))) &&
      !(await this.#exists(join(gitDir, "rebase-apply")))
    ) {
      return;
    }
    try {
      await this.run(["rebase", "--abort"]);
    } catch (error) {
      throw new CheckoutError("recovery_failed", { cause: error });
    }
  }

  #pendingFile(): string {
    return join(this.#gitDir as string, pendingWriteFile);
  }

  async #exists(path: string): Promise<boolean> {
    return lstat(path).then(
      () => true,
      (error: unknown) => {
        if (isMissing(error)) return false;
        throw error;
      },
    );
  }
}
