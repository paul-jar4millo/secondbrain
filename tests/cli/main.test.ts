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

/** Adds a note through the server's own store. */
async function writeNote(path: string, markdown: string) {
  await fixture?.runtime.notes?.writeWithCommit(path, markdown, {
    author: { name: "CLI Fixture", email: "cli@example.invalid" },
    expectedRevision: null,
  });
}

async function json(argv: string[]) {
  const result = await run(["--json", ...argv]);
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

it("prints the brief, filtered by tag, and the invalid model notes", async () => {
  const note = (statement: string, updated: string) =>
    `---\ntype: decision\nstatus: active\ntags: [database]\nupdated: ${updated}\ndecision: ${statement}\n---\n`;
  await writeNote("a.md", note("Use SQLite", "2026-12-03"));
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
  await writeNote(
    "principle.md",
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

it("prints help on one screen and rejects invalid usage before connecting", async () => {
  const { stdout } = await run(["--help"], { config: {} });
  for (const command of [
    "sb status",
    "sb checkin",
    "sb brief",
    "sb notes sync resume",
    "sb inbox",
    "sb model import",
    "sb mcp",
  ]) {
    expect(stdout).toContain(command);
  }
  expect(stdout.split("\n").length).toBeLessThanOrEqual(24);
  for (const args of [
    ["notes", "--help"],
    ["notes", "sync", "resume", "--help"],
  ]) {
    expect(await run(args, { config: {} })).toMatchObject({
      code: 0,
      stdout: expect.stringContaining("sb notes sync resume"),
      stderr: "",
    });
  }
  for (const args of [
    [],
    // Agents use the MCP tools for these; the owner's CLI dropped them.
    ["notes", "read", "fixture.md"],
    ["notes", "write", "fixture.md"],
    ["project", "list"],
    ["task", "list"],
    ["finance", "accounts"],
    ["status", "extra"],
    ["status", "extra", "--help"],
    ["status", "--file", "unused"],
    ["status", "--score", "4"],
    ["status", "--no-help", "--help"],
    ["checkin", "--score"],
    ["checkin", "--score", "4.5"],
    ["checkin", "--score", ""],
  ]) {
    expect(await run(args, { config: {} }), args.join(" ")).toMatchObject({
      code: 2,
      stderr: expect.stringContaining("--help"),
      stdout: "",
    });
  }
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
    expect(await run(["status"])).toMatchObject({ code: 0, stderr: "" });
    expect(closeSpy).toHaveBeenCalled();
  } finally {
    closeSpy.mockRestore();
  }
});
