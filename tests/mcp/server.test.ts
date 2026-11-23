import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import SQLite from "better-sqlite3";
import pino from "pino";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from "vitest";
import { AgentRunner } from "../../src/runner/index.js";
import type { AlertEvent, Alerter } from "../../src/server/alerts.js";
import { loadCredentials, scopes } from "../../src/server/auth/credentials.js";
import { loadConfig } from "../../src/server/config.js";
import { NotesGit } from "../../src/server/notes/git.js";
import { NotesStore } from "../../src/server/notes/index.js";
import {
  type BuildServerOptions,
  buildServer,
} from "../../src/server/runtime.js";

// Tests here run real Git sync and rebase flows; Windows under load needs more than 5 s.
vi.setConfig({ testTimeout: 20_000 });

const gitAuthor = { name: "Synthetic Agent", email: "agent@example.invalid" };
const ownerToken = randomBytes(32).toString("base64url");
const readerToken = randomBytes(32).toString("base64url");
const watcherToken = randomBytes(32).toString("base64url");
const trustedOrigin = "https://trusted.example.invalid";
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const sha256 = (token: string) =>
  createHash("sha256").update(token).digest("hex");
const mcpHeaders = {
  accept: "application/json, text/event-stream",
  "content-type": "application/json",
};

let template: string;
let root: string;
let notes: string;
let credentialsFile: string;
let app: Awaited<ReturnType<typeof buildServer>> | undefined;
let url: URL;
const clients: Client[] = [];

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trimEnd();
}

async function commitNote(dir: string, content: string) {
  await writeFile(join(dir, "shared.md"), content);
  git(dir, "add", "shared.md");
  git(
    dir,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--no-gpg-sign",
    "-m",
    "Change fixture",
  );
}

beforeAll(async () => {
  template = await mkdtemp(join(tmpdir(), "secondbrain-mcp-template-"));
  const repo = join(template, "notes");
  git(template, "init", "-b", "main", repo);
  git(repo, "config", "core.autocrlf", "false");
  await commitNote(repo, "Original fixture\n");
});

afterAll(async () => {
  await rm(template, { recursive: true, force: true });
});

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "secondbrain-mcp-"));
  notes = join(root, "notes");
  credentialsFile = join(root, "credentials.json");
  await cp(join(template, "notes"), notes, { recursive: true });
  await writeFile(
    credentialsFile,
    JSON.stringify([
      { roleId: "owner", token: ownerToken, scopes, gitAuthor },
      {
        roleId: "reader",
        tokenSha256: sha256(readerToken),
        scopes: ["notes:read", "projects:write"],
        gitAuthor,
      },
    ]),
  );
});

