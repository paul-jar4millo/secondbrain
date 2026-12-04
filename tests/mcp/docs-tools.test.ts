import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { builtInModules, moduleTools } from "../../src/modules/index.js";
import type { Database } from "../../src/server/data/db.js";

it("documents every MCP tool with its scope in docs/mcp.md", () => {
  const db = {} as Database;
  const tools = moduleTools(builtInModules, {
    db,
    notes: undefined,
    getStatus: () => ({}) as never,
  });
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
