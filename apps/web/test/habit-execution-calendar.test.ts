import assert from "node:assert/strict";
import test from "node:test";
import type { Prisma } from "../src/generated/prisma/client";
import { habitExecutionCalendar, habitExecutionClockFromQuery } from "../src/server/habit-execution-calendar";
import { readHabitOpportunityCounts } from "../src/server/habit-service";

const habitId = "00000000-0000-4000-8000-000000000040";
const now = Date.parse("2026-12-09T19:00:00+08:00");

test("today plus six earlier local dates form the recent execution window", () => {
  const window = habitExecutionCalendar(now, { timeZone: "Asia/Shanghai" });
  assert.equal(window.today, "2026-12-09");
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
  assert.equal(window.recentInstant.toISOString(), "2026-10-31T04:00:00.000Z");
  const afterTransition = habitExecutionCalendar(Date.parse("2026-11-08T12:00:00Z"), { timeZone: "America/New_York" });
  assert.equal(afterTransition.recentInstant.toISOString(), "2026-11-02T05:00:00.000Z");
  assert.equal(afterTransition.previousInstant.toISOString(), "2026-10-26T04:00:00.000Z");
  assert.equal((+afterTransition.recentInstant - +afterTransition.previousInstant) / 3_600_000, 169);
});

test("invalid or missing clock inputs use a bounded offset or UTC", () => {
  const edge = Date.parse("2026-12-09T16:15:00Z");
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
      recentEligible: 2, recentCompleted: 1, recentWindowEligible: 1, recentWindowCompleted: 0,
      previousWindowEligible: 1, previousWindowCompleted: 1 }];
  } } as unknown as Prisma.TransactionClient;
  const result = (await readHabitOpportunityCounts(db, [habitId], now, { timeZone: "Asia/Shanghai" })).get(habitId)!;
  assert.equal(reads, 1);
  assert.deepEqual(result.recent, { eligible: 1, completed: 0 });
  assert.deepEqual(result.previous, { eligible: 1, completed: 1 });
  assert.deepEqual(result.recentOpportunities, { eligible: 2, completed: 1 });
  assert.equal(result.lastCompletedRecordedAtMs, Date.parse("2026-12-05T11:00:00Z"));
  assert.equal(result.lastCompletedLocalDate, "2026-12-02");
});
