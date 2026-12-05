/** The cap on pending proposals per role (#137, threat model T21). */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { notesView } from "../../src/mcp/tools.js";
import { type Credential, scopes } from "../../src/server/auth/credentials.js";
import {
  DEFAULT_MAX_PENDING_PROPOSALS,
  loadConfig,
} from "../../src/server/config.js";
import { proposals } from "../../src/server/data/schema/proposals.js";
import type { NotesStore } from "../../src/server/notes/index.js";
import {
  approveProposal,
  createProposal,
  listProposals,
  rejectProposal,
} from "../../src/server/proposals.js";
import { createServerRuntime } from "../../src/server/runtime.js";

// Real Git in temp dirs; Windows under load needs more than 5 s.
vi.setConfig({ testTimeout: 30_000 });

const MAX = 2;
const gitAuthor = { name: "Synthetic Agent", email: "agent@example.invalid" };
const ownerToken = randomBytes(32).toString("base64url");
const codingToken = randomBytes(32).toString("base64url");
const writingToken = randomBytes(32).toString("base64url");
const ownerCli = { by: "owner", via: "cli" };

const note = (n: number) => `# Synthetic proposal ${n}\n`;

let root: string;
let runtime: Awaited<ReturnType<typeof createServerRuntime>>;
const clients: Client[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "secondbrain-proposal-cap-"));
  const notesDir = join(root, "notes");
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: notesDir, stdio: "ignore" });
  execFileSync("git", ["init", "-b", "main", notesDir], { stdio: "ignore" });
  git("config", "core.autocrlf", "false");
  await writeFile(join(notesDir, "README.md"), "Synthetic vault\n");
  git("add", "README.md");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "--no-gpg-sign",
    "-m",
    "Initial",
  );
  const credentialsFile = join(root, "credentials.json");
  const agent = (roleId: string, token: string) => ({
    roleId,
    token,
    scopes: ["notes:read", "memory:propose"],
    gitAuthor,
  });
  await writeFile(
    credentialsFile,
    JSON.stringify([
      { roleId: "owner", token: ownerToken, scopes: [...scopes], gitAuthor },
      agent("coding", codingToken),
      agent("writing", writingToken),
    ]),
  );
  runtime = await createServerRuntime({
    config: loadConfig({
      SB_DATA_DIR: join(root, "data"),
      SB_NOTES_DIR: notesDir,
      SB_MCP_CREDENTIALS_FILE: credentialsFile,
      SB_LOG_LEVEL: "silent",
      SB_PROPOSALS_MAX_PENDING: String(MAX),
    }),
  });
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await runtime.close();
  await rm(root, { recursive: true, force: true, maxRetries: 8 });
});

async function propose(token: string, n: number) {
  const { app } = runtime;
  const address = app.server.listening
    ? `http://127.0.0.1:${(app.server.address() as { port: number }).port}`
    : await app.listen({ host: "127.0.0.1", port: 0 });
  const client = new Client({ name: "cap-test", version: "1" });
  clients.push(client);
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", address), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  const result = await client.callTool({
    name: "memory_propose",
    arguments: {
      path: `inbox/proposal-${n}.md`,
      markdown: note(n),
      expectedHash: null,
    },
  });
  return {
    isError: result.isError === true,
    data: result.structuredContent as Record<string, string>,
  };
}

async function status() {
  const response = await runtime.app.inject({
    url: "/status",
    headers: { authorization: `Bearer ${ownerToken}` },
  });
  return response.json() as {
    overall: string;
    components: Record<
      string,
      { state: string; code?: string; details?: Record<string, unknown> }
    >;
  };
}

const pendingOf = (roleId: string) =>
  listProposals(runtime.db).filter(({ actor }) => actor === roleId);

it("refuses a proposal past the role's cap and creates no row", async () => {
  for (let n = 1; n <= MAX; n++)
    expect((await propose(codingToken, n)).isError).toBe(false);

  const refused = await propose(codingToken, MAX + 1);
  expect(refused.isError).toBe(true);
  expect(refused.data.code).toBe("CONFLICT");
  expect(refused.data.message).toMatch(/pending proposals.*sb inbox/);
  expect(pendingOf("coding")).toHaveLength(MAX);
  expect(runtime.db.select().from(proposals).all()).toHaveLength(MAX);

  // The cap is per role: another agent still proposes.
  expect((await propose(writingToken, 1)).isError).toBe(false);
});

it("does not cap the owner, whose imports may propose a whole folder", async () => {
  for (let n = 1; n <= MAX + 1; n++)
    expect((await propose(ownerToken, n)).isError).toBe(false);
  expect(pendingOf("owner")).toHaveLength(MAX + 1);
  expect((await status()).components.proposals).toBeUndefined();
});

it("frees a slot when the owner rejects or approves a proposal", async () => {
  for (let n = 1; n <= MAX; n++) await propose(codingToken, n);
  const [first, second] = pendingOf("coding");
  if (!first || !second) throw new Error("expected two proposals");

  rejectProposal(runtime.db, { id: first.id, reason: "Synthetic" }, ownerCli);
  expect((await propose(codingToken, 3)).isError).toBe(false);
  expect((await propose(codingToken, 4)).isError).toBe(true);

  await approveProposal(
    runtime.db,
    runtime.notes as NotesStore,
    second.id,
    ownerCli,
  );
  expect((await propose(codingToken, 5)).isError).toBe(false);
});

it("shows roles at the cap on /status until a decision frees a slot", async () => {
  expect((await status()).components.proposals).toBeUndefined();
  for (let n = 1; n <= MAX; n++) await propose(codingToken, n);

  const atCap = await status();
  expect(atCap.overall).toBe("degraded");
  expect(atCap.components.proposals).toMatchObject({
    state: "degraded",
    code: "pending_cap_reached",
    details: { rolesAtCap: ["coding"], maxPending: MAX },
  });

  const [first] = pendingOf("coding");
  if (!first) throw new Error("expected a proposal");
  rejectProposal(runtime.db, { id: first.id, reason: "Synthetic" }, ownerCli);
  const after = await status();
  expect(after.overall).toBe("ok");
  expect(after.components.proposals).toBeUndefined();
});

it("lets only one of two concurrent proposals take the last slot", async () => {
  await propose(codingToken, 1);
  const coding: Credential = {
    roleId: "coding",
    scopes: new Set(["notes:read", "memory:propose"]),
    gitAuthor,
    notesVisible: () => true,
  };
  const view = notesView(runtime.notes, coding);
  const results = await Promise.allSettled(
    [2, 3].map((n) =>
      createProposal(
        runtime.db,
        view,
        coding,
        { path: `inbox/race-${n}.md`, markdown: note(n), expectedHash: null },
        { maxPending: MAX },
      ),
    ),
  );
  expect(results.map(({ status }) => status).sort()).toEqual([
    "fulfilled",
    "rejected",
  ]);
  expect(pendingOf("coding")).toHaveLength(MAX);
});

it("reads the cap from SB_PROPOSALS_MAX_PENDING, with a default", () => {
  expect(loadConfig({}).maxPendingProposals).toBe(
    DEFAULT_MAX_PENDING_PROPOSALS,
  );
  expect(
    loadConfig({ SB_PROPOSALS_MAX_PENDING: "5" }).maxPendingProposals,
  ).toBe(5);
  for (const value of ["0", "-1", "1.5", "1001", "many"])
    expect(() => loadConfig({ SB_PROPOSALS_MAX_PENDING: value })).toThrow(
      /SB_PROPOSALS_MAX_PENDING: must be an integer between 1 and 1000/,
    );
});