it("delegates over MCP with the selected role token and reports agent failures", async () => {
  const fixture = fileURLToPath(
    new URL("../fixtures/fake-acp.ts", import.meta.url),
  );
  const agentToken = randomBytes(32).toString("base64url");
  const tokenFile = join(root, "agent.token");
  const profiles = join(root, "profiles.json");
  await writeFile(
    credentialsFile,
    JSON.stringify([
      { roleId: "owner", token: ownerToken, scopes, gitAuthor },
      {
        roleId: "agent",
        tokenSha256: sha256(agentToken),
        scopes: ["notes:read"],
        gitAuthor,
      },
      {
        roleId: "broken",
        token: readerToken,
        scopes: ["notes:read"],
        gitAuthor,
      },
    ]),
  );
  await writeFile(tokenFile, `${agentToken}\n`);
  const brokenTokenFile = join(root, "broken.token");
  await writeFile(brokenTokenFile, readerToken);
  await writeFile(
    profiles,
    JSON.stringify({
      agent: {
        agentCommand: process.execPath,
        args: [fixture, "mcp"],
        cwd: root,
        tokenFile,
        agentRef: "fake-acp@1.0.0",
      },
      broken: {
        agentCommand: join(root, "missing-executable"),
        cwd: root,
        tokenFile: brokenTokenFile,
        agentRef: "fake-acp@1.0.0",
      },
    }),
  );

  // Reserve a live endpoint before constructing the server and forward the
  // child's MCP request to that same server once it is listening.
  const { promise: testsReady, resolve: allowAgentMcp } =
    Promise.withResolvers<void>();
  const bridge = createServer(async (request, response) => {
    await testsReady;
    const forward = httpRequest(
      new URL("/mcp", url),
      {
        method: request.method,
        headers: { ...request.headers, host: url.host },
      },
      (upstream) => {
        response.writeHead(upstream.statusCode ?? 500, upstream.headers);
        upstream.pipe(response);
      },
    );
    forward.on("error", () => response.destroy());
    request.pipe(forward);
  });
  await new Promise<void>((resolve) => bridge.listen(0, "127.0.0.1", resolve));
  try {
    const address = bridge.address();
    if (!address || typeof address === "string")
      throw new Error("MCP bridge did not bind a port");
    const alerts: AlertEvent[] = [];
    const server = await start(
      {
        SB_RUNNER_PROFILES_FILE: profiles,
        SB_MCP_URL: `http://127.0.0.1:${address.port}/mcp`,
      },
      {
        status: {
          alerters: [
            {
              name: "fixture",
              async send(event) {
                alerts.push(event);
              },
            },
          ],
        },
      },
    );
    const owner = await connect();
    const task = await call(owner, "tasks_create", {
      title: "Fixture title",
      bodyMd: "Fixture body",
    });
    const input = { taskId: task.id, role: "agent", startKey: "fixture" };
    const run = await call(owner, "delegate", input);
    const [retry] = await Promise.all([
      call(owner, "delegate", input),
      expectToolError(
        owner,
        "delegate",
        { ...input, startKey: "concurrent" },
        "BUSY",
      ),
    ]);
    expect(retry).toMatchObject({ id: run.id });
    allowAgentMcp();
    await expect
      .poll(() => call(owner, "run_get", { taskId: task.id }))
      .toMatchObject({ id: run.id, status: "succeeded" });
    expect(await call(owner, "run_events", { runId: run.id })).toMatchObject({
      items: [
        expect.objectContaining({ seq: 1, payload: { status: "starting" } }),
        expect.objectContaining({ seq: 2, payload: { status: "running" } }),
        expect.objectContaining({ seq: 3, kind: "message" }),
        expect.objectContaining({ seq: 4, kind: "tool" }),
        expect.objectContaining({ seq: 5, kind: "tool" }),
        expect.objectContaining({ seq: 6, kind: "message" }),
        expect.objectContaining({ seq: 7, payload: { status: "succeeded" } }),
      ],
    });
    await call(owner, "delegate", {
      ...input,
      role: "broken",
      startKey: "failure",
    });
    await expect
      .poll(() => call(owner, "run_get"))
      .toMatchObject({ status: "failed", errorCode: "spawn_failed" });
    const status = await server.inject({
      url: "/status",
      headers: bearer(ownerToken),
    });
    expect(status.json()).toMatchObject({
      components: {
        agents: {
          state: "degraded",
          code: "spawn_failed",
          details: { activity: "idle" },
        },
      },
    });
    await expect
      .poll(() => alerts)
      .toContainEqual(
        expect.objectContaining({ component: "agents", code: "spawn_failed" }),
      );
  } finally {
    allowAgentMcp();
    await new Promise<void>((resolve) => bridge.close(() => resolve()));
  }
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await app?.close();
  app = undefined;
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

async function start(
  env: NodeJS.ProcessEnv = {},
  options: BuildServerOptions = {},
) {
  const server = await buildServer(
    loadConfig({
      SB_DATA_DIR: join(root, "data"),
      SB_NOTES_DIR: notes,
      SB_CREDENTIALS_FILE: credentialsFile,
      SB_MCP_ALLOWED_ORIGINS: trustedOrigin,
      SB_LOG_LEVEL: "silent",
      ...env,
    }),
    options,
  );
  app = server;
  url = new URL(await server.listen({ host: "127.0.0.1", port: 0 }));
  return server;
}

async function connect(token = ownerToken, extraHeaders = {}) {
  const client = new Client({ name: "integration-test", version: "1" });
  clients.push(client);
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", url), {
      requestInit: { headers: { ...bearer(token), ...extraHeaders } },
    }),
  );
  return client;
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
) {
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError).not.toBe(true);
  expect(result.structuredContent).toBeDefined();
  return result.structuredContent as Record<string, unknown>;
}

async function expectToolError(
  client: Client,
  name: string,
  args: Record<string, unknown>,
  code: string,
) {
  const result = await client.callTool({ name, arguments: args });
  expect(result).toMatchObject({
    isError: true,
    structuredContent: { code, message: expect.any(String) },
  });
  expect(result.structuredContent).not.toHaveProperty("stack");
}

it("negotiates the protocol and enforces composable scopes on discovery and calls", async () => {
  const server = await start();
  const owner = await connect();
  const reader = await connect(readerToken, { origin: trustedOrigin });
  expect(owner.getServerVersion()?.name).toBe("secondbrain-mcp");
  expect(owner.getServerCapabilities()?.tools).toBeDefined();
  expect((await owner.listTools()).tools.map(({ name }) => name)).toEqual([
    "notes_list",
    "notes_read",
    "notes_search",
    "notes_write",
    "projects_list",
    "projects_get",
    "projects_create",
    "projects_update",
    "tasks_list",
    "tasks_get",
    "tasks_create",
    "tasks_update",
    "status_get",
    "notes_sync_resume",
    "delegate",
    "run_get",
    "run_events",
    "finance_accounts",
    "finance_create_account",
    "finance_close_account",
    "finance_movements",
    "finance_record_movement",
  ]);
  expect((await reader.listTools()).tools.map(({ name }) => name)).toEqual([
    "notes_list",
    "notes_read",
    "notes_search",
    "projects_create",
    "projects_update",
  ]);
  expect(
    await call(reader, "projects_create", { title: "Allowed" }),
  ).toMatchObject({ title: "Allowed" });
  await expectToolError(reader, "projects_list", {}, "FORBIDDEN");
  await expectToolError(reader, "notes_write", {}, "FORBIDDEN");
  await expectToolError(reader, "notes_sync_resume", {}, "FORBIDDEN");
  await expectToolError(reader, "delegate", {}, "FORBIDDEN");
  await expectToolError(reader, "run_get", {}, "FORBIDDEN");
  await expectToolError(reader, "run_events", {}, "FORBIDDEN");
  expect(
    (
      await server.inject({
        url: "/status",
        headers: bearer(readerToken),
      })
    ).statusCode,
  ).toBe(403);
});

