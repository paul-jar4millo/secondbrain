/** Exercises the notes API against temporary Git repositories. */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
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
  afterEach,
  beforeEach,
  describe,
  expect,
  expectTypeOf,
  it,
  vi,
} from "vitest";
import { openDatabase } from "../data/db.js";
import { getNotesSyncState } from "../data/sync.js";
import { NotesGit, pendingWriteFile } from "./git.js";
import type { NotesStoreConfig, ScopedNotes, SyncState } from "./index.js";
import {
  CheckoutError,
  InvalidNotePathError,
  NotesStore,
  RevisionConflictError,
  SyncPausedError,
} from "./index.js";
import { fitsPathLimits } from "./paths.js";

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

  beforeEach(async () => {
    temp = await mkdtemp(join(tmpdir(), "secondbrain-notes-"));
    const remote = join(temp, "remote.git");
    local = join(temp, "local");
    other = join(temp, "other");
    states = [];
    await git(temp, "init", "--bare", "--initial-branch=main", remote);
    await git(temp, "clone", "--config", "core.autocrlf=false", remote, other);
    await git(other, "config", "user.name", manualEditor.name);
    await git(other, "config", "user.email", manualEditor.email);
    await git(other, "config", "commit.gpgsign", "false");
    await pushFromOther(other, "shared.md", "Common ancestor\n", "Seed");
    await git(temp, "clone", "--config", "core.autocrlf=false", remote, local);
    store = await open();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    store?.stop();
    if (store?.syncState.status === "syncing") await store.syncOnce();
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

    // A byte-identical write returns the current revision with no commit.
    expect(
      await store.write(note.path, content, {
        author,
        expectedRevision: revision,
      }),
    ).toEqual(note);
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
    // The first write synced once; the failed writes left that state alone.
    expect(store.syncState.status).toBe("ok");
  });

  it("never touches an existing file that Git does not track", async () => {
    await pushFromOther(other, ".gitignore", "private.md\n");
    await store.syncOnce();
    const content = "The only copy\n";
    await writeFile(join(local, "private.md"), content);
    const head = await git(local, "rev-parse", "HEAD");

    const { revision } = await store.read("private.md");
    for (const operation of [
      () => store.write("private.md", "Replaced\n", { author }),
      () => store.write("private.md", content, { author }),
      () => store.delete("private.md", { author, expectedRevision: revision }),
    ]) {
      await expect(operation()).rejects.toBeInstanceOf(InvalidNotePathError);
      expect(await readFile(join(local, "private.md"), "utf8")).toBe(content);
    }
    expect(await git(local, "rev-parse", "HEAD")).toBe(head);
    expect(store.syncState.status).toBe("ok");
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

  it("rejects paths over the UTF-8 byte limits before touching the disk", async () => {
    // "é" is two bytes in UTF-8: 128 of them pass a 255-character check
    // but not the 255-byte one.
    expect(fitsPathLimits(["é".repeat(127)])).toBe(true);
    expect(fitsPathLimits(["é".repeat(128)])).toBe(false);
    expect(fitsPathLimits(Array(16).fill("a".repeat(255)))).toBe(true);
    expect(fitsPathLimits(Array(17).fill("a".repeat(241)))).toBe(false);

    for (const path of [
      `${"é".repeat(128)}.md`,
      `${"dir/".repeat(1_100)}note.md`,
    ]) {
      await expect(
        store.write(path, "Rejected\n", { author }),
      ).rejects.toBeInstanceOf(InvalidNotePathError);
      await expect(store.read(path)).rejects.toBeInstanceOf(
        InvalidNotePathError,
      );
    }
  });

  it("makes the first write after boot wait for one sync attempt", async () => {
    await pushFromOther(other, "remote.md", "Remote edit while down\n");
    store = await open();
    states = [];

    await store.write("local.md", "First write\n", { author });
    // The write landed on top of the remote edit, not on the stale checkout.
    expect(await git(local, "log", "--format=%s", "-2")).toBe(
      "Update note local.md\nEdit from another clone",
    );
    expect((await store.read("remote.md")).content).toBe(
      "Remote edit while down\n",
    );

    await store.write("second.md", "No extra sync\n", { author });
    expect(states.map(({ status }) => status)).toEqual(["syncing", "ok"]);
  });

  it("lets the first write proceed when that sync attempt fails", async () => {
    await git(local, "remote", "add", "down", "http://127.0.0.1:9/notes.git");
    store = await open({ remote: { name: "down", branch: "main" } });

    await store.write("local.md", "Offline write\n", { author });
    expect(store.syncState).toMatchObject({
      status: "error",
      code: "fetch_failed",
    });
    expect((await store.read("local.md")).content).toBe("Offline write\n");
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

  it("binds a view to one filter for list, read, search and write", async () => {
    await store.write("public/a.md", "Shared [synthetic] text\n", { author });
    const hidden = await store.write(
      "private/b.md",
      "Hidden [synthetic] text\n",
      { author },
    );
    const view = store.view((path) => !path.startsWith("private/"));

    expect(await view.list()).toEqual(["public/a.md", "shared.md"]);
    expect(await view.readAll()).toEqual([
      {
        path: "public/a.md",
        content: "Shared [synthetic] text\n",
        revision: createHash("sha256")
          .update("Shared [synthetic] text\n")
          .digest("hex"),
      },
      expect.objectContaining({ path: "shared.md" }),
    ]);
    expect(await view.search("[synthetic]", 10)).toEqual([
      { path: "public/a.md", excerpt: expect.any(String) },
    ]);
    await expect(view.read(hidden.path)).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(
      view.writeWithCommit(hidden.path, "Overwrite\n", {
        author,
        expectedRevision: hidden.revision,
      }),
    ).rejects.toMatchObject({ code: "ENOENT" });
    // A caller cannot widen its own view through the write options.
    await expect(
      view.writeWithCommit(hidden.path, "Overwrite\n", {
        author,
        expectedRevision: hidden.revision,
        ...{ visible: () => true },
      }),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect((await store.read(hidden.path)).content).toBe(
      "Hidden [synthetic] text\n",
    );
  });

  it("gives tools no unfiltered note access", () => {
    // Checked by the type checker: tools get ScopedNotes (ADR-0012).
    expectTypeOf<ScopedNotes>().toHaveProperty("view");
    expectTypeOf<ScopedNotes>().not.toHaveProperty("read");
    expectTypeOf<ScopedNotes>().not.toHaveProperty("list");
    expectTypeOf<ScopedNotes>().not.toHaveProperty("search");
    expectTypeOf<ScopedNotes>().not.toHaveProperty("write");
    expectTypeOf<ScopedNotes>().not.toHaveProperty("writeWithCommit");
    expectTypeOf<ScopedNotes>().not.toHaveProperty("delete");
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
    // The first write synced once before committing, then the explicit sync.
    expect(states.map(({ status }) => status)).toEqual([
      "syncing",
      "ok",
      "syncing",
      "ok",
    ]);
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
      timeout: 5_000,
    });
    // The first write synced once before the remote change; that success stays.
    expect(store.syncState).toMatchObject({
      lastSuccessAt: expect.any(String),
      code: "conflict",
    });
    expect(store.conflictingPaths).toEqual(["shared.md"]);
    expect(await git(local, "rev-parse", "HEAD")).toBe(localHead);
    expect(await git(local, "status", "--porcelain")).toBe("");
    expect((await store.read("shared.md")).content).toBe(
      "Local change on the same line\n",
    );
    await delay(120);
    // The first write's sync, then one periodic run; the pause stops the rest.
    expect(states.map(({ status }) => status)).toEqual([
      "syncing",
      "ok",
      "syncing",
      "conflict",
    ]);

    await git(local, "reset", "--hard", "origin/main");
    expect((await store.resume()).status).toBe("ok");
    expect(store.conflictingPaths).toEqual([]);
    store.stop();
    expect((await store.read("shared.md")).content).toBe(
      "Remote change on the same line\n",
    );
  });

  it("serves reads while a fetch from the remote is stalled", async () => {
    await store.write("fast.md", "Local\n", { author });
    let release!: () => void;
    const stalled = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetch = NotesGit.prototype.fetch;
    vi.spyOn(NotesGit.prototype, "fetch").mockImplementation(async function (
      this: NotesGit,
      remote,
    ) {
      await stalled;
      return fetch.call(this, remote);
    });
    const sync = store.syncOnce();
    let syncSettled = false;
    void sync.finally(() => {
      syncSettled = true;
    });
    // The fetch cannot finish before release(), so these complete only if
    // they do not wait on it. No wall-clock limit: spawning Git is slow on
    // Windows, and a timing threshold there fails without any regression.
    expect((await store.read("fast.md")).content).toBe("Local\n");
    expect(await store.list()).toContain("fast.md");
    await store.write("during.md", "Written during the fetch\n", { author });
    expect(syncSettled).toBe(false);
    release();
    expect((await sync).status).toBe("ok");
    expect(await git(other, "ls-remote", "origin", "main")).toContain(
      await git(local, "rev-parse", "HEAD"),
    );
  });

  it("keeps the conflict pause and blocks writes until a resume succeeds", async () => {
    const original = await store.read("shared.md");
    const { revision } = await store.write("shared.md", "Local change\n", {
      author,
      expectedRevision: original.revision,
    });
    await pushFromOther(other, "shared.md", "Remote change\n");
    // The fetch runs outside the lock, so a write made meanwhile commits
    // before the conflict is known; writes after the pause are refused.
    const sync = store.syncOnce();
    await store.write("during-fetch.md", "Before the pause\n", { author });
    expect((await sync).status).toBe("conflict");
    const localHead = await git(local, "rev-parse", "HEAD");
    await expect(
      store.write("queued.md", "Must stay paused\n", { author }),
    ).rejects.toBeInstanceOf(SyncPausedError);
    await expect(
      store.delete("shared.md", { author, expectedRevision: revision }),
    ).rejects.toBeInstanceOf(SyncPausedError);
    expect((await store.read("shared.md")).content).toBe("Local change\n");

    // A blocked checkout neither replaces the pause nor clears it later.
    await writeFile(join(local, "untracked.md"), "Owner edit\n");
    expect((await store.check()).status).toBe("conflict");
    expect(await store.resume()).toMatchObject({
      status: "conflict",
      code: "conflict",
    });
    await rm(join(local, "untracked.md"));
    expect((await store.check()).status).toBe("conflict");

    // Neither does a resume that cannot reach the remote...
    vi.spyOn(NotesGit.prototype, "sync").mockResolvedValueOnce({
      kind: "error",
      step: "fetch",
      cause: new Error("Synthetic private URL"),
    });
    expect(await store.resume()).toMatchObject({
      status: "conflict",
      code: "conflict",
      lastError: expect.stringContaining("Could not fetch the notes remote"),
    });
    // ...or one that finds the same conflict.
    expect((await store.resume()).status).toBe("conflict");
    expect(store.conflictingPaths).toEqual(["shared.md"]);
    expect((await store.syncOnce()).status).toBe("conflict");
    expect(await git(local, "rev-parse", "HEAD")).toBe(localHead);
    expect(JSON.stringify(states)).not.toContain("Synthetic private URL");

    // The owner reconciles both edits in another clone and resumes.
    await git(other, "fetch", local, "main");
    await git(other, "merge", "-q", "-s", "ours", "--no-edit", "FETCH_HEAD");
    await git(other, "push", "origin", "main");
    expect((await store.resume()).status).toBe("ok");
    expect(store.conflictingPaths).toEqual([]);
    expect((await store.read("shared.md")).content).toBe("Remote change\n");
    await store.write("after.md", "Writable again\n", { author });
    expect((await store.resume()).status).toBe("ok");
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
        onStateChange: async (state) => {
          if (state.status === "ok") store.stop();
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
      await delay(50);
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

  it("persists a Git conflict pause in SQLite across restart until resume succeeds", async () => {
    const dbPath = join(temp, "sync.sqlite");
    const db1 = openDatabase(dbPath);
    try {
      store = await open({ db: db1 });
      await store.write("shared.md", "Local conflicting edit\n", { author });
      const localHead = await git(local, "rev-parse", "HEAD");
      await pushFromOther(other, "shared.md", "Remote conflicting edit\n");
      const remoteHead = await git(other, "rev-parse", "HEAD");

      const conflictState = await store.syncOnce();
      expect(conflictState).toMatchObject({
        status: "conflict",
        code: "conflict",
        conflictUpstreamOid: remoteHead,
      });
      expect(await git(local, "rev-parse", "HEAD")).toBe(localHead);
      expect(await git(local, "status", "--porcelain")).toBe("");
      expect(getNotesSyncState(db1)).toMatchObject({
        phase: "paused",
        issueCode: "conflict",
        preRebaseOid: localHead,
        upstreamOid: remoteHead,
        conflictUpstreamOid: remoteHead,
      });
      await store.close();
    } finally {
      db1.$client.close();
    }

    // Reopen SQLite and NotesStore against the clean post-abort checkout.
    const db2 = openDatabase(dbPath);
    try {
      store = await open({ db: db2 });
      expect(store.syncState).toMatchObject({
        status: "conflict",
        code: "conflict",
      });
      // Reads continue from the clean checkout; writes stay blocked.
      expect((await store.read("shared.md")).content).toBe(
        "Local conflicting edit\n",
      );
      await expect(
        store.write("blocked.md", "Must fail while paused\n", { author }),
      ).rejects.toBeInstanceOf(SyncPausedError);
      expect((await store.syncOnce()).status).toBe("conflict");

      // Reconcile in another clone and resume.
      await git(other, "fetch", local, "main");
      await git(other, "merge", "-q", "-s", "ours", "--no-edit", "FETCH_HEAD");
      await git(other, "push", "origin", "main");

      expect((await store.resume()).status).toBe("ok");
      expect(getNotesSyncState(db2)).toMatchObject({
        phase: "idle",
        conflictUpstreamOid: null,
        issueCode: null,
        issueSince: null,
        lastPushedOid: expect.any(String),
      });
      await store.write("resumed.md", "Writable after resume\n", { author });
      await store.close();
    } finally {
      db2.$client.close();
    }
  });
});
