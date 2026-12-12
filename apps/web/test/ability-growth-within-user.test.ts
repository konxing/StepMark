import assert from "node:assert/strict";
import test from "node:test";
import { abilityGrowthRubricVersion, forecastHabitNextDay, replayAbilityGrowth } from "@stepmark/core";
import type { GrowthInputs } from "../src/server/ability-growth-input";
import { abilityGrowthParameterVersion } from "../src/server/ability-growth-replay-policy";
import { abilityGrowthValidationMetrics } from "../src/server/ability-growth-summary";
import { sha256Text } from "../src/server/evidence-trace";
import { assessWithinUserGrowth } from "../src/server/research/ability-growth-within-user";
import { assessForecastAdmission } from "../src/server/research/forecast-admission";

const DAY = 86_400_000;
const start = Date.parse("2026-01-01");
const throughDate = "2026-05-01";
const day = (index: number) => new Date(start + index * DAY).toISOString().slice(0, 10);
const comparison = { subdimension: "hypothesis_testing", referenceScope: "problem_solving", assistance: "independent",
  difficulty: "moderate", rubricVersion: abilityGrowthRubricVersion } as const;

function growthHistory(length: number, interval: number) {
  const observations: GrowthInputs["observations"] = Array.from({ length }, (_, i) => ({
    ...comparison, id: `work-${i}`, taskId: `work-${i}`, episodeKey: `work-${i}`, localDate: day(i * interval),
    availableAtMs: start + i * interval * DAY, level: 2, independentContribution: true, evidenceTier: "inspectable_artifact",
    reviewStatus: "ai_reviewed", taskContext: "troubleshooting", excerpt: "配对样例", sourceRefs: [], clock: {}
  }));
  const practices: GrowthInputs["practices"] = Array.from({ length }, (_, i) => ({
    id: `practice-${i}`, episodeKey: `practice-${i}`, habitId: "habit-a", localDate: day(i * interval + 1),
    availableAtMs: start + (i * interval + 1) * DAY, dose: 1, quality: "feedback", revision: 0,
    targets: [{ ...comparison, abilityCode: "thinking", weight: 1 }],
    sourceRef: { evidenceId: `practice-source-${i}`, revision: 0 }, associationRevisions: [],
    action: "比较排查路径", feedback: "核对关键依据", habitTitle: "验证实际假设"
  }));
  return { observations, practices, throughDate, assessmentProtocolId: null, clock: {}, inputRevisionHash: "fixture", performanceRevisionHash: "fixture" };
}

// Same calendar and four stress cases, evaluated on their own scales. Habit
// ratings here are synthetic inputs, never derived from an ability score.
const scenarios: Record<string, (dayIndex: number) => 0 | 1 | 2 | 3 | 4> = {
  flat: () => 2,
  step: (dayIndex: number) => dayIndex < 92 ? 2 : 4,
  alternating: (dayIndex: number) => dayIndex % 2 ? 3 : 1,
  isolated: (dayIndex: number) => dayIndex === 95 ? 0 : 2
};

