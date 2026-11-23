/** Runs Git commands for the notes working copy and aborts failed rebases. */
import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { isMissing } from "./paths.js";

const exec = promisify(execFile);

export interface GitIdentity {
  name: string;
  email: string;
}

export interface GitRemote {
  name: string;
  branch: string;
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    if (
      "stderr" in error &&
      typeof error.stderr === "string" &&
      error.stderr.trim()
    ) {
      return error.stderr.trim();
    }
    return error.message;
  }
  return String(error);
}

export class NotesGit {
  constructor(
    private readonly root: string,
    private readonly committer: GitIdentity,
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
    const { stdout } = await exec("git", ["--literal-pathspecs", ...args], {
      cwd: this.root,
      env,
    });
    return stdout;
  }

  async ready(): Promise<string> {
    if (
      (
        await this.run(["rev-parse", "--is-inside-work-tree", "--show-prefix"])
      ).trimEnd() !== "true"
    ) {
      throw new Error("The notes root must be the root of a Git working copy");
    }

    const gitDir = (
      await this.run(["rev-parse", "--absolute-git-dir"])
    ).trimEnd();
    const operations = [
      "rebase-merge",
      "rebase-apply",
      "MERGE_HEAD",
      "CHERRY_PICK_HEAD",
      "REVERT_HEAD",
      "sequencer",
    ];
    for (const operation of operations) {
      if (await this.exists(join(gitDir, operation))) {
        throw new Error(
          `Finish the in-progress Git operation before using the notes working copy (${operation})`,
        );
      }
    }
    return gitDir;
  }

  async sync(
    remote: GitRemote,
  ): Promise<{ paths: string[]; message: string } | null> {
    const gitDir = await this.ready();
    const branch = `refs/heads/${remote.branch}`;
    await this.run(["check-ref-format", branch]);
    await this.run(["fetch", "--no-tags", "--", remote.name, branch]);
    try {
      await this.run([
        "rebase",
        "--no-autostash",
        "--no-update-refs",
        "--no-gpg-sign",
        "FETCH_HEAD",
      ]);
    } catch (error) {
      const paths = (
        await this.run(["diff", "--name-only", "--diff-filter=U", "-z"])
      )
        .split("\0")
        .filter(Boolean);
      let message = paths.length
        ? `Git rebase conflict in: ${paths.join(", ")}`
        : errorMessage(error);
      if (
        (await this.exists(join(gitDir, "rebase-merge"))) ||
        (await this.exists(join(gitDir, "rebase-apply")))
      ) {
        try {
          await this.run(["rebase", "--abort"]);
        } catch (abortError) {
          message += `\nGit rebase abort failed: ${errorMessage(abortError)}`;
        }
      }
      if (paths.length) return { paths, message };
      throw new Error(message, { cause: error });
    }
    await this.run(["push", "--", remote.name, `HEAD:${branch}`]);
    return null;
  }

  private async exists(path: string): Promise<boolean> {
    return lstat(path).then(
      () => true,
      (error: unknown) => {
        if (isMissing(error)) return false;
        throw error;
      },
    );
  }
}
