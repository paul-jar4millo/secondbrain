import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, expect, it } from "vitest";
import { main } from "../../src/cli/main.js";
import { scopes } from "../../src/server/auth/credentials.js";
import { loadConfig } from "../../src/server/config.js";
import { buildServer } from "../../src/server/runtime.js";

let root: string;
let notes: string;
let server: Awaited<ReturnType<typeof buildServer>>;
let env: NodeJS.ProcessEnv;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trimEnd();
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "sb-cli-"));
  notes = join(root, "notes");
  git(root, "init", "--bare", "-b", "main", "remote.git");
  git(root, "clone", "remote.git", notes);
  await writeFile(join(notes, "fixture.md"), "Fixture excerpt\n");
  git(notes, "add", "fixture.md");
  git(
    notes,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "--no-gpg-sign",
    "-m",
    "Add fixture",
  );
  git(notes, "push", "origin", "main");

  const ownerToken = randomBytes(32).toString("base64url");
  const readerToken = randomBytes(32).toString("base64url");
  const gitAuthor = { name: "CLI Fixture", email: "cli@example.invalid" };
  const credentialsFile = join(root, "credentials.json");
  const tokenFile = join(root, "owner.token");
  await writeFile(
    credentialsFile,
    JSON.stringify([
      { roleId: "owner", token: ownerToken, scopes, gitAuthor },
      {
        roleId: "reader",
        token: readerToken,
        scopes: ["notes:read"],
        gitAuthor,
      },
    ]),
  );
  await writeFile(tokenFile, `${ownerToken}\r\n`);
  await writeFile(join(root, "reader.token"), readerToken);
  server = await buildServer(
    loadConfig({
      SB_CREDENTIALS_FILE: credentialsFile,
      SB_DATA_DIR: join(root, "data"),
      SB_NOTES_DIR: notes,
      SB_NOTES_REMOTE: "origin",
      SB_LOG_LEVEL: "silent",
    }),
  );
  const address = await server.listen({ host: "127.0.0.1", port: 0 });
  env = { SB_MCP_URL: `${address}/mcp`, SB_MCP_TOKEN_FILE: tokenFile };
}, 20_000);

afterAll(async () => {
  await server?.close();
  if (root) await rm(root, { recursive: true, force: true });
});

