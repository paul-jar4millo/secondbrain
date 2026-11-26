import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createEventRecorder } from "../../src/runner/events.js";
import { AgentRunner } from "../../src/runner/index.js";
import {
  type AgentLauncher,
  launchLocalAgent,
} from "../../src/runner/launcher.js";
import {
  loadRunnerProfiles,
  type RunnerProfile,
} from "../../src/runner/profiles.js";
import {
  messageLimit,
  type RunEvent,
  RunStore,
} from "../../src/runner/store.js";
import type { AlertEvent } from "../../src/server/alerts.js";
import { parseCredentials } from "../../src/server/auth/credentials.js";
import { type Database, openDatabase } from "../../src/server/data/db.js";
import { agentRuns } from "../../src/server/data/schema/runs.js";
import { createTask } from "../../src/server/data/tasks.js";
import { StatusRegistry } from "../../src/server/status.js";

const fixture = fileURLToPath(
  new URL("../fixtures/fake-acp.ts", import.meta.url),
);
const token = randomBytes(32).toString("base64url");
const startKey = "fixture-run";
const pollOptions = { timeout: 5000 };
let root: string;
let db: Database;
let runner: AgentRunner | undefined;
let registry: StatusRegistry;
let alerts: AlertEvent[];
let taskId: number;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "sb-runner-"));
  db = openDatabase(join(root, "run.sqlite"));
  alerts = [];
  registry = alertRegistry();
  taskId = createTask(db, {
    title: "Fixture title",
    bodyMd: "Fixture body",
  }).id;
});

afterEach(async () => {
  await runner?.stop();
  runner = undefined;
  vi.restoreAllMocks();
  await registry.close();
  db.$client.close();
  await rm(root, { recursive: true, force: true });
});

function alertRegistry() {
  return new StatusRegistry({
    alerters: [
      {
        name: "fixture",
        async send(event) {
          alerts.push(event);
        },
      },
    ],
  });
}

function start(
  mode: string,
  overrides: Partial<
    Pick<RunnerProfile, "agentCommand" | "model" | "permission">
  > = {},
  launch?: AgentLauncher,
) {
  const profile: RunnerProfile = {
    agentCommand: process.execPath,
    args: [fixture, mode],
    cwd: root,
    agentRef: "fake-acp@1.0.0",
    permission: "reject",
    token,
    ...overrides,
  };
  runner = new AgentRunner(
    db,
    registry,
    new Map([["reader", profile]]),
    "http://localhost/mcp",
    launch,
  );
  return runner;
}

function delegate(active: AgentRunner, key = startKey) {
  return active.delegate({ taskId, role: "reader", startKey: key }, "owner");
}

function signalFixtureProcess(pid: number, signal: 0 | "SIGKILL") {
  try {
    process.kill(pid, signal);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    return false;
  }
}

async function fixtureProcessIsRunning(pid: number) {
  if (!signalFixtureProcess(pid, 0)) return false;
  if (process.platform !== "linux") return true;
  // A container's init may take time to reap a killed orphan.
  const status = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
  return status !== "" && status[status.lastIndexOf(")") + 2] !== "Z";
}