it("rejects missing or invalid credentials and untrusted browser origins", async () => {
  const server = await start();
  for (const headers of [{}, bearer(randomBytes(32).toString("base64url"))]) {
    expect((await server.inject({ url: "/status", headers })).statusCode).toBe(
      401,
    );
    const response = await server.inject({
      method: "POST",
      url: "/mcp",
      headers: { ...mcpHeaders, ...headers },
      payload: "{invalid JSON",
    });
    expect(response.statusCode).toBe(401);
    expect(response.headers["www-authenticate"]).toBe("Bearer");
  }
  expect(
    (
      await server.inject({
        method: "POST",
        url: "/mcp",
        headers: {
          ...mcpHeaders,
          ...bearer(ownerToken),
          origin: "https://untrusted.example.invalid",
        },
        payload: { jsonrpc: "2.0", id: 1, method: "tools/list" },
      })
    ).statusCode,
  ).toBe(403);
  expect((await server.inject({ url: "/healthz" })).statusCode).toBe(200);
});

it("rejects short or duplicate credentials without surfacing the token", async () => {
  const row = { roleId: "owner", scopes, gitAuthor };
  await writeFile(
    credentialsFile,
    JSON.stringify([{ ...row, token: "short-fixture" }]),
  );
  await expect(loadCredentials(credentialsFile)).rejects.toThrow(/at least 32/);
  await writeFile(
    credentialsFile,
    JSON.stringify([
      { ...row, token: ownerToken },
      { ...row, roleId: "duplicate", tokenSha256: sha256(ownerToken) },
    ]),
  );
  await expect(loadCredentials(credentialsFile)).rejects.toThrow(
    /duplicate bearer token/i,
  );
});

it("validates the request Host on authenticated routes even without Origin", async () => {
  const server = await start({
    SB_ALLOWED_HOSTS: "127.0.0.1, Notes.Example.Invalid:8443",
  });
  for (const url of ["/mcp", "/status"]) {
    for (const host of [
      "untrusted.example.invalid",
      "notes.example.invalid:8000",
    ]) {
      expect(
        (await server.inject({ url, headers: { ...bearer(ownerToken), host } }))
          .statusCode,
      ).toBe(403);
    }
    expect(
      (
        await server.inject({
          url,
          headers: {
            ...bearer(ownerToken),
            host: "NOTES.EXAMPLE.INVALID:8443",
          },
        })
      ).statusCode,
    ).toBe(url === "/mcp" ? 405 : 200);
  }
  expect(
    (
      await server.inject({
        url: "/healthz",
        headers: { host: "untrusted.example.invalid" },
      })
    ).statusCode,
  ).toBe(200);
  await connect();
});

it.each([
  ["application/json", "{synthetic-invalid-json", 400],
  ["application/json", "", 400],
  ["text/plain", "synthetic-invalid-json", 415],
  ["application/octet-stream", "synthetic-invalid-json", 415],
])(
  "returns a JSON-RPC parse error for %s with body %j",
  async (type, payload, status) => {
    const server = await start();
    const response = await server.inject({
      method: "POST",
      url: "/mcp",
      headers: { ...mcpHeaders, ...bearer(ownerToken), "content-type": type },
      payload,
    });
    expect(response.statusCode).toBe(status);
    expect(response.json()).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: expect.any(String) },
    });
    expect(response.body).not.toContain("synthetic-invalid-json");
  },
);

it.each([
  [
    "a cancellation notification",
    {
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 1 },
    },
  ],
  ["a duplicate request ID", { jsonrpc: "2.0", id: 1, method: "tools/list" }],
])(
  "rejects a JSON-RPC batch with %s without executing its requests",
  async (_name, second) => {
    const server = await start();
    const response = await server.inject({
      method: "POST",
      url: "/mcp",
      headers: { ...mcpHeaders, ...bearer(ownerToken) },
      payload: [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "projects_create",
            arguments: { title: "Batch fixture" },
          },
        },
        second,
      ],
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: expect.any(String) },
    });
    expect(await call(await connect(), "projects_list")).toMatchObject({
      items: [],
    });
  },
);

it("closes the MCP transport when a client disconnects during a tool call", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  vi.spyOn(NotesStore.prototype, "list").mockImplementation(async () => {
    started.resolve();
    await release.promise;
    return [];
  });
  const close = vi.spyOn(Server.prototype, "close");
  await start();
  const request = httpRequest(new URL("/mcp", url), {
    method: "POST",
    headers: { ...mcpHeaders, ...bearer(ownerToken) },
  });
  request.on("error", () => {});
  request.end(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "notes_list", arguments: {} },
    }),
  );
  try {
    await started.promise;
    request.destroy();
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
  } finally {
    request.destroy();
    release.resolve();
  }
});