async function run(
  argv: string[],
  {
    input = "",
    config = env,
  }: { input?: string; config?: NodeJS.ProcessEnv } = {},
) {
  let stdout = "";
  let stderr = "";
  const code = await main(argv, {
    env: config,
    stdin: Readable.from([input]),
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

async function json(argv: string[], input?: string) {
  const result = await run(["--json", ...argv], { input });
  expect(result).toMatchObject({ code: 0, stderr: "" });
  return JSON.parse(result.stdout);
}

it("prints status and owner sync results from the live server", async () => {
  expect(await json(["status"])).toMatchObject({
    overall: "ok",
    components: { sqlite: { state: "ok" } },
  });
  expect((await run(["status"])).stdout).toMatch(/sqlite\s+ok/);
  expect((await run(["status", "--json"])).stdout).toMatch(/^\{"overall":/);
  expect(await json(["notes", "sync", "resume"])).toMatchObject({
    overall: "ok",
    components: { sqlite: { state: "ok" } },
  });
  expect((await run(["notes", "sync", "resume"])).stdout).toMatch(/sqlite\s+ok/);
});

it("lists, reads, searches and writes notes using content hashes", async () => {
  const path = "cli note.md";
  const markdown = "First line\r\nSecond line\n";
  const created = await json(["notes", "write", path], markdown);
  expect(created).toMatchObject({
    path,
    hash: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  expect(git(notes, "log", "-1", "--format=%an")).toBe("CLI Fixture");
  const page = await json(["notes", "list", "--limit", "1"]);
  expect(page).toMatchObject({
    items: [{ path }],
    nextCursor: expect.any(String),
  });
  expect(await json(["notes", "list", "--cursor", page.nextCursor])).toEqual({
    items: [{ path: "fixture.md" }],
    nextCursor: null,
  });
  expect((await run(["notes", "list", "--prefix", "cli"])).stdout).toContain(
    path,
  );
  expect(await json(["notes", "read", path])).toEqual({
    path,
    markdown,
    hash: created.hash,
  });
  expect((await run(["notes", "read", path])).stdout).toContain(
    "First line\nSecond line",
  );
  expect(await json(["notes", "search", "Fixture"])).toMatchObject({
    items: [
      { path: "fixture.md", excerpt: expect.stringContaining("Fixture") },
    ],
  });

  expect(
    await run(["notes", "write", path], { input: "Duplicate" }),
  ).toMatchObject({
    code: 1,
    stderr: expect.stringContaining("CONFLICT"),
    stdout: "",
  });
  const source = join(root, "source.md");
  await writeFile(source, "From file\n");
  const updated = await json([
    "notes",
    "write",
    path,
    "--hash",
    created.hash,
    "--file",
    source,
  ]);
  expect(updated.hash).not.toBe(created.hash);
  expect((await json(["notes", "read", path])).markdown).toBe("From file\n");
  expect(
    await run(["notes", "write", path, "--hash", created.hash]),
  ).toMatchObject({
    code: 1,
    stderr: expect.stringContaining("CONFLICT"),
  });
  expect(await json(["notes", "write", path, "--hash", updated.hash], "From file\n")).toEqual({
    path,
    hash: updated.hash,
    commitOid: null,
  });
});

it("lists, gets, creates and updates projects and tasks", async () => {
  const project = await json([
    "project",
    "create",
    "--title",
    "Example project",
    "--body",
    "Project details",
  ]);
  const projectId = String(project.id);
  expect(project).toMatchObject({
    title: "Example project",
    bodyMd: "Project details",
    revision: 1,
  });
  expect(await json(["project", "get", projectId])).toEqual(project);
  expect((await run(["project", "list", "--status", "active"])).stdout).toMatch(
    /ID\s+Title\s+Status[\s\S]+Example project\s+active/,
  );
  expect(
    await json([
      "project",
      "update",
      projectId,
      "--revision",
      "1",
      "--status",
      "archived",
    ]),
  ).toMatchObject({
    id: project.id,
    status: "archived",
    revision: 2,
  });
  expect(
    await run([
      "project",
      "update",
      projectId,
      "--revision",
      "1",
      "--title",
      "Stale",
    ]),
  ).toMatchObject({
    code: 1,
    stderr: expect.stringContaining("different revision"),
  });
  expect(await json(["project", "list", "--status", "archived"])).toMatchObject(
    {
      items: [{ id: project.id }],
    },
  );

  const task = await json([
    "task",
    "create",
    "--title",
    "Example task",
    "--body",
    "Task details",
    "--project-id",
    projectId,
    "--priority",
    "--due-on",
    "2027-01-15",
    "--planned-on",
    "2027-01-10",
  ]);
  const taskId = String(task.id);
  expect(task).toMatchObject({
    projectId: project.id,
    priority: true,
    status: "pending",
    revision: 1,
    bodyMd: "Task details",
    dueOn: "2027-01-15",
    plannedOn: "2027-01-10",
  });
  expect(await json(["task", "get", taskId])).toEqual(task);
  expect(
    await json([
      "task",
      "list",
      "--project-id",
      projectId,
      "--due-before",
      "2027-01-16",
      "--status",
      "pending",
    ]),
  ).toMatchObject({
    items: [{ id: task.id }],
  });
  expect((await run(["task", "list"])).stdout).toContain("Example task");
  expect(
    await json([
      "task",
      "update",
      taskId,
      "--revision",
      "1",
      "--status",
      "done",
      "--no-priority",
      "--project-id",
      "null",
      "--due-on",
      "null",
      "--planned-on",
      "null",
    ]),
  ).toMatchObject({
    id: task.id,
    projectId: null,
    priority: false,
    status: "done",
    revision: 2,
    dueOn: null,
    plannedOn: null,
  });
});

it("prints help and rejects invalid usage before connecting", async () => {
  for (const args of [["--help"], ["notes", "write", "--help"]]) {
    expect(await run(args, { config: {} })).toMatchObject({
      code: 0,
      stdout: expect.stringContaining("sb notes write"),
      stderr: "",
    });
  }
  for (const args of [
    [],
    ["task", "run", "1"],
    ["notes", "delete", "fixture.md"],
    ["notes", "write", "fixture.md", "--file"],
    ["notes", "list", "--limit", "101"],
    ["project", "create", "--title", ""],
    ["task", "get", "1.0"],
    ["task", "get", "1", "2"],
    ["task", "update", "1", "--revision", "1"],
    ["task", "create", "--title", "Task", "--due-on", "2027-02-30"],
    ["status", "--file", "unused"],
  ]) {
    expect(await run(args, { config: {} }), args.join(" ")).toMatchObject({
      code: 2,
      stderr: expect.stringContaining("--help"),
      stdout: "",
    });
  }
  expect(
    await run([
      "notes",
      "write",
      "fixture.md",
      "--file",
      join(root, "absent.md"),
    ]),
  ).toMatchObject({
    code: 2,
    stderr: expect.stringContaining("--file"),
  });
});

it("reports configuration, connection and auth errors without printing credentials", async () => {
  const invalidToken = randomBytes(32).toString("base64url");
  const invalidFile = join(root, "invalid.token");
  await writeFile(invalidFile, invalidToken);
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  const closed = once(listener, "close");
  listener.close();
  await closed;
  if (!address || typeof address === "string") {
    throw new Error("Expected an ephemeral TCP listener");
  }
  const failingConfigs: [NodeJS.ProcessEnv, string][] = [
    [{}, "SB_MCP_URL"],
    [{ ...env, SB_MCP_URL: "file:///mcp" }, "SB_MCP_URL"],
    [
      { ...env, SB_MCP_TOKEN_FILE: join(root, "absent.token") },
      "SB_MCP_TOKEN_FILE",
    ],
    [{ ...env, SB_MCP_URL: `http://127.0.0.1:${address.port}/mcp` }, "connect"],
    [{ ...env, SB_MCP_TOKEN_FILE: invalidFile }, "401"],
    [{ ...env, SB_MCP_TOKEN_FILE: join(root, "reader.token") }, "FORBIDDEN"],
  ];
  for (const [config, message] of failingConfigs) {
    const result = await run(["status", "--json"], { config });
    expect(result).toMatchObject({
      code: 3,
      stdout: "",
      stderr: expect.stringContaining(message),
    });
    expect(result.stderr).not.toContain(invalidToken);
  }
  expect(
    await run(["notes", "sync", "resume"], {
      config: { ...env, SB_MCP_TOKEN_FILE: join(root, "reader.token") },
    }),
  ).toMatchObject({ code: 3, stderr: expect.stringContaining("FORBIDDEN") });
});
