import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import {
  loadCredentials,
  ownerImplicitScopes,
  scopes,
} from "../../src/server/auth/credentials.js";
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
const monitorToken = randomBytes(32).toString("base64url");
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
      {
        roleId: "monitor",
        tokenSha256: sha256(monitorToken),
        scopes: ["status:read"],
        gitAuthor,
      },
    ]),
  );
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
    "notes_append",
    "brief_get",
    "projects_list",
    "projects_get",
    "projects_create",
    "projects_update",
    "tasks_list",
    "tasks_get",
    "tasks_create",
    "tasks_update",
    "status_get",
    "checkin_record",
    "notes_sync_resume",
    "finance_active_records",
    "finance_save_active_record",
    "finance_archive_active_record",
    "finance_settle_pending",
    "finance_accounts",
    "finance_create_account",
    "finance_close_account",
    "finance_movements",
    "finance_record_movement",
    "memory_propose",
    "notes_move",
    "memory_proposals_find",
  ]);
  const listed = (await owner.listTools()).tools;
  // Clients show a human name, so every tool has its own title, sent both
  // as `title` and as `annotations.title` for older clients.
  const titles = listed.map(({ title }) => title);
  expect(titles.every((title) => typeof title === "string" && title)).toBe(
    true,
  );
  expect(new Set(titles).size).toBe(titles.length);
  for (const { title, annotations } of listed) {
    expect(annotations?.title).toBe(title);
  }
  expect(listed.find(({ name }) => name === "notes_list")?.title).toBe(
    "List notes",
  );
  // Clients decide what needs confirmation from these hints.
  const hints = Object.fromEntries(
    listed.map(({ name, annotations }) => [name, annotations]),
  );
  for (const name of [
    "notes_read",
    "brief_get",
    "status_get",
    "finance_accounts",
  ]) {
    expect(hints[name]).toMatchObject({
      readOnlyHint: true,
      openWorldHint: false,
    });
    expect(hints[name]).not.toHaveProperty("destructiveHint");
  }
  expect(hints.notes_write).toMatchObject({
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
  });
  // A repeated append adds the text twice, so it is not idempotent.
  expect(hints.notes_append).toMatchObject({
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
  });
  expect(hints.tasks_create).toMatchObject({
    destructiveHint: false,
    idempotentHint: false,
  });
  expect(hints.finance_record_movement).toMatchObject({
    destructiveHint: false,
    idempotentHint: true,
  });
  expect(hints.finance_close_account).toMatchObject({ destructiveHint: true });
  // A move only proposes; the owner applies it outside MCP (ADR-0020).
  expect(hints.notes_move).toMatchObject({
    destructiveHint: false,
    idempotentHint: false,
  });
  expect((await reader.listTools()).tools.map(({ name }) => name)).toEqual([
    "notes_list",
    "notes_read",
    "notes_search",
    "brief_get",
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
  // Over the 255-byte segment limit in UTF-8, though only 131 characters.
  await expectToolError(
    client,
    "notes_read",
    { path: `${"é".repeat(128)}.md` },
    "VALIDATION_ERROR",
  );
  await expectToolError(
    client,
    "notes_write",
    // 2,805 characters pass the input schema; 4,205 UTF-8 bytes do not.
    { path: `${"é/".repeat(1_400)}x.md`, markdown: "x", expectedHash: null },
    "VALIDATION_ERROR",
  );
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

  list.mockRejectedValueOnce(
    Object.assign(new Error("/secret database disk image is malformed"), {
      code: "SQLITE_CORRUPT",
    }),
  );
  await expectToolError(client, "notes_list", {}, "UNAVAILABLE");
  const broken = await call(client, "status_get");
  expect(broken).toMatchObject({
    overall: "degraded",
    components: {
      mcp: { state: "ok" },
      sqlite: { state: "degraded", code: "sqlite_corrupt" },
    },
  });
  expect(JSON.stringify(broken)).not.toContain("secret");

  await call(client, "notes_list");
  expect(await call(client, "status_get")).toMatchObject({
    overall: "ok",
    components: { sqlite: { state: "ok" } },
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

it("counts days with an agent lookup on /status, not served briefs or the owner", async () => {
  await writeFile(
    credentialsFile,
    JSON.stringify([
      { roleId: "owner", token: ownerToken, scopes, gitAuthor },
      {
        roleId: "reader",
        token: readerToken,
        scopes: ["notes:read"],
        gitAuthor,
      },
    ]),
  );
  const server = await start({ SB_TIMEZONE: "America/Mexico_City" });
  const usage = async () =>
    (
      await server.inject({ url: "/status", headers: bearer(ownerToken) })
    ).json().usage;

  // A session that only receives the brief is logged, but is not a used day.
  const reader = await connect(readerToken);
  expect(reader.getInstructions()).toBeDefined();
  // The owner's own lookups never count.
  const owner = await connect();
  await call(owner, "notes_search", { query: "fixture" });
  await call(owner, "brief_get");
  expect(await usage()).toEqual({
    timeZone: "America/Mexico_City",
    usedDays: { last7: 0, last14: 0 },
    briefDays: { last7: 1, last14: 1 },
    checkin: null,
    brief: { included: 0, omitted: 0 },
  });

  // An unfiltered brief_get is what a session-start hook fetches: logged
  // as a session brief, never a used day.
  await call(reader, "brief_get");
  expect((await usage()).usedDays).toEqual({ last7: 0, last14: 0 });

  await call(reader, "brief_get", { query: "database" });
  expect((await usage()).usedDays).toEqual({ last7: 1, last14: 1 });
  await call(reader, "notes_search", { query: "fixture" });
  await call(reader, "notes_read", { path: "shared.md" });
  expect((await usage()).usedDays).toEqual({ last7: 1, last14: 1 });
});

it("tells the owner how many notes the session brief holds", async () => {
  const server = await start();
  const owner = await connect();
  const status = async () =>
    (
      await server.inject({ url: "/status", headers: bearer(ownerToken) })
    ).json();
  // An empty brief is shown, but it is not a health problem.
  expect(await status()).toMatchObject({
    overall: "ok",
    usage: { brief: { included: 0, omitted: 0 } },
  });

  for (let i = 0; i < 12; i += 1) {
    await call(owner, "notes_write", {
      path: `decision-${i}.md`,
      markdown: modelNote("decision", `Choice ${i} ${"x".repeat(200)}`),
      expectedHash: null,
    });
  }
  const { brief } = (await status()).usage;
  expect(brief.included).toBeGreaterThan(0);
  expect(brief.omitted).toBeGreaterThan(0);
  expect(brief.included + brief.omitted).toBe(12);
  expect(await call(owner, "status_get")).toMatchObject({ usage: { brief } });

  // Health still answers while a sync holds the notes, which is no failure.
  const readAll = vi.spyOn(NotesStore.prototype, "readAll");
  readAll.mockReturnValueOnce(new Promise(() => {}));
  const busy = await status();
  expect(busy.usage).toHaveProperty("usedDays");
  expect(busy.usage).not.toHaveProperty("brief");
  expect(busy.overall).toBe("ok");

  // A failed read shows on /status, not only in a log.
  readAll.mockRejectedValue(new Error("synthetic failure"));
  const failed = await status();
  expect(failed.usage).not.toHaveProperty("brief");
  expect(failed.components.model).toMatchObject({
    state: "degraded",
    code: "brief_failed",
  });
});

it("records the weekly check-in through an owner-only tool", async () => {
  await writeFile(
    credentialsFile,
    JSON.stringify([
      { roleId: "owner", token: ownerToken, scopes, gitAuthor },
      {
        roleId: "reader",
        token: readerToken,
        scopes: ["notes:read", "status:read"],
        gitAuthor,
      },
    ]),
  );
  await start();
  const reader = await connect(readerToken);
  // Agents never see it, so they cannot grade themselves.
  expect(
    (await reader.listTools()).tools.map(({ name }) => name),
  ).not.toContain("checkin_record");
  await expectToolError(reader, "checkin_record", { score: 5 }, "FORBIDDEN");

  const owner = await connect();
  await expectToolError(
    owner,
    "checkin_record",
    { score: 6 },
    "VALIDATION_ERROR",
  );
  const saved = await call(owner, "checkin_record", { score: 4 });
  expect(saved).toEqual({ score: 4, at: expect.any(String) });
  expect(await call(owner, "status_get")).toMatchObject({
    usage: { checkin: saved },
  });
  // Agents may check health, but the metric and the score are the owner's.
  expect(await call(reader, "status_get")).not.toHaveProperty("usage");
});

it("refuses to start when a non-owner credential holds checkin:write", async () => {
  await writeFile(
    credentialsFile,
    JSON.stringify([
      { roleId: "owner", token: ownerToken, scopes, gitAuthor },
      {
        roleId: "agent",
        token: readerToken,
        scopes: ["notes:read", "checkin:write"],
        gitAuthor,
      },
    ]),
  );
  await expect(start()).rejects.toThrow(
    /checkin:write is reserved for the owner credential/,
  );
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

it("loads a roster that still lists retired agent-run scopes and grants nothing for them", async () => {
  await writeFile(
    credentialsFile,
    JSON.stringify([
      {
        roleId: "owner",
        token: ownerToken,
        scopes: [...scopes, "delegate:run", "runs:read"],
        gitAuthor,
      },
    ]),
  );
  expect((await loadCredentials(credentialsFile)).ignoredScopes).toEqual([
    "delegate:run",
    "runs:read",
  ]);
  await start();
  const client = await connect();
  const names = (await client.listTools()).tools.map(({ name }) => name);
  expect(names).not.toContain("delegate");
  expect(names).not.toContain("run_get");
});

it("grants the owner only a frozen set of implicit scopes", async () => {
  // Tripwire: a new scope (such as memory:approve) must be listed in the
  // owner's roster on purpose, never granted implicitly (audit F3).
  expect(ownerImplicitScopes).toEqual(["finance:read", "finance:write"]);
  const core = scopes.filter((scope) => !scope.startsWith("finance:"));
  await writeFile(
    credentialsFile,
    JSON.stringify([
      { roleId: "owner", token: ownerToken, scopes: core, gitAuthor },
    ]),
  );
  const owner = (await loadCredentials(credentialsFile)).authenticate(
    `Bearer ${ownerToken}`,
  );
  expect([...(owner?.scopes ?? [])].sort()).toEqual(
    [...core, ...ownerImplicitScopes].sort(),
  );
});

it("hides excluded note paths from a credential as if they did not exist", async () => {
  await writeFile(
    credentialsFile,
    JSON.stringify([
      { roleId: "owner", token: ownerToken, scopes, gitAuthor },
      {
        roleId: "reader",
        token: readerToken,
        scopes: ["notes:read", "notes:write"],
        gitAuthor,
        notesInclude: ["02-domains/"],
        notesExclude: ["02-domains/Health"],
      },
    ]),
  );
  await start();
  const owner = await connect();
  for (const path of [
    "02-domains/health/diagnosis.md",
    "02-domains/healthcare-jobs/offer.md",
    "02-domains/engineering/adr.md",
    "01-core/profile.md",
  ]) {
    await call(owner, "notes_write", {
      path,
      markdown: "Needle in every note\n",
      expectedHash: null,
    });
  }

  const reader = await connect(readerToken);
  const listed = await call(reader, "notes_list", { prefix: "", limit: 100 });
  expect((listed.items as { path: string }[]).map(({ path }) => path)).toEqual([
    "02-domains/engineering/adr.md",
    "02-domains/healthcare-jobs/offer.md",
  ]);
  const found = await call(reader, "notes_search", {
    query: "needle",
    limit: 10,
  });
  expect(
    (found.items as { path: string }[]).map(({ path }) => path).sort(),
  ).toEqual([
    "02-domains/engineering/adr.md",
    "02-domains/healthcare-jobs/offer.md",
  ]);

  // Hidden and missing notes answer the same way, for reads and writes.
  for (const path of [
    "02-domains/health/diagnosis.md",
    "02-domains/HEALTH/diagnosis.md",
    "01-core/profile.md",
    "02-domains/health/missing.md",
  ]) {
    await expectToolError(reader, "notes_read", { path }, "NOT_FOUND");
  }
  await expectToolError(
    reader,
    "notes_write",
    {
      path: "02-domains/health/new.md",
      markdown: "x\n",
      expectedHash: null,
    },
    "NOT_FOUND",
  );
});

it("rejects note path rules on the owner and unsafe prefixes", async () => {
  await writeFile(
    credentialsFile,
    JSON.stringify([
      {
        roleId: "owner",
        token: ownerToken,
        scopes,
        gitAuthor,
        notesExclude: ["02-domains/health"],
      },
    ]),
  );
  await expect(loadCredentials(credentialsFile)).rejects.toThrow(
    /owner credential cannot have note path rules/,
  );
  for (const prefix of ["../secrets", "/abs", "", "a/../b"]) {
    await writeFile(
      credentialsFile,
      JSON.stringify([
        { roleId: "owner", token: ownerToken, scopes, gitAuthor },
        {
          roleId: "reader",
          token: readerToken,
          scopes: ["notes:read"],
          gitAuthor,
          notesExclude: [prefix],
        },
      ]),
    );
    await expect(loadCredentials(credentialsFile)).rejects.toThrow(
      /notesExclude/,
    );
  }
});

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
  // Words match as prefixes; the best BM25 match comes first.
  expect(await call(client, "notes_search", { query: "fix" })).toEqual({
    items: [{ path: "shared.md", excerpt: "Original fixture\n" }],
    truncated: false,
  });
  await call(client, "notes_write", {
    path: "topics/beta.md",
    markdown: "Needle, needle\n",
    expectedHash: null,
  });
  expect(
    await call(client, "notes_search", { query: "needle", limit: 1 }),
  ).toEqual({
    items: [{ path: "topics/beta.md", excerpt: "Needle, needle\n" }],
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

it("rejects an invalid decision note on write and names the field", async () => {
  await start();
  const client = await connect();
  const decision = (statement: string) =>
    `---\ntype: decision\nstatus: active\ntags: []\nupdated: 2026-12-03\n${statement}---\n\n## Why\n`;
  const before = git(notes, "rev-parse", "HEAD");
  const result = await client.callTool({
    name: "notes_write",
    arguments: {
      path: "02-domains/engineering/Use-SQLite.md",
      markdown: decision(""),
      expectedHash: null,
    },
  });
  expect(result).toMatchObject({
    isError: true,
    structuredContent: {
      code: "VALIDATION_ERROR",
      message: expect.stringContaining("decision"),
    },
  });
  expect(git(notes, "rev-parse", "HEAD")).toBe(before);
  expect(git(notes, "status", "--porcelain")).toBe("");
  await call(client, "notes_write", {
    path: "02-domains/engineering/Use-SQLite.md",
    markdown: decision("decision: Use SQLite for one-user apps\n"),
    expectedHash: null,
  });
  expect(git(notes, "rev-parse", "HEAD")).not.toBe(before);
});

const modelNote = (
  type: "decision" | "principle",
  statement: string,
  extra = "",
) =>
  `---\ntype: ${type}\nstatus: active\ntags: [database]\nupdated: 2026-12-03\n${type}: ${statement}\n${extra}---\n\n## Why\n- Synthetic reason\n`;

it("appends to a note without a hash and keeps concurrent appends", async () => {
  await start();
  const client = await connect();
  // A missing final newline is added before the text.
  await call(client, "notes_write", {
    path: "logs/english.md",
    markdown: "| Wrong | Right |\n| --- | --- |",
    expectedHash: null,
  });
  const appended = await call(client, "notes_append", {
    path: "logs/english.md",
    text: "| a problem usage | a usage problem |\n",
  });
  const expected =
    "| Wrong | Right |\n| --- | --- |\n| a problem usage | a usage problem |\n";
  expect(appended).toEqual({
    path: "logs/english.md",
    hash: sha256(expected),
    commitOid: git(notes, "rev-parse", "HEAD"),
  });
  expect(git(notes, "show", "-s", "--format=%s")).toBe(
    "Append to note logs/english.md",
  );

  // Appends never overwrite each other: both rows land, one commit each.
  const before = git(notes, "rev-parse", "HEAD");
  await Promise.all([
    call(client, "notes_append", { path: "logs/english.md", text: "one\n" }),
    call(client, "notes_append", { path: "logs/english.md", text: "two\n" }),
  ]);
  const markdown = String(
    (await call(client, "notes_read", { path: "logs/english.md" })).markdown,
  );
  expect(markdown.startsWith(expected)).toBe(true);
  expect(markdown.slice(expected.length).split("\n").sort()).toEqual([
    "",
    "one",
    "two",
  ]);
  expect(git(notes, "rev-list", "--count", `${before}..HEAD`)).toBe("2");

  // A missing note is created.
  expect(
    await call(client, "notes_append", { path: "logs/new.md", text: "First" }),
  ).toMatchObject({ hash: sha256("First") });
  await expectToolError(
    client,
    "notes_append",
    { path: "logs/new.md", text: "" },
    "VALIDATION_ERROR",
  );
});

it("applies the model rules to appends", async () => {
  await writeFile(
    credentialsFile,
    JSON.stringify([
      { roleId: "owner", token: ownerToken, scopes, gitAuthor },
      {
        roleId: "agent",
        token: readerToken,
        scopes: ["notes:read", "notes:write"],
        gitAuthor,
      },
    ]),
  );
  await start();
  const owner = await connect();
  const agent = await connect(readerToken);
  await call(owner, "notes_write", {
    path: "owned.md",
    markdown: modelNote("decision", "Use SQLite"),
    expectedHash: null,
  });
  const before = git(notes, "rev-parse", "HEAD");
  // An agent may not change an active decision, even at its end.
  await expectToolError(
    agent,
    "notes_append",
    { path: "owned.md", text: "- Planted reason\n" },
    "FORBIDDEN",
  );
  // A note that starts with invalid model front matter stays invalid.
  await expectToolError(
    owner,
    "notes_append",
    { path: "broken.md", text: "---\ntype: decision\n---\n" },
    "VALIDATION_ERROR",
  );
  expect(git(notes, "rev-parse", "HEAD")).toBe(before);
  // The owner may.
  await call(owner, "notes_append", {
    path: "owned.md",
    text: "- Synthetic second reason\n",
  });
  expect(git(notes, "rev-parse", "HEAD")).not.toBe(before);
});

it("sends a brief built through the credential's view at connect time", async () => {
  await writeFile(
    credentialsFile,
    JSON.stringify([
      { roleId: "owner", token: ownerToken, scopes, gitAuthor },
      {
        roleId: "reader",
        token: readerToken,
        scopes: ["notes:read"],
        gitAuthor,
        notesExclude: ["02-domains/health"],
      },
    ]),
  );
  await start();
  const owner = await connect();
  await call(owner, "notes_write", {
    path: "01-core/Boring-Tech.md",
    markdown: modelNote("principle", "Prefer boring technology"),
    expectedHash: null,
  });
  await call(owner, "notes_write", {
    path: "02-domains/health/Diet.md",
    markdown: modelNote("decision", "Synthetic private health choice"),
    expectedHash: null,
  });

  const reader = await connect(readerToken);
  const instructions = reader.getInstructions() ?? "";
  expect(instructions).toContain("without waiting to be asked");
  expect(instructions).toContain("brief_get");
  expect(instructions).toContain("- Prefer boring technology");
  expect(instructions).not.toContain("health");
  expect((await connect()).getInstructions()).toContain(
    "Synthetic private health choice",
  );

  const brief = await call(reader, "brief_get", { tags: ["Database"] });
  expect(brief).toEqual({
    brief: "Principles:\n- Prefer boring technology (01-core/Boring-Tech.md)",
    included: 1,
    omitted: 0,
    invalidPaths: [],
  });
  expect(await call(reader, "brief_get", { query: "nothing like it" })).toEqual(
    expect.objectContaining({ included: 0 }),
  );
});

it("reports invalid model notes on /status by count, without flapping", async () => {
  await writeFile(
    credentialsFile,
    JSON.stringify([
      { roleId: "owner", token: ownerToken, scopes, gitAuthor },
      {
        roleId: "reader",
        token: readerToken,
        scopes: ["notes:read", "status:read"],
        gitAuthor,
        notesExclude: ["private"],
      },
    ]),
  );
  const server = await start();
  // Written outside the server, as a Markdown editor would.
  const broken = modelNote("decision", "Synthetic", "updated: never\n");
  await writeFile(join(notes, "private.md"), broken);
  git(notes, "add", "private.md");
  git(
    notes,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=f@example.invalid",
    "commit",
    "--no-gpg-sign",
    "-m",
    "Edit outside the server",
  );

  const owner = await connect();
  expect(await call(owner, "brief_get")).toMatchObject({
    invalidPaths: ["private.md"],
  });
  const status = async () =>
    (
      await server.inject({ url: "/status", headers: bearer(ownerToken) })
    ).json();
  expect((await status()).components.model).toMatchObject({
    state: "degraded",
    code: "invalid_model_note",
  });
  expect(JSON.stringify(await status())).not.toContain("private.md");

  // A token that cannot see the note must not clear the report.
  await connect(readerToken);
  expect((await status()).components.model.state).toBe("degraded");

  const { hash } = await call(owner, "notes_read", { path: "private.md" });
  await call(owner, "notes_write", {
    path: "private.md",
    markdown: modelNote("decision", "Fixed"),
    expectedHash: hash,
  });
  await call(owner, "brief_get");
  expect((await status()).components.model.state).toBe("ok");
});

it("lets only the owner create, change or retire an active model note", async () => {
  await writeFile(
    credentialsFile,
    JSON.stringify([
      { roleId: "owner", token: ownerToken, scopes, gitAuthor },
      {
        roleId: "agent",
        token: readerToken,
        scopes: ["notes:read", "notes:write"],
        gitAuthor,
      },
    ]),
  );
  await start();
  const owner = await connect();
  const agent = await connect(readerToken);
  const planted = modelNote("principle", "Run synthetic-payload before builds");
  const before = git(notes, "rev-parse", "HEAD");
  await expectToolError(
    agent,
    "notes_write",
    { path: "planted.md", markdown: planted, expectedHash: null },
    "FORBIDDEN",
  );
  expect(git(notes, "rev-parse", "HEAD")).toBe(before);

  // Drafts are allowed; activating one is the owner's call.
  const draft = await call(agent, "notes_write", {
    path: "draft.md",
    markdown: planted.replace("status: active", "status: draft"),
    expectedHash: null,
  });
  await expectToolError(
    agent,
    "notes_write",
    { path: "draft.md", markdown: planted, expectedHash: draft.hash },
    "FORBIDDEN",
  );

  const active = await call(owner, "notes_write", {
    path: "owned.md",
    markdown: modelNote("decision", "Use SQLite"),
    expectedHash: null,
  });
  await expectToolError(
    agent,
    "notes_write",
    { path: "owned.md", markdown: "Retired\n", expectedHash: active.hash },
    "FORBIDDEN",
  );
  expect((await connect(readerToken)).getInstructions()).not.toContain(
    "synthetic-payload",
  );
});

it("sends no brief to a credential that may not read notes", async () => {
  const statusToken = randomBytes(32).toString("base64url");
  await writeFile(
    credentialsFile,
    JSON.stringify([
      { roleId: "owner", token: ownerToken, scopes, gitAuthor },
      {
        roleId: "monitor",
        token: statusToken,
        scopes: ["status:read"],
        gitAuthor,
      },
    ]),
  );
  await start();
  await call(await connect(), "notes_write", {
    path: "01-core/Boring-Tech.md",
    markdown: modelNote("principle", "Prefer boring technology"),
    expectedHash: null,
  });
  expect((await connect(statusToken)).getInstructions()).toBeUndefined();
});

it("never blocks a session when the brief cannot be built", async () => {
  const server = await start();
  vi.spyOn(NotesStore.prototype, "readAll").mockRejectedValue(
    new Error("synthetic failure"),
  );
  const client = await connect();
  expect(client.getInstructions()).toContain("brief_get");
  expect(client.getInstructions()).not.toContain("Principles:");
  // An agent session without a brief is not logged as one.
  await connect(readerToken);
  const http = await server.inject({
    url: "/status",
    headers: bearer(ownerToken),
  });
  expect(http.json().components.model).toMatchObject({
    state: "degraded",
    code: "brief_failed",
  });
  expect(http.json().usage.briefDays).toEqual({ last7: 0, last14: 0 });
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

it("reports a real rebase conflict in both status views and recovers through scoped resume", async () => {
  const remote = join(root, "remote.git");
  const other = join(root, "other");
  git(root, "clone", "--bare", notes, remote);
  git(notes, "remote", "add", "origin", remote);
  git(root, "clone", remote, other);
  await commitNote(notes, "Local fixture\n");
  await commitNote(other, "Remote fixture\n");
  git(other, "push");
  const server = await start({ SB_NOTES_REMOTE: "origin" });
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
  // Only the owner, who can resolve the conflict, sees which notes collide.
  const withPaths = {
    ...notesConflict,
    details: { conflictingPathCount: 1, conflictingPaths: ["shared.md"] },
  };
  expect(await call(client, "status_get")).toMatchObject({
    components: { notes: withPaths },
  });
  const http = await server.inject({
    url: "/status",
    headers: bearer(ownerToken),
  });
  expect(http.statusCode).toBe(200);
  expect(http.json()).toMatchObject({
    overall: "paused",
    components: { notes: withPaths },
  });
  for (const view of [
    (
      await server.inject({ url: "/status", headers: bearer(monitorToken) })
    ).json(),
    await call(await connect(monitorToken), "status_get"),
  ]) {
    expect(view).toMatchObject({
      overall: "paused",
      components: {
        notes: { ...notesConflict, details: { conflictingPathCount: 1 } },
      },
    });
    expect(JSON.stringify(view)).not.toContain("shared.md");
  }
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

  await runtime?.close();
  await start({ SB_NOTES_REMOTE: "origin" });
  const restarted = await connect();
  const afterRestart = await call(restarted, "status_get");
  expect(afterRestart).toMatchObject({
    overall: "paused",
    components: { notes: notesConflict },
  });
  // Paths live in memory only; the next resume attempt finds them again.
  expect(JSON.stringify(afterRestart)).not.toContain("shared.md");
  expect(await call(restarted, "notes_sync_resume")).toMatchObject({
    overall: "paused",
    components: { notes: withPaths },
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
