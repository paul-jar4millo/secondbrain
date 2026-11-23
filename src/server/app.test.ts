import { randomBytes } from "node:crypto";
import pino from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VERSION } from "../index.js";
import { type FetchLike, NtfyAlerter } from "./alerts.js";
import { buildApp } from "./app.js";
import { parseCredentials } from "./auth/credentials.js";
import { loadConfig } from "./config.js";
import { StatusRegistry } from "./status.js";

const token = randomBytes(32).toString("base64url");
const headers = { authorization: `Bearer ${token}` };
const credentials = parseCredentials([
  {
    roleId: "status-test",
    token,
    scopes: ["status:read"],
    gitAuthor: { name: "Fixture", email: "test@example.invalid" },
  },
]);

describe("HTTP server routes", () => {
  const apps: Array<ReturnType<typeof buildApp>> = [];

  afterEach(async () => {
    while (apps.length > 0) {
      const app = apps.pop();
      if (app !== undefined) {
        await app.close();
      }
    }
  });

  function createTestApp(registry: StatusRegistry, startedAt?: number) {
    const config = loadConfig({ SB_LOG_LEVEL: "silent" });
    const logger = pino({ level: "silent" });
    const app = buildApp({ config, registry, credentials, logger, startedAt });
    apps.push(app);
    return app;
  }

  it("responds to GET /healthz with liveness ok", async () => {
    const registry = new StatusRegistry();
    await registry.report("notes-sync", { state: "down", message: "offline" });
    const app = createTestApp(registry);

    const response = await app.inject({ method: "GET", url: "/healthz" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "ok" });
  });

  it("returns overall, components, version, and uptime on GET /status", async () => {
    const fixedNow = new Date("2026-11-23T03:00:00.000Z");
    const registry = new StatusRegistry({ now: () => fixedNow });
    await registry.report("notes-sync", { state: "ok" });
    await registry.report("queue", {
      state: "degraded",
      message: "3 jobs waiting",
      details: { depth: 3 },
    });

    const app = createTestApp(registry, Date.now() - 2_000);
    const response = await app.inject({
      method: "GET",
      url: "/status",
      headers,
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      overall: string;
      components: Record<string, unknown>;
      version: string;
      uptime: number;
    };
    expect(body.overall).toBe("degraded");
    expect(body.version).toBe(VERSION);
    expect(typeof body.uptime).toBe("number");
    expect(body.uptime).toBeGreaterThanOrEqual(1.5);
    expect(body.components).toEqual({
      "notes-sync": {
        state: "ok",
        since: "2026-11-23T03:00:00.000Z",
      },
      queue: {
        state: "degraded",
        message: "3 jobs waiting",
        details: { depth: 3 },
        since: "2026-11-23T03:00:00.000Z",
      },
    });
  });

  it("surfaces alert delivery failures in GET /status", async () => {
    const failingFetch = vi.fn<FetchLike>(async () => {
      throw new Error("network down");
    });
    const alerter = new NtfyAlerter("https://ntfy.example.com/topic", {
      fetch: failingFetch,
    });
    const logger = pino({ level: "silent" });
    const registry = new StatusRegistry({ alerters: [alerter], logger });
    const app = createTestApp(registry);

    await registry.report("notes-sync", {
      state: "down",
      message: "git fetch failed",
    });

    const response = await app.inject({
      method: "GET",
      url: "/status",
      headers,
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      overall: string;
      components: Record<string, { state: string; message?: string }>;
    };
    expect(body.overall).toBe("down");
    expect(body.components["notes-sync"]?.state).toBe("down");
    expect(body.components.alerts?.state).toBe("degraded");
    expect(body.components.alerts).toMatchObject({
      message: "Alert delivery failed; retrying",
      details: { failures: [{ channel: "ntfy", code: "network_error" }] },
    });
    expect(response.body).not.toContain("network down");
    registry.close();
  });
});
