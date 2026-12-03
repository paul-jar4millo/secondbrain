import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Credential } from "./auth/credentials.js";
import { type Database, openDatabase } from "./data/db.js";
import type { UsageKind } from "./data/schema/usage.js";
import { canonicalTimeZone } from "./timezone.js";
import { recordCheckin, usageRecorder, usageSummary } from "./usage.js";

let directory: string;
let db: Database;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "secondbrain-usage-"));
  db = openDatabase(join(directory, "test.sqlite"));
});

afterEach(() => {
  db.$client.close();
  rmSync(directory, { recursive: true, force: true });
});

const role = (roleId: string) =>
  ({
    roleId,
    scopes: new Set(),
    notesVisible: () => true,
  }) as unknown as Credential;
const agent = role("coding");
const now = Date.parse("2026-12-10T12:00:00Z");

function log(kind: UsageKind, iso: string, credential = agent) {
  usageRecorder(
    db,
    (error) => {
      throw error;
    },
    () => Date.parse(iso),
  ).record(kind, credential);
}

it("counts a day with an agent lookup once, in 7- and 14-day windows", () => {
  log("notes_search", "2026-12-10T09:00:00Z");
  log("notes_read", "2026-12-10T10:00:00Z");
  log("brief_get", "2026-12-05T10:00:00Z");
  log("notes_read", "2026-11-30T10:00:00Z"); // 11 days ago
  log("notes_read", "2026-11-20T10:00:00Z"); // outside both windows
  expect(usageSummary(db, { timeZone: "UTC", now })).toMatchObject({
    usedDays: { last7: 2, last14: 3 },
  });
});

it("logs a served brief but never counts it as a used day", () => {
  log("session_brief", "2026-12-10T09:00:00Z");
  log("session_brief", "2026-12-09T09:00:00Z");
  log("notes_search", "2026-12-09T10:00:00Z");
  expect(usageSummary(db, { timeZone: "UTC", now })).toMatchObject({
    usedDays: { last7: 1, last14: 1 },
    briefDays: { last7: 2, last14: 2 },
  });
});

it("counts days in the configured time zone", () => {
  // 02:00 UTC on Dec 4 is 20:00 on Dec 3 in Mexico City: outside the last
  // 7 local days (Dec 4 to Dec 10) there, inside them in UTC.
  log("notes_search", "2026-12-04T02:00:00Z");
  expect(usageSummary(db, { timeZone: "UTC", now }).usedDays).toEqual({
    last7: 1,
    last14: 1,
  });
  expect(
    usageSummary(db, { timeZone: "America/Mexico_City", now }).usedDays,
  ).toEqual({ last7: 0, last14: 1 });
});

it("keeps a half-hour offset zone on the right day", () => {
  // The last 7 days in Kolkata (UTC+05:30) are Dec 4 to Dec 10. 18:40 UTC
  // on Dec 3 is 00:10 on Dec 4 there, just inside the window; grouping by
  // the hour (18:00 UTC, 23:30 local) would move it to Dec 3, outside.
  log("notes_search", "2026-12-03T18:40:00Z");
  expect(
    usageSummary(db, { timeZone: "Asia/Kolkata", now }).usedDays.last7,
  ).toBe(1);
  expect(usageSummary(db, { timeZone: "UTC", now }).usedDays.last7).toBe(0);
});

it("records nothing for the owner and never throws from the recorder", () => {
  log("notes_search", "2026-12-10T09:00:00Z", role("owner"));
  expect(usageSummary(db, { timeZone: "UTC", now }).usedDays.last14).toBe(0);

  const onError = vi.fn();
  db.$client.exec("DROP TABLE usage_events");
  expect(() =>
    usageRecorder(db, onError).record("notes_read", agent),
  ).not.toThrow();
  expect(onError).toHaveBeenCalledOnce();
});

it("stores no query, path or result, only kind, role and time", () => {
  const columns = db.$client
    .prepare("SELECT name FROM pragma_table_info('usage_events')")
    .all()
    .map((row) => (row as { name: string }).name);
  expect(columns.sort()).toEqual(["at", "id", "kind", "role_id"]);
});

it("returns the latest weekly score and rejects one outside 1 to 5", () => {
  expect(usageSummary(db, { timeZone: "UTC", now }).checkin).toBeNull();
  recordCheckin(db, 3, Date.parse("2026-12-01T10:00:00Z"));
  expect(recordCheckin(db, 4, Date.parse("2026-12-08T10:00:00Z"))).toEqual({
    score: 4,
    at: "2026-12-08T10:00:00.000Z",
  });
  expect(usageSummary(db, { timeZone: "UTC", now }).checkin).toEqual({
    score: 4,
    at: "2026-12-08T10:00:00.000Z",
  });
  expect(() => recordCheckin(db, 6)).toThrow(/CHECK constraint/);
});

it("canonicalizes time zone names and rejects unknown ones", () => {
  expect(canonicalTimeZone("america/mexico_city")).toBe("America/Mexico_City");
  expect(() => canonicalTimeZone("Mars/Olympus")).toThrow(RangeError);
});
