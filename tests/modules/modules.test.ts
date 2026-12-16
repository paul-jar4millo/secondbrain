import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  builtInModules,
  disabledScopes,
  moduleIds,
} from "../../src/modules/index.js";
import { parseCredentials, scopes } from "../../src/server/auth/credentials.js";
import { ConfigError, loadConfig } from "../../src/server/config.js";
import type { Database } from "../../src/server/data/db.js";
import { createServerRuntime } from "../../src/server/runtime.js";

const gitAuthor = { name: "Synthetic Agent", email: "agent@example.invalid" };
const ownerScopes = [
  "notes:read",
  "notes:write",
  "tasks:read",
  "tasks:write",
  "projects:read",
  "projects:write",
  "status:read",
  "notes:sync",
];

describe("module catalog", () => {
  const context = {
    db: {} as Database,
    notes: undefined,
    getStatus: () => ({}) as never,
  };

  it("lists every module id once, with every scope in exactly one module", () => {
    expect(builtInModules.map(({ id }) => id).sort()).toEqual(
      [...moduleIds].sort(),
    );
    expect(builtInModules.flatMap((module) => module.scopes).sort()).toEqual(
      [...scopes].sort(),
    );
  });

  it("keeps each module's tools inside its own scopes", () => {
    for (const module of builtInModules) {
      const tools = module.tools(context);
      for (const [name, { scope }] of tools) {
        expect(module.scopes, `${module.id}: ${name}`).toContain(scope);
      }
    }
  });
});

describe("SB_MODULES", () => {
  it("enables every module when unset or blank", () => {
    expect(loadConfig({}).modules).toBeUndefined();
    expect(loadConfig({ SB_MODULES: " " }).modules).toBeUndefined();
  });

  it("always keeps the core on", () => {
    expect(loadConfig({ SB_MODULES: "finance" }).modules).toEqual([
      "notes",
      "status",
      "finance",
      "proposals",
    ]);
    expect(loadConfig({ SB_MODULES: " Tasks , notes,tasks" }).modules).toEqual([
      "notes",
      "tasks",
      "status",
      "proposals",
    ]);
  });

  it("fails startup on an unknown module id with a readable error", () => {
    const load = () => loadConfig({ SB_MODULES: "notes,fnance" });
    expect(load).toThrow(ConfigError);
    expect(load).toThrow(
      'SB_MODULES: unknown module "fnance"; known modules: notes, projects, tasks, status, finance, proposals',
    );
  });
});

describe("credentials with disabled modules", () => {
  const ownerToken = randomBytes(32).toString("base64url");
  const bookkeeperToken = randomBytes(32).toString("base64url");
  const roster = [
    {
      roleId: "owner",
      token: ownerToken,
      scopes: ["notes:read", "notes:write", "status:read", "notes:sync"],
      gitAuthor,
    },
    {
      roleId: "bookkeeper",
      token: bookkeeperToken,
      scopes: ["notes:read", "finance:read", "finance:write"],
      gitAuthor,
    },
  ];

  it("grants no scope of a disabled module and reports the ones listed", () => {
    const credentials = parseCredentials(roster, {
      disabledScopes: disabledScopes(["notes", "status"]),
    });
    const owner = credentials.authenticate(`Bearer ${ownerToken}`);
    const bookkeeper = credentials.authenticate(`Bearer ${bookkeeperToken}`);
    expect([...(owner?.scopes ?? [])].sort()).toEqual([
      "notes:read",
      "notes:sync",
      "notes:write",
      "status:read",
    ]);
    expect([...(bookkeeper?.scopes ?? [])]).toEqual(["notes:read"]);
    expect(credentials.disabledScopes).toEqual([
      "finance:read",
      "finance:write",
    ]);
  });

  it("still requires the scopes of enabled modules from the owner", () => {
    expect(() =>
      parseCredentials(roster, { disabledScopes: disabledScopes() }),
    ).toThrow("owner credential requires all core scopes");
  });
});

describe("a server with finance disabled", () => {
  let root: string | undefined;
  let runtime: Awaited<ReturnType<typeof createServerRuntime>> | undefined;
  const clients: Client[] = [];

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.close()));
    await runtime?.close();
    runtime = undefined;
    if (root) await rm(root, { recursive: true, force: true });
  });

  it("exposes no finance tools or scopes, even to a finance credential", async () => {
    root = await mkdtemp(join(tmpdir(), "secondbrain-modules-"));
    const ownerToken = randomBytes(32).toString("base64url");
    const bookkeeperToken = randomBytes(32).toString("base64url");
    const credentialsFile = join(root, "credentials.json");
    await writeFile(
      credentialsFile,
      JSON.stringify([
        {
          roleId: "owner",
          token: ownerToken,
          scopes: [...ownerScopes, "finance:read", "finance:write"],
          gitAuthor,
        },
        {
          roleId: "bookkeeper",
          token: bookkeeperToken,
          scopes: ["finance:read", "finance:write"],
          gitAuthor,
        },
      ]),
    );
    runtime = await createServerRuntime({
      config: loadConfig({
        SB_DATA_DIR: join(root, "data"),
        SB_MCP_CREDENTIALS_FILE: credentialsFile,
        SB_MODULES: "projects,tasks",
        SB_LOG_LEVEL: "silent",
      }),
    });
    const url = new URL(
      "/mcp",
      await runtime.app.listen({ host: "127.0.0.1", port: 0 }),
    );
    const connect = async (token: string) => {
      const client = new Client({ name: "modules-test", version: "1" });
      clients.push(client);
      await client.connect(
        new StreamableHTTPClientTransport(url, {
          requestInit: { headers: { authorization: `Bearer ${token}` } },
        }),
      );
      return client;
    };

    const owner = await connect(ownerToken);
    const names = (await owner.listTools()).tools.map(({ name }) => name);
    expect(names).toContain("tasks_list");
    expect(names.filter((name) => name.startsWith("finance_"))).toEqual([]);
    const call = await owner.callTool({
      name: "finance_accounts",
      arguments: {},
    });
    expect(call).toMatchObject({
      isError: true,
      structuredContent: { code: "NOT_FOUND" },
    });

    const bookkeeper = await connect(bookkeeperToken);
    expect((await bookkeeper.listTools()).tools).toEqual([]);
  });
});
