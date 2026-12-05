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
      timeZone: "UTC",
      maxPendingProposals: 20,
    });
  });

  it("treats blank environment values as unset", () => {
    const config = loadConfig({
      SB_HOST: "  ",
      SB_PORT: "",
      SB_DATA_DIR: "",
      SB_LOG_LEVEL: "",
    });

    expect(config).toEqual({
      host: "127.0.0.1",
      port: 8787,
      dataDir: "./data",
      logLevel: "info",
      timeZone: "UTC",
      maxPendingProposals: 20,
    });
  });

  it("parses valid environment variables", () => {
    const config = loadConfig({
      SB_HOST: "0.0.0.0",
      SB_PORT: "9090",
      SB_DATA_DIR: "/var/lib/secondbrain",
      SB_LOG_LEVEL: "debug",
    });

    expect(config).toEqual({
      host: "0.0.0.0",
      port: 9090,
      dataDir: "/var/lib/secondbrain",
      logLevel: "debug",
      timeZone: "UTC",
      maxPendingProposals: 20,
    });
  });

  it("reads SB_TIMEZONE as a canonical IANA zone and rejects others", () => {
    expect(loadConfig({ SB_TIMEZONE: " america/mexico_city " }).timeZone).toBe(
      "America/Mexico_City",
    );
    expect(() => loadConfig({ SB_TIMEZONE: "GMT-6ish" })).toThrow(
      /SB_TIMEZONE: must be an IANA time zone/,
    );
  });

  it("rejects invalid port values with a clear error", () => {
    for (const badPort of ["abc", "0", "65536", "-1", "8787.5"]) {
      expect(() => loadConfig({ SB_PORT: badPort })).toThrow(ConfigError);
      expect(() => loadConfig({ SB_PORT: badPort })).toThrow(/SB_PORT/);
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
        SB_LOG_LEVEL: "loud",
      });
      expect.unreachable("expected loadConfig to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const message = (error as Error).message;
      expect(message).toContain("Invalid configuration:");
      expect(message).toContain("SB_PORT");
      expect(message).toContain("SB_LOG_LEVEL");
    }
  });

  it("loads secrets and paths from *_FILE variants", () => {
    const dir = makeTempDir();
    const dataDirFile = join(dir, "data-dir");
    const notesDirFile = join(dir, "notes-dir");
    const identityFile = join(dir, "git-identity.json");

    writeFileSync(dataDirFile, "  /srv/sb/data  \n");
    writeFileSync(notesDirFile, "/srv/sb/notes\n");
    writeFileSync(
      identityFile,
      JSON.stringify({ name: "Vault Bot", email: "bot@example.test" }),
    );

    const config = loadConfig({
      SB_DATA_DIR_FILE: dataDirFile,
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
      notes: {
        dir: "/srv/sb/notes",
        committer: { name: "Vault Bot", email: "bot@example.test" },
        remote: { name: "origin", branch: "notes" },
        syncIntervalMs: 15_000,
      },
      logLevel: "info",
      timeZone: "UTC",
      maxPendingProposals: 20,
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
    const dataDirFile = join(dir, "data-dir");
    writeFileSync(dataDirFile, "/srv/sb/data");

    expect(() =>
      loadConfig({
        SB_DATA_DIR: "/srv/other",
        SB_DATA_DIR_FILE: dataDirFile,
      }),
    ).toThrow(/SB_DATA_DIR: cannot be set alongside SB_DATA_DIR_FILE/);
  });

  it("fails fast on unreadable, empty, or invalid *_FILE inputs", () => {
    const dir = makeTempDir();
    const emptyFile = join(dir, "empty");
    const badIdentityFile = join(dir, "bad-identity.json");
    writeFileSync(emptyFile, "   \n");
    writeFileSync(badIdentityFile, '{"name": ""}');

    expect(() =>
      loadConfig({ SB_DATA_DIR_FILE: join(dir, "missing") }),
    ).toThrow(/SB_DATA_DIR_FILE: file could not be read/);

    expect(() => loadConfig({ SB_NOTES_DIR_FILE: emptyFile })).toThrow(
      /SB_NOTES_DIR_FILE: file is empty/,
    );

    expect(() => loadConfig({ SB_GIT_IDENTITY_FILE: badIdentityFile })).toThrow(
      /SB_GIT_IDENTITY_FILE/,
    );
  });
});