it("refuses to start when a non-owner credential holds notes:sync", async () => {
  await writeFile(
    credentialsFile,
    JSON.stringify([
      { roleId: "owner", token: ownerToken, scopes, gitAuthor },
      {
        roleId: "writer",
        token: readerToken,
        scopes: ["notes:write", "notes:sync"],
        gitAuthor,
      },
    ]),
  );
  await expect(start()).rejects.toThrow(
    /notes:sync is reserved for the owner credential/,
  );
});

it.each(["delegate:run", "runs:read"])(
  "refuses to start when the owner lacks the explicit %s scope",
  async (missing) => {
    await writeFile(
      credentialsFile,
      JSON.stringify([
        {
          roleId: "owner",
          token: ownerToken,
          scopes: scopes.filter((scope) => scope !== missing),
          gitAuthor,
        },
      ]),
    );
    await expect(start().then(() => undefined)).rejects.toThrow(
      /owner credential requires all scopes/,
    );
  },
);

it("reads, searches, paginates and writes notes with hash checks", async () => {
  await start();
  const client = await connect();
  const created = await call(client, "notes_write", {
    path: "topics/alpha.md",
    markdown: "Synthetic Needle\n",
    expectedHash: null,
  });
  expect(created).toEqual({
    path: "topics/alpha.md",
    hash: sha256("Synthetic Needle\n"),
    commitOid: git(notes, "rev-parse", "HEAD"),
  });
  expect(git(notes, "show", "-s", "--format=%an <%ae>")).toBe(
    `${gitAuthor.name} <${gitAuthor.email}>`,
  );
  const first = await call(client, "notes_list", { limit: 1 });
  expect(first).toEqual({
    items: [{ path: "shared.md" }],
    nextCursor: expect.any(String),
  });
  expect(
    await call(client, "notes_list", { cursor: first?.nextCursor }),
  ).toEqual({
    items: [{ path: "topics/alpha.md" }],
    nextCursor: null,
  });
  await expectToolError(
    client,
    "notes_list",
    {
      cursor: first?.nextCursor,
      prefix: "topics/",
    },
    "VALIDATION_ERROR",
  );
  await expectToolError(
    client,
    "notes_list",
    { limit: 101 },
    "VALIDATION_ERROR",
  );
  expect(await call(client, "notes_read", { path: "topics/alpha.md" })).toEqual(
    {
      path: "topics/alpha.md",
      markdown: "Synthetic Needle\n",
      hash: created?.hash,
    },
  );
  expect(
    await call(client, "notes_search", { query: "needle", limit: 1 }),
  ).toEqual({
    items: [{ path: "topics/alpha.md", excerpt: "Synthetic Needle\n" }],
    truncated: false,
  });
  expect(await call(client, "notes_search", { query: "e", limit: 1 })).toEqual({
    items: [{ path: "shared.md", excerpt: "Original fixture\n" }],
    truncated: true,
  });
  expect(
    await call(client, "notes_search", { query: "x".repeat(200) }),
  ).toEqual({ items: [], truncated: false });
  await expectToolError(
    client,
    "notes_search",
    { query: `needle${" ".repeat(195)}` },
    "VALIDATION_ERROR",
  );
  await expectToolError(
    client,
    "notes_write",
    {
      path: "topics/alpha.md",
      markdown: "Stale",
      expectedHash: null,
    },
    "CONFLICT",
  );
  const updated = await call(client, "notes_write", {
    path: "topics/alpha.md",
    markdown: "Updated",
    expectedHash: created.hash,
  });
  expect(
    await call(client, "notes_write", {
      path: "topics/alpha.md",
      markdown: "Updated",
      expectedHash: updated.hash,
    }),
  ).toEqual({ ...updated, commitOid: null });
  expect(git(notes, "rev-parse", "HEAD")).toBe(updated.commitOid);
  await expectToolError(
    client,
    "notes_delete",
    { path: "topics/alpha.md" },
    "NOT_FOUND",
  );
  await expectToolError(
    client,
    "notes_read",
    { path: "missing.md" },
    "NOT_FOUND",
  );
});

