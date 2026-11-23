import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, expect, it } from "vitest";
import { scopes } from "../../src/server/auth/credentials.js";
import { loadConfig } from "../../src/server/config.js";
import { buildServer } from "../../src/server/runtime.js";

const gitAuthor = { name: "Synthetic Agent", email: "agent@example.invalid" };
const ownerToken = randomBytes(32).toString("base64url");
const readerToken = randomBytes(32).toString("base64url");
const notesToken = randomBytes(32).toString("base64url");
const financeTools = [
  "finance_accounts",
  "finance_create_account",
  "finance_close_account",
  "finance_movements",
  "finance_record_movement",
];

let root: string;
let app: Awaited<ReturnType<typeof buildServer>> | undefined;
let url: URL;
const clients: Client[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "secondbrain-finance-mcp-"));
  const notes = join(root, "notes");
  execFileSync("git", ["init", "-b", "main", notes], { stdio: "ignore" });
  const credentialsFile = join(root, "credentials.json");
  await writeFile(
    credentialsFile,
    JSON.stringify([
      { roleId: "owner", token: ownerToken, scopes, gitAuthor },
      {
        roleId: "finance-reader",
        token: readerToken,
        scopes: ["finance:read"],
        gitAuthor,
      },
      {
        roleId: "notes-reader",
        token: notesToken,
        scopes: ["notes:read"],
        gitAuthor,
      },
    ]),
  );
  app = await buildServer(
    loadConfig({
      SB_DATA_DIR: join(root, "data"),
      SB_NOTES_DIR: notes,
      SB_CREDENTIALS_FILE: credentialsFile,
      SB_LOG_LEVEL: "silent",
    }),
  );
  url = new URL(await app.listen({ host: "127.0.0.1", port: 0 }));
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await app?.close();
  app = undefined;
  await rm(root, { recursive: true, force: true });
});

async function connect(token: string) {
  const client = new Client({ name: "finance-test", version: "1" });
  clients.push(client);
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", url), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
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
  return result.structuredContent as Record<string, unknown>;
}

async function callError(
  client: Client,
  name: string,
  args: Record<string, unknown>,
) {
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError).toBe(true);
  return (result.structuredContent as { code: string }).code;
}

it("round-trips every finance tool for the owner", async () => {
  const owner = await connect(ownerToken);
  const names = (await owner.listTools()).tools.map(({ name }) => name);
  expect(names).toEqual(expect.arrayContaining(financeTools));

  const cash = await call(owner, "finance_create_account", {
    key: "cash",
    name: "Cash",
    kind: "asset",
    currency: "EUR",
  });
  expect(cash).toMatchObject({ id: 1, kind: "asset", closedAt: null });
  const equity = await call(owner, "finance_create_account", {
    key: "equity",
    name: "Equity",
    kind: "equity",
    currency: "EUR",
  });
  const opening = {
    key: "opening",
    kind: "opening",
    debitAccountId: cash.id,
    creditAccountId: equity.id,
    currency: "EUR",
    amountMinor: "12345",
    effectiveOn: "2026-01-01",
    memo: "Synthetic opening",
  };
  const movement = await call(owner, "finance_record_movement", opening);
  expect(movement).toMatchObject({
    id: 1,
    amountMinor: "12345",
    memo: "Synthetic opening",
    reversesId: null,
  });
  expect(await call(owner, "finance_record_movement", opening)).toEqual(
    movement,
  );
  expect(
    await callError(owner, "finance_record_movement", {
      ...opening,
      amountMinor: "12345.6",
    }),
  ).toBe("VALIDATION_ERROR");
  expect(
    await callError(owner, "finance_record_movement", {
      ...opening,
      amountMinor: "1",
    }),
  ).toBe("CONFLICT");
  const reversal = await call(owner, "finance_record_movement", {
    key: "undo",
    kind: "reversal",
    reversesId: movement.id,
    effectiveOn: "2026-02-01",
  });
  expect(reversal).toMatchObject({ reversesId: 1, debitAccountId: equity.id });

  expect(
    await call(owner, "finance_accounts", { asOf: "2026-01-31" }),
  ).toMatchObject({
    items: [
      { name: "Cash", balanceMinor: "12345" },
      { name: "Equity", balanceMinor: "12345" },
    ],
    nextCursor: null,
  });
  expect(await call(owner, "finance_accounts")).toMatchObject({
    items: [{ balanceMinor: "0" }, { balanceMinor: "0" }],
  });
  expect(
    await call(owner, "finance_movements", {
      accountId: cash.id,
      from: "2026-01-15",
    }),
  ).toMatchObject({ items: [{ id: reversal.id }], nextCursor: null });

  const closed = await call(owner, "finance_close_account", {
    key: "close-cash",
    accountId: cash.id,
  });
  expect(closed.closedAt).toEqual(expect.any(Number));
  expect(
    await callError(owner, "finance_record_movement", {
      ...opening,
      key: "late",
    }),
  ).toBe("CONFLICT");
});

it("lists and enforces finance scopes per credential", async () => {
  const owner = await connect(ownerToken);
  await call(owner, "finance_create_account", {
    key: "cash",
    name: "Cash",
    kind: "asset",
    currency: "EUR",
  });
  const reader = await connect(readerToken);
  expect((await reader.listTools()).tools.map(({ name }) => name)).toEqual([
    "finance_accounts",
    "finance_movements",
  ]);
  expect(await call(reader, "finance_accounts")).toMatchObject({
    items: [{ name: "Cash" }],
  });
  expect(await call(reader, "finance_movements")).toEqual({
    items: [],
    nextCursor: null,
  });
  for (const [name, args] of [
    ["finance_create_account", { key: "x", name: "X", kind: "asset" }],
    ["finance_close_account", { key: "x", accountId: 1 }],
    ["finance_record_movement", { key: "x" }],
  ] as const) {
    expect(await callError(reader, name, args)).toBe("FORBIDDEN");
  }

  const notesOnly = await connect(notesToken);
  const visible = (await notesOnly.listTools()).tools.map(({ name }) => name);
  expect(visible.filter((name) => name.startsWith("finance_"))).toEqual([]);
  for (const name of financeTools) {
    expect(await callError(notesOnly, name, {})).toBe("FORBIDDEN");
  }
});
