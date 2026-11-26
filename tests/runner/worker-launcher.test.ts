import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
  ReadableStream,
  type ReadableStreamDefaultController,
  WritableStream,
} from "node:stream/web";
import { afterEach, expect, it } from "vitest";
import {
  type AgentExit,
  type AgentLauncher,
  launchLocalAgent,
} from "../../src/runner/launcher.js";
import {
  dataChunks,
  encode,
  isData,
  type Message,
  maxDataBytes,
  readMessages,
} from "../../src/runner/protocol.js";
import { runLauncher, serveWorker } from "../../src/runner/worker.js";

const pollOptions = { timeout: 5000 };
const exited: AgentExit = {
  code: 0,
  signal: null,
  spawnFailed: false,
  stopped: true,
};
const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A fake agent whose stdin never accepts data until it is stopped. */
function stuckAgent({ stop }: { stop?: () => Promise<AgentExit> } = {}) {
  const launches: string[] = [];
  const writes: number[] = [];
  let stops = 0;
  const launch: AgentLauncher = ({ role }) => {
    launches.push(role);
    let stdout: ReadableStreamDefaultController<Uint8Array> | undefined;
    const blocked = Promise.withResolvers<void>();
    blocked.promise.catch(() => {});
    return {
      stdin: new WritableStream<Uint8Array>({
        write(chunk) {
          writes.push(chunk.length);
          return blocked.promise;
        },
      }),
      stdout: new ReadableStream<Uint8Array>({
        start(controller) {
          stdout = controller;
        },
      }),
      async stop() {
        stops++;
        blocked.reject(new Error("stopped"));
        stdout?.close();
        return stop ? stop() : exited;
      },
    };
  };
  return {
    launch,
    launches,
    writes,
    get stops() {
      return stops;
    },
  };
}

/** Runs a launcher over in-memory pipes and records what it sends back. */
function launcherHarness(
  options: Omit<Parameters<typeof runLauncher>[0], "channel">,
) {
  const input = new PassThrough();
  const output = new PassThrough();
  const replies: Message[] = [];
  readMessages(
    output,
    (message) => replies.push(message),
    () => {},
  );
  const done = runLauncher({ channel: { input, output }, ...options });
  cleanups.push(async () => {
    input.end();
    await done;
  });
  const send = (message: Message) => input.write(encode(message));
  const launch = (id: number, role = `role${id}`) =>
    send({ type: "launch", id, role, command: "agent", args: [], cwd: "/w" });
  const repliesFor = (id: number) =>
    replies.filter((reply) => reply.id === id).map(({ type }) => type);
  return { send, launch, replies, repliesFor, done };
}

it("stops an agent at once even while its stdin writes are blocked", async () => {
  const agent = stuckAgent();
  const harness = launcherHarness({ launch: agent.launch });
  harness.launch(1);
  const data = Buffer.alloc(1024).toString("base64");
  for (let i = 0; i < 50; i++) harness.send({ type: "stdin", id: 1, data });
  await expect.poll(() => agent.writes.length, pollOptions).toBe(1);
  harness.send({ type: "stop", id: 1 });
  await expect.poll(() => harness.repliesFor(1), pollOptions).toContain("exit");
  // Input that was still queued, or arrives after the stop, is dropped.
  harness.send({ type: "stdin", id: 1, data });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(agent.writes.length).toBe(1);
  expect(agent.stops).toBe(1);
});

it("stops an agent that leaves too much input unread", async () => {
  const agent = stuckAgent();
  const harness = launcherHarness({
    launch: agent.launch,
    maxQueuedBytes: 4096,
  });
  harness.launch(1);
  await expect.poll(() => agent.launches.length, pollOptions).toBe(1);
  const data = Buffer.alloc(1024).toString("base64");
  for (let i = 0; i < 10; i++) harness.send({ type: "stdin", id: 1, data });
  await expect.poll(() => harness.repliesFor(1), pollOptions).toContain("exit");
  expect(agent.stops).toBe(1);
});

