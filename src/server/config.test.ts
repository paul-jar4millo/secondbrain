import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "./config.js";

describe("loadConfig", () => {
  it("uses defaults when environment variables are unset", () => {
    const config = loadConfig({});

    expect(config).toEqual({
      host: "127.0.0.1",
      port: 8787,
      dataDir: "./data",
      logLevel: "info",
    });
    expect(config.ntfyUrl).toBeUndefined();
    expect(config.discordWebhookUrl).toBeUndefined();
  });

  it("treats blank environment values as unset", () => {
    const config = loadConfig({
      SB_HOST: "  ",
      SB_PORT: "",
      SB_DATA_DIR: "",
      SB_NTFY_URL: "",
      SB_DISCORD_WEBHOOK_URL: "   ",
      SB_LOG_LEVEL: "",
    });

    expect(config).toEqual({
      host: "127.0.0.1",
      port: 8787,
      dataDir: "./data",
      logLevel: "info",
    });
  });

  it("parses valid environment variables", () => {
    const config = loadConfig({
      SB_HOST: "0.0.0.0",
      SB_PORT: "9090",
      SB_DATA_DIR: "/var/lib/secondbrain",
      SB_NTFY_URL: "https://ntfy.example.com/secondbrain",
      SB_DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/123/token",
      SB_LOG_LEVEL: "debug",
    });

    expect(config).toEqual({
      host: "0.0.0.0",
      port: 9090,
      dataDir: "/var/lib/secondbrain",
      ntfyUrl: "https://ntfy.example.com/secondbrain",
      discordWebhookUrl: "https://discord.com/api/webhooks/123/token",
      logLevel: "debug",
    });
  });

  it("rejects invalid port values with a clear error", () => {
    for (const badPort of ["abc", "0", "65536", "-1", "8787.5"]) {
      expect(() => loadConfig({ SB_PORT: badPort })).toThrow(ConfigError);
      expect(() => loadConfig({ SB_PORT: badPort })).toThrow(/SB_PORT/);
    }
  });

  it("parses allowed Host authorities and rejects URLs, wildcards and invalid ports", () => {
    expect(
      loadConfig({ SB_ALLOWED_HOSTS: " Notes.Example.Invalid:8443, [::1] " })
        .allowedHosts,
    ).toEqual(["notes.example.invalid:8443", "[::1]"]);
    for (const value of [
      "https://example.invalid",
      "*.example.invalid",
      "localhost:70000",
      "user@example.invalid",
      "localhost,",
    ]) {
      expect(() => loadConfig({ SB_ALLOWED_HOSTS: value })).toThrow(
        /SB_ALLOWED_HOSTS/,
      );
    }
  });

  it("rejects invalid alert URLs and non-http protocols", () => {
    expect(() => loadConfig({ SB_NTFY_URL: "not-a-url" })).toThrow(ConfigError);
    expect(() =>
      loadConfig({ SB_NTFY_URL: "ftp://ntfy.example.com/topic" }),
    ).toThrow(/SB_NTFY_URL/);
    expect(() =>
      loadConfig({ SB_DISCORD_WEBHOOK_URL: "javascript:alert(1)" }),
    ).toThrow(/SB_DISCORD_WEBHOOK_URL/);
  });

  it("requires an HTTP(S) MCP endpoint without credentials, query or fragment", () => {
    expect(loadConfig({ SB_MCP_URL: "http://127.0.0.1:8787/mcp" }).mcpUrl).toBe(
      "http://127.0.0.1:8787/mcp",
    );
    for (const value of [
      "https://server.invalid/",
      "https://server.invalid/mcp?key=fixture",
      "https://server.invalid/mcp#fragment",
      "https://agent:fixture@server.invalid/mcp",
      "ftp://server.invalid/mcp",
    ]) {
      expect(() => loadConfig({ SB_MCP_URL: value })).toThrow(/SB_MCP_URL/);
    }
  });

  it("accepts only an absolute agents worker socket path", () => {
    expect(
      loadConfig({ SB_RUNNER_SOCKET: "/run/sb-worker/worker.sock" })
        .runnerSocket,
    ).toBe("/run/sb-worker/worker.sock");
    expect(loadConfig({ SB_RUNNER_SOCKET: "" }).runnerSocket).toBeUndefined();
    expect(() => loadConfig({ SB_RUNNER_SOCKET: "worker.sock" })).toThrow(
      /SB_RUNNER_SOCKET/,
    );
  });

  it("rejects alert URLs with embedded credentials without echoing them", () => {
    for (const env of [
      { SB_NTFY_URL: "https://agent:synthetic-secret@ntfy.example.com/t" },
      { SB_DISCORD_WEBHOOK_URL: "https://synthetic-secret@discord.example/w" },
    ]) {
      let message = "";
      try {
        loadConfig(env);
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigError);
        message = (error as Error).message;
      }
      expect(message).toContain("must not contain a user name or password");
      expect(message).not.toContain("synthetic-secret");
    }
  });

  it("rejects unknown log levels", () => {
    expect(() => loadConfig({ SB_LOG_LEVEL: "verbose" })).toThrow(ConfigError);
    expect(() => loadConfig({ SB_LOG_LEVEL: "verbose" })).toThrow(
      /SB_LOG_LEVEL/,
    );
  });

  it("lists all invalid fields together", () => {
    try {
      loadConfig({
        SB_PORT: "99999",
        SB_NTFY_URL: "bad",
        SB_LOG_LEVEL: "loud",
      });
      expect.unreachable("expected loadConfig to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const message = (error as Error).message;
      expect(message).toContain("Invalid configuration:");
      expect(message).toContain("SB_PORT");
      expect(message).toContain("SB_NTFY_URL");
      expect(message).toContain("SB_LOG_LEVEL");
    }
  });
});
