import { randomBytes } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { AgentRunner } from "../../src/runner/index.js";
import {
  loadRunnerProfiles,
  type RunnerProfile,
} from "../../src/runner/profiles.js";
import { encode, type Message } from "../../src/runner/protocol.js";
import { createSocketLauncher } from "../../src/runner/socket-launcher.js";
import {
  prepareWorkspace,
  runLauncher,
  serveWorker,
} from "../../src/runner/worker.js";
import { parseCredentials } from "../../src/server/auth/credentials.js";
import { ConfigError } from "../../src/server/config.js";
import { type Database, openDatabase } from "../../src/server/data/db.js";
import { createTask } from "../../src/server/data/tasks.js";
import { StatusRegistry } from "../../src/server/status.js";

const fixture = fileURLToPath(
  new URL("../fixtures/fake-acp.ts", import.meta.url),
);
const token = randomBytes(32).toString("base64url");
const pollOptions = { timeout: 5000 };
// Writes its PID into its working directory, then waits to be stopped.
const idleAgent = `require("node:fs").writeFileSync("agent.pid", String(process.pid)); setInterval(() => {}, 1000)`;
let root: string;
let socketPath: string;
let db: Database;
let registry: StatusRegistry;
let runner: AgentRunner | undefined;
let worker: Awaited<ReturnType<typeof serveWorker>>;
let launcherDone: Promise<void>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "sb-worker-"));
  socketPath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\sb-worker-${randomBytes(8).toString("hex")}`
      : join(root, "worker.sock");
  db = openDatabase(join(root, "run.sqlite"));
  registry = new StatusRegistry();
  // The two worker halves talk over a pair of in-memory pipes here, as they
  // do over inherited pipes in the agents container.
  const toLauncher = new PassThrough();
  const toWorker = new PassThrough();
  launcherDone = runLauncher({
    channel: { input: toLauncher, output: toWorker },
    prepare: (cwd) => prepareWorkspace(root, cwd),
  });
  const provider = (...args: string[]) => ({
    command: process.execPath,
    args,
  });
  worker = await serveWorker({
    socketPath,
    workspaceRoot: root,
    providers: new Map([
      ["success", provider(fixture, "success")],
      ["crash", provider(fixture, "crash")],
      ["idle", provider("-e", idleAgent)],
      ["hang", provider(fixture, "hang")],
      ["echo", provider("-e", "process.stdin.pipe(process.stdout)")],
      ["missing", { command: join(root, "missing-agent"), args: [] }],
    ]),
    channel: { input: toWorker, output: toLauncher },
  });
});

afterEach(async () => {
  await runner?.stop();
  runner = undefined;
  worker.close();
  await launcherDone;
  await worker.closed;
  await registry.close();
  db.$client.close();
  await rm(root, { recursive: true, force: true });
});

function start(provider: string, path = socketPath) {
  const profile: RunnerProfile = {
    provider,
    cwd: root,
    agentRef: "fake-acp@1.0.0",
    permission: "reject",
    token,
  };
  runner = new AgentRunner(
    db,
    registry,
    new Map([["reader", profile]]),
    "http://localhost/mcp",
    createSocketLauncher(path),
  );
  const { id: taskId } = createTask(db, {
    title: "Fixture title",
    bodyMd: "Fixture body",
  });
  return runner.delegate(
    { taskId, role: "reader", startKey: "fixture-run" },
    "owner",
  );
}

/** Opens a raw control connection and collects the worker's replies. */
async function rawClient() {
  const socket = connect(socketPath);
  await new Promise((done) => socket.once("connect", done));
  const replies: Message[] = [];
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) replies.push(JSON.parse(line));
  });
  const closed = new Promise((done) => socket.once("close", done));
  return { socket, replies, closed };
}

function processIsRunning(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    return false;
  }
}

it("runs an ACP agent through the worker socket", async () => {
  const run = start("success");
  await expect
    .poll(() => runner?.get({ runId: run.id }), pollOptions)
    .toMatchObject({ status: "succeeded" });
  const { items } = runner?.events({ runId: run.id, limit: 50 }) ?? {
    items: [],
  };
  expect(items.map(({ payload }) => payload)).toContainEqual({
    text: "First message",
  });
  expect(registry.getComponent("agents")).toMatchObject({ state: "ok" });
});

it("reports an agent crash with its exit code", async () => {
  const run = start("crash");
  await expect
    .poll(() => runner?.get({ runId: run.id }), pollOptions)
    .toMatchObject({
      status: "failed",
      errorCode: "agent_exited",
      exitCode: 7,
    });
});

it.each([
  { name: "a missing executable", provider: "missing", path: undefined },
  { name: "an unknown provider", provider: "unknown", path: undefined },
  {
    name: "an unreachable worker",
    provider: "success",
    path:
      process.platform === "win32"
        ? "\\\\.\\pipe\\sb-worker-missing"
        : "/nonexistent/worker.sock",
  },
])("fails the run as a spawn failure for $name", async ({ provider, path }) => {
  const run = start(provider, path);
  await expect
    .poll(() => runner?.get({ runId: run.id }), pollOptions)
    .toMatchObject({ status: "failed", errorCode: "spawn_failed" });
  expect(registry.getComponent("agents")).toMatchObject({
    state: "degraded",
    code: "spawn_failed",
  });
});

it("rejects workspaces outside the workspace root and invalid requests", async () => {
  for (const request of [
    { type: "launch", role: "reader", provider: "idle", workspace: tmpdir() },
    {
      type: "launch",
      role: "reader",
      provider: "idle",
      workspace: join(root, "..", "elsewhere"),
    },
    { type: "launch", role: "../reader", provider: "idle", workspace: root },
    { type: "stdin", data: "" },
  ]) {
    const client = await rawClient();
    client.socket.write(encode(request));
    await client.closed;
    expect(client.replies).toEqual([
      {
        type: "exit",
        code: null,
        signal: null,
        spawnFailed: true,
        stopped: false,
      },
    ]);
  }
});

it("creates the workspace, stops the agent on request and reports how it ended", async () => {
  const workspace = join(root, "roles", "reader");
  const launch = createSocketLauncher(socketPath);
  const child = launch({ role: "reader", provider: "idle", cwd: workspace });
  const pidFile = join(workspace, "agent.pid");
  await expect
    .poll(() => readFile(pidFile, "utf8").catch(() => ""), pollOptions)
    .not.toBe("");
  expect((await stat(workspace)).isDirectory()).toBe(true);
  const pid = Number(await readFile(pidFile, "utf8"));
  await expect(child.stop()).resolves.toMatchObject({
    spawnFailed: false,
    stopped: true,
  });
  await expect.poll(() => processIsRunning(pid), pollOptions).toBe(false);
});

it("stops the agent when the server connection drops", async () => {
  const client = await rawClient();
  client.socket.write(
    encode({
      type: "launch",
      role: "reader",
      provider: "idle",
      workspace: root,
    }),
  );
  const pidFile = join(root, "agent.pid");
  await expect
    .poll(() => readFile(pidFile, "utf8").catch(() => ""), pollOptions)
    .not.toBe("");
  const pid = Number(await readFile(pidFile, "utf8"));
  client.socket.destroy();
  await expect.poll(() => processIsRunning(pid), pollOptions).toBe(false);
});

it.each([
  { name: "unterminated", line: "x".repeat(1024 * 1024 + 1) },
  {
    name: "newline-terminated",
    line: `${encode({ type: "launch", pad: "x".repeat(1024 * 1024) })}`,
  },
])(
  "closes the connection on an oversized $name protocol line",
  async ({ line }) => {
    const client = await rawClient();
    client.socket.write(line);
    await client.closed;
    expect(client.replies).toEqual([]);
  },
);

it("relays stdio larger than one protocol line in both directions", async () => {
  const launch = createSocketLauncher(socketPath);
  const child = launch({ role: "reader", provider: "echo", cwd: root });
  // Far above the 1 MiB line limit once base64-encoded as one message.
  const input = randomBytes(3 * 1024 * 1024);
  const reader = child.stdout.getReader();
  const received: Buffer[] = [];
  let length = 0;
  const reading = (async () => {
    while (length < input.length) {
      const { done, value } = await reader.read();
      if (done) break;
      received.push(Buffer.from(value));
      length += value.length;
    }
  })();
  const writer = child.stdin.getWriter();
  await writer.write(input);
  await reading;
  expect(Buffer.concat(received).equals(input)).toBe(true);
  await expect(child.stop()).resolves.toMatchObject({ spawnFailed: false });
});

it("refuses a workspace that a symlink moves outside the workspace root", async () => {
  const outside = await mkdtemp(join(tmpdir(), "sb-outside-"));
  try {
    const link = join(root, "linked");
    await symlink(outside, link, "junction");
    await expect(prepareWorkspace(root, join(link, "role"))).rejects.toThrow(
      "resolves outside",
    );
    await expect(stat(join(outside, "role"))).rejects.toThrow();
    await expect(prepareWorkspace(root, tmpdir())).rejects.toThrow(
      "outside the workspace root",
    );
    await mkdir(join(root, "inside"));
    await expect(
      prepareWorkspace(root, join(root, "inside", "role")),
    ).resolves.toBeTypeOf("string");

    const client = await rawClient();
    client.socket.write(
      encode({
        type: "launch",
        role: "reader",
        provider: "idle",
        workspace: join(link, "role"),
      }),
    );
    await client.closed;
    expect(client.replies.at(-1)).toMatchObject({
      type: "exit",
      spawnFailed: true,
    });
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
});

it("fails a run whose worker disconnects mid-run and recovers on the next launch", async () => {
  // Stands in for the agents container: the first connection is dropped
  // mid-run, as a container restart would; later ones reach the worker.
  const proxyPath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\sb-proxy-${randomBytes(8).toString("hex")}`
      : join(root, "proxy.sock");
  let connections = 0;
  const dropFirst = Promise.withResolvers<() => void>();
  const proxy = createServer((client) => {
    const upstream = connect(socketPath);
    client.on("error", () => {});
    upstream.on("error", () => {});
    client.pipe(upstream).pipe(client);
    client.once("close", () => upstream.destroy());
    upstream.once("close", () => client.destroy());
    if (++connections === 1) dropFirst.resolve(() => client.destroy());
  });
  await new Promise<void>((done) => proxy.listen(proxyPath, done));
  try {
    const profile = (provider: string): RunnerProfile => ({
      provider,
      cwd: root,
      agentRef: "fake-acp@1.0.0",
      permission: "reject",
      token,
    });
    runner = new AgentRunner(
      db,
      registry,
      new Map([
        ["hanger", profile("hang")],
        ["reader", profile("success")],
      ]),
      "http://localhost/mcp",
      createSocketLauncher(proxyPath),
    );
    const delegate = (role: string) => {
      const { id: taskId } = createTask(db, {
        title: "Fixture title",
        bodyMd: "Fixture body",
      });
      return runner?.delegate({ taskId, role, startKey: role }, "owner");
    };
    const lost = delegate("hanger");
    await expect
      .poll(() => runner?.get({ runId: lost?.id ?? 0 }), pollOptions)
      .toMatchObject({ status: "running" });
    (await dropFirst.promise)();
    await expect
      .poll(() => runner?.get({ runId: lost?.id ?? 0 }), pollOptions)
      .toMatchObject({ status: "failed", errorCode: "worker_lost" });
    expect(registry.getComponent("agents")).toMatchObject({
      state: "degraded",
      code: "worker_lost",
    });

    const next = delegate("reader");
    await expect
      .poll(() => runner?.get({ runId: next?.id ?? 0 }), pollOptions)
      .toMatchObject({ status: "succeeded" });
    expect(connections).toBe(2);
    expect(registry.getComponent("agents")).toMatchObject({ state: "ok" });
  } finally {
    await runner?.stop();
    proxy.close();
  }
}, 20_000);

