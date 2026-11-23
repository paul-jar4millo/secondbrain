import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmod, copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { main } from "../../src/cli/main.js";
import { scopes } from "../../src/server/auth/credentials.js";
import { loadConfig } from "../../src/server/config.js";
import { buildServer } from "../../src/server/runtime.js";

// Tests here drive the CLI against a real Git remote; Windows under load needs more than 5 s.
vi.setConfig({ testTimeout: 20_000 });

type Fixture = {
  root: string;
  server: Awaited<ReturnType<typeof buildServer>>;
  env: NodeJS.ProcessEnv;
};

let fixture: Fixture | undefined;
let root: string;
let notes: string;
let env: NodeJS.ProcessEnv;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trimEnd();
}

async function startFixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "sb-cli-"));
  const notes = join(root, "notes");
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
  await writeFile(tokenFile, `${ownerToken}\r\n`, { mode: 0o600 });
  const readerFile = join(root, "reader.token");
  await writeFile(readerFile, readerToken, { mode: 0o600 });
  const profilesFile = join(root, "profiles.json");
  const profile = {
    agentCommand: process.execPath,
    args: [fileURLToPath(new URL("../fixtures/fake-acp.ts", import.meta.url))],
    cwd: root,
    agentRef: "fake-acp@1.0.0",
  };
  const profiles = Object.fromEntries(
    ["success", "crash", "cancelled", "hang"].map((mode) => [
      mode,
      {
        ...profile,
        args: [...profile.args, mode],
        tokenFile: join(root, `${mode}.token`),
      },
    ]),
  );
  await writeFile(profilesFile, JSON.stringify(profiles));
  const credentials = [
    { roleId: "owner", token: ownerToken, scopes: [...scopes], gitAuthor },
    { roleId: "reader", token: readerToken, scopes: ["notes:read"], gitAuthor },
  ];
  for (const [roleId, { tokenFile: roleFile }] of Object.entries(profiles)) {
    const token = randomBytes(32).toString("base64url");
    await writeFile(roleFile, token, { mode: 0o600 });
    credentials.push({ roleId, token, scopes: ["notes:read"], gitAuthor });
  }
  await writeFile(credentialsFile, JSON.stringify(credentials));
  const server = await buildServer(
    loadConfig({
      SB_CREDENTIALS_FILE: credentialsFile,
      SB_DATA_DIR: join(root, "data"),
      SB_NOTES_DIR: notes,
      SB_NOTES_REMOTE: "origin",
      SB_LOG_LEVEL: "silent",
      SB_MCP_URL: "http://127.0.0.1/mcp",
      SB_RUNNER_PROFILES_FILE: profilesFile,
    }),
  );
  const address = await server.listen({ host: "127.0.0.1", port: 0 });
  return {
    root,
    server,
    env: { SB_MCP_URL: `${address}/mcp`, SB_MCP_TOKEN_FILE: tokenFile },
  };
}

async function stopFixture({ root, server }: Fixture) {
  await server.close();
  await rm(root, { recursive: true, force: true });
}

beforeAll(async () => {
  fixture = await startFixture();
  ({ env, root } = fixture);
  notes = join(root, "notes");
}, 20_000);

afterAll(async () => {
  if (fixture) await stopFixture(fixture);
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
  expect((await run(["notes", "sync", "resume"])).stdout).toMatch(
    /sqlite\s+ok/,
  );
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
  expect(
    await json(["notes", "write", path, "--hash", updated.hash], "From file\n"),
  ).toEqual({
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
    "--recurrence",
    "monthly",
    "--recurrence-day",
    "15",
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
    recurrence: "monthly",
    recurrenceDay: 15,
  });
  expect(await json(["task", "get", taskId])).toEqual(task);
  expect(
    await json([
      "task",
      "list",
      "--project-id",
      projectId,
      "--due-before",
      "2027-01-15",
      "--status",
      "pending",
    ]),
  ).toMatchObject({
    items: [{ id: task.id }],
  });
  expect(
    await json([
      "task",
      "list",
      "--project-id",
      projectId,
      "--due-before",
      "2027-01-14",
      "--status",
      "pending",
    ]),
  ).toMatchObject({
    items: [],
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
      "--recurrence",
      "null",
      "--recurrence-day",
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
    recurrence: null,
    recurrenceDay: null,
  });
});

