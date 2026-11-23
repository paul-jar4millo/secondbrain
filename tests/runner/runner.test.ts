import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { AgentRunner } from "../../src/runner/index.js";
import type { RunnerProfile } from "../../src/runner/profiles.js";
import { type Database, openDatabase } from "../../src/server/data/db.js";
import { agentRuns } from "../../src/server/data/schema/runs.js";
import { createTask } from "../../src/server/data/tasks.js";
import { StatusRegistry } from "../../src/server/status.js";

const fixture = fileURLToPath(
  new URL("../fixtures/fake-acp.ts", import.meta.url),
);
const token = randomBytes(32).toString("base64url");
const startKey = "fixture-run";
let root: string;
let db: Database;
let runner: AgentRunner | undefined;
let registry: StatusRegistry;
let taskId: number;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "sb-runner-"));
  db = openDatabase(join(root, "run.sqlite"));
  registry = new StatusRegistry();
  taskId = createTask(db, {
    title: "Fixture title",
    bodyMd: "Fixture body",
  }).id;
});

afterEach(async () => {
  await runner?.stop();
  runner = undefined;
  await registry.close();
  db.$client.close();
  await rm(root, { recursive: true, force: true });
});

function start(mode: string, overrides: Partial<RunnerProfile> = {}) {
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
  );
  return runner;
}

function delegate(active: AgentRunner, key = startKey) {
  return active.delegate({ taskId, role: "reader", startKey: key }, "owner");
}

it("runs ACP, preserves ordered events and stores bounded, redacted projections", async () => {
  const active = start("success");
  const run = delegate(active);
  expect(run).toMatchObject({ status: "starting", agentRef: "fake-acp@1.0.0" });
  await expect
    .poll(() => active.get({ runId: run.id }), { timeout: 5000 })
    .toMatchObject({ status: "succeeded", exitCode: 0 });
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
  await active.stop();
  expect(active.get({ taskId })).toMatchObject({
    id: run.id,
    status: "interrupted",
    exitCode: 0,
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
