import test from "node:test";
import assert from "node:assert/strict";
import { readHabitPredictionDiagnostics } from "../src/server/habit-prediction-diagnostics";

const userId = "00000000-0000-4000-8000-000000000001";
const habitId = "00000000-0000-4000-8000-000000000002";
const DAY = 86_400_000;

function fakeDb(rows: any[], pending: number) {
  return {
    predictionRecord: {
      findMany: async () => rows,
      count: async () => pending
    }
  } as any;
}

test("aggregates settled forward predictions per model and ignores pending days in the mean", async () => {
  const rows = [
    {
      modelCode: "habit-state-space-v1",
      parameterVersion: "habit-state-space-v1@2",
      ordinalLogLoss: 1,
      realizedLevel: 3,
      targetThrough: new Date(30 * DAY)
    },
    {
      modelCode: "habit-state-space-v1",
      parameterVersion: "habit-state-space-v1@2",
      ordinalLogLoss: 2,
      realizedLevel: 2,
      targetThrough: new Date(29 * DAY)
    },
    {
      modelCode: "habit-evidence-baseline-v1",
      parameterVersion: "habit-evidence-baseline-v1@1",
      ordinalLogLoss: 0.5,
      realizedLevel: 4,
      targetThrough: new Date(28 * DAY)
    }
  ];
  rows.push({ ...rows[0]!, ordinalLogLoss: 3 });
  const diagnostics = await readHabitPredictionDiagnostics(fakeDb(rows, 2), {
    userId,
    habitId
  });

  assert.equal(diagnostics.scoredCount, 3);
  assert.equal(diagnostics.pendingCount, 2);
  assert.equal(diagnostics.evaluable, false, "three scored days are below the diagnostic floor");
  assert.equal(diagnostics.meanLogLoss, 4.5 / 3);
  assert.equal(diagnostics.lastScoredThrough, new Date(30 * DAY).toISOString());
  assert.deepEqual(
    diagnostics.models.map((row) => [row.modelCode, row.scoredCount, row.meanLogLoss]),
    [
      ["habit-state-space-v1", 2, 2],
      ["habit-evidence-baseline-v1", 1, 0.5]
    ]
  );
});

test("eight scored days make the history evaluable", async () => {
  const rows = Array.from({ length: 8 }, (_, index) => ({
    modelCode: "habit-state-space-v1",
    parameterVersion: "habit-state-space-v1@2",
    ordinalLogLoss: 1,
    realizedLevel: 3,
    targetThrough: new Date((20 + index) * DAY)
  }));
  const diagnostics = await readHabitPredictionDiagnostics(fakeDb(rows, 0), { userId, habitId });
  assert.equal(diagnostics.evaluable, true);
  assert.equal(diagnostics.meanLogLoss, 1);
});

test("multiple model records for one target day count as one diagnostic day", async () => {
  const rows = Array.from({ length: 8 }, (_, index) => ({
    modelCode: index % 2 === 0 ? "habit-state-space-v1" : "habit-evidence-baseline-v1",
    parameterVersion: `parameter-${index}`,
    ordinalLogLoss: 1,
    realizedLevel: 3,
    targetThrough: new Date(30 * DAY)
  }));
  const diagnostics = await readHabitPredictionDiagnostics(fakeDb(rows, 0), { userId, habitId });
  assert.equal(diagnostics.scoredCount, 1);
  assert.equal(diagnostics.evaluable, false);
  assert.ok(diagnostics.models.every((row) => row.scoredCount === 1));
});

test("a legacy row with a missing loss does not count as a zero-error day", async () => {
  const rows = [{ modelCode: "habit-state-space-v1", parameterVersion: "legacy", targetThrough: new Date(DAY), ordinalLogLoss: null }];
  const diagnostics = await readHabitPredictionDiagnostics(fakeDb(rows, 0), { userId, habitId });
  assert.equal(diagnostics.scoredCount, 0);
  assert.equal(diagnostics.meanLogLoss, null);
  assert.equal(diagnostics.lastScoredThrough, null);
  assert.deepEqual(diagnostics.models, []);
});

test("settled losses exclude an old automatic-language target but keep explicit owner outcomes", async () => {
  const rows = [{ modelCode: "habit-state-space-v1", parameterVersion: "old", targetThrough: new Date(DAY),
    ordinalLogLoss: 0, outcomeEvidenceId: "legacy-target" },
  { modelCode: "habit-state-space-v1", parameterVersion: "current", targetThrough: new Date(2 * DAY),
    ordinalLogLoss: 2, outcomeEvidenceId: "owner-target" }];
  const db = fakeDb(rows, 0);
  db.habitReflection = { findMany: async ({ where }: any) => {
    assert.equal(where.habit.userId, userId);
    assert.equal(where.habitId, habitId);
    assert.equal(where.aiPromptVersion, "literal-self-report-v1");
    assert.deepEqual(where.id.in, ["legacy-target", "owner-target"]);
    return [{ id: "legacy-target" }];
  } };
  const summary = await readHabitPredictionDiagnostics(db, { userId, habitId });
  assert.equal(summary.scoredCount, 1);
  assert.equal(summary.meanLogLoss, 2);
  assert.equal(summary.models[0]?.parameterVersion, "current");
});
