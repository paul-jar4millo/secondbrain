import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { createFinanceTools } from "../../src/mcp/finance.js";
import { createTools } from "../../src/mcp/tools.js";
import type { Database } from "../../src/server/data/db.js";

it("documents every MCP tool with its scope in docs/mcp.md", () => {
  const db = {} as Database;
  const tools = new Map([
    ...createTools({ db, notes: undefined, getStatus: () => ({}) as never }),
    ...createFinanceTools(db),
  ]);
  const code = [...tools].map(([name, { scope }]) => `${name} ${scope}`).sort();

  const doc = readFileSync("docs/mcp.md", "utf8");
  const table = doc.slice(
    doc.indexOf("<!-- tools:start -->"),
    doc.indexOf("<!-- tools:end -->"),
  );
  const documented = [
    ...table.matchAll(/^\| `([a-z_]+)` \| `([a-z]+:[a-z]+)` \|/gm),
  ]
    .map(([, name, scope]) => `${name} ${scope}`)
    .sort();

  expect(documented).toEqual(code);
});