it("runs ACP, preserves ordered events and stores bounded, redacted projections", async () => {
  const active = start("success");
  const run = delegate(active);
  expect(run).toMatchObject({ status: "starting", agentRef: "fake-acp@1.0.0" });
  await expect
    .poll(() => active.get({ runId: run.id }), { timeout: 5000 })
    .toMatchObject({ status: "succeeded" });
  const page = active.events({ runId: run.id, limit: 3 });
  expect(page.items.map(({ seq }) => seq)).toEqual([1, 2, 3]);
  expect(page.nextCursor).toBeTypeOf("string");
  expect(() =>
    active.events({ runId: run.id, limit: 3, cursor: "wrong" }),
  ).toThrow();
  const rest = active.events({
    runId: run.id,
    limit: 50,
    cursor: page.nextCursor ?? undefined,
  });
  const items = [...page.items, ...rest.items];
  expect(items.map(({ seq }) => seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  expect(items.map(({ kind }) => kind)).toEqual([
    "state",
    "state",
    "message",
    "tool",
    "tool",
    "message",
    "state",
  ]);
  expect(items[4]?.payload).toEqual({ name: "read", state: "completed" });
  expect(items[5]?.payload).toMatchObject({
    text: expect.stringContaining("Permission reject. Bearer [REDACTED]"),
  });
  expect(JSON.stringify(items)).not.toContain(token.slice(0, 15));
  expect(JSON.stringify(items)).not.toContain(token.slice(-15));
  expect(JSON.stringify(items[5]?.payload).length).toBeLessThan(2200);
  expect(registry.getComponent("agents")).toMatchObject({
    state: "ok",
    details: { activity: "idle" },
  });
});

it.each([
  { mode: "unavailable", errorCode: "spawn_failed", exitCode: null },
  { mode: "crash", errorCode: "agent_exited", exitCode: 7 },
])(
  "records $mode failures and reports them in status",
  async ({ mode, errorCode, exitCode }) => {
    const active = start(
      mode,
      mode === "unavailable"
        ? { agentCommand: join(root, "missing-agent") }
        : {},
    );
    const run = delegate(active);
    await expect
      .poll(() => active.get({ runId: run.id }), { timeout: 5000 })
      .toMatchObject({ status: "failed", errorCode, exitCode });
    expect(active.events({ runId: run.id, limit: 50 }).items).toContainEqual(
      expect.objectContaining({
        kind: "error",
        payload: { code: errorCode, message: expect.any(String) },
      }),
    );
    expect(
      active.events({ runId: run.id, limit: 50 }).items.at(-1)?.payload,
    ).toEqual({ status: "failed" });
    expect(registry.getComponent("agents")).toMatchObject({
      state: "degraded",
      code: errorCode,
    });
  },
);

it("returns BUSY for a second run and returns the original for a start key retry", async () => {
  const active = start("hang");
  const run = delegate(active);
  expect(delegate(active).id).toBe(run.id);
  expect(() => delegate(active, "another-run")).toThrow(
    expect.objectContaining({ code: "BUSY" }),
  );
  expect(() =>
    active.delegate({ taskId: taskId + 1, role: "reader", startKey }, "owner"),
  ).toThrow(expect.objectContaining({ code: "CONFLICT" }));
  await expect
    .poll(() => active.get({}), { timeout: 5000 })
    .toMatchObject({ status: "running" });
  const page = active.events({ runId: run.id, limit: 50 });
  expect(page.nextCursor).toBeTypeOf("string");
  const end = {
    runId: run.id,
    limit: 50,
    cursor: page.nextCursor ?? undefined,
  };
  expect(active.events(end)).toEqual({
    items: [],
    nextCursor: page.nextCursor,
  });
  await active.stop();
  expect(active.events(end)).toMatchObject({
    items: [expect.anything(), expect.objectContaining({ kind: "state" })],
    nextCursor: null,
  });
  expect(active.get({ taskId })).toMatchObject({
    id: run.id,
    status: "interrupted",
    errorCode: null,
  });
  expect(() => delegate(active, "shutdown")).toThrow(
    expect.objectContaining({ code: "UNAVAILABLE" }),
  );
});

it.each(["starting", "running"] as const)(
  "reconciles a stale %s run on startup and preserves its start key",
  async (status) => {
    const [stale] = db
      .insert(agentRuns)
      .values({
        taskId,
        roleId: "reader",
        requestedBy: "owner",
        startKey,
        status,
        agentRef: "fake-acp@1.0.0",
        createdAt: Date.now(),
        startedAt: status === "running" ? Date.now() : null,
      })
      .returning()
      .all();
    expect(() =>
      db
        .insert(agentRuns)
        .values({
          taskId,
          roleId: "reader",
          requestedBy: "owner",
          startKey: "second-slot",
          status: "starting",
          agentRef: "fake-acp@1.0.0",
          createdAt: Date.now(),
        })
        .run(),
    ).toThrow(/UNIQUE constraint failed/);
    const active = start("success", { permission: "allow" });
    await expect
      .poll(() => alerts, pollOptions)
      .toContainEqual(
        expect.objectContaining({
          severity: "degraded",
          code: "server_restarted",
        }),
      );
    const reconciled = delegate(active);
    expect(reconciled).toMatchObject({
      id: stale?.id,
      status: "interrupted",
      errorCode: "server_restarted",
    });
    expect(
      active.events({ runId: reconciled.id, limit: 50 }).items,
    ).toContainEqual(
      expect.objectContaining({
        kind: "state",
        payload: { status: "interrupted" },
      }),
    );
    const next = delegate(active, "next-run");
    expect(next.id).not.toBe(reconciled.id);
    await expect
      .poll(() => active.get({}), { timeout: 5000 })
      .toMatchObject({ id: next.id, status: "succeeded" });
    expect(
      JSON.stringify(active.events({ runId: next.id, limit: 50 })),
    ).toContain("Permission allow.");
  },
);

it("hydrates a historical failure silently and reports a disabled runner", async () => {
  const active = start("crash");
  const run = delegate(active);
  await expect
    .poll(() => active.get({ runId: run.id }), pollOptions)
    .toMatchObject({
      status: "failed",
    });
  await active.stop();
  await registry.close();
  alerts.length = 0;
  registry = alertRegistry();
  const restarted = start("success");
  expect(registry.getComponent("agents")).toMatchObject({
    state: "degraded",
    code: "agent_exited",
  });
  await restarted.stop();
  await registry.close();
  expect(alerts).toEqual([]);
  registry = alertRegistry();
  runner = new AgentRunner(db, registry, new Map(), undefined);
  expect(registry.getComponent("agents")).toMatchObject({ state: "disabled" });
});

it("clears previous failures when starting a run and alerts on the next failure", async () => {
  const active = start("crash");
  const first = delegate(active);
  await expect
    .poll(() => alerts, pollOptions)
    .toContainEqual(
      expect.objectContaining({ severity: "degraded", code: "agent_exited" }),
    );
  const second = delegate(active, "another-failure");
  expect(active.get({ runId: first.id }).status).toBe("failed");
  expect(registry.getComponent("agents")).toMatchObject({
    state: "ok",
    details: { activity: "running", runId: second.id },
  });
  await expect
    .poll(
      () => alerts.filter(({ severity }) => severity === "degraded"),
      pollOptions,
    )
    .toHaveLength(2);
});

it("keeps status healthy across a clean interruption after a failure", async () => {
  const active = start("crash");
  delegate(active);
  await expect.poll(() => active.get({}).status, pollOptions).toBe("failed");
  await active.stop();
  const replacement = start("hang");
  delegate(replacement, "clean-shutdown");
  await expect
    .poll(() => replacement.get({}).status, pollOptions)
    .toBe("running");
  await replacement.stop();
  expect(replacement.get({})).toMatchObject({
    status: "interrupted",
    errorCode: null,
  });
  expect(registry.getComponent("agents")).toMatchObject({ state: "ok" });
  start("success");
  expect(registry.getComponent("agents")).toMatchObject({ state: "ok" });
});

it.each(["started", "record", "finish"] as const)(
  "releases the slot after a transient SQLite %s error",
  async (method) => {
    vi.spyOn(RunStore.prototype, method).mockImplementationOnce(() => {
      throw new Error("SQLITE_BUSY");
    });
    const active = start("success");
    const run = delegate(active);
    await expect
      .poll(() => active.get({ runId: run.id }), pollOptions)
      .toMatchObject({
        status: "failed",
        errorCode: "run_store_failed",
      });
    expect(registry.getComponent("agents")).toMatchObject({
      state: "degraded",
      code: "run_store_failed",
    });
    const next = delegate(active, "after-busy");
    await expect
      .poll(() => active.get({ runId: next.id }).status, pollOptions)
      .toBe("succeeded");
  },
);

it("leaves delegation unavailable if a run cannot be finalized", async () => {
  vi.spyOn(RunStore.prototype, "finish").mockImplementation(() => {
    throw new Error("SQLITE_BUSY");
  });
  const active = start("success");
  delegate(active);
  await expect
    .poll(() => registry.getComponent("agents"), pollOptions)
    .toMatchObject({
      state: "down",
      code: "run_store_failed",
    });
  expect(() => delegate(active, "after-busy")).toThrow(
    expect.objectContaining({ code: "UNAVAILABLE" }),
  );
});

it("holds the active slot if process-tree cleanup cannot be confirmed", async () => {
  const active = start("success", {}, (profile) => {
    const child = launchLocalAgent(profile);
    return {
      ...child,
      async stop() {
        await child.stop();
        throw new Error("Fixture tree cleanup error");
      },
    };
  });
  const run = delegate(active);
  await expect
    .poll(() => registry.getComponent("agents"), pollOptions)
    .toMatchObject({
      state: "down",
      code: "agent_cleanup_failed",
    });
  expect(active.get({ runId: run.id }).status).toBe("running");
  expect(() => delegate(active, "after-cleanup-error")).toThrow(
    expect.objectContaining({ code: "UNAVAILABLE" }),
  );
});

it("selects the configured ACP model and only records updates after entering running", async () => {
  const active = start("model", { model: "selected" });
  const run = delegate(active);
  await expect
    .poll(() => active.get({ runId: run.id }).status, pollOptions)
    .toBe("succeeded");
  const { items } = active.events({ runId: run.id, limit: 50 });
  expect(items.slice(0, 3).map(({ payload }) => payload)).toEqual([
    { status: "starting" },
    { status: "running" },
    { text: "First message" },
  ]);
});

it.each([
  { mode: "no-http", overrides: {}, errorCode: "mcp_unsupported" },
  {
    mode: "success",
    overrides: { model: "missing" },
    errorCode: "model_unsupported",
  },
  { mode: "protocol-error", overrides: {}, errorCode: "acp_failed" },
  { mode: "incomplete", overrides: {}, errorCode: "prompt_incomplete" },
])("records $errorCode", async ({ mode, overrides, errorCode }) => {
  const active = start(mode, overrides);
  const run = delegate(active);
  await expect
    .poll(() => active.get({ runId: run.id }), pollOptions)
    .toMatchObject({
      status: "failed",
      errorCode,
    });
});

it("preserves the timeout failure and terminates an uncooperative process tree", async () => {
  const promptTimeout = new AbortController();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
    ms === 30 * 60_000 ? promptTimeout.signal : timeout(ms),
  );
  const active = start("uncooperative");
  const run = delegate(active);
  const readPid = async (file: string) =>
    Number(await readFile(join(root, file), "utf8").catch(() => ""));
  const pids = ["agent.pid", "grandchild.pid"];
  try {
    await expect
      .poll(
        async () => (await Promise.all(pids.map(readPid))).every(Boolean),
        pollOptions,
      )
      .toBe(true);
    promptTimeout.abort();
    await expect
      .poll(() => active.get({ runId: run.id }), pollOptions)
      .toMatchObject({
        status: "failed",
        errorCode: "acp_timeout",
      });
    await expect
      .poll(async () => {
        const children = await Promise.all(pids.map(readPid));
        return Promise.all(children.map(fixtureProcessIsRunning));
      }, pollOptions)
      .toEqual([false, false]);
  } finally {
    for (const file of pids) {
      const pid = await readPid(file);
      if (pid) signalFixtureProcess(pid, "SIGKILL");
    }
  }
}, 15_000);

it("coalesces message chunks across ignored updates and counts only stored rows", () => {
  const events: RunEvent[] = [];
  const recorder = createEventRecorder(token, (event) => events.push(event));
  const chunk = (text: string) =>
    recorder.update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text },
    });
  const update = {
    sessionUpdate: "tool_call_update",
    toolCallId: "tool",
  } as const;
  for (let i = 0; i < 1100; i++) {
    chunk("a");
    recorder.update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "ignored" },
    });
  }
  recorder.update(update);
  chunk("b".repeat(3 * messageLimit));
  recorder.update(update);
  chunk("omitted");
  recorder.update({ ...update, status: "completed" });
  chunk("final answer");
  recorder.flush();
  expect(events).toEqual([
    {
      kind: "message",
      payload: { text: "a".repeat(1100) + "b".repeat(messageLimit - 1100) },
    },
    { kind: "tool", payload: { name: "other", state: "completed" } },
    { kind: "message", payload: { text: "final answer" } },
  ]);
});

