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

it("shows how full the session brief is", () => {
  const status = (brief?: Record<string, unknown>) =>
    formatResult("status_get", {
      overall: "ok",
      components: {},
      usage: { timeZone: "UTC", checkin: null, ...(brief && { brief }) },
    });
  expect(status({ included: 0, omitted: 0 })).toContain("EMPTY: agents start");
  expect(status({ included: 1, omitted: 0 })).toMatch(/brief: +1 note$/m);
  expect(status({ included: 10, omitted: 2 })).toMatch(
    /brief: +10 notes, 2 left out \(no room\)$/m,
  );
  // A server older than 0.1.5 does not report it.
  expect(status()).not.toContain("Session brief:");
});
