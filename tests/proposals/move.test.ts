import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { scopes } from "../../src/server/auth/credentials.js";
import { loadConfig } from "../../src/server/config.js";
import type { NotesStore } from "../../src/server/notes/index.js";
import { approveProposal, listProposals } from "../../src/server/proposals.js";
import { createServerRuntime } from "../../src/server/runtime.js";

// Real Git in temp dirs; Windows under load needs more than 5 s.
vi.setConfig({ testTimeout: 30_000 });

const gitAuthor = { name: "Synthetic Agent", email: "agent@example.invalid" };
const ownerToken = randomBytes(32).toString("base64url");
const agentToken = randomBytes(32).toString("base64url");
const ownerCli = { by: "owner", via: "cli" };
const from = "02-domains/creative/Study-Notes.md";
const to = "02-domains/learning/Study-Notes.md";
const archived = "05-archive/2026/creative/Study-Notes.md";
const content = "# Study notes\n\nSynthetic content\n";

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trimEnd();
}

let root: string;
let notesDir: string;
let runtime: Awaited<ReturnType<typeof createServerRuntime>> | undefined;
const clients: Client[] = [];

async function commitFile(path: string, text: string) {
  await mkdir(join(notesDir, path, ".."), { recursive: true });
  await writeFile(join(notesDir, path), text);
  git(notesDir, "add", path);
  git(
    notesDir,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "--no-gpg-sign",
    "-m",
    `Add ${path}`,
  );
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "secondbrain-move-"));
  notesDir = join(root, "notes");
  git(root, "init", "-b", "main", notesDir);
  git(notesDir, "config", "core.autocrlf", "false");
  await commitFile(from, content);
  const credentialsFile = join(root, "credentials.json");
  await writeFile(
    credentialsFile,
    JSON.stringify([
      { roleId: "owner", token: ownerToken, scopes: [...scopes], gitAuthor },
      {
        roleId: "coding",
        token: agentToken,
        scopes: ["notes:read", "notes:write", "memory:propose"],
        notesPropose: ["02-domains"],
        notesExclude: ["05-archive"],
        gitAuthor,
      },
    ]),
  );
  runtime = await createServerRuntime({
    config: loadConfig({
      SB_DATA_DIR: join(root, "data"),
      SB_NOTES_DIR: notesDir,
      SB_MCP_CREDENTIALS_FILE: credentialsFile,
      SB_LOG_LEVEL: "silent",
    }),
  });
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await runtime?.close();
  runtime = undefined;
  await rm(root, { recursive: true, force: true, maxRetries: 8 });
});

function live() {
  if (!runtime) throw new Error("runtime not started");
  return { db: runtime.db, notes: runtime.notes as NotesStore };
}

async function agent() {
  if (!runtime) throw new Error("runtime not started");
  const { app } = runtime;
  const address = app.server.listening
    ? `http://127.0.0.1:${(app.server.address() as { port: number }).port}`
    : await app.listen({ host: "127.0.0.1", port: 0 });
  const client = new Client({ name: "move-test", version: "1" });
  clients.push(client);
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", address), {
      requestInit: { headers: { authorization: `Bearer ${agentToken}` } },
    }),
  );
  return client;
}

async function move(args: Record<string, unknown>) {
  const result = await (await agent()).callTool({
    name: "notes_move",
    arguments: args,
  });
  return {
    isError: result.isError === true,
    data: result.structuredContent as Record<string, unknown>,
  };
}

const hashOf = async (path: string) => (await live().notes.read(path)).revision;

it("proposes a move, then applies it as one rename commit that keeps history", async () => {
  const before = git(notesDir, "rev-parse", "HEAD");
  const proposed = await move({
    from,
    to,
    expectedHash: await hashOf(from),
    source: "synthetic session",
  });
  expect(proposed).toMatchObject({
    isError: false,
    data: { status: "pending", kind: "move", path: to, fromPath: from },
  });
  // Nothing changes until the owner approves.
  expect(git(notesDir, "rev-parse", "HEAD")).toBe(before);
  expect(await readFile(join(notesDir, from), "utf8")).toBe(content);

  const { db, notes } = live();
  const id = proposed.data.id as string;
  const applied = await approveProposal(db, notes, id, ownerCli);
  expect(applied).toMatchObject({
    status: "applied",
    commitOid: git(notesDir, "rev-parse", "HEAD"),
  });
  expect(git(notesDir, "diff", "-M", "--name-status", "HEAD~1", "HEAD")).toBe(
    `R100\t${from}\t${to}`,
  );
  expect(git(notesDir, "log", "--follow", "--format=%H", "--", to)).toContain(
    before,
  );
  expect(git(notesDir, "log", "-1", "--format=%an%n%B")).toMatch(
    new RegExp(`^Synthetic Agent\\n[\\s\\S]*Proposal-Id: ${id}`),
  );
  await expect(readFile(join(notesDir, from))).rejects.toThrow();
  expect(await readFile(join(notesDir, to), "utf8")).toBe(content);
  // Approving again changes nothing.
  await approveProposal(db, notes, id, ownerCli);
  expect(git(notesDir, "rev-list", "--count", "HEAD")).toBe("2");
});