it("emits one truncation marker after reaching the stored event limit", () => {
  const events: RunEvent[] = [];
  const recorder = createEventRecorder(token, (event) => events.push(event));
  for (let i = 0; i < 1100; i++)
    recorder.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "tool",
      status: "completed",
    });
  expect(events).toHaveLength(1001);
  expect(events.at(-1)).toMatchObject({
    kind: "error",
    payload: { code: "events_truncated" },
  });
});

it("validates runner profile paths, versions, and role credentials", async () => {
  const filename = join(root, "profiles.json");
  const tokenFile = join(root, "reader.token");
  const credentials = parseCredentials([
    {
      roleId: "reader",
      token,
      scopes: ["notes:read"],
      gitAuthor: { name: "Fixture", email: "fixture@example.invalid" },
    },
  ]);
  const profile = {
    agentCommand: process.execPath,
    cwd: root,
    tokenFile,
    agentRef: "fixture@1.0.0",
  };
  await writeFile(tokenFile, token);
  for (const invalid of [
    { cwd: "relative" },
    { agentRef: "fixture@latest" },
    { tokenFile: "relative" },
  ]) {
    await writeFile(
      filename,
      JSON.stringify({ reader: { ...profile, ...invalid } }),
    );
    await expect(loadRunnerProfiles(filename, credentials)).rejects.toThrow(
      /invalid launch profile/,
    );
  }
  await writeFile(filename, JSON.stringify({ owner: profile }));
  await expect(loadRunnerProfiles(filename, credentials)).rejects.toThrow(
    /owner credential cannot be used/,
  );
  await writeFile(filename, JSON.stringify({ other: profile }));
  await expect(loadRunnerProfiles(filename, credentials)).rejects.toThrow(
    /must match that role/,
  );
  await writeFile(filename, JSON.stringify({ reader: profile }));
  await expect(loadRunnerProfiles(filename, credentials)).resolves.toEqual(
    new Map([
      [
        "reader",
        {
          agentCommand: process.execPath,
          cwd: root,
          agentRef: "fixture@1.0.0",
          token,
          args: [],
          permission: "reject",
        },
      ],
    ]),
  );
});
