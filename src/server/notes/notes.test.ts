/** Exercises the notes API against temporary Git repositories. */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SyncState } from "./index.js";
import {
  InvalidNotePathError,
  NotesStore,
  RevisionConflictError,
} from "./index.js";

const author = { name: "Synthetic Agent", email: "agent@example.test" };
const committer = { name: "Notes Service", email: "service@example.test" };
const manualEditor = { name: "Manual Editor", email: "editor@example.test" };
const exec = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec("git", args, { cwd });
  return stdout.trim();
}

describe("NotesStore", () => {
  let temp: string;
  let local: string;
  let other: string;
  let store: NotesStore;
  let states: SyncState[];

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
    await writeFile(join(other, "shared.md"), "Common ancestor\n");
    await git(other, "add", "shared.md");
    await git(other, "commit", "-m", "Seed the notes");
    await git(other, "push", "origin", "main");
    await git(temp, "clone", "--config", "core.autocrlf=false", remote, local);
    store = new NotesStore({
      root: local,
      committer,
      remote: { name: "origin", branch: "main" },
      onStateChange: (state) => states.push(state),
    });
  });

  afterEach(async () => {
    store?.stop();
    if (store?.syncState.status === "syncing") await store.syncOnce();
    if (temp) await rm(temp, { recursive: true, force: true });
  });

  it("commits each write and deletion with distinct author and committer identities", async () => {
    const content = "A synthetic note\r\n";
    const revision = createHash("sha256").update(content).digest("hex");
    await writeFile(join(local, "unrelated.md"), "Staged separately\n");
    await git(local, "add", "unrelated.md");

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

    await store.write(note.path, content, {
      author,
      expectedRevision: revision,
    });
    await store.delete(note.path, { author, expectedRevision: revision });
    expect(await git(local, "rev-list", "--count", "origin/main..HEAD")).toBe(
      "3",
    );
    expect(await git(local, "log", "-1", "--format=%ae|%ce")).toBe(
      "agent@example.test|service@example.test",
    );
    await expect(store.read(note.path)).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(await git(local, "diff", "--cached", "--name-only")).toBe(
      "unrelated.md",
    );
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

  it("restores the file and index if Git cannot commit", async () => {
    const original = await store.read("shared.md");
    await expect(
      store.write(original.path, "Failed edit\n", {
        author: { ...author, name: "" },
      }),
    ).rejects.toThrow();
    expect(await store.read(original.path)).toEqual(original);
    expect(await git(local, "status", "--porcelain")).toBe("");
  });

  it("rejects unsafe paths and excludes links from listing", async () => {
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
    ]) {
      await expect(
        store.write(path, "Rejected\n", { author }),
      ).rejects.toBeInstanceOf(InvalidNotePathError);
    }
    await expect(store.read("linked/private.md")).rejects.toBeInstanceOf(
      InvalidNotePathError,
    );
    await expect(store.list("../outside")).rejects.toBeInstanceOf(
      InvalidNotePathError,
    );
    expect(await store.list()).toEqual(["shared.md"]);
  });

  it("lists Markdown by prefix and searches its content as a literal substring", async () => {
    await store.write("topics/alpha.md", "One\nA [sYnThEtIc] example.\n", {
      author,
    });
    await store.write("topics/beta.md", "Another [SYNTHETIC] example.\n", {
      author,
    });
    await writeFile(join(local, "topics", "ignored.txt"), "[synthetic]");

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
    await writeFile(join(other, "remote.md"), "Remote edit\n");
    await git(other, "add", "remote.md");
    await git(other, "commit", "-m", "Add a remote note");
    await git(other, "push", "origin", "main");

    expect(await store.syncOnce()).toMatchObject({
      status: "ok",
      lastSuccessAt: expect.any(String),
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

  it("reports a Git error and retains the last successful sync time", async () => {
    const successful = await store.syncOnce();
    expect(successful.status).toBe("ok");
    const original = await store.read("shared.md");
    await writeFile(join(local, original.path), "Uncommitted manual edit\n");

    expect(await store.syncOnce()).toMatchObject({
      status: "error",
      lastSuccessAt: successful.lastSuccessAt,
      lastError: expect.any(String),
    });
    expect(states.at(-1)).toEqual(store.syncState);

    await writeFile(join(local, original.path), original.content);
    expect((await store.syncOnce()).status).toBe("ok");
  });

  it("aborts a real rebase conflict and pauses periodic sync until resumed", {
    timeout: 15_000,
  }, async () => {
    await store.write("shared.md", "Local change on the same line\n", {
      author,
    });
    const localHead = await git(local, "rev-parse", "HEAD");
    await writeFile(
      join(other, "shared.md"),
      "Remote change on the same line\n",
    );
    await git(other, "add", "shared.md");
    await git(other, "commit", "-m", "Make a conflicting edit");
    await git(other, "push", "origin", "main");

    store.startPeriodicSync(40);
    await vi.waitFor(() => expect(store.syncState.status).toBe("conflict"), {
      timeout: 5_000,
    });
    expect(store.syncState).toMatchObject({
      lastSuccessAt: null,
      lastError: expect.stringContaining("shared.md"),
      conflictingPaths: ["shared.md"],
    });
    expect(await git(local, "rev-parse", "HEAD")).toBe(localHead);
    expect(await git(local, "status", "--porcelain")).toBe("");
    expect((await store.read("shared.md")).content).toBe(
      "Local change on the same line\n",
    );
    await delay(120);
    expect(states.map(({ status }) => status)).toEqual(["syncing", "conflict"]);

    await git(local, "reset", "--hard", "origin/main");
    store.resume();
    await vi.waitFor(() => expect(store.syncState.status).toBe("ok"), {
      timeout: 5_000,
    });
    store.stop();
    expect((await store.read("shared.md")).content).toBe(
      "Remote change on the same line\n",
    );
  });

  it("keeps sync disabled when no remote is configured", async () => {
    const localOnly = new NotesStore({ root: local, committer });
    localOnly.startPeriodicSync(40);
    expect(await localOnly.syncOnce()).toEqual({
      status: "disabled",
      lastSuccessAt: null,
      lastError: null,
    });
    localOnly.stop();
  });
});
