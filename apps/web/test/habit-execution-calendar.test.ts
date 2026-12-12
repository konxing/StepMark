import assert from "node:assert/strict";
import test from "node:test";
import type { Prisma } from "../src/generated/prisma/client";
import { habitExecutionCalendar, habitExecutionClockFromQuery } from "../src/server/habit-execution-calendar";
import { readHabitOpportunityCounts } from "../src/server/habit-service";
import { buildHabitDynamics } from "../src/server/habit-dynamics";

const habitId = "00000000-0000-4000-8000-000000000040";
const now = Date.parse("2026-12-09T19:00:00+08:00");

test("the score window stops before a split time group and keeps weekly totals intact", async () => {
  const db = { $queryRaw: async (chunks: TemplateStringsArray, ...bindings: unknown[]) => {
    const sql = chunks.join("?");
    assert.match(sql, /GROUP BY "occurredAt"\s+ORDER BY "occurredAt" DESC\s+LIMIT \?/u);
    assert.match(sql, /JSON_AGG\([\s\S]+ORDER BY "occurredAt" DESC/u);
    assert.equal(bindings.at(-1), 12);
    return [{ habitId, eligible: 15, completed: 9, recentWindowEligible: 13, recentWindowCompleted: 7,
      previousWindowEligible: 2, previousWindowCompleted: 2,
      recentGroups: [{ eligible: 11, completed: 6 }, { eligible: 2, completed: 1 }, { eligible: 2, completed: 2 }] }];
  } } as unknown as Prisma.TransactionClient;
  const counts = (await readHabitOpportunityCounts(db, [habitId], now)).get(habitId)!;
  assert.deepEqual(counts.recentOpportunities, { eligible: 11, completed: 6 });
  assert.deepEqual(counts.recent, { eligible: 13, completed: 7 });
  assert.deepEqual(counts.previous, { eligible: 2, completed: 2 });
  assert.equal(counts.eligible, 15);
  assert.equal(counts.completed, 9);
});

test("the detail lifecycle uses the score window even if context events are truncated or the window is empty", () => {
  const input = { nowMs: now, total: { eligible: 20, completed: 15 },
    reflections: [0, 7, 14, 21].map(age => ({
      createdAt: new Date(now), occurredAt: new Date(now - age * 86400000), opportunityKey: null,
      initiationLevel: 4, executionLevel: null
    })),
    events: Array.from({ length: 500 }, () => ({ occurredAt: new Date(now), completed: false,
      eligible: false, contextTag: null, outcomeState: "UNKNOWN" as const })) };
  const detail = buildHabitDynamics({ ...input, recentExecution: { eligible: 11, completed: 8, inconsistent: false } });
  assert.equal(detail.lifecycle, "maintaining");
  assert.equal(detail.stability.recentCompleted, 8);
  assert.equal(detail.stability.recentEligible, 11);
  assert.deepEqual(detail.history, input.total);
  const empty = buildHabitDynamics({ ...input, recentExecution: null, events: Array.from({ length: 12 }, () =>
    ({ occurredAt: new Date(now), completed: true, eligible: true, contextTag: null, outcomeState: "DONE" as const })) });
  assert.equal(empty.stability.recentEligible, 0);
  assert.equal(empty.lifecycle, "forming");
  assert.throws(() => buildHabitDynamics({ ...input,
    recentExecution: { eligible: 12, completed: 3, inconsistent: true } }), RangeError);
});

test("today plus six earlier local dates form the recent execution window", () => {
  const window = habitExecutionCalendar(now, { timeZone: "Asia/Shanghai" });
  assert.equal(window.today, "2026-12-09");
  assert.equal(window.todayInstant.toISOString(), "2026-12-08T16:00:00.000Z");
  assert.equal(window.recentStart, "2026-12-03");
  assert.equal(window.previousStart, "2026-11-26");
  assert.equal(window.recentInstant.toISOString(), "2026-12-02T16:00:00.000Z");
  assert.equal(window.previousInstant.toISOString(), "2026-11-25T16:00:00.000Z");
  // Same date, once reported in the morning and once represented by the
  // backfill placeholder. The old rolling instant test split these in two.
  const morning = Date.parse("2026-12-02T08:00:00+08:00");
  const backfill = Date.parse("2026-12-02T12:00:00Z");
  assert.equal(morning >= now - 7 * 86_400_000, false);
  assert.equal(backfill >= now - 7 * 86_400_000, true);
  assert.ok("2026-12-02" >= window.previousStart && "2026-12-02" < window.recentStart);
  assert.ok("2026-12-03" >= window.recentStart);
});

test("DST windows follow local midnights rather than assuming every week is 168 hours", () => {
  const window = habitExecutionCalendar(Date.parse("2026-11-06T20:00:00Z"), {
    timeZone: "America/New_York", timezoneOffsetMinutes: 840
  });
  assert.equal(window.recentStart, "2026-10-31");
  assert.equal(window.todayInstant.toISOString(), "2026-11-06T05:00:00.000Z");
  assert.equal(window.recentInstant.toISOString(), "2026-10-31T04:00:00.000Z");
  const afterTransition = habitExecutionCalendar(Date.parse("2026-11-08T12:00:00Z"), { timeZone: "America/New_York" });
  assert.equal(afterTransition.recentInstant.toISOString(), "2026-11-02T05:00:00.000Z");
  assert.equal(afterTransition.previousInstant.toISOString(), "2026-10-26T04:00:00.000Z");
  assert.equal((+afterTransition.recentInstant - +afterTransition.previousInstant) / 3_600_000, 169);
});

test("invalid or missing clock inputs use a bounded offset or UTC", () => {
  const edge = Date.parse("2026-12-09T16:15:00Z");
  assert.equal(habitExecutionCalendar(edge, { timezoneOffsetMinutes: 480 }).todayInstant.toISOString(),
    "2026-12-09T16:00:00.000Z");
  assert.equal(habitExecutionCalendar(edge, habitExecutionClockFromQuery(new URLSearchParams(
    "timeZone=bad-time-zone&timezoneOffsetMinutes=480"))).today, "2026-12-10");
  assert.equal(habitExecutionCalendar(edge, habitExecutionClockFromQuery(new URLSearchParams(
    "timezoneOffsetMinutes=900"))).today, "2026-12-09");
  assert.equal(habitExecutionCalendar(edge, habitExecutionClockFromQuery(new URLSearchParams(
    "timezoneOffsetMinutes=480junk"))).today, "2026-12-09");
});

test("the actual query takes the recorded day first and leaves the score sample and totals on their old cutoff", async () => {
  let reads = 0;
  const db = { $queryRaw: async (chunks: TemplateStringsArray, ...bindings: unknown[]) => {
    reads++;
    const sql = chunks.join("?");
    assert.match(sql, /CASE WHEN local_day IS NOT NULL THEN[\s\S]+local_day BETWEEN bounds.recent_day AND bounds.today/u);
    assert.match(sql, /local_day >= bounds.previous_day AND local_day < bounds.recent_day/u);
    assert.match(sql, /WHEN known_as_of AND "occurredAt" >= bounds.recent_instant/u);
    assert.match(sql, /AND "createdAt" <= bounds.as_of/u);
    assert.match(sql, /COUNT\(\*\) FILTER \(WHERE known_as_of\).* AS eligible/u);
    assert.match(sql, /AND known_as_of AND state IN \('DONE', 'MISSED'\)/u);
    assert.deepEqual(bindings.slice(0, 3), ["2026-12-09", "2026-12-03", "2026-11-26"]);
    assert.equal((bindings[3] as Date).toISOString(), "2026-12-02T16:00:00.000Z");
    return [{ habitId, eligible: 2, completed: 1, lastCompletedAt: new Date("2026-12-02T12:00:00Z"),
      lastCompletedRecordedAt: new Date("2026-12-05T11:00:00Z"), lastCompletedOpportunityKey: "session:2026-12-02:morning",
      recentGroups: [{ eligible: 2, completed: 1 }], recentWindowEligible: 1, recentWindowCompleted: 0,
      previousWindowEligible: 1, previousWindowCompleted: 1 }];
  } } as unknown as Prisma.TransactionClient;
  const result = (await readHabitOpportunityCounts(db, [habitId], now, { timeZone: "Asia/Shanghai" })).get(habitId)!;
  assert.equal(reads, 1);
  assert.equal(result.today, undefined); // No daily aggregate in this legacy row.
  assert.deepEqual(result.recent, { eligible: 1, completed: 0 });
  assert.deepEqual(result.previous, { eligible: 1, completed: 1 });
  assert.deepEqual(result.recentOpportunities, { eligible: 2, completed: 1 });
  assert.equal(result.lastCompletedRecordedAtMs, Date.parse("2026-12-05T11:00:00Z"));
  assert.equal(result.lastCompletedLocalDate, "2026-12-02");
});

test("today uses the reported date or local midnight, excludes future, unknown and no-cue records in one batch", async () => {
  const unknown = "00000000-0000-4000-8000-000000000041";
  let reads = 0;
  const db = { $queryRaw: async (chunks: TemplateStringsArray, ...bindings: unknown[]) => {
    reads++;
    const sql = chunks.join("?").replace(/\s+/gu, " ");
    assert.equal((bindings[5] as Date).getTime(), now);
    assert.equal((bindings[6] as Date).toISOString(), "2026-12-08T16:00:00.000Z");
    assert.match(sql, /"createdAt" <= bounds.as_of/u);
    assert.match(sql, /"occurredAt" <= bounds.as_of AS known_as_of/u);
    assert.match(sql, /known_as_of AND CASE WHEN local_day IS NOT NULL THEN local_day = bounds.today ELSE "occurredAt" >= bounds.today_instant END AS is_today/u);
    assert.match(sql, /COUNT\(\*\) FILTER \(WHERE is_today\)\)::int AS "todayEligible"/u);
    assert.match(sql, /COUNT\(\*\) FILTER \(WHERE is_today AND state = 'DONE'\)\)::int AS "todayCompleted"/u);
    assert.match(sql, /FROM normalized WHERE state IN \('DONE', 'MISSED'\) GROUP BY "habitId"/u);
    // A habit with only UNKNOWN or NO_CUE events has no qualifying aggregate row.
    return [{ habitId, eligible: 9, completed: 8, lastCompletedAt: new Date(now), recentGroups: [],
      recentWindowEligible: 5, recentWindowCompleted: 4, todayEligible: 2, todayCompleted: 1 }];
  } } as unknown as Prisma.TransactionClient;
  const result = await readHabitOpportunityCounts(db, [habitId, unknown], now, { timeZone: "Asia/Shanghai" });
  assert.equal(reads, 1);
  assert.deepEqual(result.get(habitId)?.today, { eligible: 2, completed: 1 });
  assert.deepEqual(result.get(unknown)?.today, { eligible: 0, completed: 0 });
});
