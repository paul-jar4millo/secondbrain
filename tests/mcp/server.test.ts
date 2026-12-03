import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from "vitest";
import type { AlertEvent, Alerter } from "../../src/server/alerts.js";
import { loadCredentials, scopes } from "../../src/server/auth/credentials.js";
import { loadConfig } from "../../src/server/config.js";
import { NotesStore } from "../../src/server/notes/index.js";
import {
  type CreateServerRuntimeOptions,
  createServerRuntime,
} from "../../src/server/runtime.js";

// Tests here run real Git sync and rebase flows; Windows under load needs more than 5 s.
vi.setConfig({ testTimeout: 20_000 });

const gitAuthor = { name: "Synthetic Agent", email: "agent@example.invalid" };
const ownerToken = randomBytes(32).toString("base64url");
const readerToken = randomBytes(32).toString("base64url");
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
let runtime: Awaited<ReturnType<typeof createServerRuntime>> | undefined;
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
        alerters: [
          {
            name: "fixture",
            async send(event) {
              alerts.push(event);
            },
          },
        ],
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
      .poll(() => call(owner, "run_get", { taskId: task.id }), {
        timeout: 10_000,
      })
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
      .poll(() => call(owner, "run_get"), { timeout: 10_000 })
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
      .poll(() => alerts, { timeout: 5_000 })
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
  await runtime?.close();
  runtime = undefined;
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

async function start(
  env: NodeJS.ProcessEnv = {},
  options: Omit<CreateServerRuntimeOptions, "config"> = {},
) {
  runtime = await createServerRuntime({
    config: loadConfig({
      SB_DATA_DIR: join(root, "data"),
      SB_NOTES_DIR: notes,
      SB_MCP_CREDENTIALS_FILE: credentialsFile,
      SB_MCP_ALLOWED_ORIGINS: trustedOrigin,
      SB_LOG_LEVEL: "silent",
      ...env,
    }),
    ...options,
  });
  const server = runtime.app;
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
    "finance_active_records",
    "finance_save_active_record",
    "finance_archive_active_record",
    "finance_settle_pending",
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

it("degrades mcp on unexpected tool failures, recovers on success and maps expected errors", async () => {
  const list = vi.spyOn(NotesStore.prototype, "list");
  await start();
  const client = await connect();
  list.mockRejectedValueOnce(
    Object.assign(new Error("/secret/path too long"), {
      code: "ENAMETOOLONG",
    }),
  );
  await expectToolError(client, "notes_list", {}, "VALIDATION_ERROR");
  list.mockRejectedValueOnce(
    Object.assign(new Error("busy"), { code: "SQLITE_BUSY_SNAPSHOT" }),
  );
  await expectToolError(client, "notes_list", {}, "BUSY");
  const healthy = await call(client, "status_get");
  expect(healthy).not.toHaveProperty("components.mcp");
  expect(healthy).toMatchObject({
    overall: "ok",
    components: { sqlite: { state: "ok" } },
  });

  list.mockRejectedValueOnce(new Error("/secret/path exploded"));
  await expectToolError(client, "notes_list", {}, "UNAVAILABLE");
  const degraded = await call(client, "status_get");
  expect(degraded).toMatchObject({
    overall: "degraded",
    components: { mcp: { state: "degraded", code: "tool_failed" } },
  });
  expect(JSON.stringify(degraded)).not.toContain("secret");

  await call(client, "notes_list");
  expect(await call(client, "status_get")).toMatchObject({
    components: { mcp: { state: "ok" } },
  });
});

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
  "grants %s to an existing owner credential that only lists core scopes",
  async (addedScope) => {
    await writeFile(
      credentialsFile,
      JSON.stringify([
        {
          roleId: "owner",
          token: ownerToken,
          scopes: scopes.filter((scope) => scope !== addedScope),
          gitAuthor,
        },
      ]),
    );
    await start();
    const client = await connect();
    const names = (await client.listTools()).tools.map(({ name }) => name);
    expect(names).toContain(
      addedScope === "delegate:run" ? "delegate" : "run_get",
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
  await runtime?.close();
  await start();
  const restarted = await connect();
  expect(
    await call(restarted, "notes_read", { path: "topics/alpha.md" }),
  ).toMatchObject({
    markdown: "Updated",
    hash: updated.hash,
  });
  await expectToolError(
    restarted,
    "notes_delete",
    { path: "topics/alpha.md" },
    "NOT_FOUND",
  );
  await expectToolError(
    restarted,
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
  });
  expect(await call(client, "tasks_get", { id: task?.id })).toEqual(task);
  expect(
    await call(client, "tasks_list", { projectId, dueBefore: "2026-12-02" }),
  ).toEqual({ items: [task], nextCursor: null });
  expect(
    await call(client, "tasks_update", {
      id: task?.id,
      expectedRevision: task?.revision,
      patch: { status: "done" },
    }),
  ).toMatchObject({ id: task?.id, revision: 2, status: "done" });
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
  const server = await start(
    { SB_NOTES_REMOTE: "origin" },
    { alerters: [channel] },
  );
  const client = await connect();
  await runtime?.notes?.syncOnce();
  const notesConflict = {
    state: "paused",
    code: "conflict",
    message: expect.any(String),
  };
  await expect
    .poll(() => call(client, "status_get"), { timeout: 10_000 })
    .toMatchObject({
      overall: "paused",
      components: { notes: notesConflict },
    });
  const http = await server.inject({
    url: "/status",
    headers: bearer(ownerToken),
  });
  expect(http.statusCode).toBe(200);
  expect(http.json()).toMatchObject({
    overall: "paused",
    components: {
      notes: notesConflict,
      alerts: { state: "ok", message: "Alert channels active (fake)" },
    },
  });
  expect(JSON.stringify(http.json())).not.toContain("shared.md");
  await expect.poll(() => events).toHaveLength(1);
  expect(events[0]).toStrictEqual({
    component: "notes",
    severity: "paused",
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
    overall: "paused",
    components: { notes: notesConflict },
  });
  expect(events).toHaveLength(1);

  await runtime?.close();
  await start({ SB_NOTES_REMOTE: "origin" });
  const restarted = await connect();
  expect(await call(restarted, "status_get")).toMatchObject({
    overall: "paused",
    components: { notes: notesConflict },
  });
  await expectToolError(
    restarted,
    "notes_write",
    {
      path: "new.md",
      markdown: "Still paused",
      expectedHash: null,
    },
    "SYNC_PAUSED",
  );

  git(notes, "reset", "--hard", "FETCH_HEAD");
  expect(await call(restarted, "notes_sync_resume")).toMatchObject({
    overall: "ok",
    components: { notes: { state: "ok" } },
  });
  expect(await call(restarted, "status_get")).toMatchObject({
    overall: "ok",
    components: { notes: { state: "ok" } },
  });
  expect(JSON.stringify(events)).not.toContain("shared.md");
});

it("reports a blocked checkout without failing startup and recovers once it is fixed", async () => {
  await writeFile(join(notes, "untracked.md"), "Stray edit\n");
  const server = await start();
  const client = await connect();
  expect(await call(client, "status_get")).toMatchObject({
    overall: "paused",
    components: { notes: { state: "paused", code: "dirty" } },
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
    components: { notes: { state: "ok" } },
  });
});
