import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { VERSION } from "./index.js";

describe("secondbrain-mcp", () => {
  it("exports the version declared in package.json", () => {
    const pkg = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { version: string };
    expect(VERSION).toBe(pkg.version);
  });

  it("ships the plugin with the package version", () => {
    const read = (path: string) =>
      JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8")) as {
        version: string;
      };
    expect(read("../.claude-plugin/plugin.json").version).toBe(
      read("../package.json").version,
    );
  });
});
