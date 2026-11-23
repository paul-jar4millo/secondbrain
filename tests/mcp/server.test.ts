import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { AlertEvent, Alerter } from "../../src/server/alerts.js";
import { loadCredentials, scopes } from "../../src/server/auth/credentials.js";
import { loadConfig } from "../../src/server/config.js";
import {
  type BuildServerOptions,
  buildServer,
} from "../../src/server/runtime.js";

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

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "secondbrain-mcp-"));
  notes = join(root, "notes");
  credentialsFile = join(root, "credentials.json");
  git(root, "init", "-b", "main", notes);
  await commitNote(notes, "Original fixture\n");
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

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await app?.close();
  app = undefined;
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
    "notes_delete",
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

it("reads, searches, paginates, writes and deletes notes with revision checks", async () => {
  await start();
  const client = await connect();
  const created = await call(client, "notes_write", {
    path: "topics/alpha.md",
    markdown: "Synthetic Needle\n",
    expectedRevision: null,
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
  });
  await expectToolError(
    client,
    "notes_write",
    {
      path: "topics/alpha.md",
      markdown: "Stale",
      expectedRevision: null,
    },
    "CONFLICT",
  );
  const updated = await call(client, "notes_write", {
    path: "topics/alpha.md",
    markdown: "Updated",
    expectedRevision: created?.hash,
  });
  await expectToolError(
    client,
    "notes_delete",
    {
      path: "topics/alpha.md",
      expectedRevision: created?.hash,
    },
    "CONFLICT",
  );
  expect(
    await call(client, "notes_delete", {
      path: "topics/alpha.md",
      expectedRevision: updated?.hash,
    }),
  ).toEqual({ deleted: true });
  await expectToolError(
    client,
    "notes_read",
    { path: "topics/alpha.md" },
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
  expect(JSON.stringify(http.json())).not.toContain("shared.md");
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
      expectedRevision: null,
    },
    "SYNC_PAUSED",
  );
  await expectToolError(client, "notes_sync_resume", {}, "SYNC_PAUSED");
  expect(events).toHaveLength(1);

  git(notes, "reset", "--hard", "FETCH_HEAD");
  expect(await call(client, "notes_sync_resume")).toMatchObject({
    status: "ok",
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
    { path: "new.md", markdown: "Blocked", expectedRevision: null },
    "UNAVAILABLE",
  );
  await rm(join(notes, "untracked.md"));
  await call(client, "notes_write", {
    path: "new.md",
    markdown: "Unblocked",
    expectedRevision: null,
  });
  const status = await server.inject({
    url: "/status",
    headers: bearer(ownerToken),
  });
  expect(status.json()).toMatchObject({
    components: { "notes-sync": { state: "disabled" } },
  });
});

it("refuses to start when the notes directory is not a Git working copy", async () => {
  await expect(start({ SB_NOTES_DIR: root })).rejects.toThrow(
    "SB_NOTES_DIR must point to the root of a Git working copy",
  );
});