for (const [name, levelAt] of Object.entries(scenarios)) {
  test(`synthetic holdout: ${name} compares eight matching days without promoting a practice gain`, t => {
    const input = growthHistory(100, 1);
    const observations = input.observations.map((row, i) => ({ ...row, level: levelAt(i) }));
    const history = { ...input, observations };
    const result = assessWithinUserGrowth("thinking", history, replayAbilityGrowth({ abilityCode: "thinking", ...history }), null);
    assert.equal(result.testFrom, day(92));
    assert.equal(result.testThrough, day(99));
    assert.ok(result.holdout);
    assert.equal(result.supported, false);
    assert.equal(result.admission?.productionFormulaChanged, false);
    const { lastComparable, recentThreeMedian, currentModel, selected } = result.holdout;
    assert.ok(result.online);
    t.diagnostic(`Fixed share MAE: ${result.online.combinedMae.toFixed(3)}, accepted: ${result.online.supported}`);
    if (name === "step") assert.equal(lastComparable.mae, 50 / 8);
    if (name === "isolated") assert.equal(recentThreeMedian.mae, 50 / 8);
    t.diagnostic(`Ability MAE (0–100): ${[lastComparable, recentThreeMedian, currentModel, selected].map(m => m.mae.toFixed(3)).join(", ")}`);

    // Fixed parameters from the core forward-forecast fixture. No personal fit.
    const parameters = { alpha: 0.1, beta: 0.08, rho: 0.12, hMax: 4, hMin: 0, q: 0.02,
      discrimination: 1.2, thresholds: [-1.5, -0.5, 0.5, 1.5] as const };
    const rows = Array.from({ length: 100 }, (_, i) => ({
      atMs: start + i * DAY, level: levelAt(i), transition: "none" as const
    }));
    const errors = rows.slice(92).map((target, i) => {
      const prior = rows.slice(0, 92 + i);
      const forecast = forecastHabitNextDay(prior, parameters, target.atMs - 1);
      assert.ok(forecast);
      assert.equal(forecast.targetAtMs, target.atMs);
      const last = prior.at(-1)!.level;
      const median = prior.slice(-3).map(row => row.level).sort((a, b) => a - b)[1]!;
      return [last, median, forecast.expectedLevel].map(value => Math.abs(value - target.level));
    });
    const mae = [0, 1, 2].map(j => errors.reduce((sum, row) => sum + row[j]!, 0) / errors.length);
    assert.ok(mae.every(error => error >= 0 && error <= 4));
    t.diagnostic(`Habit MAE (0–4): ${mae.map(error => error.toFixed(3)).join(", ")}`);
  });
}

test("same-form predictions never compare a short answer to a multi-source analysis", () => {
  const history = growthHistory(130, 1);
  const observations = history.observations.map((row, i) => ({ ...row,
    referenceScope: "written_communication", subdimension: "accuracy",
    weeklyTaskForm: i % 2 ? "short_answer" as const : "multi_source_analysis" as const,
    level: i % 2 ? 4 as const : 0 as const }));
  const input = { ...history, observations, practices: [], throughDate: day(130) };
  const run = (rows: GrowthInputs["observations"]) => {
    const data = { ...input, observations: rows };
    return assessWithinUserGrowth("expression", data, replayAbilityGrowth({ abilityCode: "expression", ...data }), null);
  };
  const result = run(observations);
  assert.equal(result.online?.lastMae, 0);
  assert.equal(result.online?.medianMae, 0);
  assert.equal(result.online?.supported, false);
  assert.equal(result.selectedGain, null, "observed performance alone cannot fit a practice effect");
  assert.equal(result.online?.next, null);
  assert.deepEqual(run([...observations].reverse()).online, result.online);
  assert.equal(run(observations.map(({ weeklyTaskForm: _, ...row }) => row)).online, null);
  assert.equal(run(observations.map(row => ({ ...row, taskContext: " Unknown " }))).online, null);
});

test("without practice only the performance comparison runs, not practice parameter selection", () => {
  const input = { ...growthHistory(100, 1), practices: [] };
  const state = replayAbilityGrowth({ abilityCode: "thinking", ...input });
  const result = assessWithinUserGrowth("thinking", input, state, null);
  assert.equal(result.online?.count, 8);
  assert.equal(result.testFrom, day(92));
  assert.equal(result.testThrough, day(99));
  assert.equal(result.online?.combinedMae, 0);
  assert.equal(result.online?.next, null);
  assert.equal(result.supported, false);
  assert.equal(result.holdout, null);
  assert.equal(assessWithinUserGrowth("thinking", input, state, day(99)).online, null);
  const undated = input.observations.map((row, i) => i === 10 ? { ...row, availableAtMs: null } : row);
  assert.equal(assessWithinUserGrowth("thinking", { ...input, observations: undated }, state, null).online, null,
    "an undated observation cannot enter the next prediction even if the holdout itself is complete");
});