it("creates, reads, lists and updates projects and tasks", async () => {
  await start();
  const client = await connect();
  const project = await call(client, "projects_create", { title: "Example" });
  const projectId = project?.id;
  expect(await call(client, "projects_get", { id: projectId })).toEqual(
    project,
  );
  expect(await call(client, "projects_list")).toEqual({
    items: [project],
    nextCursor: null,
  });
  expect(
    await call(client, "projects_update", {
      id: projectId,
      expectedRevision: project?.revision,
      patch: { title: "Renamed" },
    }),
  ).toMatchObject({ id: projectId, revision: 2, title: "Renamed" });
  await expectToolError(
    client,
    "projects_update",
    {
      id: projectId,
      expectedRevision: project?.revision,
      patch: { title: "Stale" },
    },
    "CONFLICT",
  );
  const task = await call(client, "tasks_create", {
    title: "Review",
    projectId,
    dueOn: "2026-12-01",
    recurrence: "monthly",
    recurrenceDay: 15,
  });
  expect(task).toMatchObject({
    recurrence: "monthly",
    recurrenceDay: 15,
  });
  expect(await call(client, "tasks_get", { id: task?.id })).toEqual(task);
  // dueBefore is inclusive (<=)
  expect(
    await call(client, "tasks_list", { projectId, dueBefore: "2026-12-01" }),
  ).toEqual({ items: [task], nextCursor: null });
  expect(
    await call(client, "tasks_list", { projectId, dueBefore: "2026-11-30" }),
  ).toEqual({ items: [], nextCursor: null });
  expect(
    await call(client, "tasks_update", {
      id: task?.id,
      expectedRevision: task?.revision,
      patch: { status: "done", recurrence: null },
    }),
  ).toMatchObject({
    id: task?.id,
    revision: 2,
    status: "done",
    recurrence: null,
    recurrenceDay: null,
  });
  await expectToolError(
    client,
    "tasks_create",
    { title: "Invalid", recurrence: "weekly", recurrenceDay: 5 },
    "VALIDATION_ERROR",
  );
  await expectToolError(
    client,
    "tasks_update",
    {
      id: task?.id,
      expectedRevision: 2,
      patch: { recurrenceDay: 5 },
    },
    "VALIDATION_ERROR",
  );
  const { tools } = await client.listTools();
  const createProps = tools.find((entry) => entry.name === "tasks_create")
    ?.inputSchema.properties as Record<string, unknown>;
  expect(createProps).toHaveProperty("recurrence");
  expect(createProps).toHaveProperty("recurrenceDay");
  await expectToolError(
    client,
    "tasks_get",
    { id: task?.id, extra: true },
    "VALIDATION_ERROR",
  );
});

it("reports a real rebase conflict in both status views and on alert channels, and recovers through scoped resume", async () => {
  const events: AlertEvent[] = [];
  const channel: Alerter = {
    name: "fake",
    send: async (event) => {
      events.push(event);
    },
  };
  const remote = join(root, "remote.git");
  const other = join(root, "other");
  git(root, "clone", "--bare", notes, remote);
  git(notes, "remote", "add", "origin", remote);
  git(root, "clone", remote, other);
  await commitNote(notes, "Local fixture\n");
  await commitNote(other, "Remote fixture\n");
  git(other, "push");
  await writeFile(
    credentialsFile,
    JSON.stringify([
      { roleId: "owner", token: ownerToken, scopes, gitAuthor },
      {
        roleId: "watcher",
        token: watcherToken,
        scopes: ["status:read"],
        gitAuthor,
      },
    ]),
  );
  const server = await start(
    { SB_NOTES_REMOTE: "origin" },
    { status: { alerters: [channel], cooldownMs: 0 } },
  );
  const client = await connect();
  const notesConflict = {
    state: "degraded",
    code: "conflict",
    message: expect.any(String),
    details: { lastSuccessAt: null },
  };
  await expect
    .poll(() => call(client, "status_get"), { timeout: 10_000 })
    .toMatchObject({
      overall: "degraded",
      components: { "notes-sync": notesConflict },
    });
  const http = await server.inject({
    url: "/status",
    headers: bearer(ownerToken),
  });
  expect(http.statusCode).toBe(200);
  expect(http.json()).toMatchObject({
    overall: "degraded",
    components: {
      "notes-sync": notesConflict,
      alerts: { state: "ok", message: "Alert channels active (fake)" },
    },
  });
  // Only the owner, who resolves conflicts, sees which notes conflict.
  const ownerDetails = {
    lastSuccessAt: null,
    conflictingPathCount: 1,
    conflictingPaths: ["shared.md"],
  };
  expect(http.json().components["notes-sync"].details).toEqual(ownerDetails);
  expect(await call(client, "status_get")).toMatchObject({
    components: { "notes-sync": { details: ownerDetails } },
  });
  const watcher = await server.inject({
    url: "/status",
    headers: bearer(watcherToken),
  });
  expect(watcher.json()).toMatchObject({
    components: { "notes-sync": notesConflict },
  });
  expect(JSON.stringify(watcher.json())).not.toContain("shared.md");
  const watcherClient = await connect(watcherToken);
  expect(JSON.stringify(await call(watcherClient, "status_get"))).not.toContain(
    "shared.md",
  );
  await expect.poll(() => events).toHaveLength(1);
  expect(events[0]).toStrictEqual({
    component: "notes-sync",
    severity: "degraded",
    previousState: "ok",
    code: "conflict",
    timestamp: expect.any(String),
  });
  await expectToolError(
    client,
    "notes_write",
    {
      path: "new.md",
      markdown: "Paused edit",
      expectedHash: null,
    },
    "SYNC_PAUSED",
  );
  expect(await call(client, "notes_sync_resume")).toMatchObject({
    overall: "degraded",
    components: { "notes-sync": notesConflict },
  });
  expect(events).toHaveLength(1);

  git(notes, "reset", "--hard", "FETCH_HEAD");
  expect(await call(client, "notes_sync_resume")).toMatchObject({
    overall: "ok",
    components: { "notes-sync": { state: "ok" } },
  });
  expect(await call(client, "status_get")).toMatchObject({
    overall: "ok",
    components: { "notes-sync": { state: "ok" } },
  });
  await expect.poll(() => events).toHaveLength(2);
  expect(events[1]).toMatchObject({
    component: "notes-sync",
    severity: "resolved",
    previousState: "degraded",
  });
  expect(JSON.stringify(events)).not.toContain("shared.md");
}, 20_000);

