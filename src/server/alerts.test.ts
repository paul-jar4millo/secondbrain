import { describe, expect, it, vi } from "vitest";
import {
  AlertDeliveryError,
  type AlertEvent,
  CompositeAlerter,
  createAlerterFromConfig,
  DiscordWebhookAlerter,
  type FetchLike,
  NtfyAlerter,
} from "./alerts.js";

const sampleEvent: AlertEvent = {
  component: "notes-sync",
  severity: "down",
  previousState: "ok",
  message: "rebase conflict on daily/2026-11-23.md",
  timestamp: "2026-11-23T00:00:00.000Z",
};

describe("NtfyAlerter", () => {
  it("posts plain text with Title, Priority, and Tags headers", async () => {
    const fetchMock = vi.fn<FetchLike>(
      async () => new Response("ok", { status: 200 }),
    );
    const alerter = new NtfyAlerter("https://ntfy.example.com/secondbrain", {
      fetch: fetchMock,
    });

    await alerter.send(sampleEvent);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe("https://ntfy.example.com/secondbrain");
    expect(init?.method).toBe("POST");
    expect(init?.headers).toEqual({
      "Content-Type": "text/plain; charset=utf-8",
      Title: "[secondbrain] notes-sync is down",
      Priority: "urgent",
      Tags: "rotating_light",
    });
    expect(init?.body).toContain("Component: notes-sync");
    expect(init?.body).toContain("Severity: down");
    expect(init?.body).toContain("rebase conflict on daily/2026-11-23.md");
  });

  it("uses warning headers for degraded alerts", async () => {
    const fetchMock = vi.fn<FetchLike>(
      async () => new Response("ok", { status: 200 }),
    );
    const alerter = new NtfyAlerter("https://ntfy.example.com/secondbrain", {
      fetch: fetchMock,
    });

    await alerter.send({
      component: "queue",
      severity: "degraded",
      previousState: "ok",
      message: "backlog growing",
      timestamp: "2026-11-23T00:02:00.000Z",
    });

    const [, init] = fetchMock.mock.calls[0] ?? [];
    expect(init?.headers).toMatchObject({
      Title: "[secondbrain] queue is degraded",
      Priority: "high",
      Tags: "warning",
    });
  });

  it("uses resolved headers for recovery alerts", async () => {
    const fetchMock = vi.fn<FetchLike>(
      async () => new Response("ok", { status: 200 }),
    );
    const alerter = new NtfyAlerter("https://ntfy.example.com/secondbrain", {
      fetch: fetchMock,
    });

    await alerter.send({
      component: "notes-sync",
      severity: "resolved",
      previousState: "down",
      timestamp: "2026-11-23T00:05:00.000Z",
    });

    const [, init] = fetchMock.mock.calls[0] ?? [];
    expect(init?.headers).toMatchObject({
      Title: "[secondbrain] notes-sync resolved",
      Priority: "default",
      Tags: "white_check_mark",
    });
  });

  it("throws when ntfy responds with an HTTP error", async () => {
    const fetchMock = vi.fn<FetchLike>(
      async () =>
        new Response("error", { status: 502, statusText: "Bad Gateway" }),
    );
    const alerter = new NtfyAlerter("https://ntfy.example.com/secondbrain", {
      fetch: fetchMock,
    });

    await expect(alerter.send(sampleEvent)).rejects.toThrow(/HTTP 502/);
  });
});

describe("DiscordWebhookAlerter", () => {
  it("posts JSON content to the webhook URL", async () => {
    const fetchMock = vi.fn<FetchLike>(
      async () => new Response(null, { status: 204 }),
    );
    const alerter = new DiscordWebhookAlerter(
      "https://discord.com/api/webhooks/1/abc",
      { fetch: fetchMock },
    );

    await alerter.send(sampleEvent);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe("https://discord.com/api/webhooks/1/abc");
    expect(init?.method).toBe("POST");
    expect(init?.headers).toEqual({
      "Content-Type": "application/json",
    });
    const parsed = JSON.parse(String(init?.body)) as { content: string };
    expect(parsed.content).toContain("[DOWN]");
    expect(parsed.content).toContain("notes-sync");
    expect(parsed.content).toContain("rebase conflict");
  });

  it("truncates content to Discord's 2000-character limit", async () => {
    const fetchMock = vi.fn<FetchLike>(
      async () => new Response(null, { status: 204 }),
    );
    const alerter = new DiscordWebhookAlerter(
      "https://discord.com/api/webhooks/1/abc",
      { fetch: fetchMock },
    );

    await alerter.send({
      ...sampleEvent,
      message: "x".repeat(2500),
    });

    const [, init] = fetchMock.mock.calls[0] ?? [];
    const parsed = JSON.parse(String(init?.body)) as { content: string };
    expect(parsed.content.length).toBe(2000);
    expect(parsed.content.endsWith("...")).toBe(true);
  });

  it("throws when Discord responds with an HTTP error", async () => {
    const fetchMock = vi.fn<FetchLike>(
      async () =>
        new Response("rate limited", {
          status: 429,
          statusText: "Too Many Requests",
        }),
    );
    const alerter = new DiscordWebhookAlerter(
      "https://discord.com/api/webhooks/1/abc",
      { fetch: fetchMock },
    );

    await expect(alerter.send(sampleEvent)).rejects.toThrow(/HTTP 429/);
  });
});

describe("CompositeAlerter", () => {
  it("delivers to remaining alerters when one fails and reports failures", async () => {
    const failing = {
      name: "ntfy",
      send: vi.fn(async () => {
        throw new Error("connection refused");
      }),
    };
    const succeeding = {
      name: "discord",
      send: vi.fn(async () => {}),
    };
    const composite = new CompositeAlerter([failing, succeeding]);

    await expect(composite.send(sampleEvent)).rejects.toThrow(
      AlertDeliveryError,
    );
    expect(failing.send).toHaveBeenCalledTimes(1);
    expect(succeeding.send).toHaveBeenCalledTimes(1);
  });
});

describe("createAlerterFromConfig", () => {
  it("returns undefined, a single alerter, or a composite based on config", () => {
    expect(createAlerterFromConfig({})).toBeUndefined();
    expect(
      createAlerterFromConfig({ ntfyUrl: "https://ntfy.example.com/a" })?.name,
    ).toBe("ntfy");
    expect(
      createAlerterFromConfig({
        discordWebhookUrl: "https://discord.com/api/webhooks/1/a",
      })?.name,
    ).toBe("discord");
    expect(
      createAlerterFromConfig({
        ntfyUrl: "https://ntfy.example.com/a",
        discordWebhookUrl: "https://discord.com/api/webhooks/1/a",
      })?.name,
    ).toBe("composite");
  });
});