it("requires providers for a sandboxed runner and commands for a local one", async () => {
  const credentials = parseCredentials([
    {
      roleId: "reader",
      token,
      scopes: ["notes:read"],
      gitAuthor: { name: "Reader", email: "reader@example.invalid" },
    },
  ]);
  const tokenFile = join(root, "reader.token");
  await writeFile(tokenFile, token);
  const common = { cwd: root, agentRef: "fake-acp@1.0.0", tokenFile };
  const sandboxed = join(root, "sandboxed.json");
  const local = join(root, "local.json");
  await writeFile(
    sandboxed,
    JSON.stringify({ reader: { ...common, provider: "claude" } }),
  );
  await writeFile(
    local,
    JSON.stringify({ reader: { ...common, agentCommand: "agent" } }),
  );

  await expect(
    loadRunnerProfiles(sandboxed, credentials, { sandboxed: true }),
  ).resolves.toEqual(
    new Map([
      [
        "reader",
        {
          cwd: root,
          agentRef: "fake-acp@1.0.0",
          provider: "claude",
          permission: "reject",
          token,
        },
      ],
    ]),
  );
  await expect(loadRunnerProfiles(sandboxed, credentials)).rejects.toThrow(
    ConfigError,
  );
  await expect(
    loadRunnerProfiles(local, credentials, { sandboxed: true }),
  ).rejects.toThrow(ConfigError);
  expect((await loadRunnerProfiles(local, credentials)).size).toBe(1);
});