it("keeps a conflict pause across a restart even when the remote is unreachable", async () => {
  const remote = join(root, "remote.git");
  const other = join(root, "other");
  git(root, "clone", "--bare", notes, remote);
  git(notes, "remote", "add", "origin", remote);
  git(root, "clone", remote, other);
  await commitNote(notes, "Local fixture\n");
  await commitNote(other, "Remote fixture\n");
  git(other, "push");
  const localHead = git(notes, "rev-parse", "HEAD");

  const first = await start({ SB_NOTES_REMOTE: "origin" });
  const firstClient = await connect();
  await expect
    .poll(() => call(firstClient, "status_get"), { timeout: 10_000 })
    .toMatchObject({ components: { "notes-sync": { code: "conflict" } } });
  const pausedSince = (await call(firstClient, "status_get")).components as {
    "notes-sync": { since: string };
  };
  await first.close();
  app = undefined;

  // After the restart the remote is unreachable, so only the persisted
  // pause can keep writes off the diverged branch.
  const sync = vi.spyOn(NotesGit.prototype, "sync").mockResolvedValue({
    kind: "error",
    step: "fetch",
    cause: new Error("Synthetic outage"),
  });
  const events: AlertEvent[] = [];
  const server = await start(
    { SB_NOTES_REMOTE: "origin" },
    {
      status: {
        alerters: [
          { name: "fake", send: async (event) => void events.push(event) },
        ],
      },
    },
  );
  const client = await connect();
  const paused = {
    "notes-sync": {
      state: "degraded",
      code: "conflict",
      since: pausedSince["notes-sync"].since,
      details: {
        conflictingPathCount: 1,
        conflictingPaths: ["shared.md"],
      },
    },
  };
  expect(await call(client, "status_get")).toMatchObject({
    overall: "degraded",
    components: paused,
  });
  await expectToolError(
    client,
    "notes_write",
    { path: "new.md", markdown: "After restart", expectedHash: null },
    "SYNC_PAUSED",
  );
  expect(sync).not.toHaveBeenCalled();
  expect(git(notes, "rev-parse", "HEAD")).toBe(localHead);
  await expect
    .poll(() => events)
    .toContainEqual(
      expect.objectContaining({ component: "notes-sync", code: "conflict" }),
    );
  const http = await server.inject({
    url: "/status",
    headers: bearer(ownerToken),
  });
  expect(http.json()).toMatchObject({ components: paused });

  sync.mockRestore();
  git(notes, "reset", "--hard", "origin/main");
  expect(await call(client, "notes_sync_resume")).toMatchObject({
    components: { "notes-sync": { state: "ok" } },
  });
  await server.close();
  app = undefined;

  await start({ SB_NOTES_REMOTE: "origin" });
  const resumed = await connect();
  expect(
    await call(resumed, "notes_write", {
      path: "new.md",
      markdown: "After resume",
      expectedHash: null,
    }),
  ).toMatchObject({ path: "new.md", commitOid: expect.any(String) });
}, 30_000);

it("reports unexpected tool and SQLite failures until the tool succeeds again", async () => {
  const events: AlertEvent[] = [];
  const server = await start(
    {},
    {
      status: {
        alerters: [
          { name: "fake", send: async (event) => void events.push(event) },
        ],
        cooldownMs: 0,
      },
    },
  );
  const client = await connect();
  const privateDetail = "Private note text and https://user:secret@x.invalid";
  vi.spyOn(NotesStore.prototype, "list").mockRejectedValueOnce(
    new Error(privateDetail),
  );
  const sqliteError = Object.assign(new Error(privateDetail), {
    code: "SQLITE_IOERR",
  });
  const runs = vi
    .spyOn(AgentRunner.prototype, "get")
    .mockImplementationOnce(() => {
      throw sqliteError;
    });

  await expectToolError(client, "notes_list", {}, "UNAVAILABLE");
  await expectToolError(client, "run_get", {}, "UNAVAILABLE");
  const failing = await server.inject({
    url: "/status",
    headers: bearer(ownerToken),
  });
  expect(failing.json()).toMatchObject({
    overall: "degraded",
    components: {
      mcp: {
        state: "degraded",
        code: "tool_failed",
        details: { failing: ["notes_list"] },
      },
      sqlite: {
        state: "degraded",
        code: "sqlite_ioerr",
        details: { failing: ["run_get"] },
      },
    },
  });
  expect(JSON.stringify(failing.json())).not.toContain("secret");
  await expect
    .poll(() => events.map(({ component, code }) => `${component}:${code}`))
    .toEqual(
      expect.arrayContaining(["mcp:tool_failed", "sqlite:sqlite_ioerr"]),
    );

  // A different tool succeeding does not hide the failure.
  await call(client, "projects_list");
  expect(
    (await call(client, "status_get")).components as Record<string, unknown>,
  ).toMatchObject({
    mcp: { state: "degraded" },
    sqlite: { state: "degraded" },
  });

  await call(client, "notes_list");
  runs.mockReturnValueOnce({ id: 1 } as ReturnType<AgentRunner["get"]>);
  await call(client, "run_get");
  expect(await call(client, "status_get")).toMatchObject({
    overall: "ok",
    components: { mcp: { state: "ok" }, sqlite: { state: "ok" } },
  });
  await expect
    .poll(() => events.filter(({ severity }) => severity === "resolved"))
    .toHaveLength(2);
  expect(JSON.stringify(events)).not.toContain("secret");
});

