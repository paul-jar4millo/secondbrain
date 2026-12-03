import { desc, gte, sql } from "drizzle-orm";
import { z } from "zod";
import { type Credential, isOwner } from "./auth/credentials.js";
import type { Database } from "./data/db.js";
import {
  checkins,
  type UsageKind,
  usageEvents,
  usedDayKinds,
} from "./data/schema/usage.js";

const DAY_MS = 86_400_000;
/**
 * Every UTC offset in use is a multiple of 15 minutes, so events grouped in
 * 15-minute buckets never straddle a local midnight. Grouping keeps the
 * `/status` query bounded (at most 96 rows per day and kind group), however
 * busy the agents are; monitors poll that endpoint every minute.
 */
const BUCKET_MS = 15 * 60_000;

export interface UsageRecorder {
  /** Logs an agent's lookup. Never throws: a metric must not break a tool. */
  record(kind: UsageKind, credential: Credential): void;
}

/**
 * Records usage by agents only. The owner's own `sb` calls are skipped: the
 * metric asks whether agents use the memory, and counting the owner would
 * make it look better than it is.
 */
export function usageRecorder(
  db: Database,
  onError: (error: unknown) => void,
  now: () => number = Date.now,
): UsageRecorder {
  return {
    record(kind, credential) {
      if (isOwner(credential)) return;
      try {
        db.insert(usageEvents)
          .values({ kind, roleId: credential.roleId, at: now() })
          .run();
      } catch (error) {
        onError(error);
      }
    },
  };
}

export const checkinSchema = z.strictObject({
  score: z.int().min(1).max(5),
});

export function recordCheckin(db: Database, score: number, at = Date.now()) {
  const row = db.insert(checkins).values({ score, at }).returning().get();
  return { score: row.score, at: new Date(row.at).toISOString() };
}

/** Throws a RangeError for a name that is not an IANA time zone. */
export function canonicalTimeZone(timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone }).resolvedOptions()
    .timeZone;
}

function dayFormatter(timeZone: string) {
  // en-CA formats a date as YYYY-MM-DD.
  const format = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return (at: number) => format.format(at);
}

/** The `count` calendar days that end with `today`, newest first. */
function daysEndingOn(today: string, count: number): string[] {
  const start = Date.parse(`${today}T00:00:00Z`);
  return Array.from({ length: count }, (_, i) =>
    new Date(start - i * DAY_MS).toISOString().slice(0, 10),
  );
}

export interface UsageSummary {
  timeZone: string;
  /** Days with an agent lookup: search, read or brief_get. */
  usedDays: { last7: number; last14: number };
  /** Days with a session brief served; logged, never a used day. */
  briefDays: { last7: number; last14: number };
  checkin: { score: number; at: string } | null;
}

export function usageSummary(
  db: Database,
  { timeZone, now = Date.now() }: { timeZone: string; now?: number },
): UsageSummary {
  const dayOf = dayFormatter(timeZone);
  const days = daysEndingOn(dayOf(now), 14);
  // One extra day covers any offset and daylight-saving shift.
  const buckets = db
    .selectDistinct({
      used: sql<number>`${usageEvents.kind} IN (${sql.join(
        usedDayKinds.map((kind) => sql`${kind}`),
        sql`, `,
      )})`,
      // An inline literal: a bound JS number arrives as REAL, and REAL
      // division would give every event its own bucket.
      bucket: sql<number>`${usageEvents.at} / ${sql.raw(String(BUCKET_MS))}`,
    })
    .from(usageEvents)
    .where(gte(usageEvents.at, now - 15 * DAY_MS))
    .all();
  const used = new Set<string>();
  const briefed = new Set<string>();
  for (const { used: isUsed, bucket } of buckets) {
    (isUsed ? used : briefed).add(dayOf(bucket * BUCKET_MS));
  }
  const count = (set: Set<string>) => ({
    last7: days.slice(0, 7).filter((day) => set.has(day)).length,
    last14: days.filter((day) => set.has(day)).length,
  });
  const latest = db
    .select()
    .from(checkins)
    .orderBy(desc(checkins.at), desc(checkins.id))
    .limit(1)
    .get();
  return {
    timeZone,
    usedDays: count(used),
    briefDays: count(briefed),
    checkin: latest
      ? { score: latest.score, at: new Date(latest.at).toISOString() }
      : null,
  };
}
