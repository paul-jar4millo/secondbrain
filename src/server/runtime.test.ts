import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AlertEvent, Alerter } from "./alerts.js";
import { loadConfig } from "./config.js";
import { getNotesSyncState } from "./data/sync.js";
import { createLogger } from "./logger.js";
import { NotesGit } from "./notes/git.js";
import {
  createServerRuntime,
  NOTES_COMPONENT,
  SQLITE_COMPONENT,
} from "./runtime.js";

const exec = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec("git", args, { cwd });
  return stdout.trim();
}

const token = randomBytes(32).toString("base64url");
const headers = { authorization: `Bearer ${token}` };

describe("createServerRuntime", () => {
  let temp: string;
  let dataDir: string;
  let local: string;
  let other: string;

  beforeEach(async () => {
    temp = await mkdtemp(join(tmpdir(), "secondbrain-runtime-"));
    dataDir = join(temp, "data");
    await writeFile(
      join(temp, "credentials.json"),
      JSON.stringify([
        {
          roleId: "reader",
          token,
          scopes: ["status:read"],
          gitAuthor: { name: "Fixture", email: "fixture@example.invalid" },
        },
      ]),
    );
    const remote = join(temp, "remote.git");
    local = join(temp, "local");
    other = join(temp, "other");

    await git(temp, "init", "--bare", "--initial-branch=main", remote);
    await git(temp, "clone", "--config", "core.autocrlf=false", remote, other);
    await git(other, "config", "user.name", "Manual Editor");
    await git(other, "config", "user.email", "editor@example.test");
    await git(other, "config", "commit.gpgsign", "false");
    await writeFile(join(other, "shared.md"), "Seed\n");
    await git(other, "add", "shared.md");
    await git(other, "commit", "-m", "Seed");
    await git(other, "push", "origin", "main");
    await git(temp, "clone", "--config", "core.autocrlf=false", remote, local);
  });

  afterEach(async () => {
    await rm(temp, {
      recursive: true,
      force: true,
      maxRetries: 20,
      retryDelay: 250,
    });
  });

  it("wires SQLite, NotesStore, /status, restart conflict alert, and graceful shutdown", {
    timeout: 15_000,
  }, async () => {
    const events1: AlertEvent[] = [];
    const alerter1: Alerter = {
      name: "fake",
      send: async (event) => {
        events1.push(event);
      },
    };
    const config = loadConfig({
      SB_DATA_DIR: dataDir,
      SB_MCP_CREDENTIALS_FILE: join(temp, "credentials.json"),
      SB_NOTES_DIR: local,
      SB_NOTES_REMOTE: "origin",
      SB_NOTES_BRANCH: "main",
      SB_LOG_LEVEL: "silent",
    });

    const runtime1 = await createServerRuntime({
      config,
      logger: createLogger("silent"),
      alerters: [alerter1],
      startPeriodicSync: false,
    });

    try {
      const initial = await runtime1.app.inject({
        method: "GET",
        url: "/status",
        headers,
      });
      expect(initial.statusCode).toBe(200);
      expect(initial.json()).toMatchObject({
        overall: "ok",
        components: {
          [SQLITE_COMPONENT]: { state: "ok" },
          [NOTES_COMPONENT]: { state: "ok" },
          alerts: { state: "ok" },
        },
      });

      // Create a conflict on shared.md
      await runtime1.notes?.write("shared.md", "Local edit\n", {
        author: { name: "Agent", email: "agent@example.test" },
      });
      await writeFile(join(other, "shared.md"), "Remote edit\n");
      await git(other, "add", "shared.md");
      await git(other, "commit", "-m", "Remote edit");
      await git(other, "push", "origin", "main");

      let phaseBeforeAbort: string | undefined;
      const runGit = NotesGit.prototype.run;
      const spy = vi
        .spyOn(NotesGit.prototype, "run")
        .mockImplementation(function (this: NotesGit, args, author) {
          if (args[0] === "rebase" && args[1] === "--abort") {
            phaseBeforeAbort = getNotesSyncState(runtime1.db)?.phase;
          }
          return runGit.call(this, args, author);
        });
      try {
        expect((await runtime1.notes?.syncOnce())?.status).toBe("conflict");
        expect(phaseBeforeAbort).toBe("paused");
      } finally {
        spy.mockRestore();
      }

      const paused = await runtime1.app.inject({
        method: "GET",
        url: "/status",
        headers,
      });
      expect(paused.json()).toMatchObject({
        overall: "paused",
        components: {
          [NOTES_COMPONENT]: { state: "paused", code: "conflict" },
        },
      });
      expect(events1).toContainEqual(
        expect.objectContaining({
          component: NOTES_COMPONENT,
          severity: "paused",
          code: "conflict",
        }),
      );
    } finally {
      await runtime1.close();
    }

    // SQLite connection should be closed after graceful shutdown.
    expect(runtime1.db.$client.open).toBe(false);

    // Boot a second runtime against the same SQLite + notes checkout.
    const events2: AlertEvent[] = [];
    const alerter2: Alerter = {
      name: "fake",
      send: async (event) => {
        events2.push(event);
      },
    };
    const runtime2 = await createServerRuntime({
      config,
      logger: createLogger("silent"),
      alerters: [alerter2],
      startPeriodicSync: false,
    });

    try {
      const afterRestart = await runtime2.app.inject({
        method: "GET",
        url: "/status",
        headers,
      });
      expect(afterRestart.json()).toMatchObject({
        overall: "paused",
        components: {
          [NOTES_COMPONENT]: { state: "paused", code: "conflict" },
        },
      });
      expect(events2).toContainEqual(
        expect.objectContaining({
          component: NOTES_COMPONENT,
          severity: "paused",
          code: "conflict",
        }),
      );

      // Reconcile and resume.
      await git(other, "fetch", local, "main");
      await git(other, "merge", "-q", "-s", "ours", "--no-edit", "FETCH_HEAD");
      await git(other, "push", "origin", "main");

      expect((await runtime2.notes?.resume())?.status).toBe("ok");
      const recovered = await runtime2.app.inject({
        method: "GET",
        url: "/status",
        headers,
      });
      expect(recovered.json()).toMatchObject({
        overall: "ok",
        components: {
          [NOTES_COMPONENT]: { state: "ok" },
        },
      });
    } finally {
      await runtime2.close();
    }
    expect(runtime2.db.$client.open).toBe(false);
  });

  it("reports notes as disabled when SB_NOTES_DIR is not configured", async () => {
    const config = loadConfig({
      SB_DATA_DIR: dataDir,
      SB_MCP_CREDENTIALS_FILE: join(temp, "credentials.json"),
      SB_LOG_LEVEL: "silent",
    });
    const runtime = await createServerRuntime({
      config,
      logger: createLogger("silent"),
      alerters: [],
    });

    try {
      expect(runtime.notes).toBeUndefined();
      const response = await runtime.app.inject({
        method: "GET",
        url: "/status",
        headers,
      });
      expect(response.json()).toMatchObject({
        overall: "ok",
        components: {
          [SQLITE_COMPONENT]: { state: "ok" },
          [NOTES_COMPONENT]: { state: "disabled" },
          alerts: { state: "disabled" },
        },
      });
    } finally {
      await runtime.close();
    }
  });

  it("reports failed sync state writes and recovers after SQLite accepts writes", {
    timeout: 15_000,
  }, async () => {
    const runtime = await createServerRuntime({
      config: loadConfig({
        SB_DATA_DIR: dataDir,
        SB_MCP_CREDENTIALS_FILE: join(temp, "credentials.json"),
        SB_NOTES_DIR: local,
        SB_NOTES_REMOTE: "origin",
        SB_LOG_LEVEL: "silent",
      }),
      startPeriodicSync: false,
    });

    try {
      runtime.db.$client.exec(`
        CREATE TRIGGER fail_sync_state BEFORE INSERT ON notes_sync_state
        BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END;
      `);

      await expect(runtime.notes?.syncOnce()).resolves.toMatchObject({
        status: "error",
        code: "sync_state_unavailable",
      });
      expect(
        (await runtime.app.inject({ url: "/status", headers })).json(),
      ).toMatchObject({
        overall: "degraded",
        components: {
          [NOTES_COMPONENT]: {
            state: "degraded",
            code: "sync_state_unavailable",
          },
        },
      });

      runtime.db.$client.exec("DROP TRIGGER fail_sync_state");
      await expect(runtime.notes?.syncOnce()).resolves.toMatchObject({
        status: "ok",
      });
    } finally {
      await runtime.close();
    }
  });
});