it("reports a blocked checkout without failing startup and recovers once it is fixed", async () => {
  await writeFile(join(notes, "untracked.md"), "Stray edit\n");
  const server = await start();
  const client = await connect();
  expect(await call(client, "status_get")).toMatchObject({
    overall: "degraded",
    components: { "notes-sync": { state: "degraded", code: "dirty" } },
  });
  await expectToolError(
    client,
    "notes_write",
    { path: "new.md", markdown: "Blocked", expectedHash: null },
    "UNAVAILABLE",
  );
  await rm(join(notes, "untracked.md"));
  await call(client, "notes_write", {
    path: "new.md",
    markdown: "Unblocked",
    expectedHash: null,
  });
  const status = await server.inject({
    url: "/status",
    headers: bearer(ownerToken),
  });
  expect(status.json()).toMatchObject({
    components: { "notes-sync": { state: "disabled" } },
  });
});

it("returns current status without fetching when sync is unpaused", async () => {
  const sync = vi
    .spyOn(NotesGit.prototype, "sync")
    .mockResolvedValue({ kind: "ok" });
  await start({ SB_NOTES_REMOTE: "origin" });
  const client = await connect();
  await expect
    .poll(() => call(client, "status_get"), { timeout: 10_000 })
    .toMatchObject({
      components: {
        "notes-sync": {
          state: "ok",
          details: { lastSuccessAt: expect.any(String) },
        },
      },
    });
  const before = await call(client, "status_get");
  expect(await call(client, "notes_sync_resume")).toEqual({
    ...before,
    uptime: expect.any(Number),
  });
  expect(sync).toHaveBeenCalledTimes(1);
});

function captureLogs() {
  const entries: Record<string, unknown>[] = [];
  const logger = pino(
    {},
    { write: (line: string) => entries.push(JSON.parse(line)) },
  );
  return { logger, entries };
}

it("logs safe diagnostic fields for unexpected tool and Git sync failures", async () => {
  const privateDiagnostic =
    "https://user:synthetic-secret@example.invalid/private.md";
  const { logger, entries } = captureLogs();
  vi.spyOn(NotesGit.prototype, "sync").mockResolvedValue({
    kind: "error",
    step: "fetch",
    cause: new Error(privateDiagnostic),
  });
  vi.spyOn(NotesStore.prototype, "list").mockRejectedValue(
    new AggregateError([new Error(privateDiagnostic)], privateDiagnostic),
  );
  await start({ SB_NOTES_REMOTE: "origin" }, { logger });
  const client = await connect();
  await expectToolError(client, "notes_list", {}, "UNAVAILABLE");
  await vi.waitFor(() =>
    expect(entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          msg: "Tool execution failed",
          tool: "notes_list",
          errorType: "AggregateError",
        }),
        expect.objectContaining({
          msg: "Notes sync failed",
          code: "fetch_failed",
          detail: "Could not fetch the notes remote",
        }),
      ]),
    ),
  );
  expect(JSON.stringify(entries)).not.toContain("synthetic-secret");
  expect(JSON.stringify(entries)).not.toContain(ownerToken);
});

it("waits for in-flight sync and its resulting alert before closing", async () => {
  const syncStarted = Promise.withResolvers<void>();
  const releaseSync = Promise.withResolvers<void>();
  const alertStarted = Promise.withResolvers<void>();
  const releaseAlert = Promise.withResolvers<void>();
  vi.spyOn(NotesGit.prototype, "sync").mockImplementation(async () => {
    syncStarted.resolve();
    await releaseSync.promise;
    return { kind: "conflict", paths: ["shared.md"] };
  });
  const server = await start(
    { SB_NOTES_REMOTE: "origin" },
    {
      status: {
        alerters: [
          {
            name: "fake",
            send: async () => {
              alertStarted.resolve();
              await releaseAlert.promise;
            },
          },
        ],
      },
    },
  );
  await syncStarted.promise;
  const enteredClose = Promise.withResolvers<void>();
  const stop = NotesStore.prototype.stop;
  vi.spyOn(NotesStore.prototype, "stop").mockImplementation(function (
    this: NotesStore,
  ) {
    enteredClose.resolve();
    return stop.call(this);
  });
  let closed = false;
  const closing = server.close().then(() => {
    closed = true;
  });
  try {
    await enteredClose.promise;
    await setImmediate();
    expect(closed).toBe(false);
    releaseSync.resolve();
    await alertStarted.promise;
    await setImmediate();
    expect(closed).toBe(false);
  } finally {
    releaseSync.resolve();
    releaseAlert.resolve();
    await closing;
    app = undefined;
  }
});

