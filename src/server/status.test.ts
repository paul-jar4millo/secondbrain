import { describe, expect, it } from "vitest";
import { StatusRegistry } from "./status.js";

function createClock(startIso = "2026-11-23T00:00:00.000Z") {
  let current = Date.parse(startIso);
  return {
    now: () => new Date(current),
    advanceMs: (ms: number) => {
      current += ms;
    },
  };
}

describe("StatusRegistry", () => {
  it("degrades on unexpected failures and recovers when each key succeeds", async () => {
    const registry = new StatusRegistry();
    await registry.reportSuccess("mcp", "notes_read");
    expect(registry.getComponent("mcp")).toBeUndefined();
    await registry.reportFailure("mcp", "tool_failed", "notes_read");
    await registry.reportFailure("mcp", "tool_failed", "tasks_list");
    expect(registry.getComponent("mcp")).toMatchObject({
      state: "degraded",
      code: "tool_failed",
    });
    await registry.reportSuccess("mcp", "notes_read");
    expect(registry.getComponent("mcp")?.state).toBe("degraded");
    await registry.reportSuccess("mcp", "tasks_list");
    expect(registry.getComponent("mcp")?.state).toBe("ok");
    expect(registry.overall()).toBe("ok");
  });

  it("starts healthy with no components", () => {
    const registry = new StatusRegistry();

    expect(registry.overall()).toBe("ok");
    expect(registry.snapshot()).toEqual({
      overall: "ok",
      components: {},
    });
  });

  it("aggregates overall status as the worst active component", async () => {
    const clock = createClock();
    const registry = new StatusRegistry({ now: clock.now });

    await registry.report("agents", { state: "disabled" });
    expect(registry.overall()).toBe("ok");

    await registry.report("notes-sync", { state: "ok" });
    expect(registry.overall()).toBe("ok");

    await registry.report("queue", { state: "degraded", message: "backlog" });
    expect(registry.overall()).toBe("degraded");

    await registry.report("agents", { state: "down", message: "unreachable" });
    expect(registry.overall()).toBe("down");

    await registry.report("agents", { state: "ok" });
    expect(registry.overall()).toBe("degraded");

    await registry.report("queue", { state: "ok" });
    expect(registry.overall()).toBe("ok");
  });

  it("preserves since while the component stays in the same state", async () => {
    const clock = createClock("2026-11-23T01:00:00.000Z");
    const registry = new StatusRegistry({ now: clock.now });

    await registry.report("notes-sync", {
      state: "degraded",
      code: "conflict",
      message: "conflict 1",
    });
    clock.advanceMs(30_000);
    await registry.report("notes-sync", {
      state: "degraded",
      code: "conflict",
      message: "conflict 2",
    });

    expect(registry.getComponent("notes-sync")).toEqual({
      state: "degraded",
      code: "conflict",
      message: "conflict 2",
      since: "2026-11-23T01:00:00.000Z",
    });

    clock.advanceMs(30_000);
    await registry.report("notes-sync", { state: "ok" });

    expect(registry.getComponent("notes-sync")?.since).toBe(
      "2026-11-23T01:01:00.000Z",
    );
  });

  it("rejects component names and codes that are not short slugs", () => {
    const registry = new StatusRegistry();
    expect(() => registry.report("Notes Sync", { state: "ok" })).toThrow(
      RangeError,
    );
    expect(() =>
      registry.report("notes-sync", { state: "down", code: "a\nb" }),
    ).toThrow(RangeError);
  });

  it("ranks paused above degraded and below down", () => {
    const registry = new StatusRegistry();
    registry.report("queue", { state: "degraded" });
    expect(registry.overall()).toBe("degraded");
    registry.report("notes", { state: "paused", code: "conflict" });
    expect(registry.overall()).toBe("paused");
    registry.report("sqlite", { state: "down", code: "unreadable" });
    expect(registry.overall()).toBe("down");
    registry.report("sqlite", { state: "ok" });
    expect(registry.overall()).toBe("paused");
    registry.report("notes", { state: "ok" });
    expect(registry.overall()).toBe("degraded");
  });
});
