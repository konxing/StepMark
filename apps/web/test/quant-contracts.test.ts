import test from "node:test";
import assert from "node:assert/strict";
import {
  assistanceLevelSchema,
  assistantHistorySchema,
  evidenceReviewStatusSchema,
  habitReflectionCorrectionSchema,
  habitReflectionSchema,
  observationSchema,
  observationCorrectionSchema,
  opportunityStateSchema,
  timePrecisionSchema
} from "@stepmark/contracts";

test("history is bounded and role restricted", () => {
  assert.equal(
    assistantHistorySchema.safeParse([
      { role: "user", text: "最近晚上看书" },
      { role: "assistant", text: "还需要提醒自己吗？" },
      { role: "user", text: "基本不用了" }
    ]).success,
    true
  );
  assert.equal(
    assistantHistorySchema.safeParse(Array.from({ length: 128 }, () => ({ role: "user", text: "x" })))
      .success,
    true
  );
  assert.equal(
    assistantHistorySchema.safeParse(Array.from({ length: 129 }, () => ({ role: "user", text: "x" })))
      .success,
    false
  );
  assert.equal(assistantHistorySchema.safeParse([{ role: "system", text: "x" }]).success, false);
  assert.equal(
    assistantHistorySchema.safeParse([{ role: "user", text: "x".repeat(16000) }]).success,
    true
  );
  assert.equal(
    assistantHistorySchema.safeParse([{ role: "user", text: "x".repeat(16001) }]).success,
    false
  );
  assert.equal(
    assistantHistorySchema.safeParse(Array.from({ length: 6 }, () => ({ role: "user", text: "x".repeat(16000) })))
      .success,
    true
  );
  assert.equal(
    assistantHistorySchema.safeParse(Array.from({ length: 7 }, () => ({ role: "user", text: "x".repeat(16000) })))
      .success,
    false
  );
});

test("evidence metadata uses explicit unknown values", () => {
  assert.equal(timePrecisionSchema.parse("unknown"), "unknown");
  assert.equal(assistanceLevelSchema.parse("unknown"), "unknown");
  assert.equal(evidenceReviewStatusSchema.parse("provisional"), "provisional");
  assert.equal(opportunityStateSchema.parse("no_cue"), "no_cue");
  assert.equal(timePrecisionSchema.safeParse("sometime").success, false);
});

test("reflection separates initiation and execution", () => {
  const value = habitReflectionSchema.parse({
    note: "今天开始自然",
    initiationLevel: 4,
    executionLevel: 2,
    timePrecision: "day",
    observedAt: "2026-11-28T12:00:00.000Z"
  });
  assert.equal(value.executionLevel, 2);
  assert.equal(value.timePrecision, "day");
  assert.equal(value.observedAt, "2026-11-28T12:00:00.000Z");
});

test("reflection corrections require a revision and at least one changed field", () => {
  assert.equal(
    habitReflectionCorrectionSchema.safeParse({
      expectedRevision: 0,
      executionLevel: 2
    }).success,
    true
  );
  assert.equal(
    habitReflectionCorrectionSchema.safeParse({
      expectedRevision: 0
    }).success,
    false
  );
  assert.equal(
    habitReflectionCorrectionSchema.safeParse({
      expectedRevision: -1,
      note: "changed"
    }).success,
    false
  );
});

test("observation corrections can preserve an unknown outcome and context", () => {
  const value = observationCorrectionSchema.parse({
    expectedRevision: 0,
    eligible: true,
    completed: false,
    outcomeState: "unknown",
    contextTag: "after_dinner"
  });
  assert.equal(value.outcomeState, "unknown");
  assert.equal(value.contextTag, "after_dinner");
  assert.equal(
    observationCorrectionSchema.safeParse({
      expectedRevision: 0,
      eligible: true,
      completed: false,
      outcomeState: "done"
    }).success,
    false
  );
});

test("legacy observations remain valid", () => {
  const value = observationSchema.parse({
    habitId: "00000000-0000-4000-8000-000000000001",
    opportunityKey: "daily:2026-11-28",
    eligible: true,
    completed: true,
    occurredAt: "2026-11-28T12:00:00.000Z"
  });
  assert.equal(value.completed, true);
  assert.equal(value.outcomeState, undefined);
});

test("new observations can preserve unknown outcome", () => {
  const value = observationSchema.parse({
    habitId: "00000000-0000-4000-8000-000000000001",
    opportunityKey: "daily:2026-11-28",
    eligible: true,
    completed: false,
    outcomeState: "unknown",
    contextTag: "after_dinner",
    occurredAt: "2026-11-28T12:00:00.000Z"
  });
  assert.equal(value.outcomeState, "unknown");
  assert.equal(value.contextTag, "after_dinner");
});
