import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { getDb } from "../src/server/db";

const db = getDb();

test("quant evidence migration preserves legacy rows and supports explicit four-state outcomes", async () => {
  const owner = await db.user.create({ data: {}, select: { id: true } });
  try {
    const columns = await db.$queryRaw<{ column_name: string; is_nullable: string }[]>`
      SELECT column_name, is_nullable
      FROM information_schema.columns
      WHERE table_name = 'HabitEvent' AND column_name IN ('outcomeState', 'contextTag')
    `;
    assert.equal(columns.length, 2);
    assert.equal(columns.find((row) => row.column_name === "outcomeState")?.is_nullable, "YES");

    const habit = await db.habit.create({
      data: { userId: owner.id, title: "Migration test", action: "Test action" },
      select: { id: true }
    });
    const base = {
      habitId: habit.id,
      occurredAt: new Date(),
      source: "test"
    };
    const explicit = await db.habitEvent.create({
      data: {
        ...base,
        opportunityKey: "explicit-" + randomUUID(),
        eligible: true,
        completed: false,
        outcomeState: "UNKNOWN",
        contextTag: "after_dinner"
      }
    });
    assert.equal(explicit.outcomeState, "UNKNOWN");
    assert.equal(explicit.contextTag, "after_dinner");

    const legacy = await db.habitEvent.create({
      data: {
        ...base,
        opportunityKey: "legacy-" + randomUUID(),
        eligible: true,
        completed: true
      }
    });
    assert.equal(legacy.outcomeState, null);
    assert.equal(legacy.completed, true);

    const reflection = await db.habitReflection.create({
      data: {
        habitId: habit.id,
        note: "开始自然，执行仍需要思考",
        initiationLevel: 4,
        executionLevel: 2,
        timePrecision: "day",
        sourceQuote: "开始自然",
        contextQuote: "执行仍需要思考",
        reviewStatus: "user_confirmed",
        confidence: 0.9
      }
    });
    assert.equal(reflection.executionLevel, 2);
    assert.equal(reflection.revision, 0);

    const work = await db.workEvidence.create({
      data: {
        userId: owner.id,
        domain: "thinking",
        stage: 1,
        actionQuote: "我独立比较了两个假设",
        digest: randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", ""),
        reportDay: "2026-11-28",
        modelId: "test",
        rubric: "core-v1",
        abilityCode: "thinking",
        subdimension: "hypothesis_testing",
        behaviorLevel: 3,
        assistanceLevel: "independent",
        independentContribution: true,
        taskDifficulty: "moderate",
        reviewStatus: "system_verified",
        confidence: 1,
        timePrecision: "day"
      }
    });
    assert.equal(work.behaviorLevel, 3);
    assert.equal(work.revision, 0);
  } finally {
    await db.user.delete({ where: { id: owner.id } });
  }
});
