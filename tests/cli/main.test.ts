import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmod, copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { main } from "../../src/cli/main.js";
import { scopes } from "../../src/server/auth/credentials.js";
import { loadConfig } from "../../src/server/config.js";
import { createServerRuntime } from "../../src/server/runtime.js";

// Tests here drive the CLI against a real Git remote; Windows under load needs more than 5 s.
vi.setConfig({ testTimeout: 20_000 });

type Fixture = {
  root: string;
  runtime: Awaited<ReturnType<typeof createServerRuntime>>;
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
  const credentials = [
    { roleId: "owner", token: ownerToken, scopes: [...scopes], gitAuthor },
    { roleId: "reader", token: readerToken, scopes: ["notes:read"], gitAuthor },
  ];
  await writeFile(credentialsFile, JSON.stringify(credentials));
  const runtime = await createServerRuntime({
    config: loadConfig({
      SB_MCP_CREDENTIALS_FILE: credentialsFile,
      SB_DATA_DIR: join(root, "data"),
      SB_NOTES_DIR: notes,
      SB_NOTES_REMOTE: "origin",
      SB_LOG_LEVEL: "silent",
    }),
  });
  const address = await runtime.app.listen({ host: "127.0.0.1", port: 0 });
  return {
    root,
    runtime,
    env: { SB_MCP_URL: `${address}/mcp`, SB_MCP_TOKEN_FILE: tokenFile },
  };
}