it("reports a stop that misses its deadline and starts nothing after it", async () => {
  const agent = stuckAgent({ stop: () => new Promise<never>(() => {}) });
  let failures = 0;
  const harness = launcherHarness({
    launch: agent.launch,
    stopTimeoutMs: 50,
    onStopFailed: () => failures++,
  });
  harness.launch(1);
  await expect.poll(() => agent.launches.length, pollOptions).toBe(1);
  harness.send({ type: "stop", id: 1 });
  await expect
    .poll(() => harness.repliesFor(1), pollOptions)
    .toContain("stop_failed");
  expect(failures).toBe(1);

  harness.launch(2);
  await expect
    .poll(
      () =>
        harness.replies.find(
          (reply) => reply.id === 2 && reply.type === "exit",
        ),
      pollOptions,
    )
    .toMatchObject({ spawnFailed: true });
  expect(agent.launches).toEqual(["role1"]);
});

it("starts one agent at a time and waits for earlier stops", async () => {
  const stopping = Promise.withResolvers<AgentExit>();
  const agent = stuckAgent({ stop: () => stopping.promise });
  const harness = launcherHarness({ launch: agent.launch });
  harness.launch(1);
  await expect.poll(() => agent.launches.length, pollOptions).toBe(1);

  // A second launch while the first agent runs is refused.
  harness.launch(2);
  await expect
    .poll(() => harness.repliesFor(2), pollOptions)
    .toEqual(["stdout_end", "exit"]);
  expect(agent.launches).toEqual(["role1"]);

  // A launch after a stop waits until that agent has exited.
  harness.send({ type: "stop", id: 1 });
  harness.launch(3);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(agent.launches).toEqual(["role1"]);
  stopping.resolve(exited);
  await expect
    .poll(() => agent.launches, pollOptions)
    .toEqual(["role1", "role3"]);
  expect(harness.repliesFor(1)).toContain("exit");
});

it("reports a failed start with an exit and frees its slot", async () => {
  let attempts = 0;
  const agent = stuckAgent();
  const harness = launcherHarness({
    launch: (request) => {
      if (++attempts === 1) throw new Error("spawn failed");
      return agent.launch(request);
    },
  });
  harness.launch(1);
  await expect
    .poll(() => harness.replies.filter((reply) => reply.id === 1), pollOptions)
    .toEqual([
      { type: "stdout_end", id: 1 },
      {
        type: "exit",
        id: 1,
        code: null,
        signal: null,
        spawnFailed: true,
        stopped: false,
      },
    ]);
  harness.launch(2);
  await expect.poll(() => agent.launches, pollOptions).toEqual(["role2"]);
});

it("answers liveness pings", async () => {
  const harness = launcherHarness({ launch: stuckAgent().launch });
  harness.send({ type: "ping", seq: 7 });
  await expect
    .poll(() => harness.replies, pollOptions)
    .toContainEqual({ type: "pong", seq: 7 });
});

it("splits payloads below the line limit", () => {
  const bytes = randomBytes(maxDataBytes * 2 + 5);
  const chunks = [...dataChunks(bytes)];
  expect(chunks).toHaveLength(3);
  expect(chunks.every(isData)).toBe(true);
  expect(
    Buffer.concat(chunks.map((data) => Buffer.from(data, "base64"))),
  ).toEqual(bytes);
  expect(isData(Buffer.alloc(maxDataBytes + 1).toString("base64"))).toBe(false);
});

it("rejects an oversized line even when it ends with a newline", async () => {
  const input = new PassThrough();
  const messages: Message[] = [];
  const errors: Error[] = [];
  readMessages(
    input,
    (message) => messages.push(message),
    (error) => errors.push(error),
  );
  input.write(
    `${encode({ type: "ok" })}${encode({ type: "big", pad: "x".repeat(1024 * 1024) })}${encode({ type: "after" })}`,
  );
  await new Promise((resolve) => setImmediate(resolve));
  expect(messages).toEqual([{ type: "ok" }]);
  expect(errors.map(({ message }) => message)).toEqual([
    "Worker protocol line is too long",
  ]);
});

