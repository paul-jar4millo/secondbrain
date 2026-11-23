import { describe, expect, it } from "vitest";
import { VERSION } from "./index.js";

describe("secondbrain-mcp", () => {
  it("exports the package version", () => {
    expect(VERSION).toBe("0.0.0");
  });
});