async function stopFixture({ root, runtime }: Fixture) {
  await runtime.close();
  await rm(root, {
    recursive: true,
    force: true,
    maxRetries: 8,
    retryDelay: 250,
  });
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

it("records the weekly check-in by asking, or from --score, and shows it in status", async () => {
  const asked = await run(["checkin"], { input: " 4\n" });
  expect(asked).toMatchObject({ code: 0 });
  expect(asked.stderr).toContain("Did my agents decide my way this week?");
  expect(asked.stdout).toMatch(/score\s+4/);
  expect(asked.stdout).not.toContain("Did my agents");

  expect(await run(["checkin"], { input: "great\n" })).toMatchObject({
    code: 2,
    stderr: expect.stringContaining("from 1 to 5"),
  });
  expect(await run(["checkin"])).toMatchObject({ code: 2 });
  expect(await run(["checkin", "--score", "9"])).toMatchObject({
    code: 2,
    stderr: expect.stringContaining("--score"),
  });

  // A configuration error comes before the question, so no answer is lost.
  const unconfigured = await run(["checkin"], {
    input: "4\n",
    config: { ...env, SB_MCP_TOKEN_FILE: "" },
  });
  expect(unconfigured).toMatchObject({ code: 3 });
  expect(unconfigured.stderr).not.toContain("Did my agents");

  expect(await json(["checkin", "--score", "5"])).toMatchObject({ score: 5 });
  const status = (await run(["status"])).stdout;
  expect(status).toContain("Usage (days in UTC):");
  expect(status).toMatch(/Agents used the memory: \d+ of the last 7 days/);
  expect(status).toMatch(/Session brief: +EMPTY: agents start without/);
  expect(status).toMatch(/Weekly check-in: +5\/5 on \d{4}-\d{2}-\d{2}$/m);
  expect(await json(["status"])).toMatchObject({
    usage: { checkin: { score: 5 } },
  });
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

it("prints the brief, filtered by tag, and the invalid model notes", async () => {
  const note = (statement: string, updated: string) =>
    `---\ntype: decision\nstatus: active\ntags: [database]\nupdated: ${updated}\ndecision: ${statement}\n---\n`;
  await json(["notes", "write", "a.md"], note("Use SQLite", "2026-12-03"));
  await writeFile(join(notes, "b.md"), note("Broken", "someday"));
  git(notes, "add", "b.md");
  git(
    notes,
    "-c",
    "user.name=F",
    "-c",
    "user.email=f@example.invalid",
    "commit",
    "--no-gpg-sign",
    "-m",
    "Edit outside the server",
  );

  const { stdout } = await run(["brief", "--tag", "Database"]);
  expect(stdout).toContain("- Use SQLite (2026-12-03, a.md)");
  expect(stdout).toContain(
    "Invalid model notes (left out of the brief):\n- b.md",
  );
  expect(await json(["brief", "--query", "nothing like it"])).toMatchObject({
    included: 0,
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

/** An MCP client transport over the proxy's stdio, as an agent would use it. */
function stdioPair() {
  const toProxy = new PassThrough();
  const fromProxy = new PassThrough();
  let buffered = "";
  const transport: Transport = {
    async start() {
      fromProxy.on("data", (chunk: Buffer) => {
        buffered += chunk.toString("utf8");
        for (
          let end = buffered.indexOf("\n");
          end >= 0;
          end = buffered.indexOf("\n")
        ) {
          const line = buffered.slice(0, end).trim();
          buffered = buffered.slice(end + 1);
          if (line) transport.onmessage?.(JSON.parse(line));
        }
      });
    },
    async send(message) {
      toProxy.write(`${JSON.stringify(message)}\n`);
    },
    async close() {
      toProxy.end();
      transport.onclose?.();
    },
  };
  return { toProxy, fromProxy, transport };
}

function startProxy(argv: string[], config: NodeJS.ProcessEnv = env) {
  const { toProxy, fromProxy, transport } = stdioPair();
  let stderr = "";
  const exit = main(["mcp", ...argv], {
    env: config,
    stdin: toProxy,
    stdout: fromProxy,
    stderr: {
      write: (chunk) => {
        stderr += chunk;
      },
    },
  });
  return { transport, exit, stderr: () => stderr };
}

it("relays the whole protocol over stdio with the given role token", async () => {
  await json(
    ["notes", "write", "principle.md"],
    "---\ntype: principle\nstatus: active\ntags: []\nupdated: 2026-12-03\nprinciple: Prefer boring technology\n---\n",
  );
  // SB_MCP_TOKEN_FILE holds the owner token; the proxy must not use it.
  const proxy = startProxy(["--token-file", join(root, "reader.token")]);
  const client = new Client({ name: "stdio-agent", version: "1" });
  await client.connect(proxy.transport);

  expect(client.getInstructions()).toContain("- Prefer boring technology");
  expect(
    await client.callTool({
      name: "notes_read",
      arguments: { path: "principle.md" },
    }),
  ).toMatchObject({ structuredContent: { path: "principle.md" } });
  // The reader role lacks status:read, so this proves which token is used.
  expect(
    await client.callTool({ name: "status_get", arguments: {} }),
  ).toMatchObject({ isError: true, structuredContent: { code: "FORBIDDEN" } });

  await client.close();
  expect(await proxy.exit).toBe(0);
  expect(proxy.stderr()).toBe("");
});

it("delivers replies still in flight when the agent closes stdin", async () => {
  const toProxy = new PassThrough();
  const fromProxy = new PassThrough();
  let stdout = "";
  fromProxy.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  let stderr = "";
  const exit = main(["mcp", "--token-file", join(root, "reader.token")], {
    env,
    stdin: toProxy,
    stdout: fromProxy,
    stderr: { write: (chunk) => (stderr += chunk) },
  });
  toProxy.end(
    `${JSON.stringify({
      jsonrpc: "2.0",
      id: 7,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "batch", version: "1" },
      },
    })}\nnot json\n`,
  );
  expect(await exit).toBe(0);
  const replies = stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  // A result, not the error the proxy sends when a request is cut off.
  expect(replies).toContainEqual(
    expect.objectContaining({
      id: 7,
      result: expect.objectContaining({ serverInfo: expect.any(Object) }),
    }),
  );
  expect(stderr).toContain("invalid message from the agent");
  expect(stderr).not.toContain("Could not reach");
});

it("prints usage for sb mcp --help", async () => {
  expect(await run(["mcp", "--help"])).toMatchObject({
    code: 0,
    stdout: expect.stringContaining("--token-file"),
  });
});

it("refuses to start the proxy without an explicit token file", async () => {
  expect(await run(["mcp"])).toMatchObject({
    code: 2,
    stdout: "",
    stderr: expect.stringContaining("--token-file"),
  });
});

it("refuses to send the proxy's token over plain http to another host", async () => {
  const proxy = startProxy(["--token-file", join(root, "reader.token")], {
    ...env,
    SB_MCP_URL: "http://10.0.0.5:8787/mcp",
  });
  expect(await proxy.exit).not.toBe(0);
  expect(proxy.stderr()).toContain("plain http:// to 10.0.0.5");
});

it("answers with a JSON-RPC error when the server cannot be reached", async () => {
  const proxy = startProxy(["--token-file", join(root, "reader.token")], {
    SB_MCP_URL: "http://127.0.0.1:9/mcp",
  });
  const client = new Client({ name: "stdio-agent", version: "1" });
  await expect(client.connect(proxy.transport)).rejects.toThrow(
    /SecondBrain server/,
  );
  await client.close();
  expect(await proxy.exit).toBe(0);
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
    [["task", "get", "invalid"], "<id>"],
    [
      ["task", "create", "--title", "Task", "--recurrence-day", "invalid"],
      "--recurrence-day",
    ],
  ];
  for (const [args, label] of cases) {
    const result = await run(args, { config: {} });
    expect(result).toMatchObject({
      code: 2,
      stderr: expect.stringContaining(label),
    });
    expect(result.stderr).not.toMatch(
      /expectedHash|expectedRevision|projectId|dueOn/,
    );
  }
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
      { ...env, SB_MCP_URL: "http://server.example.test:8787/mcp" },
      "plain http:// to server.example.test",
    ],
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
