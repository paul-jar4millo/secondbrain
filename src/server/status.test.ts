import { describe, expect, it, vi } from "vitest";
import { AlertDeliveryError, type AlertEvent, type Alerter } from "./alerts.js";
import { ALERTS_COMPONENT, StatusRegistry } from "./status.js";

function createClock(startIso = "2026-11-23T00:00:00.000Z") {
  let current = Date.parse(startIso);
  return {
    now: () => new Date(current),
    advanceMs: (ms: number) => {
      current += ms;
    },
  };
}

function createFakeAlerter() {
  const events: AlertEvent[] = [];
  const alerter: Alerter = {
    name: "fake",
    send: vi.fn(async (event: AlertEvent) => {
      events.push(event);
    }),
  };
  return { alerter, events };
}

describe("StatusRegistry", () => {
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

    await registry.report("alerts", { state: "disabled" });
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
      message: "conflict 1",
    });
    clock.advanceMs(30_000);
    await registry.report("notes-sync", {
      state: "degraded",
      message: "conflict 2",
    });

    expect(registry.getComponent("notes-sync")).toEqual({
      state: "degraded",
      message: "conflict 2",
      since: "2026-11-23T01:00:00.000Z",
    });

    clock.advanceMs(30_000);
    await registry.report("notes-sync", { state: "ok" });

    expect(registry.getComponent("notes-sync")?.since).toBe(
      "2026-11-23T01:01:00.000Z",
    );
  });

  it("deduplicates repeated alerts per component and state, and alerts on escalation", async () => {
    const clock = createClock();
    const { alerter, events } = createFakeAlerter();
    const registry = new StatusRegistry({ alerter, now: clock.now });

    await registry.report("notes-sync", { state: "ok" });
    expect(events).toHaveLength(0);

    await registry.report("notes-sync", {
      state: "degraded",
      message: "rebase conflict",
    });
    await registry.report("notes-sync", {
      state: "degraded",
      message: "still conflicted",
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      component: "notes-sync",
      severity: "degraded",
      previousState: "ok",
      message: "rebase conflict",
    });

    await registry.report("notes-sync", {
      state: "down",
      message: "repo unreadable",
    });
    await registry.report("notes-sync", {
      state: "down",
      message: "still unreadable",
    });
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({
      component: "notes-sync",
      severity: "down",
      previousState: "degraded",
      message: "repo unreadable",
    });

    await registry.report("queue", {
      state: "degraded",
      message: "queue stalled",
    });
    expect(events).toHaveLength(3);
    expect(events[2]).toMatchObject({
      component: "queue",
      severity: "degraded",
    });
  });

  it("sends a resolved alert on recovery and re-alerts on a subsequent incident", async () => {
    const clock = createClock();
    const { alerter, events } = createFakeAlerter();
    const registry = new StatusRegistry({ alerter, now: clock.now });

    await registry.report("notes-sync", {
      state: "down",
      message: "remote unreachable",
    });
    await registry.report("notes-sync", {
      state: "ok",
      message: "sync healthy",
    });
    await registry.report("notes-sync", { state: "ok" });

    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({
      component: "notes-sync",
      severity: "resolved",
      previousState: "down",
      message: "sync healthy",
    });

    await registry.report("notes-sync", {
      state: "down",
      message: "remote unreachable again",
    });
    expect(events).toHaveLength(3);
    expect(events[2]).toMatchObject({
      component: "notes-sync",
      severity: "down",
    });
  });

  it("clears active alert state without alerting when a component is disabled", async () => {
    const { alerter, events } = createFakeAlerter();
    const registry = new StatusRegistry({ alerter });

    await registry.report("agents", { state: "degraded", message: "slow" });
    await registry.report("agents", { state: "disabled" });
    expect(events).toHaveLength(1);

    await registry.report("agents", {
      state: "degraded",
      message: "slow again",
    });
    expect(events).toHaveLength(2);
  });

  it("logs and records alert delivery failures as a degraded alerts component without crashing", async () => {
    const clock = createClock("2026-11-23T02:00:00.000Z");
    let shouldFail = true;
    const alerter: Alerter = {
      name: "composite",
      send: vi.fn(async () => {
        if (shouldFail) {
          throw new AlertDeliveryError([
            { alerter: "ntfy", error: "ntfy returned HTTP 503" },
          ]);
        }
      }),
    };
    const logger = { error: vi.fn() };
    const registry = new StatusRegistry({ alerter, logger, now: clock.now });

    await expect(
      registry.report("notes-sync", {
        state: "degraded",
        message: "rebase conflict",
      }),
    ).resolves.toBeUndefined();

    expect(alerter.send).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledTimes(1);

    const alertsStatus = registry.getComponent(ALERTS_COMPONENT);
    expect(alertsStatus).toEqual({
      state: "degraded",
      message: "Alert delivery failed (ntfy: ntfy returned HTTP 503)",
      details: {
        component: "notes-sync",
        severity: "degraded",
        failures: [{ alerter: "ntfy", error: "ntfy returned HTTP 503" }],
      },
      since: "2026-11-23T02:00:00.000Z",
    });

    shouldFail = false;
    clock.advanceMs(5_000);
    await registry.report("notes-sync", { state: "ok" });

    expect(registry.getComponent(ALERTS_COMPONENT)).toEqual({
      state: "ok",
      message: "Alert delivery recovered",
      since: "2026-11-23T02:00:05.000Z",
    });
  });
});
