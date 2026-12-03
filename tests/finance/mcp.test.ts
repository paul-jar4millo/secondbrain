import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";
import { loadConfig } from "../../src/server/config.js";
import { createServerRuntime } from "../../src/server/runtime.js";

const gitAuthor = { name: "Synthetic Agent", email: "agent@example.invalid" };
const ownerToken = randomBytes(32).toString("base64url");
const readerToken = randomBytes(32).toString("base64url");
const notesToken = randomBytes(32).toString("base64url");
const bookkeeperToken = randomBytes(32).toString("base64url");
const financeTools = [
  "finance_active_records",
  "finance_save_active_record",
  "finance_archive_active_record",
  "finance_settle_pending",
  "finance_accounts",
  "finance_create_account",
  "finance_close_account",
  "finance_movements",
  "finance_record_movement",
];

let root: string;
let app: Awaited<ReturnType<typeof createServerRuntime>> | undefined;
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
      {
        roleId: "owner",
        token: ownerToken,
        scopes: [
          "notes:read",
          "notes:write",
          "tasks:read",
          "tasks:write",
          "projects:read",
          "projects:write",
          "status:read",
          "notes:sync",
        ],
        gitAuthor,
      },
      {
        roleId: "finance-reader",
        token: readerToken,
        scopes: ["finance:read"],
        gitAuthor,
      },
      {
        roleId: "bookkeeper",
        token: bookkeeperToken,
        scopes: ["finance:read", "finance:write"],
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
  app = await createServerRuntime({
    config: loadConfig({
      SB_DATA_DIR: join(root, "data"),
      SB_NOTES_DIR: notes,
      SB_MCP_CREDENTIALS_FILE: credentialsFile,
      SB_LOG_LEVEL: "silent",
    }),
  });
  url = new URL(await app.app.listen({ host: "127.0.0.1", port: 0 }));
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

async function callErrorDetail(
  client: Client,
  name: string,
  args: Record<string, unknown>,
) {
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError).toBe(true);
  return result.structuredContent as { code: string; message: string };
}

async function callError(
  client: Client,
  name: string,
  args: Record<string, unknown>,
) {
  return (await callErrorDetail(client, name, args)).code;
}

it("round-trips every finance tool for the owner", async () => {
  const owner = await connect(ownerToken);
  const { tools } = await owner.listTools();
  const names = tools.map(({ name }) => name);
  expect(names).toEqual(expect.arrayContaining(financeTools));
  const recordTool = tools.find(
    ({ name }) => name === "finance_record_movement",
  );
  expect(recordTool?.inputSchema.properties?.amountMinor).toMatchObject({
    type: "string",
    pattern: "^[1-9][0-9]{0,18}$",
  });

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
    await callErrorDetail(owner, "finance_record_movement", {
      ...opening,
      amountMinor: "12345.6",
    }),
  ).toEqual({
    code: "VALIDATION_ERROR",
    message: "Invalid tool arguments or filters",
  });
  expect(
    await callErrorDetail(owner, "finance_record_movement", {
      ...opening,
      key: "bad-direction",
      kind: "payment",
    }),
  ).toEqual({
    code: "VALIDATION_ERROR",
    message: "A payment cannot debit asset and credit equity",
  });
  expect(
    await callErrorDetail(owner, "finance_record_movement", {
      ...opening,
      key: "same-account",
      creditAccountId: cash.id,
    }),
  ).toEqual({
    code: "VALIDATION_ERROR",
    message: "A movement needs two different accounts",
  });
  expect(
    await callErrorDetail(owner, "finance_record_movement", {
      key: "too-early",
      kind: "reversal",
      reversesId: movement.id,
      effectiveOn: "2025-12-31",
    }),
  ).toEqual({
    code: "VALIDATION_ERROR",
    message: "A reversal cannot take effect before the movement it reverses",
  });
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
    "finance_active_records",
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

it("edits and archives an installment plan through MCP", async () => {
  const owner = await connect(ownerToken);
  const record = {
    kind: "installment",
    label: "Laptop",
    months: 12,
    paid: 3,
    monthlyMinor: "500",
  };
  const initial = await call(owner, "finance_save_active_record", { record });
  const updated = await call(owner, "finance_save_active_record", {
    id: initial.id,
    expectedRevision: initial.revision,
    record: { ...record, paid: 4 },
  });
  expect(updated.record).toMatchObject({ paid: 4 });
  await call(owner, "finance_archive_active_record", {
    id: updated.id,
    expectedRevision: updated.revision,
  });
  expect((await call(owner, "finance_active_records")).items).toEqual([]);
});

it("records which credential made each finance write", async () => {
  const owner = await connect(ownerToken);
  const bookkeeper = await connect(bookkeeperToken);
  const account = (key: string, name: string, kind: string) => ({
    key,
    name,
    kind,
    currency: "EUR",
  });
  const cash = await call(
    bookkeeper,
    "finance_create_account",
    account("cash", "Cash", "asset"),
  );
  const food = await call(
    owner,
    "finance_create_account",
    account("food", "Food", "expense"),
  );
  expect(cash).not.toHaveProperty("createdByRole");
  await call(bookkeeper, "finance_record_movement", {
    key: "lunch",
    kind: "expense",
    debitAccountId: food.id,
    creditAccountId: cash.id,
    currency: "EUR",
    amountMinor: "1200",
    effectiveOn: "2026-01-02",
  });
  const pending = await call(owner, "finance_save_active_record", {
    record: {
      kind: "pending",
      label: "Dinner",
      movement: {
        kind: "expense",
        debitAccountId: food.id,
        creditAccountId: cash.id,
        currency: "EUR",
        amountMinor: "800",
        effectiveOn: "2026-01-03",
      },
    },
  });
  expect(pending).not.toHaveProperty("createdByRole");
  const settled = await call(bookkeeper, "finance_settle_pending", {
    id: pending.id,
    expectedRevision: pending.revision,
  });
  expect(settled).not.toHaveProperty("updatedByRole");
  await call(owner, "finance_create_account", account("old", "Old", "asset"));
  await call(bookkeeper, "finance_close_account", {
    key: "close-old",
    accountId: 3,
  });

  const db = new Database(join(root, "data", "secondbrain.sqlite"), {
    readonly: true,
  });
  try {
    expect(
      db
        .prepare(
          "SELECT name, created_by_role, closed_by_role FROM finance_accounts ORDER BY id",
        )
        .all(),
    ).toEqual([
      { name: "Cash", created_by_role: "bookkeeper", closed_by_role: null },
      { name: "Food", created_by_role: "owner", closed_by_role: null },
      { name: "Old", created_by_role: "owner", closed_by_role: "bookkeeper" },
    ]);
    expect(
      db
        .prepare(
          "SELECT memo, created_by_role FROM finance_movements ORDER BY id",
        )
        .all()
        .map((row) => (row as { created_by_role: string }).created_by_role),
    ).toEqual(["bookkeeper", "bookkeeper"]);
    expect(
      db
        .prepare(
          "SELECT created_by_role, updated_by_role FROM active_finance_records",
        )
        .get(),
    ).toEqual({ created_by_role: "owner", updated_by_role: "bookkeeper" });
  } finally {
    db.close();
  }
});
