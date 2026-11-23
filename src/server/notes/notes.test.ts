/** Exercises the notes API against temporary Git repositories. */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { NotesGit, pendingWriteFile } from "./git.js";
import type {
  NotesStoreConfig,
  SyncLatch,
  SyncPause,
  SyncState,
} from "./index.js";
import {
  CheckoutError,
  InvalidNotePathError,
  NotesStore,
  RevisionConflictError,
  SyncPausedError,
} from "./index.js";
import { fitsPathLimits, normalizeNotePath } from "./paths.js";

// Every test here spawns real Git processes; Windows under load needs more than 5 s.
vi.setConfig({ testTimeout: 20_000 });

const author = { name: "Synthetic Agent", email: "agent@example.test" };
const committer = { name: "Notes Service", email: "service@example.test" };
const manualEditor = { name: "Manual Editor", email: "editor@example.test" };
const exec = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec("git", args, { cwd });
  return stdout.trim();
}

async function pushFromOther(
  other: string,
  file: string,
  content: string,
  message = "Edit from another clone",
): Promise<void> {
  await writeFile(join(other, file), content);
  await git(other, "add", file);
  await git(other, "commit", "-m", message);
  await git(other, "push", "origin", "main");
}

describe("NotesStore", () => {
  let template: string;
  let temp: string;
  let local: string;
  let other: string;
  let store: NotesStore;
  let states: SyncState[];

  function open(config: Partial<NotesStoreConfig> = {}): Promise<NotesStore> {
    return NotesStore.open({
      root: local,
      committer,
      remote: { name: "origin", branch: "main" },
      onStateChange: (state) => {
        states.push(state);
      },
      ...config,
    });
  }

  beforeAll(async () => {
    template = await mkdtemp(join(tmpdir(), "secondbrain-notes-template-"));
    const seed = join(template, "other");
    await git(
      template,
      "init",
      "--bare",
      "--initial-branch=main",
      "remote.git",
    );
    await git(
      template,
      "clone",
      "--config",
      "core.autocrlf=false",
      "remote.git",
      "other",
    );
    await git(seed, "remote", "set-url", "origin", "../remote.git");
    await git(seed, "config", "user.name", manualEditor.name);
    await git(seed, "config", "user.email", manualEditor.email);
    await git(seed, "config", "commit.gpgsign", "false");
    await pushFromOther(seed, "shared.md", "Common ancestor\n", "Seed");
    await git(
      template,
      "clone",
      "--config",
      "core.autocrlf=false",
      "remote.git",
      "local",
    );
    await git(
      join(template, "local"),
      "remote",
      "set-url",
      "origin",
      "../remote.git",
    );
  }, 20_000);

  afterAll(async () => {
    await rm(template, { recursive: true, force: true, maxRetries: 20 });
  });

  beforeEach(async () => {
    temp = await mkdtemp(join(tmpdir(), "secondbrain-notes-"));
    await cp(template, temp, { recursive: true });
    local = join(temp, "local");
    other = join(temp, "other");
    states = [];
    store = await open();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await store?.stop();
    if (temp)
      await rm(temp, {
        recursive: true,
        force: true,
        maxRetries: 20,
        retryDelay: 250,
      });
  });

  it("commits each write and deletion with distinct author and committer identities", async () => {
    const content = "A synthetic note\r\n";
    const revision = createHash("sha256").update(content).digest("hex");

    const note = await store.write("projects\\example.md", content, {
      author,
      message: "Record a synthetic note",
    });
    expect(note).toEqual({ path: "projects/example.md", content, revision });
    expect(await store.read(note.path)).toEqual(note);
    expect(await git(local, "log", "-1", "--format=%an|%ae|%cn|%ce|%s")).toBe(
      "Synthetic Agent|agent@example.test|Notes Service|service@example.test|Record a synthetic note",
    );
    expect(
      await git(
        local,
        "diff-tree",
        "--no-commit-id",
        "--name-only",
        "-r",
        "HEAD",
      ),
    ).toBe(note.path);

    expect(
      await store.writeWithCommit(note.path, content, {
        author,
        expectedRevision: revision,
      }),
    ).toEqual({ ...note, commitOid: null });
    await store.delete(note.path, { author, expectedRevision: revision });
    expect(await git(local, "rev-list", "--count", "origin/main..HEAD")).toBe(
      "2",
    );
    expect(await git(local, "log", "-1", "--format=%ae|%ce")).toBe(
      "agent@example.test|service@example.test",
    );
    await expect(store.read(note.path)).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(await git(local, "status", "--porcelain")).toBe("");
  });

  it("serializes revision checks and rejects stale writes and deletes", async () => {
    const original = await store.read("shared.md");
    const options = { author, expectedRevision: original.revision };
    const [first, second] = await Promise.allSettled([
      store.write(original.path, "First edit\n", options),
      store.write(original.path, "Stale edit\n", options),
    ]);
    expect(first.status).toBe("fulfilled");
    expect(second).toMatchObject({
      status: "rejected",
      reason: expect.any(RevisionConflictError),
    });
    await expect(store.delete(original.path, options)).rejects.toBeInstanceOf(
      RevisionConflictError,
    );
    expect((await store.read(original.path)).content).toBe("First edit\n");
    expect(await git(local, "rev-list", "--count", "origin/main..HEAD")).toBe(
      "1",
    );
  });

  it("restores edited, created and deleted notes if Git cannot commit", async () => {
    const original = await store.read("shared.md");
    const failing = { author: { ...author, name: "" } };
    await expect(
      store.write(original.path, "Failed edit\n", failing),
    ).rejects.toThrow();
    await expect(
      store.write("new/created.md", "Failed creation\n", failing),
    ).rejects.toThrow();
    await expect(
      store.delete(original.path, {
        ...failing,
        expectedRevision: original.revision,
      }),
    ).rejects.toThrow();

    expect(await store.read(original.path)).toEqual(original);
    expect(await store.list()).toEqual(["shared.md"]);
    expect(await git(local, "status", "--porcelain")).toBe("");
    expect(await git(local, "rev-list", "--count", "origin/main..HEAD")).toBe(
      "0",
    );
    expect(store.syncState.status).toBe("idle");
  });

  it("keeps a commit that landed before Git reported a failure", async () => {
    const run = NotesGit.prototype.run;
    vi.spyOn(NotesGit.prototype, "run").mockImplementation(async function (
      this: NotesGit,
      args,
      commitAuthor,
    ) {
      const output = await run.call(this, args, commitAuthor);
      if (args[0] === "commit") {
        // Simulates Git failing to finalize the index after moving HEAD.
        await git(local, "reset", "-q", "HEAD~1");
        await git(local, "reset", "-q", "--soft", "HEAD@{1}");
        throw new Error("Synthetic index failure");
      }
      return output;
    });

    const note = await store.write("shared.md", "Landed edit\n", { author });
    vi.restoreAllMocks();
    expect(await git(local, "log", "-1", "--format=%ae|%s")).toBe(
      "agent@example.test|Update note shared.md",
    );
    expect(await git(local, "status", "--porcelain")).toBe("");
    expect(await store.read("shared.md")).toEqual(note);
  });

  it("recovers a write interrupted by a restart on either side of the commit", async () => {
    const gitDir = join(local, ".git");
    const head = await git(local, "rev-parse", "HEAD");

    // Crash after writing the file, before committing it.
    await writeFile(join(local, "shared.md"), "Half-written edit\n");
    await writeFile(join(local, "orphan.md"), "Half-created note\n");
    await writeFile(
      join(gitDir, pendingWriteFile),
      JSON.stringify({ path: "shared.md", head }),
    );
    store = await open();
    expect(store.syncState.status).toBe("blocked");
    await rm(join(local, "orphan.md"));
    expect((await store.check()).status).toBe("idle");
    expect((await store.read("shared.md")).content).toBe("Common ancestor\n");

    // Crash after committing, before clearing the marker.
    await writeFile(join(local, "shared.md"), "Committed edit\n");
    await git(local, "add", "shared.md");
    await git(
      local,
      "-c",
      "user.name=A",
      "-c",
      "user.email=a@example.test",
      "commit",
      "-qm",
      "Committed",
    );
    await git(local, "reset", "-q", "HEAD~1");
    await git(local, "reset", "-q", "--soft", "HEAD@{1}");
    await writeFile(
      join(gitDir, pendingWriteFile),
      JSON.stringify({ path: "shared.md", head }),
    );
    store = await open();
    expect(store.syncState.status).toBe("idle");
    expect(await git(local, "status", "--porcelain")).toBe("");
    expect((await store.read("shared.md")).content).toBe("Committed edit\n");
    await expect(
      readFile(join(gitDir, pendingWriteFile)),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("blocks writes and sync on a dirty, detached or wrong-branch checkout and reports it", async () => {
    const head = await git(local, "rev-parse", "HEAD");
    const setups: [string, () => Promise<void>, () => Promise<void>][] = [
      [
        "dirty",
        () => writeFile(join(local, "shared.md"), "Unstaged manual edit\n"),
        () => git(local, "checkout", "--", "shared.md").then(() => undefined),
      ],
      [
        "dirty",
        async () => {
          await writeFile(join(local, "staged.md"), "Staged manual note\n");
          await git(local, "add", "staged.md");
        },
        async () => {
          await git(local, "rm", "-q", "--cached", "staged.md");
          await rm(join(local, "staged.md"));
        },
      ],
      [
        "dirty",
        () => writeFile(join(local, "untracked.md"), "Untracked note\n"),
        () => rm(join(local, "untracked.md")),
      ],
      [
        "wrong_branch",
        () =>
          git(local, "checkout", "-q", "-b", "maintenance").then(
            () => undefined,
          ),
        () => git(local, "checkout", "-q", "main").then(() => undefined),
      ],
      [
        "detached_head",
        () => git(local, "checkout", "-q", "--detach").then(() => undefined),
        () => git(local, "checkout", "-q", "main").then(() => undefined),
      ],
    ];

    for (const [code, setup, undo] of setups) {
      await setup();
      store = await open();
      expect(store.syncState).toMatchObject({ status: "blocked", code });
      await expect(
        store.write("agent.md", "Agent note\n", { author }),
      ).rejects.toMatchObject({ name: "CheckoutError", code });
      expect(await store.syncOnce()).toMatchObject({ status: "blocked", code });
      expect(await git(local, "rev-parse", "HEAD")).toBe(head);
      await undo();
      expect((await store.check()).status).toBe("idle");
    }
    expect(await git(temp, "--git-dir=remote.git", "rev-parse", "main")).toBe(
      head,
    );
  });

  it("rejects unsafe paths, links and case aliases on every platform", async () => {
    await store.write("Topics/Exact.md", "Exact spelling\n", { author });
    const outside = join(temp, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "private.md"), "Outside the notes clone\n");
    await symlink(outside, join(local, "linked"), "junction");

    for (const path of [
      "../escape.md",
      "nested\\..\\escape.md",
      "/absolute.md",
      "C:\\absolute.md",
      ".GiT/private.md",
      "not-markdown.txt",
      "linked/private.md",
      "SHARED.md",
      "topics/new.md",
      "Topics/exact.md",
    ]) {
      await expect(
        store.write(path, "Rejected\n", { author }),
      ).rejects.toBeInstanceOf(InvalidNotePathError);
    }
    for (const path of ["linked/private.md", "Shared.md", "topics/Exact.md"]) {
      await expect(store.read(path)).rejects.toBeInstanceOf(
        InvalidNotePathError,
      );
    }
    await expect(store.list("../outside")).rejects.toBeInstanceOf(
      InvalidNotePathError,
    );
    await rm(join(local, "linked"));
    expect(await store.list()).toEqual(["Topics/Exact.md", "shared.md"]);
    expect(await git(local, "ls-files")).toBe("Topics/Exact.md\nshared.md");
  });

  it("rejects names and paths beyond the filesystem byte limits before touching the disk", async () => {
    // Writing a 255-byte name would exceed MAX_PATH on Windows checkouts.
    const longest = `${"é".repeat(126)}.md`;
    expect(normalizeNotePath(`topics/${longest}`)).toBe(`topics/${longest}`);
    expect(fitsPathLimits(`topics/${longest}`)).toBe(true);

    const head = await git(local, "rev-parse", "HEAD");
    for (const path of [
      `${"a".repeat(253)}.md`,
      // 130 characters but 260 UTF-8 bytes.
      `${"é".repeat(130)}.md`,
      `${"d".repeat(300)}/note.md`,
      `${"d/".repeat(2_048)}note.md`,
    ]) {
      expect(fitsPathLimits(path)).toBe(false);
      await expect(
        store.write(path, "Rejected\n", { author }),
      ).rejects.toBeInstanceOf(InvalidNotePathError);
      await expect(store.read(path)).rejects.toBeInstanceOf(
        InvalidNotePathError,
      );
    }
    await expect(store.list(`${"d".repeat(300)}/`)).rejects.toBeInstanceOf(
      InvalidNotePathError,
    );
    expect(await git(local, "rev-parse", "HEAD")).toBe(head);
    expect(await git(local, "status", "--porcelain")).toBe("");
  });

  it("rejects a file symlink", async (context) => {
    const outside = join(temp, "outside.md");
    await writeFile(outside, "Outside the notes clone\n");
    try {
      await symlink(outside, join(local, "link.md"), "file");
    } catch {
      context.skip(); // Windows without the symlink privilege.
    }
    await expect(store.read("link.md")).rejects.toBeInstanceOf(
      InvalidNotePathError,
    );
  });

  it("lists Markdown by prefix and searches its content as a literal substring", async () => {
    await store.write("topics/alpha.md", "One\nA [sYnThEtIc] example.\n", {
      author,
    });
    await store.write("topics/beta.md", "Another [SYNTHETIC] example.\n", {
      author,
    });

    expect(await store.list("topics\\")).toEqual([
      "topics/alpha.md",
      "topics/beta.md",
    ]);
    expect(await store.search("[synthetic]", 1)).toEqual([
      {
        path: "topics/alpha.md",
        excerpt: expect.stringContaining("[sYnThEtIc]"),
      },
    ]);
    expect(await store.search("[synthetic]", 10)).toHaveLength(2);
    expect(await store.search("[synthetic]", 0)).toEqual([]);
  });

  it("rebases over a remote edit and pushes local commits", async () => {
    await store.write("local.md", "Local edit\n", { author });
    await pushFromOther(other, "remote.md", "Remote edit\n");

    expect(await store.syncOnce()).toMatchObject({
      status: "ok",
      lastSuccessAt: expect.any(String),
      code: null,
      lastError: null,
    });
    expect(states.map(({ status }) => status)).toEqual(["syncing", "ok"]);
    expect((await store.read("remote.md")).content).toBe("Remote edit\n");
    await git(other, "pull", "--ff-only");
    expect(await git(other, "show", "HEAD:local.md")).toBe("Local edit");
    expect(await git(other, "log", "-1", "--format=%ae|%ce")).toBe(
      "agent@example.test|service@example.test",
    );
  });

  it("keeps the agent's commit when upstream already has the same edit", async () => {
    await store.write("shared.md", "Same edit\n", { author });
    await pushFromOther(other, "shared.md", "Same edit\n");

    expect((await store.syncOnce()).status).toBe("ok");
    await git(other, "pull", "--ff-only");
    expect((await git(other, "log", "--format=%ae|%s")).split("\n")).toEqual([
      "agent@example.test|Update note shared.md",
      "editor@example.test|Edit from another clone",
      "editor@example.test|Seed",
    ]);
  });

  it("retries a push rejected by a concurrent remote advance", async () => {
    await store.write("local.md", "Local edit\n", { author });
    await writeFile(join(other, "remote.md"), "Remote edit\n");
    await git(other, "add", "remote.md");
    await git(other, "commit", "-m", "Concurrent edit");
    // Advances the remote between our fetch and our push, once.
    await writeFile(
      join(local, ".git", "hooks", "pre-push"),
      [
        "#!/bin/sh",
        "unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE",
        `git -C "${other.replaceAll("\\", "/")}" push -q origin main`,
        'rm -f "$0"',
        "",
      ].join("\n"),
      { mode: 0o755 },
    );

    expect(await store.syncOnce()).toMatchObject({
      status: "error",
      code: "push_failed",
    });
    expect(await store.syncOnce()).toMatchObject({ status: "ok" });
    await git(other, "pull", "--ff-only");
    expect(await git(other, "show", "HEAD:local.md")).toBe("Local edit");
    expect(await git(other, "show", "HEAD:remote.md")).toBe("Remote edit");
  });

  it("times out a stalled transport and releases the lock", async () => {
    await git(local, "remote", "add", "stalled", "ssh://stalled.invalid/x.git");
    await git(
      local,
      "config",
      "core.sshCommand",
      'node -e "setTimeout(() => {}, 4000)"',
    );
    store = await open({
      remote: { name: "stalled", branch: "main" },
      gitTimeoutMs: 1_000,
    });

    expect(await store.syncOnce()).toMatchObject({
      status: "error",
      code: "timeout",
    });
    await store.write("after.md", "Still writable\n", { author });
    expect(await git(local, "log", "-1", "--format=%s")).toBe(
      "Update note after.md",
    );
  });

  it("keeps credentials, Git output and conflicting paths out of the sync state", async () => {
    const secret = "synthetic-token-5c3a";
    await git(
      local,
      "remote",
      "add",
      "leaky",
      `http://agent:${secret}@127.0.0.1:9/notes.git`,
    );
    store = await open({ remote: { name: "leaky", branch: "main" } });
    expect(await store.syncOnce()).toMatchObject({
      status: "error",
      code: "fetch_failed",
      lastError: "Could not fetch the notes remote",
    });

    store = await open();
    await store.write("private-diagnosis.md", "Private content\n", { author });
    await pushFromOther(other, "private-diagnosis.md", "Conflicting content\n");
    expect(await store.syncOnce()).toMatchObject({ code: "conflict" });
    expect(store.conflictingPaths).toEqual(["private-diagnosis.md"]);

    const reported = JSON.stringify(states);
    for (const leak of [secret, "127.0.0.1", "private-diagnosis", "content"]) {
      expect(reported).not.toContain(leak);
    }
  });

  it("aborts a real rebase conflict and pauses periodic sync until resumed", async () => {
    await store.write("shared.md", "Local change on the same line\n", {
      author,
    });
    const localHead = await git(local, "rev-parse", "HEAD");
    await pushFromOther(other, "shared.md", "Remote change on the same line\n");

    store.startPeriodicSync(40);
    await vi.waitFor(() => expect(store.syncState.status).toBe("conflict"), {
      timeout: 10_000,
    });
    await store.stop();
    expect(store.syncState).toMatchObject({
      lastSuccessAt: null,
      code: "conflict",
    });
    expect(store.conflictingPaths).toEqual(["shared.md"]);
    expect(await git(local, "rev-parse", "HEAD")).toBe(localHead);
    expect(await git(local, "status", "--porcelain")).toBe("");
    expect((await store.read("shared.md")).content).toBe(
      "Local change on the same line\n",
    );
    const sync = vi.spyOn(NotesGit.prototype, "sync");
    vi.useFakeTimers();
    try {
      store.startPeriodicSync(40);
      await vi.advanceTimersByTimeAsync(120);
      expect(sync).not.toHaveBeenCalled();
    } finally {
      await store.stop();
      vi.useRealTimers();
    }
    expect(states.map(({ status }) => status)).toEqual(["syncing", "conflict"]);

    await writeFile(join(local, "untracked.md"), "Owner edit\n");
    await expect(store.resume()).resolves.toMatchObject({
      status: "conflict",
      code: "conflict",
    });
    expect(store.conflictingPaths).toEqual(["shared.md"]);
    expect((await store.check()).status).toBe("conflict");
    await rm(join(local, "untracked.md"));

    sync.mockResolvedValueOnce({
      kind: "error",
      step: "fetch",
      cause: new Error("Private URL"),
    });
    const write = expect(
      store.write("queued.md", "Must stay paused", { author }),
    ).rejects.toBeInstanceOf(SyncPausedError);
    const failedResume = store.resume();
    await write;
    await expect(failedResume).resolves.toMatchObject({
      status: "conflict",
      code: "conflict",
      lastError: expect.stringContaining("Could not fetch"),
    });
    expect(store.conflictingPaths).toEqual(["shared.md"]);
    expect((await store.syncOnce()).status).toBe("conflict");
    expect(sync).toHaveBeenCalledTimes(1);

    await git(local, "reset", "--hard", "origin/main");
    await expect(store.resume()).resolves.toMatchObject({ status: "ok" });
    expect(store.conflictingPaths).toEqual([]);
    expect(await store.resume()).toBe(store.syncState);
    expect(sync).toHaveBeenCalledTimes(2);
    expect((await store.read("shared.md")).content).toBe(
      "Remote change on the same line\n",
    );
  });

  it("persists a conflict pause, restores it on reopen and clears it on a successful resume", async () => {
    let saved: SyncPause | null = null;
    const saves: (SyncPause | null)[] = [];
    const latch: SyncLatch = {
      load: () => saved,
      save: (pause) => {
        saves.push(pause);
        saved = pause;
      },
    };
    await store.stop();
    store = await open({ latch });
    await store.write("shared.md", "Local change\n", { author });
    const localHead = await git(local, "rev-parse", "HEAD");
    await pushFromOther(other, "shared.md", "Remote change\n");
    const upstream = await git(other, "rev-parse", "HEAD");

    const conflict = await store.syncOnce();
    expect(conflict).toMatchObject({
      status: "conflict",
      since: expect.any(String),
    });
    expect(saved).toEqual({
      code: "conflict",
      since: conflict.since,
      lastSuccessAt: null,
      preRebaseOid: localHead,
      upstreamOid: upstream,
      paths: ["shared.md"],
    });
    await store.stop();

    // A restart: the reopened store is paused before any sync runs.
    const sync = vi.spyOn(NotesGit.prototype, "sync");
    store = await open({ latch, syncBeforeFirstWrite: true });
    expect(store.syncState).toMatchObject({
      status: "conflict",
      code: "conflict",
      since: conflict.since,
    });
    expect(store.conflictingPaths).toEqual(["shared.md"]);
    await expect(
      store.write("new.md", "Blocked", { author }),
    ).rejects.toBeInstanceOf(SyncPausedError);
    expect((await store.syncOnce()).status).toBe("conflict");
    expect(sync).not.toHaveBeenCalled();
    expect(await git(local, "rev-parse", "HEAD")).toBe(localHead);

    // A failed resume keeps the original pause.
    sync.mockResolvedValueOnce({ kind: "error", step: "fetch", cause: null });
    expect(await store.resume()).toMatchObject({
      status: "conflict",
      since: conflict.since,
    });
    expect(saved).not.toBeNull();

    sync.mockRestore();
    await git(local, "reset", "--hard", "origin/main");
    expect((await store.resume()).status).toBe("ok");
    expect(saved).toBeNull();
    expect(saves.at(-1)).toBeNull();
    await store.stop();
    store = await open({ latch });
    expect(store.syncState.status).toBe("idle");
  });

  it("keeps the pause in memory when the latch cannot save it", async () => {
    await store.stop();
    store = await open({
      latch: {
        load: () => null,
        save: () => {
          throw new Error("Synthetic SQLite failure");
        },
      },
    });
    await store.write("shared.md", "Local change\n", { author });
    await pushFromOther(other, "shared.md", "Remote change\n");
    expect((await store.syncOnce()).status).toBe("conflict");
    await expect(
      store.write("new.md", "Blocked", { author }),
    ).rejects.toBeInstanceOf(SyncPausedError);
  });

  it("holds the first write after boot until a sync attempt finishes", async () => {
    await store.write("shared.md", "Local change\n", { author });
    await store.stop();
    const release = Promise.withResolvers<void>();
    const sync = vi
      .spyOn(NotesGit.prototype, "sync")
      .mockImplementation(async () => {
        await release.promise;
        return { kind: "conflict", paths: ["shared.md"] };
      });
    store = await open({ syncBeforeFirstWrite: true });
    const head = await git(local, "rev-parse", "HEAD");
    let settled = false;
    const write = store
      .write("new.md", "Racing the boot sync", { author })
      .finally(() => {
        settled = true;
      });
    await vi.waitFor(() => expect(sync).toHaveBeenCalledTimes(1), {
      timeout: 10_000,
    });
    await delay(20);
    expect(settled).toBe(false);
    release.resolve();
    await expect(write).rejects.toBeInstanceOf(SyncPausedError);
    expect(await git(local, "rev-parse", "HEAD")).toBe(head);

    // Without the option, a write does not wait for sync.
    await store.stop();
    sync.mockClear();
    store = await open();
    await store.write("other.md", "No gate", { author });
    expect(sync).not.toHaveBeenCalled();
  });

  it("keeps the first write waiting until a sync reaches the remote, through a blocked boot and a resume", async () => {
    await store.stop();
    const sync = vi
      .spyOn(NotesGit.prototype, "sync")
      .mockResolvedValue({ kind: "ok" });

    // A dirty checkout at boot fails before any fetch, so it does not count.
    await writeFile(join(local, "stray.md"), "Untracked\n");
    store = await open({ syncBeforeFirstWrite: true });
    expect(await store.syncOnce()).toMatchObject({
      status: "blocked",
      code: "dirty",
    });
    expect(sync).not.toHaveBeenCalled();
    await rm(join(local, "stray.md"));
    await store.write("first.md", "After the fix\n", { author });
    expect(sync).toHaveBeenCalledTimes(1);
    await store.write("second.md", "No second wait\n", { author });
    expect(sync).toHaveBeenCalledTimes(1);

    // A successful resume is the boot sync of a store that started paused.
    await store.stop();
    sync.mockClear();
    let saved: SyncPause | null = {
      code: "conflict",
      since: "2026-11-23T10:00:00.000Z",
      lastSuccessAt: null,
      preRebaseOid: null,
      upstreamOid: null,
      paths: ["shared.md"],
    };
    const latch: SyncLatch = {
      load: () => saved,
      save: (pause) => {
        saved = pause;
      },
    };
    store = await open({ latch, syncBeforeFirstWrite: true });
    expect((await store.resume()).status).toBe("ok");
    expect(saved).toBeNull();
    expect(sync).toHaveBeenCalledTimes(1);
    await store.write("third.md", "After resume\n", { author });
    expect(sync).toHaveBeenCalledTimes(1);
  });

  it("reports a missing working copy even while a conflict pause is saved", async () => {
    const plain = join(temp, "plain");
    await mkdir(plain);
    const pause: SyncPause = {
      code: "conflict",
      since: "2026-11-23T10:00:00.000Z",
      lastSuccessAt: null,
      preRebaseOid: null,
      upstreamOid: null,
      paths: ["shared.md"],
    };
    const save = vi.fn();
    const notGit = await open({
      root: plain,
      latch: { load: () => pause, save },
    });
    expect(notGit.syncState).toMatchObject({
      status: "blocked",
      code: "not_repository",
    });
    expect(await notGit.resume()).toMatchObject({ code: "not_repository" });
    expect(await notGit.syncOnce()).toMatchObject({ code: "not_repository" });
    await expect(
      notGit.write("new.md", "Blocked", { author }),
    ).rejects.toBeInstanceOf(SyncPausedError);
    expect(save).not.toHaveBeenCalled();

    // Other checkout problems keep the pause in front.
    await writeFile(join(local, "stray.md"), "Untracked\n");
    await store.stop();
    store = await open({ latch: { load: () => pause, save } });
    expect(store.syncState).toMatchObject({ status: "conflict" });
    expect(save).not.toHaveBeenCalled();
  });

  it("aborts the rebase even when conflict inspection fails", async () => {
    await store.write("shared.md", "Local change\n", { author });
    const localHead = await git(local, "rev-parse", "HEAD");
    await pushFromOther(other, "shared.md", "Remote change\n");
    const run = NotesGit.prototype.run;
    vi.spyOn(NotesGit.prototype, "run").mockImplementation(function (
      this: NotesGit,
      args,
      commitAuthor,
    ) {
      if (args.includes("--diff-filter=U"))
        return Promise.reject(new Error("Synthetic inspection failure"));
      return run.call(this, args, commitAuthor);
    });

    expect(await store.syncOnce()).toMatchObject({
      status: "error",
      code: "sync_failed",
    });
    expect(await git(local, "rev-parse", "HEAD")).toBe(localHead);
    expect(await git(local, "status", "--porcelain")).toBe("");
  });

  it("blocks every note operation when the rebase cannot be aborted", async () => {
    await store.write("shared.md", "Local change\n", { author });
    await pushFromOther(other, "shared.md", "Remote change\n");
    const run = NotesGit.prototype.run;
    vi.spyOn(NotesGit.prototype, "run").mockImplementation(function (
      this: NotesGit,
      args,
      commitAuthor,
    ) {
      if (args.includes("--abort"))
        return Promise.reject(new Error("Synthetic abort failure"));
      return run.call(this, args, commitAuthor);
    });

    expect(await store.syncOnce()).toMatchObject({
      status: "blocked",
      code: "recovery_failed",
    });
    vi.restoreAllMocks();
    for (const operation of [
      store.read("shared.md"),
      store.list(),
      store.search("change", 10),
      store.write("other.md", "Blocked\n", { author }),
    ]) {
      await expect(operation).rejects.toMatchObject({
        code: "operation_in_progress",
      });
    }
    expect(await store.syncOnce()).toMatchObject({
      status: "blocked",
      code: "operation_in_progress",
    });

    await git(local, "rebase", "--abort");
    expect((await store.check()).status).toBe("idle");
    expect((await store.read("shared.md")).content).toBe("Local change\n");
  });

  it("contains a rejecting asynchronous observer on timer-driven sync", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      store = await open({
        onStateChange: async () => {
          throw new Error("Synthetic observer failure");
        },
      });
      store.startPeriodicSync(20);
      await vi.waitFor(
        () =>
          expect(store.syncState).toMatchObject({
            status: "ok",
            observerFailed: true,
          }),
        { timeout: 10_000 },
      );
      await store.stop();
      await delay(0);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("keeps sync disabled when no remote is configured", async () => {
    const localOnly = await NotesStore.open({ root: local, committer });
    localOnly.startPeriodicSync(40);
    expect(await localOnly.syncOnce()).toEqual({
      status: "disabled",
      lastSuccessAt: null,
      code: null,
      lastError: null,
    });
    localOnly.stop();
  });

  it("reports a checkout that is not a Git working copy", async () => {
    const plain = join(temp, "plain");
    await mkdir(plain);
    const notGit = await NotesStore.open({ root: plain, committer });
    expect(notGit.syncState).toMatchObject({
      status: "blocked",
      code: "not_repository",
    });
    await expect(notGit.read("note.md")).rejects.toBeInstanceOf(CheckoutError);
  });
});
