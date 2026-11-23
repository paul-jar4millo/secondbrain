import { randomBytes } from "node:crypto";
import { PassThrough } from "node:stream";
import pino from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VERSION } from "../index.js";
import { type FetchLike, NtfyAlerter } from "./alerts.js";
import {
  buildApp,
  DEFAULT_BODY_LIMIT,
  DEFAULT_CONNECTION_TIMEOUT_MS,
  DEFAULT_KEEP_ALIVE_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
} from "./app.js";
import { parseCredentials } from "./auth/credentials.js";
import { loadConfig } from "./config.js";
import { createLogger } from "./logger.js";
import { StatusRegistry } from "./status.js";

const token = randomBytes(32).toString("base64url");
const headers = { authorization: `Bearer ${token}` };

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
    const credentials = parseCredentials([
      {
        roleId: "reader",
        token,
        scopes: ["status:read"],
        gitAuthor: { name: "Fixture", email: "fixture@example.invalid" },
      },
    ]);
    const app = buildApp({ config, registry, logger, startedAt, credentials });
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

  it("serializes paused state in GET /status and applies hardening limits", async () => {
    const registry = new StatusRegistry();
    await registry.report("notes", {
      state: "paused",
      code: "conflict",
      message: "Notes sync stopped on a rebase conflict",
    });
    const app = createTestApp(registry);

    const response = await app.inject({
      method: "GET",
      url: "/status",
      headers,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      overall: "paused",
      components: {
        notes: {
          state: "paused",
          code: "conflict",
        },
      },
    });
    expect(app.initialConfig.bodyLimit).toBe(DEFAULT_BODY_LIMIT);
    expect(app.server.requestTimeout).toBe(DEFAULT_REQUEST_TIMEOUT_MS);
    expect(app.initialConfig.connectionTimeout).toBe(
      DEFAULT_CONNECTION_TIMEOUT_MS,
    );
    expect(app.initialConfig.keepAliveTimeout).toBe(
      DEFAULT_KEEP_ALIVE_TIMEOUT_MS,
    );
  });

  it("redacts authorization headers and secret fields in pino logs", () => {
    const chunks: string[] = [];
    const stream = new PassThrough();
    stream.on("data", (chunk: Buffer) => chunks.push(chunk.toString("utf8")));

    const logger = createLogger("info", stream);
    logger.info(
      {
        req: { headers: { authorization: "Bearer synthetic-bearer-123" } },
        config: {
          token: "synthetic-token-456",
          webhookUrl: "https://discord.example/secret-webhook",
          ntfyUrl: "https://ntfy.example/secret-topic",
        },
      },
      "Request handled",
    );

    const output = chunks.join("");
    expect(output).toContain("[REDACTED]");
    expect(output).not.toContain("synthetic-bearer-123");
    expect(output).not.toContain("synthetic-token-456");
    expect(output).not.toContain("secret-webhook");
    expect(output).not.toContain("secret-topic");
  });
});
