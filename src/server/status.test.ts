import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type AlertEvent,
  type Alerter,
  type FetchLike,
  NtfyAlerter,
} from "./alerts.js";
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

/** A channel that records events and fails while `failing` is set. */
function createChannel(name = "fake") {
  const events: AlertEvent[] = [];
  const channel = {
    failing: false,
    attempts: 0,
    events,
    alerter: {
      name,
      send: async (event: AlertEvent) => {
        channel.attempts += 1;
        if (channel.failing) throw new Error(`${name} unavailable`);
        events.push(event);
      },
    } satisfies Alerter,
  };
  return channel;
}

/** A channel whose sends stay pending until the test settles them. */
function createHeldChannel(name = "held") {
  const pending: {
    event: AlertEvent;
    resolve: () => void;
    reject: (error: Error) => void;
  }[] = [];
  const alerter: Alerter = {
    name,
    send: (event) =>
      new Promise<void>((resolve, reject) => {
        pending.push({ event, resolve, reject });
      }),
  };
  return { alerter, pending };
}

function severities(events: AlertEvent[]): string[] {
  return events.map(({ component, severity }) => `${component}:${severity}`);
}

describe("StatusRegistry", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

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

  it("deduplicates repeated alerts per component and state, and alerts on escalation", async () => {
    const channel = createChannel();
    const registry = new StatusRegistry({ alerters: [channel.alerter] });

    await registry.report("notes-sync", { state: "ok" });
    expect(channel.events).toHaveLength(0);

    await registry.report("notes-sync", {
      state: "degraded",
      code: "conflict",
    });
    await registry.report("notes-sync", {
      state: "degraded",
      code: "conflict",
    });
    await registry.report("notes-sync", { state: "down", code: "unreadable" });
    await registry.report("notes-sync", { state: "down", code: "unreadable" });
    await registry.report("queue", { state: "degraded", code: "stalled" });

    expect(channel.events).toEqual([
      {
        component: "notes-sync",
        severity: "degraded",
        previousState: "ok",
        code: "conflict",
        timestamp: expect.any(String),
      },
      {
        component: "notes-sync",
        severity: "down",
        previousState: "degraded",
        code: "unreadable",
        timestamp: expect.any(String),
      },
      {
        component: "queue",
        severity: "degraded",
        code: "stalled",
        timestamp: expect.any(String),
      },
    ]);
  });

  it("alerts once per code while the severity stays the same", async () => {
    vi.useFakeTimers({ now: new Date("2026-11-23T00:00:00.000Z") });
    const channel = createChannel();
    const registry = new StatusRegistry({
      alerters: [channel.alerter],
      cooldownMs: 60_000,
    });
    const report = (code: string) =>
      registry.report("notes-sync", { state: "degraded", code });
    const codes = () => channel.events.map(({ code }) => code);

    await report("push_failed");
    // The new code waits for the cooldown, with no further report needed.
    await report("conflict");
    await report("conflict");
    expect(codes()).toEqual(["push_failed"]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(codes()).toEqual(["push_failed", "conflict"]);
    expect(channel.events[1]).toMatchObject({
      component: "notes-sync",
      severity: "degraded",
      previousState: "degraded",
    });

    // Codes already sent in this incident stay quiet, however they alternate.
    for (const code of ["push_failed", "conflict", "push_failed"]) {
      await report(code);
      await vi.advanceTimersByTimeAsync(60_000);
    }
    expect(codes()).toEqual(["push_failed", "conflict"]);

    // A code that is gone before its alert was due is never sent.
    await report("fetch_failed");
    await report("timeout");
    await report("conflict");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(codes()).toEqual(["push_failed", "conflict", "fetch_failed"]);

    // A new incident alerts again, for every code.
    await registry.report("notes-sync", { state: "ok" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(severities(channel.events).at(-1)).toBe("notes-sync:resolved");
    await report("conflict");
    await report("push_failed");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(codes().slice(4)).toEqual(["conflict", "push_failed"]);
  });

  it("retries an undelivered code without repeating the delivered one", async () => {
    vi.useFakeTimers({ now: new Date("2026-11-23T00:00:00.000Z") });
    const steady = createChannel("steady");
    const flaky = createChannel("flaky");
    const registry = new StatusRegistry({
      alerters: [steady.alerter, flaky.alerter],
      cooldownMs: 0,
      retryBaseMs: 1_000,
    });

    await registry.report("notes-sync", {
      state: "degraded",
      code: "push_failed",
    });
    flaky.failing = true;
    await registry.report("notes-sync", {
      state: "degraded",
      code: "conflict",
    });
    expect(flaky.events).toHaveLength(1);
    flaky.failing = false;
    await vi.advanceTimersByTimeAsync(1_000);

    for (const { events } of [steady, flaky]) {
      expect(events.map(({ code }) => code)).toEqual([
        "push_failed",
        "conflict",
      ]);
    }
  });

  it("sends a resolved alert after the cooldown and re-alerts on a new incident", async () => {
    vi.useFakeTimers({ now: new Date("2026-11-23T00:00:00.000Z") });
    const channel = createChannel();
    const registry = new StatusRegistry({
      alerters: [channel.alerter],
      cooldownMs: 60_000,
    });

    await registry.report("notes-sync", {
      state: "down",
      code: "fetch_failed",
    });
    await registry.report("notes-sync", { state: "ok" });
    expect(registry.getComponent("notes-sync")?.state).toBe("ok");
    expect(severities(channel.events)).toEqual(["notes-sync:down"]);

    await vi.advanceTimersByTimeAsync(60_000);
    await registry.report("notes-sync", { state: "ok" });
    expect(channel.events[1]).toMatchObject({
      severity: "resolved",
      previousState: "down",
    });

    await registry.report("notes-sync", {
      state: "down",
      code: "fetch_failed",
    });
    expect(severities(channel.events)).toEqual([
      "notes-sync:down",
      "notes-sync:resolved",
      "notes-sync:down",
    ]);
  });

  it("clears active alert state without alerting when a component is disabled", async () => {
    const channel = createChannel();
    const registry = new StatusRegistry({ alerters: [channel.alerter] });

    await registry.report("agents", { state: "degraded" });
    await registry.report("agents", { state: "disabled" });
    expect(channel.events).toHaveLength(1);

    await registry.report("agents", { state: "degraded" });
    expect(channel.events).toHaveLength(2);
  });

  it("re-alerts after a silent recovery", async () => {
    const channel = createChannel();
    const registry = new StatusRegistry({ alerters: [channel.alerter] });

    await registry.report("notes-sync", { state: "down" });
    await registry.report("notes-sync", { state: "ok" }, { notify: false });
    await registry.report("notes-sync", { state: "down" });

    expect(severities(channel.events)).toEqual([
      "notes-sync:down",
      "notes-sync:down",
    ]);
  });

  it("keeps component messages, details and channel errors out of alerts and logs", async () => {
    const secret = "synthetic-secret-7d1f";
    const fetchMock = vi.fn<FetchLike>(async () => {
      throw new TypeError(`fetch failed for https://ntfy.example/${secret}`);
    });
    const logger = { error: vi.fn() };
    const registry = new StatusRegistry({
      alerters: [
        new NtfyAlerter(`https://ntfy.example/${secret}`, { fetch: fetchMock }),
      ],
      logger,
    });

    await registry.report("notes-sync", {
      state: "down",
      code: "conflict",
      message: `Conflict in private/${secret}.md`,
      details: { path: `private/${secret}.md` },
    });
    registry.close();

    const sent = JSON.stringify(fetchMock.mock.calls[0]?.[1]);
    expect(sent).toContain("conflict");
    expect(sent).not.toContain(secret);
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain(secret);
    expect(registry.getComponent(ALERTS_COMPONENT)).toEqual({
      state: "degraded",
      message: "Alert delivery failed; retrying",
      details: { failures: [{ channel: "ntfy", code: "network_error" }] },
      since: expect.any(String),
    });
    expect(logger.error).toHaveBeenCalledWith(
      {
        channel: "ntfy",
        code: "network_error",
        component: "notes-sync",
        severity: "down",
      },
      "Alert delivery failed",
    );
  });

  it("retries a failed first alert with backoff while the outage lasts", async () => {
    vi.useFakeTimers({ now: new Date("2026-11-23T02:00:00.000Z") });
    const channel = createChannel("ntfy");
    channel.failing = true;
    const registry = new StatusRegistry({
      alerters: [channel.alerter],
      retryBaseMs: 1_000,
      retryMaxMs: 4_000,
    });

    await registry.report("notes-sync", { state: "down" });
    await registry.report("notes-sync", { state: "down" });
    expect(channel.attempts).toBe(1);
    expect(registry.getComponent(ALERTS_COMPONENT)?.state).toBe("degraded");

    await vi.advanceTimersByTimeAsync(1_000); // retry 1 fails
    await vi.advanceTimersByTimeAsync(2_000); // retry 2 fails
    await vi.advanceTimersByTimeAsync(4_000); // retry 3 fails
    expect(channel.attempts).toBe(4);
    channel.failing = false;
    await vi.advanceTimersByTimeAsync(4_000); // capped backoff, succeeds
    expect(channel.attempts).toBe(5);
    expect(severities(channel.events)).toEqual(["notes-sync:down"]);
    expect(registry.getComponent(ALERTS_COMPONENT)).toMatchObject({
      state: "ok",
      message: "Alert delivery recovered",
    });

    await registry.report("notes-sync", { state: "down" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(channel.attempts).toBe(5);
  });

  it("retries only the channel that failed", async () => {
    vi.useFakeTimers();
    const ntfy = createChannel("ntfy");
    const discord = createChannel("discord");
    discord.failing = true;
    const registry = new StatusRegistry({
      alerters: [ntfy.alerter, discord.alerter],
      retryBaseMs: 1_000,
    });

    await registry.report("notes-sync", { state: "down" });
    discord.failing = false;
    await vi.advanceTimersByTimeAsync(1_000);

    expect(severities(ntfy.events)).toEqual(["notes-sync:down"]);
    expect(severities(discord.events)).toEqual(["notes-sync:down"]);
    expect(ntfy.attempts).toBe(1);
  });

  it("drops a retry once the incident has resolved", async () => {
    vi.useFakeTimers();
    const channel = createChannel();
    channel.failing = true;
    const registry = new StatusRegistry({
      alerters: [channel.alerter],
      retryBaseMs: 1_000,
    });

    await registry.report("notes-sync", { state: "down" });
    await registry.report("notes-sync", { state: "ok" });
    channel.failing = false;
    await vi.advanceTimersByTimeAsync(120_000);

    expect(channel.attempts).toBe(1);
    expect(channel.events).toEqual([]);
  });

  it("keeps updates immediate and delivers each component's alerts in order", async () => {
    vi.useFakeTimers();
    const { alerter, pending } = createHeldChannel();
    const registry = new StatusRegistry({ alerters: [alerter] });

    // A transition superseded before its delivery starts is coalesced away.
    void registry.report("queue", { state: "down" });
    void registry.report("queue", { state: "ok" });
    await vi.advanceTimersByTimeAsync(0);
    expect(pending).toEqual([]);

    void registry.report("notes-sync", { state: "down" });
    await vi.advanceTimersByTimeAsync(0);
    void registry.report("notes-sync", { state: "ok" });
    expect(registry.getComponent("notes-sync")?.state).toBe("ok");
    await vi.advanceTimersByTimeAsync(0);
    expect(pending.map(({ event }) => event.severity)).toEqual(["down"]);

    pending[0]?.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(pending).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(pending.map(({ event }) => event.severity)).toEqual([
      "down",
      "resolved",
    ]);
  });

  it("reports delivery health from each channel's newest result", async () => {
    vi.useFakeTimers();
    const { alerter, pending } = createHeldChannel("ntfy");
    const registry = new StatusRegistry({ alerters: [alerter] });

    void registry.report("notes-sync", { state: "down" });
    void registry.report("queue", { state: "down" });
    await vi.advanceTimersByTimeAsync(0);
    expect(pending).toHaveLength(2);

    pending[1]?.reject(new Error("newer send failed"));
    await vi.advanceTimersByTimeAsync(0);
    pending[0]?.resolve();
    await vi.advanceTimersByTimeAsync(0);

    expect(registry.getComponent(ALERTS_COMPONENT)?.state).toBe("degraded");
    registry.close();
  });

  it("damps a flapping component to one alert per cooldown", async () => {
    vi.useFakeTimers();
    const channel = createChannel();
    const registry = new StatusRegistry({
      alerters: [channel.alerter],
      cooldownMs: 60_000,
    });

    for (const state of ["down", "degraded", "down", "degraded"] as const) {
      await registry.report("notes-sync", { state });
      await vi.advanceTimersByTimeAsync(5_000);
    }
    expect(severities(channel.events)).toEqual(["notes-sync:down"]);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(severities(channel.events)).toEqual([
      "notes-sync:down",
      "notes-sync:degraded",
    ]);
  });

  it("contains a channel that throws synchronously", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const ok = createChannel("ok");
      const registry = new StatusRegistry({
        alerters: [
          {
            name: "throws",
            send: () => {
              throw new Error("synchronous failure");
            },
          },
          { name: "rejects", send: async () => Promise.reject(new Error("x")) },
          ok.alerter,
        ],
      });

      await registry.report("notes-sync", { state: "down" });
      registry.close();
      await new Promise((resolve) => setImmediate(resolve));

      expect(severities(ok.events)).toEqual(["notes-sync:down"]);
      expect(registry.getComponent(ALERTS_COMPONENT)?.details).toEqual({
        failures: [
          { channel: "throws", code: "send_failed" },
          { channel: "rejects", code: "send_failed" },
        ],
      });
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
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

  it("supports paused state above degraded and alerts on pause and recovery", async () => {
    vi.useFakeTimers({ now: new Date("2026-11-23T00:00:00.000Z") });
    const channel = createChannel();
    const registry = new StatusRegistry({
      alerters: [channel.alerter],
      cooldownMs: 60_000,
    });

    await registry.report("queue", { state: "degraded" }, { notify: false });
    expect(registry.overall()).toBe("degraded");

    await registry.report("notes", {
      state: "degraded",
      code: "fetch_failed",
    });
    // Escalating from degraded to paused bypasses cooldown.
    await registry.report("notes", {
      state: "paused",
      code: "conflict",
    });
    expect(registry.overall()).toBe("paused");
    expect(severities(channel.events)).toEqual([
      "notes:degraded",
      "notes:paused",
    ]);

    // Down still outranks paused.
    await registry.report("sqlite", { state: "down", code: "unreadable" });
    expect(registry.overall()).toBe("down");

    await registry.report("sqlite", { state: "ok" });
    expect(registry.overall()).toBe("paused");

    await registry.report("notes", { state: "ok" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(registry.overall()).toBe("degraded");
    expect(severities(channel.events).at(-1)).toBe("notes:resolved");
  });
});
