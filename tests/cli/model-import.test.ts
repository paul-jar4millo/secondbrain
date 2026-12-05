import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { main } from "../../src/cli/main.js";
import { sourceName } from "../../src/cli/model-import.js";
import { scopes } from "../../src/server/auth/credentials.js";
import { loadConfig } from "../../src/server/config.js";
import {
  findProposalsBySource,
  listProposals,
  rejectProposal,
} from "../../src/server/proposals.js";
import { createServerRuntime } from "../../src/server/runtime.js";

// Real Git and a real server in temp dirs; Windows under load needs time.
vi.setConfig({ testTimeout: 30_000 });

const gitAuthor = { name: "Import Fixture", email: "import@example.invalid" };
const adrFolder = "docs/adr";
const adrCount = (await readdir(adrFolder)).filter((name) =>
  /^\d{4}-.*\.md$/.test(name),
).length;

let root: string;
let sources: string;
let runtime: Awaited<ReturnType<typeof createServerRuntime>>;
let agentEnv: NodeJS.ProcessEnv;
let readerEnv: NodeJS.ProcessEnv;

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trimEnd();
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "sb-model-import-"));
  const notes = join(root, "notes");
  git(root, "init", "-b", "main", notes);
  git(notes, "config", "core.autocrlf", "false");
  // A note already at an import target: the import must not touch it.
  await mkdir(join(notes, "model", "imported"), { recursive: true });
  await writeFile(
    join(notes, "model", "imported", "always-write-tests-first.md"),
    "Existing note\n",
  );
  git(notes, "add", ".");
  git(
    notes,
    "-c",
    `user.name=${gitAuthor.name}`,
    "-c",
    `user.email=${gitAuthor.email}`,
    "commit",
    "--no-gpg-sign",
    "-m",
    "Initial",
  );

  // Synthetic rule list, inside its own repository folder.
  sources = join(root, "project");
  await mkdir(join(sources, ".git"), { recursive: true });
  await writeFile(
    join(sources, "AGENTS.md"),
    "# Rules\n\n- Always write tests first.\n- Prefer small pull requests that do one thing.\n",
  );

  const ownerToken = randomBytes(32).toString("base64url");
  const agentToken = randomBytes(32).toString("base64url");
  const readerToken = randomBytes(32).toString("base64url");
  const credentialsFile = join(root, "credentials.json");
  await writeFile(
    credentialsFile,
    JSON.stringify([
      { roleId: "owner", token: ownerToken, scopes: [...scopes], gitAuthor },
      {
        roleId: "coding",
        token: agentToken,
        scopes: ["notes:read", "memory:propose"],
        notesPropose: ["model"],
        gitAuthor,
      },
      {
        roleId: "reader",
        token: readerToken,
        scopes: ["notes:read"],
        gitAuthor,
      },
    ]),
  );
  const readerFile = join(root, "reader.token");
  const agentFile = join(root, "agent.token");
  await writeFile(readerFile, readerToken, { mode: 0o600 });
  await writeFile(agentFile, agentToken, { mode: 0o600 });
  runtime = await createServerRuntime({
    config: loadConfig({
      SB_DATA_DIR: join(root, "data"),
      SB_NOTES_DIR: notes,
      SB_MCP_CREDENTIALS_FILE: credentialsFile,
      SB_LOG_LEVEL: "silent",
      // One agent role proposes every ADR of this repository; the cap has
      // its own tests (tests/proposals/cap.test.ts).
      SB_PROPOSALS_MAX_PENDING: "1000",
    }),
  });
  const address = await runtime.app.listen({ host: "127.0.0.1", port: 0 });
  agentEnv = { SB_MCP_URL: `${address}/mcp`, SB_MCP_TOKEN_FILE: agentFile };
  readerEnv = { SB_MCP_URL: `${address}/mcp`, SB_MCP_TOKEN_FILE: readerFile };
}, 30_000);

afterAll(async () => {
  await runtime?.close();
  await rm(root, { recursive: true, force: true, maxRetries: 8 });
});

async function run(argv: string[], env: NodeJS.ProcessEnv = agentEnv) {
  let stdout = "";
  let stderr = "";
  const code = await main(argv, {
    env,
    stdin: Readable.from([""]),
    stdout: {
      write: (chunk) => {
        stdout += chunk;
      },
    },
    stderr: {
      write: (chunk) => {
        stderr += chunk;
      },
    },
  });
  return { code, stdout, stderr };
}

