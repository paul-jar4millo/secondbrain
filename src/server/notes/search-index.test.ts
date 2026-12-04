/** The FTS5 notes index, against temporary Git repositories and SQLite files. */
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type Database, openDatabase } from "../data/db.js";
import { NotesStore } from "./index.js";
import { ftsQuery } from "./search-index.js";

vi.setConfig({ testTimeout: 20_000 });

const exec = promisify(execFile);
const author = { name: "Synthetic Agent", email: "agent@example.test" };
const committer = { name: "Notes Service", email: "service@example.test" };

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec("git", args, { cwd });
  return stdout.trim();
}

let temp: string;
let local: string;
let other: string;
let db: Database;
let health: boolean[];
const stores: NotesStore[] = [];

async function open(): Promise<NotesStore> {
  const store = await NotesStore.open({
    root: local,
    committer,
    remote: { name: "origin", branch: "main" },
    db,
    onSearchIndexChange: (healthy) => {
      health.push(healthy);
    },
  });
  stores.push(store);
  return store;
}

async function pushFromOther(file: string, content: string | null) {
  if (content === null) await git(other, "rm", "-q", file);
  else {
    await writeFile(join(other, file), content);
    await git(other, "add", file);
  }
  await git(other, "commit", "-q", "-m", `Change ${file}`);
  await git(other, "push", "-q", "origin", "main");
}

const paths = (matches: { path: string }[]) => matches.map(({ path }) => path);

beforeEach(async () => {
  temp = await mkdtemp(join(tmpdir(), "secondbrain-fts-"));
  const remote = join(temp, "remote.git");
  local = join(temp, "local");
  other = join(temp, "other");
  health = [];
  await git(temp, "init", "-q", "--bare", "--initial-branch=main", remote);
  await git(
    temp,
    "clone",
    "-q",
    "--config",
    "core.autocrlf=false",
    remote,
    other,
  );
  for (const [key, value] of [
    ["user.name", "Manual Editor"],
    ["user.email", "editor@example.test"],
    ["commit.gpgsign", "false"],
  ])
    await git(other, "config", key as string, value as string);
  await pushFromOther(
    "once.md",
    "A long note about many things, where the needle shows up once among gardening, cooking and travel plans.\n",
  );
  await pushFromOther("often.md", "Needle, needle and one more needle.\n");
  await pushFromOther("none.md", "Nothing to find here.\n");
  await git(
    temp,
    "clone",
    "-q",
    "--config",
    "core.autocrlf=false",
    remote,
    local,
  );
  db = openDatabase(join(temp, "data.sqlite"));
});

afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
  db.$client.close();
  vi.restoreAllMocks();
  await rm(temp, {
    recursive: true,
    force: true,
    maxRetries: 20,
    retryDelay: 250,
  });
});

it("ranks notes by BM25 relevance and folds case, accents and prefixes", async () => {
  const store = await open();
  expect(health).toEqual([true]);
  expect(paths(await store.search("NEEDLE", 10))).toEqual([
    "often.md",
    "once.md",
  ]);
  // Every word must match; each also matches as a prefix.
  expect(paths(await store.search("needle garden", 10))).toEqual(["once.md"]);
  await store.write("es.md", "Una decisión sobre el café\n", { author });
  const [match] = await store.search("decision cafe", 10);
  expect(match).toEqual({
    path: "es.md",
    excerpt: "Una decisión sobre el café\n",
  });
  // Query syntax is never interpreted, so operators and quotes are just text.
  for (const query of ['"', "needle OR none", "NEAR(a b)", "*", "a:b -c"]) {
    await expect(store.search(query, 10)).resolves.toBeInstanceOf(Array);
  }
  expect(paths(await store.search("needle OR none", 10))).toEqual([]);
  expect(ftsQuery('say "hi" *now*')).toBe('"say"* "hi"* "now"*');
  expect(ftsQuery("¿?")).toBeNull();
});

it("applies the caller's filter before the limit, so hidden notes never appear", async () => {
  const store = await open();
  const view = store.view((path) => path !== "often.md");
  expect(paths(await view.search("needle", 1))).toEqual(["once.md"]);
  expect(paths(await view.search("needle", 10))).toEqual(["once.md"]);
});

it("follows writes, deletes and remote syncs, and rebuilds at boot", async () => {
  const store = await open();
  await store.write("new.md", "A fresh needle\n", { author });
  expect(paths(await store.search("fresh", 10))).toEqual(["new.md"]);
  const { revision } = await store.read("often.md");
  await store.delete("often.md", { author, expectedRevision: revision });
  expect(paths(await store.search("needle", 10)).sort()).toEqual([
    "new.md",
    "once.md",
  ]);

  await pushFromOther("remote.md", "Arrived from the remote\n");
  await pushFromOther("once.md", null);
  expect((await store.syncOnce()).status).toBe("ok");
  expect(paths(await store.search("arrived", 10))).toEqual(["remote.md"]);
  expect(paths(await store.search("gardening", 10))).toEqual([]);

  // Derived data: dropping the table loses nothing; the next boot rebuilds it.
  await store.close();
  db.$client.exec("DROP TABLE notes_fts");
  const restarted = await open();
  expect(paths(await restarted.search("arrived", 10))).toEqual(["remote.md"]);
  expect(paths(await restarted.search("needle", 10))).toEqual(["new.md"]);
});

it("falls back to scanning files when the index cannot be built, and recovers", async () => {
  const transaction = vi
    .spyOn(db.$client, "transaction")
    .mockImplementationOnce(() => {
      throw Object.assign(new Error("disk full"), { code: "SQLITE_FULL" });
    });
  const store = await open();
  expect(health).toEqual([false]);
  // The scan matches the literal text in path order, unranked.
  expect(paths(await store.search("needle", 10))).toEqual([
    "often.md",
    "once.md",
  ]);
  expect(paths(await store.search("needle once", 10))).toEqual([]);
  transaction.mockRestore();
  await store.write("new.md", "Another needle\n", { author });
  expect(health).toEqual([false, true]);
  expect(paths(await store.search("needle", 10))[0]).toBe("often.md");
});
