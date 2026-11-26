import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ConfigError,
  DEFAULT_GIT_COMMITTER,
  DEFAULT_NOTES_BRANCH,
  DEFAULT_NOTES_SYNC_INTERVAL_MS,
  loadConfig,
} from "./config.js";

describe("loadConfig", () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "secondbrain-config-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });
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

  it("loads secrets and paths from *_FILE variants", () => {
    const dir = makeTempDir();
    const ntfyFile = join(dir, "ntfy-url");
    const discordFile = join(dir, "discord-url");
    const dataDirFile = join(dir, "data-dir");
    const notesDirFile = join(dir, "notes-dir");
    const identityFile = join(dir, "git-identity.json");

    writeFileSync(ntfyFile, "https://ntfy.example.com/topic\n");
    writeFileSync(discordFile, "  https://discord.com/api/webhooks/1/abc  \n");
    writeFileSync(dataDirFile, "/srv/sb/data\n");
    writeFileSync(notesDirFile, "/srv/sb/notes\n");
    writeFileSync(
      identityFile,
      JSON.stringify({ name: "Vault Bot", email: "bot@example.test" }),
    );

    const config = loadConfig({
      SB_DATA_DIR_FILE: dataDirFile,
      SB_NTFY_URL_FILE: ntfyFile,
      SB_DISCORD_WEBHOOK_URL_FILE: discordFile,
      SB_NOTES_DIR_FILE: notesDirFile,
      SB_NOTES_REMOTE: "origin",
      SB_NOTES_BRANCH: "notes",
      SB_NOTES_SYNC_INTERVAL_MS: "15000",
      SB_GIT_IDENTITY_FILE: identityFile,
    });

    expect(config).toEqual({
      host: "127.0.0.1",
      port: 8787,
      dataDir: "/srv/sb/data",
      ntfyUrl: "https://ntfy.example.com/topic",
      discordWebhookUrl: "https://discord.com/api/webhooks/1/abc",
      notes: {
        dir: "/srv/sb/notes",
        committer: { name: "Vault Bot", email: "bot@example.test" },
        remote: { name: "origin", branch: "notes" },
        syncIntervalMs: 15_000,
      },
      logLevel: "info",
    });
  });

  it("uses default committer, branch, and sync interval when notes dir is set", () => {
    const config = loadConfig({
      SB_NOTES_DIR: "/srv/notes",
      SB_NOTES_REMOTE: "origin",
    });

    expect(config.notes).toEqual({
      dir: "/srv/notes",
      committer: DEFAULT_GIT_COMMITTER,
      remote: { name: "origin", branch: DEFAULT_NOTES_BRANCH },
      syncIntervalMs: DEFAULT_NOTES_SYNC_INTERVAL_MS,
    });
  });

  it("fails fast when both env var and *_FILE are provided", () => {
    const dir = makeTempDir();
    const ntfyFile = join(dir, "ntfy-url");
    writeFileSync(ntfyFile, "https://ntfy.example.com/topic");

    expect(() =>
      loadConfig({
        SB_NTFY_URL: "https://ntfy.example.com/other",
        SB_NTFY_URL_FILE: ntfyFile,
      }),
    ).toThrow(/SB_NTFY_URL: cannot be set alongside SB_NTFY_URL_FILE/);
  });

  it("fails fast on unreadable, empty, or invalid *_FILE inputs without leaking secrets", () => {
    const dir = makeTempDir();
    const emptyFile = join(dir, "empty");
    const badCredsFile = join(dir, "bad-creds");
    const badIdentityFile = join(dir, "bad-identity.json");
    writeFileSync(emptyFile, "   \n");
    writeFileSync(
      badCredsFile,
      "https://user:synthetic-file-secret@ntfy.example.com/t\n",
    );
    writeFileSync(badIdentityFile, '{"name": ""}');

    expect(() =>
      loadConfig({ SB_NTFY_URL_FILE: join(dir, "missing") }),
    ).toThrow(/SB_NTFY_URL_FILE: file could not be read/);

    expect(() =>
      loadConfig({ SB_DISCORD_WEBHOOK_URL_FILE: emptyFile }),
    ).toThrow(/SB_DISCORD_WEBHOOK_URL_FILE: file is empty/);

    let message = "";
    try {
      loadConfig({ SB_NTFY_URL_FILE: badCredsFile });
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      message = (error as Error).message;
    }
    expect(message).toContain("SB_NTFY_URL_FILE");
    expect(message).toContain("must not contain a user name or password");
    expect(message).not.toContain("synthetic-file-secret");

    expect(() => loadConfig({ SB_GIT_IDENTITY_FILE: badIdentityFile })).toThrow(
      /SB_GIT_IDENTITY_FILE/,
    );
  });
});