it("bounds shutdown when an alert provider never settles", async () => {
  const { logger, entries } = captureLogs();
  const alertStarted = Promise.withResolvers<void>();
  const releaseAlert = Promise.withResolvers<void>();
  vi.spyOn(NotesGit.prototype, "sync").mockResolvedValue({
    kind: "conflict",
    paths: ["shared.md"],
  });
  const server = await start(
    { SB_NOTES_REMOTE: "origin" },
    {
      logger,
      shutdownTimeoutMs: 50,
      status: {
        alerters: [
          {
            name: "fake",
            send: async () => {
              alertStarted.resolve();
              await releaseAlert.promise;
            },
          },
        ],
      },
    },
  );
  try {
    await alertStarted.promise;
    await server.close();
    app = undefined;
    expect(entries).toContainEqual(
      expect.objectContaining({
        msg: "Timed out draining notes sync and alerts",
      }),
    );
  } finally {
    releaseAlert.resolve();
  }
});

it("refuses to start when the notes directory is not a Git working copy", async () => {
  await expect(start({ SB_NOTES_DIR: root })).rejects.toThrow(
    "SB_NOTES_DIR must point to the root of a Git working copy",
  );
});

it("refuses to start on a missing working copy even while a conflict pause is saved", async () => {
  vi.spyOn(NotesGit.prototype, "sync").mockResolvedValue({
    kind: "conflict",
    paths: ["shared.md"],
  });
  const first = await start({ SB_NOTES_REMOTE: "origin" });
  const firstClient = await connect();
  await expect
    .poll(() => call(firstClient, "status_get"), { timeout: 10_000 })
    .toMatchObject({ components: { "notes-sync": { code: "conflict" } } });
  await first.close();
  app = undefined;

  await expect(
    start({ SB_NOTES_REMOTE: "origin", SB_NOTES_DIR: root }),
  ).rejects.toThrow(
    "SB_NOTES_DIR must point to the root of a Git working copy",
  );

  // The refused start leaves the saved pause in place.
  await start({ SB_NOTES_REMOTE: "origin" });
  const client = await connect();
  expect(await call(client, "status_get")).toMatchObject({
    components: { "notes-sync": { code: "conflict" } },
  });
  await expectToolError(
    client,
    "notes_write",
    { path: "new.md", markdown: "Still paused", expectedHash: null },
    "SYNC_PAUSED",
  );
});

it("rejects overlong note paths as invalid input without degrading mcp", async () => {
  await start();
  const client = await connect();
  for (const path of [
    `${"a".repeat(300)}.md`,
    `${"é".repeat(130)}.md`,
    `${"d/".repeat(2_048)}note.md`,
  ]) {
    await expectToolError(client, "notes_read", { path }, "VALIDATION_ERROR");
    await expectToolError(
      client,
      "notes_write",
      { path, markdown: "Too long", expectedHash: null },
      "VALIDATION_ERROR",
    );
  }
  await expectToolError(
    client,
    "notes_list",
    { prefix: `${"d".repeat(300)}/` },
    "VALIDATION_ERROR",
  );

  // The checkout root also counts towards the OS limit, so a path within the
  // schema limits can still fail on the filesystem.
  vi.spyOn(NotesStore.prototype, "read").mockRejectedValueOnce(
    Object.assign(new Error("Synthetic long path"), { code: "ENAMETOOLONG" }),
  );
  await expectToolError(
    client,
    "notes_read",
    { path: "deep/note.md" },
    "VALIDATION_ERROR",
  );
  expect(await call(client, "status_get")).toMatchObject({
    components: { mcp: { state: "ok" } },
  });
});

it("logs a failed save of the notes sync pause without its paths and keeps writes blocked", async () => {
  const { logger, entries } = captureLogs();
  const release = Promise.withResolvers<void>();
  vi.spyOn(NotesGit.prototype, "sync").mockImplementation(async () => {
    await release.promise;
    return { kind: "conflict", paths: ["private-conflict.md"] };
  });
  await start({ SB_NOTES_REMOTE: "origin" }, { logger });
  const client = await connect();

  // Another connection removes the table, so saving the pause fails.
  const sqlite = new SQLite(join(root, "data", "secondbrain.sqlite"));
  try {
    sqlite.exec("DROP TABLE notes_sync_state");
  } finally {
    sqlite.close();
  }
  release.resolve();

  await expect
    .poll(() => call(client, "status_get"), { timeout: 10_000 })
    .toMatchObject({
      components: {
        "notes-sync": { code: "conflict" },
        sqlite: {
          state: "degraded",
          code: "sqlite_error",
          message: "Could not save the notes sync state; see the server log",
        },
      },
    });
  expect(entries).toContainEqual(
    expect.objectContaining({
      msg: "Could not save the notes sync state",
      source: "notes_sync_state",
      errorType: "SqliteError",
      code: "sqlite_error",
    }),
  );
  expect(JSON.stringify(entries)).not.toContain("private-conflict");
  await expectToolError(
    client,
    "notes_write",
    { path: "new.md", markdown: "Blocked", expectedHash: null },
    "SYNC_PAUSED",
  );
});
