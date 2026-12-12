import assert from "node:assert/strict";
import test from "node:test";
import { conversationEstimateEvidence } from "../src/server/habit-estimate-evidence";
import type { PrismaClient } from "../src/generated/prisma/client";
import { habitReflectionCorrectionSchema, habitReflectionSchema } from "@stepmark/contracts";
import { habitSelfRatingEvidence } from "../src/server/habit-service";
import { readHabitGrowthSummaries } from "../src/server/habit-growth-summary";
import { buildHabitDynamics } from "../src/server/habit-dynamics";
import { reflectionObservedLocalDate } from "../src/server/habit-reflection-date";

test("only grounded current conversation tied to a completed dated event becomes inferred evidence",()=>{
  const now=Date.parse("2026-12-08T12:00:00Z");
  const row={note:"我现在大多会自己开始。",aiQuote:"我现在大多会自己开始。",aiLevel:3,
    initiationLevel:null,aiPromptVersion:"conversation-intent-v1",
    event:{occurredAt:new Date(now),opportunityKey:"session:2026-12-08:morning"}};
  const observations=conversationEstimateEvidence([row],now);
  assert.equal(observations[0]?.source,"chat_coded");
  assert.equal(observations[0]?.level,3);
  assert.equal(observations[0]?.confidence,0.5);
  assert.deepEqual(conversationEstimateEvidence([{...row,event:null}],now),[]);
  assert.deepEqual(conversationEstimateEvidence([{...row,aiPromptVersion:"literal-self-report-v1",initiationLevel:4}],now),[]);
  const negated="我不是不用提醒就会开始，还是需要刻意提醒自己。";
  assert.deepEqual(conversationEstimateEvidence([{...row,note:negated,aiQuote:"不用提醒就会开始",aiLevel:4}],now),[]);
});

const ratingOwner = "00000000-0000-4000-8000-000000000001";
const ratingHabit = "00000000-0000-4000-8000-000000000002";
const progressAt = new Date("2026-12-21T00:00:00Z");
function independentRating(observedAt: string, observedLocalDate?: string) {
  const input = habitReflectionSchema.parse({ initiationLevel: 4, timePrecision: "exact", observedAt,
    ...(observedLocalDate ? { observedLocalDate } : {}) });
  return { createdAt: new Date("2026-12-20T12:00:00Z"), observedAt: new Date(observedAt),
    observedLocalDate: reflectionObservedLocalDate(input), timePrecision: "exact", initiationLevel: 4,
    executionLevel: null, aiPromptVersion: null, event: null as { occurredAt: Date; opportunityKey: string } | null };
}
async function actualGrowth(rows: ReturnType<typeof independentRating>[]) {
  const db = { habit: { findMany: async ({ where, select }: { where: { userId: string }; select: Record<string, any> }) => {
    assert.equal(where.userId, ratingOwner);
    if (!select.reflections) return [{ id: ratingHabit, action: "核对一条依据", cue: null, reviewEnabled: false, associations: [] }];
    if (select.reflections.select.aiLevel) return [{ id: ratingHabit, reflections: [] }];
    assert.equal(select.reflections.select.observedLocalDate, true, "the production reader must select the persisted day");
    return [{ id: ratingHabit, reflections: rows }];
  } }, $queryRaw: async () => [{ habitId: ratingHabit, eligible: 500, completed: 500,
    lastCompletedAt: new Date("2026-12-20T12:00:00Z"), recentGroups: [{ eligible: 12, completed: 12 }] }] } as unknown as PrismaClient;
  const growth = (await readHabitGrowthSummaries(db, ratingOwner, [ratingHabit], progressAt)).get(ratingHabit);
  assert.ok(growth);
  return growth;
}