async function serveHarness(options: {
  answerPings: boolean;
  stopTimeoutMs?: number;
}) {
  const root = await mkdtemp(join(tmpdir(), "sb-serve-"));
  const socketPath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\sb-serve-${randomBytes(8).toString("hex")}`
      : join(root, "worker.sock");
  const toLauncher = new PassThrough();
  const toWorker = new PassThrough();
  const received: Message[] = [];
  readMessages(
    toLauncher,
    (message) => {
      received.push(message);
      if (message.type === "ping" && options.answerPings)
        toWorker.write(encode({ type: "pong", seq: message.seq }));
    },
    () => {},
  );
  const logs: string[] = [];
  const worker = await serveWorker({
    socketPath,
    workspaceRoot: root,
    providers: new Map([["idle", { command: "agent", args: [] }]]),
    channel: { input: toWorker, output: toLauncher },
    log: (text) => logs.push(text),
    pingIntervalMs: 20,
    livenessTimeoutMs: 200,
    stopTimeoutMs: options.stopTimeoutMs,
  });
  cleanups.push(async () => {
    worker.close();
    toWorker.end();
    await rm(root, { recursive: true, force: true });
  });
  const request = async (message: Message) => {
    const socket = connect(socketPath);
    const replies: Message[] = [];
    readMessages(
      socket,
      (reply) => replies.push(reply),
      () => {},
    );
    socket.on("error", () => {});
    socket.write(encode(message));
    return {
      socket,
      replies,
      closed: new Promise((done) => socket.once("close", done)),
    };
  };
  return { root, worker, received, logs, request };
}

it("reports health only while the launcher answers pings", async () => {
  const healthy = await serveHarness({ answerPings: true });
  await new Promise((resolve) => setTimeout(resolve, 300));
  const probe = await healthy.request({ type: "health" });
  await probe.closed;
  expect(probe.replies).toEqual([{ type: "healthy" }]);
});

it("shuts down when the launcher stops answering", async () => {
  const stalled = await serveHarness({ answerPings: false });
  const probe = await stalled.request({ type: "health" });
  await probe.closed;
  expect(probe.replies).toEqual([{ type: "healthy" }]);
  await stalled.worker.closed;
  expect(stalled.logs.join("\n")).toContain("the launcher stopped answering");
});

it("shuts down when the launcher does not confirm a stop", async () => {
  const harness = await serveHarness({ answerPings: true, stopTimeoutMs: 100 });
  const client = await harness.request({
    type: "launch",
    role: "reader",
    provider: "idle",
    workspace: harness.root,
  });
  await expect
    .poll(() => harness.received.map(({ type }) => type), pollOptions)
    .toContain("launch");
  client.socket.destroy();
  await harness.worker.closed;
  expect(harness.received.map(({ type }) => type)).toContain("stop");
  expect(harness.logs.join("\n")).toContain("did not confirm the stop");
});

it("passes the npm cache location to agents", async () => {
  const previous = process.env.npm_config_cache;
  process.env.npm_config_cache = "/synthetic/npm-cache";
  try {
    const child = launchLocalAgent({
      role: "reader",
      agentCommand: process.execPath,
      args: [
        "-e",
        "process.stdout.write(String(process.env.npm_config_cache))",
      ],
      cwd: tmpdir(),
    });
    let output = "";
    for await (const chunk of child.stdout)
      output += Buffer.from(chunk).toString();
    await child.stop();
    expect(output).toBe("/synthetic/npm-cache");
  } finally {
    if (previous === undefined) delete process.env.npm_config_cache;
    else process.env.npm_config_cache = previous;
  }
});
