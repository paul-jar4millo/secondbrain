import { describe, expect, it, vi } from "vitest";
import {
  AlertChannelError,
  type AlertEvent,
  createAlertersFromConfig,
  DiscordWebhookAlerter,
  type FetchLike,
  NtfyAlerter,
} from "./alerts.js";

const sampleEvent: AlertEvent = {
  component: "notes-sync",
  severity: "down",
  previousState: "ok",
  code: "conflict",
  timestamp: "2026-11-23T00:00:00.000Z",
};

const ntfyUrl = "https://ntfy.example.com/synthetic-topic-secret";
const discordUrl = "https://discord.com/api/webhooks/1/synthetic-token-secret";

function okFetch(status = 200) {
  return vi.fn<FetchLike>(
    async () => new Response(status === 204 ? null : "ok", { status }),
  );
}

describe("NtfyAlerter", () => {
  it("posts plain text with Title, Priority, and Tags headers", async () => {
    const fetchMock = okFetch();
    const alerter = new NtfyAlerter(ntfyUrl, { fetch: fetchMock });

    await alerter.send(sampleEvent);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe(ntfyUrl);
    expect(init?.method).toBe("POST");
    expect(init?.headers).toEqual({
      "Content-Type": "text/plain; charset=utf-8",
      Title: "[secondbrain] notes-sync is down",
      Priority: "urgent",
      Tags: "rotating_light",
    });
    expect(init?.body).toBe(
      [
        "Component: notes-sync",
        "Severity: down",
        "Previous state: ok",
        "Code: conflict",
        "Timestamp: 2026-11-23T00:00:00.000Z",
        "Details: see /status",
      ].join("\n"),
    );
  });

  it("uses warning headers for degraded alerts and resolved headers for recovery", async () => {
    const fetchMock = okFetch();
    const alerter = new NtfyAlerter(ntfyUrl, { fetch: fetchMock });

    await alerter.send({ ...sampleEvent, severity: "degraded" });
    await alerter.send({
      component: "notes-sync",
      severity: "resolved",
      previousState: "down",
      timestamp: "2026-11-23T00:05:00.000Z",
    });

    expect(fetchMock.mock.calls[0]?.[1]?.headers).toMatchObject({
      Title: "[secondbrain] notes-sync is degraded",
      Priority: "high",
      Tags: "warning",
    });
    expect(fetchMock.mock.calls[1]?.[1]?.headers).toMatchObject({
      Title: "[secondbrain] notes-sync resolved",
      Priority: "default",
      Tags: "white_check_mark",
    });
  });

  it("maps HTTP, network and timeout failures to codes without the URL", async () => {
    const cases: [FetchLike, Partial<AlertChannelError>][] = [
      [
        async () => new Response("error", { status: 502 }),
        { code: "http_error", status: 502 },
      ],
      [
        async () => {
          throw new TypeError(`fetch failed for ${ntfyUrl}`);
        },
        { code: "network_error" },
      ],
      [
        async () => {
          throw new DOMException(`timed out on ${ntfyUrl}`, "TimeoutError");
        },
        { code: "timeout" },
      ],
    ];
    for (const [fetchImpl, expected] of cases) {
      const alerter = new NtfyAlerter(ntfyUrl, { fetch: fetchImpl });
      const error = await alerter.send(sampleEvent).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(AlertChannelError);
      expect(error).toMatchObject({ channel: "ntfy", ...expected });
      expect(JSON.stringify(error)).not.toContain("secret");
      expect(String(error)).not.toContain("secret");
      expect((error as Error).cause).toBeUndefined();
    }
  });
});

describe("DiscordWebhookAlerter", () => {
  it("posts JSON content to the webhook URL", async () => {
    const fetchMock = okFetch(204);
    const alerter = new DiscordWebhookAlerter(discordUrl, { fetch: fetchMock });

    await alerter.send(sampleEvent);

    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe(discordUrl);
    expect(init?.method).toBe("POST");
    expect(init?.headers).toEqual({ "Content-Type": "application/json" });
    expect(JSON.parse(String(init?.body))).toEqual({
      content: "**[DOWN]** `notes-sync` — conflict",
    });
  });

  it("throws a coded error when Discord responds with an HTTP error", async () => {
    const alerter = new DiscordWebhookAlerter(discordUrl, {
      fetch: async () => new Response("rate limited", { status: 429 }),
    });

    await expect(alerter.send(sampleEvent)).rejects.toMatchObject({
      channel: "discord",
      code: "http_error",
      status: 429,
    });
  });
});

describe("createAlertersFromConfig", () => {
  it("returns one alerter per configured channel", () => {
    expect(createAlertersFromConfig({})).toEqual([]);
    expect(
      createAlertersFromConfig({
        ntfyUrl: "https://ntfy.example.com/a",
        discordWebhookUrl: "https://discord.com/api/webhooks/1/a",
      }).map(({ name }) => name),
    ).toEqual(["ntfy", "discord"]);
  });
});