it("refuses stale, colliding, case-only and hidden moves", async () => {
  const hash = await hashOf(from);
  await commitFile(to, "Already here\n");
  expect(await move({ from, to, expectedHash: hash })).toMatchObject({
    isError: true,
    data: { code: "CONFLICT" },
  });
  expect(
    await move({ from, to: `${to}.md`, expectedHash: "0".repeat(64) }),
  ).toMatchObject({ isError: true, data: { code: "CONFLICT" } });
  for (const target of [from, from.toLowerCase()]) {
    expect(await move({ from, to: target, expectedHash: hash })).toMatchObject({
      isError: true,
      data: { code: "VALIDATION_ERROR" },
    });
  }
  await commitFile(archived, "Hidden\n");
  expect(
    await move({ from: archived, to: "02-domains/x.md", expectedHash: hash }),
  ).toMatchObject({ isError: true, data: { code: "NOT_FOUND" } });
  expect(listProposals(live().db)).toEqual([]);
});

it("proposes an archive move to a hidden folder without revealing what is there", async () => {
  const hash = await hashOf(from);
  const free = await move({ from, to: archived, expectedHash: hash });
  await commitFile(archived, "Hidden\n");
  const taken = await move({ from, to: archived, expectedHash: hash });
  // The same answer whether the hidden destination exists or not.
  expect(free).toMatchObject({ isError: false, data: { status: "pending" } });
  expect(taken).toMatchObject({ isError: false, data: { status: "pending" } });

  // The owner's approval finds the collision.
  const { db, notes } = live();
  await expect(
    approveProposal(db, notes, free.data.id as string, ownerCli),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await readFile(join(notesDir, from), "utf8")).toBe(content);
});

it("does not let the owner edit a move on approval", async () => {
  const proposed = await move({ from, to, expectedHash: await hashOf(from) });
  const { db, notes } = live();
  await expect(
    approveProposal(db, notes, proposed.data.id as string, ownerCli, {
      markdown: "Edited\n",
    }),
  ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  expect(listProposals(db)).toHaveLength(1);
});

it("restores both paths when the rename commit fails", async () => {
  const proposed = await move({ from, to, expectedHash: await hashOf(from) });
  const hooks = join(notesDir, ".git", "hooks");
  await writeFile(join(hooks, "pre-commit"), "#!/bin/sh\nexit 1\n", {
    mode: 0o755,
  });
  const { db, notes } = live();
  await expect(
    approveProposal(db, notes, proposed.data.id as string, ownerCli),
  ).rejects.toThrow();
  expect(git(notesDir, "status", "--porcelain")).toBe("");
  expect(await readFile(join(notesDir, from), "utf8")).toBe(content);
  await expect(readFile(join(notesDir, to))).rejects.toThrow();
  expect(listProposals(db)).toMatchObject([{ status: "pending" }]);
});

it("counts a move as applied only when its commit removed the source (T20)", async () => {
  const proposed = await move({ from, to, expectedHash: await hashOf(from) });
  const id = proposed.data.id as string;
  // A copy with the server's identity and a trailer, but the source stays.
  await mkdir(join(notesDir, to, ".."), { recursive: true });
  await writeFile(join(notesDir, to), content);
  git(notesDir, "add", to);
  execFileSync(
    "git",
    ["commit", "--no-gpg-sign", "-m", `Copy\n\nProposal-Id: ${id}`],
    {
      cwd: notesDir,
      stdio: "ignore",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: gitAuthor.name,
        GIT_AUTHOR_EMAIL: gitAuthor.email,
        GIT_COMMITTER_NAME: "SecondBrain",
        GIT_COMMITTER_EMAIL: "secondbrain@local",
      },
    },
  );
  const { notes } = live();
  const found = await notes.findProposalCommits([
    {
      id,
      path: to,
      fromPath: from,
      revision: await hashOf(from),
      author: gitAuthor,
    },
  ]);
  expect(found.applied.size).toBe(0);
  expect(found.suspicious).toHaveLength(1);
});