it("prints help and rejects invalid usage before connecting", async () => {
  for (const args of [
    ["--help"],
    ["notes", "--help"],
    ["notes", "write", "--help"],
  ]) {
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
    ["notes", "write", "fixture.md", "--file", ""],
    ["notes", "write", "fixture.md", "--file", "   "],
    ["notes", "write", "fixture.md", "--revision", "null"],
    ["notes", "list", "--limit", "101"],
    ["project", "create", "--title", ""],
    ["task", "get", "1.0"],
    ["task", "get", "1", "2"],
    ["task", "update", "1", "--revision", "1"],
    ["task", "create", "--title", "Task", "--due-on", "2027-02-30"],
    ["status", "--file", "unused"],
    ["status", "--no-help", "--help"],
    ["notes", "list", "--no-json"],
    ["status", "--no-priority"],
    ["status", "extra", "--help"],
    ["status", "--file", "unused", "--help"],
    ["notes", "--file", "unused", "--help"],
  ]) {
    expect(await run(args, { config: {} }), args.join(" ")).toMatchObject({
      code: 2,
      stderr: expect.stringContaining("--help"),
      stdout: "",
    });
  }
  expect(
    await run(
      ["notes", "write", "fixture.md", "--file", join(root, "absent.md")],
      { config: {} },
    ),
  ).toMatchObject({
    code: 2,
    stderr: expect.stringContaining("--file"),
  });
});

it("identifies invalid operands and flags by their CLI names", async () => {
  const cases: [string[], string][] = [
    [["notes", "write", "fixture.md", "--hash", "invalid"], "--hash"],
    [["project", "update", "1", "--title", "Updated"], "--revision"],
    [["task", "list", "--project-id", "invalid"], "--project-id"],
    [["task", "create", "--title", "Task", "--due-on", "invalid"], "--due-on"],
    [
      ["task", "create", "--title", "Task", "--recurrence", "yearly"],
      "--recurrence",
    ],
    [
      [
        "task",
        "create",
        "--title",
        "Task",
        "--recurrence",
        "weekly",
        "--recurrence-day",
        "5",
      ],
      "--recurrence-day",
    ],
    [
      [
        "task",
        "create",
        "--title",
        "Task",
        "--recurrence",
        "monthly",
        "--recurrence-day",
        "32",
      ],
      "--recurrence-day",
    ],
    [["task", "get", "invalid"], "<id>"],
    [["task", "run", "invalid", "--role", "success"], "<id>"],
    [
      ["task", "run", "1", "--role", "success", "--start-key", " "],
      "--start-key",
    ],
    [["task", "log", "invalid"], "<run-id>"],
    [["task", "log", "--task-id", "invalid"], "--task-id"],
    [["task", "log", "1", "--task-id", "2"], "--task-id"],
    [["finance", "accounts", "--as-of", "2027-02-30"], "--as-of"],
    [["finance", "movements", "--account", "invalid"], "--account"],
    [["finance", "movements", "--to", "invalid"], "--to"],
    [["finance", "account", "close", "1"], "--idempotency-key"],
  ];
  for (const [args, label] of cases) {
    const result = await run(args, { config: {} });
    expect(result).toMatchObject({
      code: 2,
      stderr: expect.stringContaining(label),
    });
    expect(result.stderr).not.toMatch(
      /expectedHash|expectedRevision|projectId|dueOn|recurrenceDay|runId|taskId/,
    );
  }
});

function startTask(role: string, taskId: number, ...flags: string[]) {
  return ["task", "run", String(taskId), "--role", role, ...flags];
}

async function fixtureTask() {
  const { id } = await json([
    "task",
    "create",
    "--title",
    "Fixture title",
    "--body",
    "Fixture body",
  ]);
  return Number(id);
}