test("the consensus replay cannot reuse pre-consensus snapshots for unchanged evidence", () => {
  for (const id of [undefined, "personal"]) {
    const before = `protocol:${sha256Text(JSON.stringify(["fixed", id ?? "engineering-prior-1", 0.2]))}`;
    const version = abilityGrowthParameterVersion("fixed", id, 0.2);
    assert.notEqual(version, before);
    assert.equal(version, abilityGrowthParameterVersion("fixed", id, 0.2));
    assert.notEqual(version, abilityGrowthParameterVersion("other", id, 0.2));
    assert.notEqual(version, abilityGrowthParameterVersion("fixed", id, 0));
    assert.notEqual(version, abilityGrowthParameterVersion("fixed", "other", 0.2));
  }
});

test("a prior comparison cannot be displayed or reuse its holdout dates after the policy change", () => {
  const input = growthHistory(40, 3);
  const state = replayAbilityGrowth({ abilityCode: "thinking", ...input });
  const comparison = assessWithinUserGrowth("thinking", input, state, null);
  const metrics = { ...comparison, inputRevisionHash: input.inputRevisionHash };
  assert.ok(metrics.holdout && metrics.testThrough);
  assert.ok(abilityGrowthValidationMetrics.safeParse(metrics).success);
  assert.equal(abilityGrowthValidationMetrics.safeParse({ ...metrics, comparisonPolicy: "matched-context-v3" }).success, false);
  assert.equal(metrics.comparisonPolicy, "matched-context-v4");
  assert.equal(assessWithinUserGrowth("thinking", input, state, metrics.testThrough).targetCount, 0);
});

test("filtering a context cannot resurrect superseded work or turn other scored tasks into practice", () => {
  const data = growthHistory(100, 1);
  const replacements = data.observations.slice(0, -1).map(row => ({ ...row, id: "new-" + row.id,
    reviewStatus: "human_reviewed" as const, revision: 1, taskContext: "different" }));
  const mixed = { ...data, observations: [...data.observations, ...replacements] };
  const review = (input: GrowthInputs) => assessWithinUserGrowth("thinking", input,
    replayAbilityGrowth({ abilityCode: "thinking", ...input }), null);
  assert.equal(review(mixed).online, null);
  const alternating = { ...data, observations: data.observations.map((row, i) =>
    ({ ...row, taskContext: i % 2 ? "one" : "two" })),
    practices: data.practices.map((row, i) => ({ ...row, episodeKey: data.observations[i]!.episodeKey,
      localDate: day(i), availableAtMs: start + i * DAY })) };
  const result = review(alternating);
  assert.equal(result.practicePairs, 0);
  assert.equal(result.selectedGain, null);
  assert.equal(result.online?.currentMae, 0);
});

test("disputed scores cannot reappear as successful practice pairs inside a replay", () => {
  const data = growthHistory(40, 3);
  const conflicts = data.practices.slice(0, -1).flatMap((practice, i) => ([0, 4] as const).map(level => ({
    ...data.observations[i]!, level, id: practice.id + "-" + level, taskId: practice.id,
    episodeKey: practice.episodeKey, availableAtMs: practice.availableAtMs, localDate: practice.localDate
  })));
  const input = { ...data, observations: [...data.observations, ...conflicts] };
  const state = replayAbilityGrowth({ abilityCode: "thinking", ...input });
  const result = assessWithinUserGrowth("thinking", input, state, null);
  assert.ok(result.online);
  assert.equal(result.practicePairs, 0);
  assert.equal(result.selectedGain, null);
  assert.equal(result.online.currentMae, 0);
});

test("practice first appearing during evaluation cannot make training eligible", () => {
  const history = growthHistory(100, 1);
  const input = { ...history, practices: history.practices.slice(90) };
  const result = assessWithinUserGrowth("thinking", input, replayAbilityGrowth({ abilityCode: "thinking", ...input }), null);
  assert.ok(result.online);
  assert.equal(result.trainingPairs, 0);
  assert.equal(result.selectedGain, null);
});

test("a late task in a different evidence tier cannot inherit another tier's history", () => {
  const history = growthHistory(100, 1);
  const observations = history.observations.map((row, i) => i === 99 ? { ...row, evidenceTier: "traceable_process" as const } : row);
  const input = { ...history, observations };
  const result = assessWithinUserGrowth("thinking", input, replayAbilityGrowth({ abilityCode: "thinking", ...input }), null);
  assert.equal(result.targetCount, 0);
  assert.equal(result.online, null);
});