test("independent local occurrence days reach the actual growth reader and its existing score caps", async () => {
  const same = [independentRating("2026-12-08T07:30:00+08:00"), independentRating("2026-12-08T19:30:00+08:00")];
  assert.deepEqual(habitSelfRatingEvidence(same).map(row => row.localDate), ["2026-12-08", "2026-12-08"]);
  const oneDay = await actualGrowth(same);
  assert.equal(oneDay.ratedDays, 1);
  assert.equal(oneDay.directRatingDays, 1);
  assert.equal(oneDay.progress, 65);
  const across = [independentRating("2026-12-08T23:30:00+08:00"), independentRating("2026-12-09T07:30:00+08:00")];
  const twoDays = await actualGrowth(across);
  assert.equal(twoDays.ratedDays, 2);
  assert.equal(twoDays.progress, 80);
  const dynamics = buildHabitDynamics({ nowMs: progressAt.getTime(), total: { eligible: 500, completed: 500 }, events: [],
    reflections: across.map(row => ({ ...row, occurredAt: null, opportunityKey: null })) });
  assert.equal(dynamics.initiation.evidenceDays, 2);
  const linked = { ...same[1]!, observedLocalDate: "2026-12-09",
    event: { occurredAt: same[1]!.observedAt, opportunityKey: "session:2026-12-08:morning" } };
  assert.equal(habitSelfRatingEvidence([linked])[0]?.localDate, "2026-12-08");
  assert.equal((await actualGrowth([same[0]!, linked])).ratedDays, 1);
});

test("backfilled ratings, confirmation, note edits and retries keep the original occurrence day", async () => {
  const original = independentRating("2026-12-08T07:30:00+08:00");
  const note = habitReflectionCorrectionSchema.parse({ expectedRevision: 0, note: "补充一下当时的感受" });
  const confirmation = habitReflectionCorrectionSchema.parse({ expectedRevision: 1, initiationLevel: 4 });
  assert.equal(reflectionObservedLocalDate(note, original), "2026-12-08");
  assert.equal(reflectionObservedLocalDate(confirmation, original), "2026-12-08");
  assert.equal(reflectionObservedLocalDate({ observedAt: original.observedAt.toISOString() }, original), "2026-12-08");
  assert.equal(habitSelfRatingEvidence([original])[0]?.atMs, original.observedAt.getTime());
  const repeated = await actualGrowth([original, { ...original, createdAt: progressAt }, original]);
  assert.equal(repeated.ratedDays, 1);
  assert.equal(repeated.progress, 65);
  const explicit = habitReflectionCorrectionSchema.parse({ expectedRevision: 2,
    observedAt: "2026-12-09T07:30:00+08:00", observedLocalDate: "2026-12-09" });
  assert.equal(reflectionObservedLocalDate(explicit, original), "2026-12-09");
  assert.equal(reflectionObservedLocalDate({ observedAt: null }, original), null);
  assert.equal(habitReflectionCorrectionSchema.safeParse({ expectedRevision: 0, observedLocalDate: "2026-12-09" }).success, false);
});

test("unknown dates stay unscored and legacy UTC fallbacks are not backfilled", async () => {
  assert.equal(reflectionObservedLocalDate({ observedAt: "2026-12-07T23:30:00Z", timePrecision: "exact" }), null);
  assert.equal(reflectionObservedLocalDate({ observedAt: "2026-12-08T07:30:00+00:00", timePrecision: "exact" }), null);
  assert.equal(reflectionObservedLocalDate({ observedAt: "2026-12-07T23:30:00Z", timePrecision: "exact", observedLocalDate: "2026-12-08" }), "2026-12-08");
  const unknown = { ...independentRating("2026-12-08T07:30:00+08:00"), observedAt: null, observedLocalDate: null, timePrecision: "unknown" };
  assert.deepEqual(habitSelfRatingEvidence([unknown]), []);
  assert.equal(habitReflectionSchema.safeParse({ initiationLevel: 4, observedLocalDate: "2026-12-08" }).success, false);
  assert.equal(habitReflectionSchema.safeParse({ initiationLevel: 4, timePrecision: "exact", observedAt: "2026-12-08T07:30:00+08:00", observedLocalDate: "2026-12-32" }).success, false);
  const legacySame = [independentRating("2026-12-08T07:30:00+08:00"), independentRating("2026-12-08T19:30:00+08:00")]
    .map(row => ({ ...row, observedLocalDate: null }));
  assert.ok(habitSelfRatingEvidence(legacySame).every(row => row.localDate === undefined));
  assert.equal((await actualGrowth(legacySame)).ratedDays, 2);
  const legacyAcross = [independentRating("2026-12-08T23:30:00+08:00"), independentRating("2026-12-09T07:30:00+08:00")]
    .map(row => ({ ...row, observedLocalDate: null }));
  assert.equal((await actualGrowth(legacyAcross)).ratedDays, 1);
  assert.equal(reflectionObservedLocalDate({}, { ...legacySame[0]!, observedAt: legacySame[0]!.observedAt }), null);
});
