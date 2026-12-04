import { expect, it } from "vitest";
import { formatResult } from "../../src/cli/output.js";

const paused = {
  overall: "paused",
  version: "0.0.0",
  uptime: 1,
  components: {
    notes: {
      state: "paused",
      code: "conflict",
      since: "2026-12-04T00:00:00.000Z",
      message:
        "Notes sync stopped on a rebase conflict; resolve it, then resume",
      details: { conflictingPathCount: 2 },
    },
  },
};

it("lists conflicting notes in sb status only when the server sends them", () => {
  expect(formatResult("status_get", paused)).not.toContain("Conflicting");

  const owner = structuredClone(paused);
  Object.assign(owner.components.notes.details, {
    conflictingPaths: ["a.md", "evil\u001b[2J.md"],
  });
  const text = formatResult("status_get", owner);
  expect(text).toContain("Conflicting notes:\n- a.md\n- evil");
  // Paths come from the remote, so terminal controls are escaped.
  expect(text).not.toContain("\u001b");
});