test("a non-finite comparison is rejected rather than turning into an apparent improvement", () => {
  assert.throws(() => assessForecastAdmission([0], { current: [Infinity] }), /FINITE_FORECAST_ERRORS_REQUIRED/);
});

test("a backfilled training label cannot select practice parameters for an earlier holdout", () => {
  const input = growthHistory(34, 3);
  const state = replayAbilityGrowth({ abilityCode: "thinking", ...input });
  const clean = assessWithinUserGrowth("thinking", input, state, null);
  assert.ok(clean.holdout);
  assert.ok(clean.testThrough);
  const backfilled = input.observations.map((row, i) => i >= 4 && i <= 16
    ? { ...row, availableAtMs: Date.parse(throughDate), level: 4 as const } : row);
  const withBackfill = assessWithinUserGrowth("thinking", { ...input, observations: backfilled }, state, null);
  assert.ok(withBackfill.targetCount < 24);
  assert.equal(withBackfill.holdout, null);
  assert.equal(assessWithinUserGrowth("thinking", input, state, clean.testThrough).holdout, null);
});

test("consecutive daily records retain a 56-day span and eight final holdout days", () => {
  const input = growthHistory(100, 1);
  const state = replayAbilityGrowth({ abilityCode: "thinking", ...input });
  const result = assessWithinUserGrowth("thinking", input, state, null);
  assert.ok(result.span >= 56);
  assert.ok(result.targetCount >= 24);
  assert.ok(result.trainThrough && result.trainThrough < day(92));
  assert.equal(result.testFrom, day(92));
  assert.equal(result.testThrough, day(99));
  assert.ok(result.holdout);
  assert.equal(result.holdout.lastComparable.mae, 0);
  assert.equal(result.holdout.recentThreeMedian.mae, 0);
  assert.deepEqual(result.holdout.currentModel, result.holdout.engineeringPrior);
  assert.equal(result.supported, false, "beating another formula cannot beat an exact simple baseline");
  assert.equal(result.admission?.productionFormulaChanged, false);
});

test("49.8 cannot be called an accuracy upgrade when simple forecasts are exactly 50", () => {
  // Actual 50; simple 50; selected candidate 49.8; another formula 49.
  const result = assessForecastAdmission(Array(8).fill(49.8 - 50), {
    lastComparable: Array(8).fill(50 - 50), recentThreeMedian: Array(8).fill(50 - 50),
    currentModel: Array(8).fill(49 - 50)
  });
  assert.equal(result.comparisons.currentModel?.supported, true);
  assert.equal(result.comparisons.lastComparable?.supported, false);
  assert.equal(result.comparisons.recentThreeMedian?.supported, false);
  assert.equal(result.supported, false);
  assert.equal(result.productionFormulaChanged, false);
  assert.equal(result.predictionErrorIsGrowthThreshold, false);
});

test("selection stays fixed when only held-out answers change", () => {
  const input = growthHistory(100, 1);
  const state = replayAbilityGrowth({ abilityCode: "thinking", ...input });
  const original = assessWithinUserGrowth("thinking", input, state, null);
  const observations = input.observations.map((row, index) => index >= 92 ? { ...row, level: 4 as const } : row);
  const changed = assessWithinUserGrowth("thinking", { ...input, observations }, state, null);
  assert.equal(changed.selectedGain, original.selectedGain);
  assert.deepEqual(changed.candidates, original.candidates);
  assert.notEqual(changed.holdout?.lastComparable.mae, original.holdout?.lastComparable.mae);
  assert.equal(changed.selectionRule.version, original.selectionRule.version);
});

test("an average win without a win in each future block is inconclusive", () => {
  const result = assessForecastAdmission([0, 0, 0, 0, 2, 2, 2, 2], {
    lastComparable: [4, 4, 4, 4, 1, 1, 1, 1],
    recentThreeMedian: [4, 4, 4, 4, 1, 1, 1, 1], currentModel: [4, 4, 4, 4, 1, 1, 1, 1]
  });
  assert.equal(result.comparisons.lastComparable?.maeImprovement, 1.5);
  assert.equal(result.supported, false);
});