it("prints the plan on a dry run without connecting", async () => {
  const result = await run(["model", "import", adrFolder, "--dry-run"], {});
  expect(result).toMatchObject({ code: 0, stderr: "" });
  expect(result.stdout.match(/^propose /gm)).toHaveLength(adrCount);
  expect(result.stdout).toContain(
    `Dry run: ${adrCount} to propose, 1 skipped.`,
  );
});

it("proposes one decision per ADR, and a re-run proposes nothing", async () => {
  const first = await run(["--json", "model", "import", adrFolder]);
  expect(first).toMatchObject({ code: 0, stderr: "" });
  const outcome = JSON.parse(first.stdout);
  expect(outcome.proposed).toHaveLength(adrCount);
  expect(outcome.failed).toEqual([]);

  const rows = listProposals(runtime.db);
  expect(rows).toHaveLength(adrCount);
  const superseded = rows.find((row) => row.path.includes("adr-0006-"));
  expect(superseded).toMatchObject({ kind: "decision", actor: "coding" });
  expect(superseded?.markdown).toContain("status: superseded");
  expect(superseded?.markdown).toContain("## Rejected");
  expect(superseded?.source).toMatch(
    /\/docs\/adr\/0006-governance-layer-not-notes-app\.md@sha256:[0-9a-f]{16}$/,
  );

  const second = await run(["--json", "model", "import", adrFolder]);
  expect(second.code).toBe(0);
  const again = JSON.parse(second.stdout);
  expect(again.proposed).toEqual([]);
  expect(
    again.skipped.filter(
      (item: { reason: string }) =>
        item.reason === "already proposed (pending)",
    ),
  ).toHaveLength(adrCount);
  expect(listProposals(runtime.db)).toHaveLength(adrCount);
});

it("skips notes that exist and items the owner rejected", async () => {
  const first = await run([
    "model",
    "import",
    sources,
    "--folder",
    "model/imported",
  ]);
  expect(first.code).toBe(0);
  expect(first.stdout).toContain(
    "skipped   model/imported/always-write-tests-first.md: note exists",
  );
  expect(first.stdout).toContain(
    "proposed  model/imported/prefer-small-pull-requests-that-do-one-thing.md",
  );
  expect(first.stdout).toContain("Proposed 1, skipped 1, failed 0.");

  const [proposal] = listProposals(runtime.db).filter((row) =>
    row.path.includes("prefer-small"),
  );
  if (!proposal) throw new Error("No proposal");
  rejectProposal(
    runtime.db,
    { id: proposal.id, reason: "Synthetic" },
    { by: "owner", via: "cli" },
  );

  const second = await run(["model", "import", sources]);
  expect(second.code).toBe(0);
  expect(second.stdout).toContain("already proposed (rejected)");
  expect(second.stdout).toContain("Proposed 0, skipped 2, failed 0.");
});

it("shows a role only its own proposals", () => {
  const [row] = listProposals(runtime.db);
  if (!row?.source) throw new Error("No proposal");
  expect(findProposalsBySource(runtime.db, "coding", [row.source])).toEqual([
    { id: row.id, source: row.source, status: "pending", path: row.path },
  ]);
  expect(findProposalsBySource(runtime.db, "owner", [row.source])).toEqual([]);
});

it("names files by repository and home folder, never by full home path", () => {
  const file = join(sources, "AGENTS.md");
  expect(sourceName(file)).toMatch(/^project\/AGENTS\.md$/);
  const home = join(root, "home");
  expect(sourceName(join(home, "memory", "x.md"), home)).toBe("~/memory/x.md");
});

it.each([
  [["model", "import"], "Usage: sb model import"],
  [["model", "import", join("missing", "folder")], "Could not read"],
  [["model", "import", "x", "--unknown"], "Unknown option"],
])("rejects bad usage: %j", async (argv, message) => {
  const result = await run(argv);
  expect(result.code).toBe(2);
  expect(result.stderr).toContain(message);
});

it("stops with an authorization error for a token that cannot propose", async () => {
  const result = await run(["model", "import", sources], readerEnv);
  expect(result.code).toBe(3);
  expect(result.stderr).toContain("FORBIDDEN");
  expect(result.stdout).toBe("");
});

it("prints its own help", async () => {
  const result = await run(["model", "import", "--help"], {});
  expect(result).toMatchObject({ code: 0, stderr: "" });
  expect(result.stdout).toContain("--dry-run");
});
