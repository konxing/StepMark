import test from "node:test";
import assert from "node:assert/strict";
import { readHabitPredictionDiagnostics } from "../src/server/habit-prediction-diagnostics";
import { readAssistantPersonalContext } from "../src/server/assistant-personal-context";
import { dualHabitAssistantHandler } from "../src/server/research/dual-habit-assistant";
import type { AssistantFeedbackInput } from "../src/server/research/shared-assistant";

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

test("equal mass on the realized level can hide a much larger ordinal miss", async () => {
  const row = { modelCode: "habit", parameterVersion: "fixed", targetThrough: new Date(30 * DAY),
    ordinalLogLoss: -Math.log(0.1), realizedLevel: 4 };
  const near = { ...row, distribution: [0, 0, 0, 0.9, 0.1] };
  const far = { ...row, distribution: [0.9, 0, 0, 0, 0.1] };
  const read = (rows: unknown[]) => readHabitPredictionDiagnostics(fakeDb(rows, 0), { userId, habitId });
  assert.equal((await read([near])).meanRps, 0.81);
  assert.equal((await read([far])).meanRps, 3.24);
  const perfect = { ...row, targetThrough: new Date(31 * DAY), distribution: [0, 0, 0, 0, 1], ordinalLogLoss: 0 };
  assert.equal((await read([far, far, perfect])).meanRps, 1.62);
  assert.equal((await read([near, row])).meanRps, null, "missing legacy forecasts must not change the denominator");
  assert.equal((await read([perfect])).meanRps, 0);
});

function forecastFixture() {
  const rows = Array.from({ length: 8 }, (_, i) => ["INCUMBENT", "CANDIDATE"].map(predictionRole => ({
    modelCode: "habit-state-space-v1", predictionRole, parameterVersion: predictionRole,
    targetDefinition: "habit_initiation_next_day_ordinal",
    ordinalLogLoss: predictionRole === "INCUMBENT" ? 0.1 : 4, targetThrough: new Date((10 - i) * DAY)
  }))).flat();
  const db = fakeDb(rows, 0);
  db.predictionRecord.fields = { targetFrom: "targetFrom" };
  db.predictionRecord.findMany = async ({ where, take }: any) => {
    assert.equal(where.userId, userId);
    assert.equal(where.subjectId, habitId);
    assert.equal(where.status, "SCORED");
    return rows.filter(row => (!where.predictionRole || where.predictionRole === row.predictionRole) &&
      (!where.targetDefinition || where.targetDefinition === row.targetDefinition)).slice(0, take);
  };
  db.habit = db.habitReflection = db.modelValidationRun = db.growthPractice = { findMany: async () => [] };
  db.quantStateSnapshot = { findFirst: async () => null };
  db.$queryRaw = async () => [];
  return { db, rows };
}

test("AI habit context excludes candidate losses before limiting observations and preserves research rows", async () => {
  const { db, rows } = forecastFixture();
  db.habit = { findMany: async ({ select }: any) => select.reflections ? [{ id: habitId, reflections: [] }] :
    [{ id: habitId, reviewEnabled: false, cue: "晚餐后", action: "读两页", associations: [] }] };
  rows.unshift({ ...rows[0]!, targetDefinition: "other", ordinalLogLoss: 5 });
  const context = await readAssistantPersonalContext(db, userId, {
    requestId: userId, localDate: "2026-12-12", consentToAI: true, consentUserId: userId, personalGrowthContext: "summary-v1", message: "晚间阅读怎么开始？"
  }, [], [{ id: habitId, title: "晚间阅读" }]);
  const forecast = context?.habits[0]?.closedForecastError;
  assert.equal(forecast?.samples, 8);
  assert.ok(Math.abs(forecast!.meanLogLoss! - 0.1) < 1e-10);
  // A stale habit reference that no longer resolves in the owner's active set
  // must not reappear in the prompt with fabricated zero counts.
  db.habit = { findMany: async () => [] };
  const stale = await readAssistantPersonalContext(db, userId, {
    requestId: userId, localDate: "2026-12-12", consentToAI: true, consentUserId: userId, personalGrowthContext: "summary-v1", message: "晚间阅读怎么开始？"
  }, [], [{ id: habitId, title: "晚间阅读" }]);
  assert.equal(stale?.habits.length ?? 0, 0);
  const diagnostics = await readHabitPredictionDiagnostics(db, { userId, habitId });
  assert.ok(diagnostics.models.some(model => model.parameterVersion === "CANDIDATE"));
});

test("assistant research feedback does not assign a pooled loss to one parameter version", async () => {
  const { db, rows } = forecastFixture();
  const input = { db, ownerId: userId, targetRef: habitId, asOfMs: 40 * DAY,
    capability: { modelCode: "habit-dual-v1" } } as AssistantFeedbackInput;
  const stable = await dualHabitAssistantHandler.projectFeedback(input);
  assert.equal(stable?.modelVersion, "INCUMBENT");
  assert.equal(stable?.scoredDays, 8);
  assert.equal(stable?.score?.meanRps, null);
  for (const row of rows) Object.assign(row, { realizedLevel: 4, distribution: [0, 0, 0, 0.9, 0.1] });
  const measured = await dualHabitAssistantHandler.projectFeedback(input);
  assert.ok(Math.abs(measured!.score!.meanRps! - 0.81) < 1e-12);
  rows.unshift({ ...rows[0]!, parameterVersion: "changed", ordinalLogLoss: 1.7 });
  const mixed = await dualHabitAssistantHandler.projectFeedback(input);
  assert.equal(mixed?.modelVersion, null);
  assert.equal(mixed?.scoredDays, 8);
  assert.ok(Math.abs(mixed!.meanLogLoss! - 0.2) < 1e-10);
  rows.splice(0, rows.length, ...rows.filter(row => row.predictionRole === "CANDIDATE"));
  assert.equal(await dualHabitAssistantHandler.projectFeedback(input), null);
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
