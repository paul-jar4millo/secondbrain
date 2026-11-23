import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "./config.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sb-config-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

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

  it("reads and trims webhook URLs from SB_NTFY_URL_FILE and SB_DISCORD_WEBHOOK_URL_FILE", () => {
    const dir = makeTempDir();
    const ntfyFile = join(dir, "ntfy-url");
    const discordFile = join(dir, "discord-url");
    writeFileSync(ntfyFile, "  https://ntfy.example.com/secondbrain\r\n");
    writeFileSync(
      discordFile,
      "\nhttps://discord.com/api/webhooks/123/token \n",
    );

    const config = loadConfig({
      SB_NTFY_URL_FILE: ntfyFile,
      SB_DISCORD_WEBHOOK_URL_FILE: discordFile,
    });

    expect(config.ntfyUrl).toBe("https://ntfy.example.com/secondbrain");
    expect(config.discordWebhookUrl).toBe(
      "https://discord.com/api/webhooks/123/token",
    );
  });

  it("treats empty webhook URL secret files as unset", () => {
    const dir = makeTempDir();
    const emptyFile = join(dir, "empty-url");
    writeFileSync(emptyFile, "  \r\n\t ");

    const config = loadConfig({
      SB_NTFY_URL_FILE: emptyFile,
      SB_DISCORD_WEBHOOK_URL_FILE: emptyFile,
    });

    expect(config.ntfyUrl).toBeUndefined();
    expect(config.discordWebhookUrl).toBeUndefined();
  });

  it("rejects setting both a webhook URL env var and its *_FILE counterpart", () => {
    const dir = makeTempDir();
    const ntfyFile = join(dir, "ntfy-url");
    const discordFile = join(dir, "discord-url");
    writeFileSync(ntfyFile, "https://ntfy.example.com/secondbrain\n");
    writeFileSync(discordFile, "https://discord.com/api/webhooks/123/token\n");

    expect(() =>
      loadConfig({
        SB_NTFY_URL: "https://ntfy.example.com/other",
        SB_NTFY_URL_FILE: ntfyFile,
      }),
    ).toThrow(/SB_NTFY_URL_FILE.*SB_NTFY_URL/);
    expect(() =>
      loadConfig({
        SB_DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/456/other",
        SB_DISCORD_WEBHOOK_URL_FILE: discordFile,
      }),
    ).toThrow(/SB_DISCORD_WEBHOOK_URL_FILE.*SB_DISCORD_WEBHOOK_URL/);
  });

  it("rejects missing, non-regular, oversized, and invalid webhook secret files without echoing secrets", () => {
    const dir = makeTempDir();
    expect(() =>
      loadConfig({ SB_NTFY_URL_FILE: join(dir, "missing-file") }),
    ).toThrow(/SB_NTFY_URL_FILE.*could not read file/);
    expect(() => loadConfig({ SB_DISCORD_WEBHOOK_URL_FILE: dir })).toThrow(
      /SB_DISCORD_WEBHOOK_URL_FILE.*regular file/,
    );

    const oversized = join(dir, "oversized");
    writeFileSync(oversized, "a".repeat(9000));
    expect(() => loadConfig({ SB_NTFY_URL_FILE: oversized })).toThrow(
      /SB_NTFY_URL_FILE.*too large/,
    );

    const badUrl = join(dir, "bad-url");
    writeFileSync(badUrl, "ftp://ntfy.example.com/topic\n");
    expect(() => loadConfig({ SB_NTFY_URL_FILE: badUrl })).toThrow(
      /SB_NTFY_URL_FILE.*http:\/\/ or https:\/\//,
    );

    const withCreds = join(dir, "creds-url");
    writeFileSync(
      withCreds,
      "https://agent:synthetic-file-secret@discord.example/webhook\n",
    );
    let message = "";
    try {
      loadConfig({
        SB_PORT: "99999",
        SB_DISCORD_WEBHOOK_URL_FILE: withCreds,
      });
      expect.unreachable("expected loadConfig to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      message = (error as Error).message;
    }
    expect(message).toContain("SB_PORT");
    expect(message).toContain("SB_DISCORD_WEBHOOK_URL_FILE");
    expect(message).toContain("must not contain a user name or password");
    expect(message).not.toContain("synthetic-file-secret");
  });
});