it("starts a run, streams ordered events, and reads a specific or latest log", async () => {
  const taskId = await fixtureTask();
  const start = startTask("success", taskId, "--start-key", "cli-success");
  const result = await run(["--json", ...start, "--follow"]);
  expect(result).toMatchObject({ code: 0, stderr: "" });
  const [started, ...events] = result.stdout
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(started).toMatchObject({ id: expect.any(Number), taskId });
  expect(events.map(({ seq }) => seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  expect(events.at(-1)).toMatchObject({ payload: { status: "succeeded" } });
  expect(await run(start)).toMatchObject({
    code: 0,
    stdout: `${started.id}\n`,
  });
  const logged = await run([
    "--json",
    "task",
    "log",
    String(started.id),
    "--follow",
  ]);
  const [header, ...logEvents] = logged.stdout
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(header).toMatchObject({ id: started.id, taskId });
  expect(logEvents).toEqual(events);
  expect(await json(["task", "log"])).toEqual({
    runId: started.id,
    items: events,
  });
  // Run a second task so --task-id must select the earlier task's run, not latest overall
  const otherTaskId = await fixtureTask();
  const otherRun = await run([
    "--json",
    ...startTask("success", otherTaskId, "--start-key", "cli-success-other"),
    "--follow",
  ]);
  expect(otherRun.code).toBe(0);
  const [otherStarted] = otherRun.stdout
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(otherStarted.id).not.toBe(started.id);
  expect(await json(["task", "log", "--task-id", String(taskId)])).toEqual({
    runId: started.id,
    items: events,
  });
  const log = await run(["task", "log", String(started.id), "--follow"]);
  expect(log).toMatchObject({ code: 0, stderr: "" });
  expect(log.stdout).toContain("First message");
  expect(log.stdout).toContain("succeeded");
  expect(await run(["task", "log", "999999"])).toMatchObject({
    code: 1,
    stderr: expect.stringContaining("NOT_FOUND"),
  });
});

it.each([
  ["crash", "failed"],
  ["cancelled", "interrupted"],
])("returns exit 1 when the %s agent ends %s", async (role, status) => {
  const taskId = await fixtureTask();
  const result = await run([...startTask(role, taskId), "--follow"]);
  expect(result.code).toBe(1);
  expect(result.stdout).toContain(status);
  expect(await run(["task", "log", "--follow"])).toMatchObject({
    code: 1,
    stdout: expect.stringContaining(status),
  });
});

it("reports BUSY and reads an active log without waiting for it to finish", async () => {
  // A hung run holds the only agent slot until its server closes, so it gets a
  // server of its own and the shared one stays free for the other tests.
  const busy = await startFixture();
  try {
    const config = busy.env;
    const call = async (argv: string[]) => {
      const result = await run(["--json", ...argv], { config });
      expect(result).toMatchObject({ code: 0, stderr: "" });
      return JSON.parse(result.stdout);
    };
    const created = await call([
      "task",
      "create",
      "--title",
      "Busy title",
      "--body",
      "Busy body",
    ]);
    const taskId = Number(created.id);
    const started = await call(startTask("hang", taskId));
    expect(
      await run([...startTask("success", taskId), "--follow"], { config }),
    ).toMatchObject({
      code: 4,
      stdout: "",
      stderr: expect.stringContaining("BUSY"),
    });
    const log = await call(["task", "log", String(started.id)]);
    expect(log.runId).toBe(started.id);
    expect(log.items[0]).toMatchObject({
      seq: 1,
      payload: { status: "starting" },
    });
  } finally {
    await stopFixture(busy);
  }
});

it("creates and closes accounts, lists balances and movements, and records idempotently", async () => {
  async function create(name: string, kind: string) {
    return json([
      "finance",
      "account",
      "create",
      "--name",
      name,
      "--kind",
      kind,
      "--currency",
      "KWD",
      "--idempotency-key",
      name,
    ]);
  }
  const cash = await create("Cash", "asset");
  const equity = await create("Equity", "equity");
  const closeable = await create("Unused", "asset");
  const base = [
    "finance",
    "record",
    "--kind",
    "opening",
    "--currency",
    "KWD",
    "--debit-account-id",
    String(cash.id),
    "--credit-account-id",
    String(equity.id),
    "--effective-on",
    "2099-01-02",
    "--memo",
    "Opening fixture",
    "--idempotency-key",
    "opening",
  ];
  const posted = await json([...base, "--amount", "9007199254740.993"]);
  expect(posted).toMatchObject({
    amountMinor: "9007199254740993",
    memo: "Opening fixture",
  });
  expect(await json([...base, "--amount-minor", "9007199254740993"])).toEqual(
    posted,
  );
  expect(await run([...base, "--amount", "1.0001"])).toMatchObject({
    code: 2,
    stderr: expect.stringMatching(/--amount.*3/),
  });
  expect(
    await run([...base, "--amount", "9223372036854775.808"]),
  ).toMatchObject({
    code: 2,
    stderr: expect.stringMatching(/--amount\..*64 bits/),
  });
  expect(
    await run([...base, "--amount", "1", "--amount-minor", "1"]),
  ).toMatchObject({
    code: 2,
    stderr: expect.stringContaining("--amount-minor"),
  });
  expect(await run([...base, "--amount", "1"])).toMatchObject({
    code: 1,
    stderr: expect.stringContaining("CONFLICT"),
  });

  const accountList = ["finance", "accounts", "--as-of", "2099-01-02"];
  const page = await json([...accountList, "--limit", "1"]);
  expect(page).toMatchObject({
    items: [{ id: cash.id, balanceMinor: "9007199254740993" }],
    nextCursor: expect.any(String),
  });
  expect(
    await json([...accountList, "--limit", "1", "--cursor", page.nextCursor]),
  ).toMatchObject({
    items: [{ id: equity.id }],
  });
  expect(
    await json(["finance", "accounts", "--as-of", "2099-01-01"]),
  ).toMatchObject({
    items: expect.arrayContaining([
      expect.objectContaining({ id: cash.id, balanceMinor: "0" }),
    ]),
  });
  expect((await run(accountList)).stdout).toMatch(
    /Balance \(minor\)[\s\S]+Cash.*9007199254740993/,
  );

  const reversal = await json([
    "finance",
    "record",
    "--kind",
    "reversal",
    "--reverses-id",
    String(posted.id),
    "--effective-on",
    "2099-01-03",
    "--idempotency-key",
    "correction",
  ]);
  expect(reversal).toMatchObject({
    reversesId: posted.id,
    creditAccountId: cash.id,
  });
  const movements = [
    "finance",
    "movements",
    "--account",
    String(cash.id),
    "--from",
    "2099-01-01",
    "--to",
    "2099-01-02",
  ];
  expect(await json(movements)).toEqual({ items: [posted], nextCursor: null });
  expect((await run(movements)).stdout).toMatch(
    /Amount \(minor\)[\s\S]+opening/,
  );
  expect(
    await json([
      "finance",
      "account",
      "close",
      String(closeable.id),
      "--idempotency-key",
      "close-unused",
    ]),
  ).toMatchObject({ id: closeable.id, closedAt: expect.any(Number) });
});

it("preserves Markdown tabs and escapes other control characters in terminal output", async () => {
  const markdown = "First\r\n\tSecond\u001b\u202e\rThird\n";
  const path = "terminal-output.md";
  await json(["notes", "write", path, "--hash", "null"], markdown);
  expect((await run(["notes", "read", path])).stdout).toContain(
    "First\n\tSecond\\u001b\\u202e\\u000dThird\n",
  );
  expect((await json(["notes", "read", path])).markdown).toBe(markdown);

  const project = await json([
    "project",
    "create",
    "--title",
    "Formatting",
    "--body",
    markdown,
  ]);
  expect((await run(["project", "get", String(project.id)])).stdout).toContain(
    "First\\n\\u0009Second\\u001b\\u202e\\u000dThird\\n",
  );
});

it("reports configuration, connection and auth errors without printing credentials", async () => {
  const invalidToken = randomBytes(32).toString("base64url");
  const invalidFile = join(root, "invalid.token");
  await writeFile(invalidFile, invalidToken, { mode: 0o600 });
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

it("rejects malformed, short, oversized and non-regular token files locally", async () => {
  const tokenFile = join(root, "malformed.token");
  const config = { ...env, SB_MCP_TOKEN_FILE: tokenFile };
  for (const contents of [
    "malformed token with spaces".repeat(2),
    "short",
    "x".repeat(513),
    "x".repeat(515),
  ]) {
    await writeFile(tokenFile, contents, { mode: 0o600 });
    const result = await run(["status"], { config });
    expect(result).toMatchObject({
      code: 3,
      stdout: "",
      stderr: expect.stringContaining("SB_MCP_TOKEN_FILE"),
    });
    expect(result.stderr).not.toContain(contents);
    expect(result.stderr).not.toContain("HTTP 401");
  }
  expect(
    await run(["status"], { config: { ...env, SB_MCP_TOKEN_FILE: root } }),
  ).toMatchObject({
    code: 3,
    stderr: expect.stringContaining("regular file"),
  });
});

it("trims the configured token file path", async () => {
  expect(
    await run(["status"], {
      config: { ...env, SB_MCP_TOKEN_FILE: ` ${env.SB_MCP_TOKEN_FILE}\t` },
    }),
  ).toMatchObject({
    code: 0,
    stderr: "",
  });
});

it.skipIf(process.platform === "win32")(
  "warns when a token file is readable by other users",
  async () => {
    const source = env.SB_MCP_TOKEN_FILE ?? "";
    const tokenFile = join(root, "group-readable.token");
    await copyFile(source, tokenFile);
    await chmod(tokenFile, 0o640);
    expect(
      await run(["status"], {
        config: { ...env, SB_MCP_TOKEN_FILE: tokenFile },
      }),
    ).toMatchObject({
      code: 0,
      stderr: expect.stringContaining("group or other users"),
    });
  },
);

it("keeps the command result when closing the client fails", async () => {
  const close = Client.prototype.close;
  const closeSpy = vi
    .spyOn(Client.prototype, "close")
    .mockImplementation(async function (this: Client) {
      await close.call(this);
      throw new Error("Cleanup failed");
    });
  try {
    expect(await run(["notes", "read", "does-not-exist.md"])).toMatchObject({
      code: 1,
      stderr: expect.stringContaining("Note was not found"),
    });
  } finally {
    closeSpy.mockRestore();
  }
});

it("explains finance amount, currency and date-range mistakes precisely", async () => {
  const record = (...flags: string[]) => [
    "finance",
    "record",
    "--kind",
    "opening",
    "--debit-account-id",
    "1",
    "--credit-account-id",
    "2",
    "--effective-on",
    "2099-01-02",
    "--idempotency-key",
    "precision",
    ...flags,
  ];
  const cases: [string[], RegExp][] = [
    [
      record("--currency", "MXN", "--amount", "0"),
      /^--amount must be a positive decimal string\.$/m,
    ],
    [
      record("--currency", "MXN", "--amount", "0.00"),
      /^--amount must be a positive decimal string\.$/m,
    ],
    [
      record("--currency", "MXN", "--amount", "100000000000000000.00"),
      /Invalid --amount\..*fits 64 bits/,
    ],
    [
      record("--currency", "MXN", "--amount-minor", "10000000000000000000"),
      /Invalid --amount-minor\..*fits 64 bits/,
    ],
    [
      record("--currency", "mxn", "--amount", "10"),
      /Invalid --currency\..*three-letter uppercase/,
    ],
    [
      record("--currency", "US", "--amount", "10"),
      /Invalid --currency\..*three-letter uppercase/,
    ],
    [
      record("--currency", "XXX", "--amount", "10"),
      /Use --amount-minor for other codes/,
    ],
    [
      record("--currency", "MXN"),
      /Invalid --amount or --amount-minor\. Required/,
    ],
    [
      ["finance", "movements", "--from", "invalid", "--to", "2026-11-23"],
      /Invalid --from\./,
    ],
    [
      ["finance", "movements", "--from", "2026-11-23", "--to", "2026-02-30"],
      /Invalid --to\./,
    ],
    [
      ["finance", "movements", "--from", "2026-11-23", "--to", "2026-11-22"],
      /^--from must be on or before --to\.$/m,
    ],
  ];
  for (const [args, message] of cases) {
    const result = await run(args, { config: {} });
    expect(result, args.join(" ")).toMatchObject({
      code: 2,
      stderr: expect.stringMatching(message),
    });
  }
});
