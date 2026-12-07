import assert from "node:assert/strict";
import test from "node:test";
import { abilityCatalog, abilityCodes, abilityGrowthRubricVersion } from "../src/ability-catalog.ts";
import { type AbilityGrowthObservation, type AbilityGrowthPractice } from "../src/ability-growth-input.ts";
import { abilityGrowthVarianceAt, replayAbilityGrowth, summarizeAbilityGrowth } from "../src/ability-growth.ts";

const date = (offset: number) => new Date(Date.UTC(2026, 0, 1 + offset)).toISOString().slice(0, 10);
const scope = {
  rubricVersion: abilityGrowthRubricVersion, difficulty: "moderate", assistance: "independent", referenceScope: "problem_solving"
} as const;
const observation = (id: string, day: number, overrides: Partial<AbilityGrowthObservation> = {}): AbilityGrowthObservation => ({
  ...scope, id, taskId: id, episodeKey: id, localDate: date(day), subdimension: "hypothesis_testing",
  level: 3, evidenceTier: "inspectable_artifact", reviewStatus: "ai_reviewed", independentContribution: true,
  taskContext: "debugging", ...overrides
});
const baseline = [observation("a", 1), observation("b", 1), observation("c", 2)];
const practice = (id: string, day: number, subdimension = "hypothesis_testing", habitId = "analysis"): AbilityGrowthPractice => ({
  episodeKey: id, localDate: date(day), habitId, dose: 1, quality: "reviewed_revision",
  targets: [{ ...scope, abilityCode: "thinking", subdimension, weight: 1 }]
});
function replay(observations: readonly AbilityGrowthObservation[], practices: readonly AbilityGrowthPractice[], through: number) {
  return replayAbilityGrowth({ abilityCode: "thinking", observations, practices, throughDate: date(through) });
}
function pointsAt(state: ReturnType<typeof replay>) {
  return summarizeAbilityGrowth(state, state.evidenceThrough ?? date(0)).displayedTrack?.score ?? null;
}

test("the catalog defines behavioral anchors and all ten abilities cold-start without points", () => {
  assert.equal(abilityCodes.length, 10);
  for (const abilityCode of abilityCodes) {
    const catalog = abilityCatalog[abilityCode];
    for (const dimension of catalog.subdimensions) {
      assert.deepEqual(dimension.anchors.map(({ level }) => level), [0, 1, 2, 3, 4]);
      assert.ok(dimension.scope && dimension.applicableTasks && dimension.minimumMaterial && dimension.exclusions);
    }
    const state = replayAbilityGrowth({ abilityCode, observations: [], practices: [practice("p", 1)], throughDate: date(30) });
    const summary = summarizeAbilityGrowth(state, date(30));
    assert.equal(summary.overallScore, null);
    assert.equal(summary.displayedTrack, null);
    assert.equal(state.pendingPractice, 0);
  }
});

test("cold start requires independent tasks, more than one day and directly inspectable material", () => {
  const duplicate = observation("additional-message", 2, { taskId: "b", episodeKey: "b" });
  const traceOnly = baseline.map((row) => ({ ...row, evidenceTier: "traceable_process" as const }));
  const sameDay = baseline.map((row) => ({ ...row, localDate: date(2) }));
  for (const sample of [[...baseline.slice(0, 2), duplicate], traceOnly, sameDay]) {
    assert.equal(pointsAt(replay(sample, [practice("p", 2)], 2)), null);
  }
  const source = { sourceRef: "trace", excerpt: "控制变化条件后重复检查", criterion: "核验过程" };
  assert.equal(pointsAt(replay(traceOnly.map((row) => ({ ...row, supports: [source] })), [], 2)), 75);
  const state = replay(baseline, [practice("before", 1), practice("same", 2)], 2);
  assert.equal(pointsAt(state), 75);
  assert.equal(state.tracks[0]!.variance, 225);
  assert.equal(state.pendingPractice, 0);
  assert.equal(summarizeAbilityGrowth(state, date(2)).overallScore, null);
});

test("replay deduplicates work and practices and budgets small predictions across the ability", () => {
  const observations = abilityCatalog.thinking.subdimensions.flatMap(({ code }) =>
    baseline.map((row) => ({ ...row, subdimension: code })));
  const practices = abilityCatalog.thinking.subdimensions.flatMap(({ code }, index) =>
    Array.from({ length: 40 }, (_, day) => practice(`${index}-${day}`, day + 3, code, code)));
  const first = replay(observations, practices, 3);
  assert.ok(Math.abs(first.pendingPractice - 0.25) < 1e-12);
  const later = replay(observations, practices, 55);
  assert.ok(Math.abs(later.pendingPractice - 1) < 1e-12);
  assert.equal(summarizeAbilityGrowth(later, date(55)).independentTaskCount, 3);
  assert.ok(Math.abs(summarizeAbilityGrowth(later, date(55)).overallScore! - 75.2) < 1e-12);
  const reversed = replay([...observations, observations[0]!].reverse(), [...practices, ...practices].reverse(), 55);
  assert.deepEqual(reversed, later);
  assert.equal(replay(baseline, [practice("same-episode", 3)], 3).pendingPractice, 0.05);
  const withPerformance = replay([...baseline, observation("same-episode", 3)], [practice("same-episode", 3)], 3);
  assert.equal(withPerformance.pendingPractice, 0);
});

test("performance replaces part of pending practice and age leaves the score in place", () => {
  const prior = replay(baseline, [practice("different-episode", 3)], 3);
  const observations = [...baseline, observation("later", 5, { level: 4 })];
  const updated = replay(observations, [practice("different-episode", 3)], 5);
  assert.ok(pointsAt(updated)! - pointsAt(prior)! > 0.25);
  assert.ok(updated.tracks[0]!.performanceBase! > 75);
  assert.ok(updated.pendingPractice > 0 && updated.pendingPractice < prior.pendingPractice);
  const stale = summarizeAbilityGrowth(updated, date(105));
  assert.equal(stale.displayedTrack?.score, pointsAt(updated));
  assert.equal(stale.stale, true);
  assert.ok(abilityGrowthVarianceAt(updated.tracks[0]!, date(105))! > updated.tracks[0]!.variance!);
  assert.equal(replay(observations, [practice("different-episode", 3), practice("too-late", 105)], 105).pendingPractice,
    updated.pendingPractice);
  const corrected = replay(observations.map((row) => row.id === "later" ? { ...row, level: 2 } : row), [], 5);
  assert.ok(pointsAt(corrected)! < 75);
});

test("repeated comparable performances usually stabilize a track while new results can revise it", () => {
  const consistent = Array.from({ length: 12 }, (_, index) =>
    observation(`consistent-${index}`, 3 * index, { taskContext: index % 2 === 0 ? "analysis" : "debugging" }));
  const established = replay(consistent, [], 33).tracks[0]!;
  assert.equal(established.evidenceStatus, "established");
  assert.ok(established.variance! < 64);
  const revised = replay([
    ...consistent, observation("contrary1", 34, { level: 1 }), observation("contrary2", 38, { level: 1 })
  ], [], 38).tracks[0]!;
  assert.equal(revised.evidenceStatus, "forming");
  assert.ok(established.performanceBase! - revised.performanceBase! > 0.25);
});

test("scope, assistance, versions and sparse forecast records cannot silently substitute for required coverage", () => {
  const joined = [
    ...baseline,
    ...baseline.map((row) => ({ ...row, assistance: "ai_assisted" as const, subdimension: "logical_reasoning" })),
    ...baseline.map((row) => ({ ...row, rubricVersion: "older-v1", subdimension: "problem_decomposition" }))
  ];
  const state = replay(joined, [], 5);
  assert.equal(state.tracks.length, 3);
  const summary = summarizeAbilityGrowth(state, date(5), scope);
  assert.equal(summary.overallScore, null);
  assert.equal(summary.coverage.observed, 1);
  const prediction = replayAbilityGrowth({
    abilityCode: "prediction", throughDate: date(5), practices: [],
    observations: baseline.map((row) => ({
      ...row, subdimension: "calibration", referenceScope: "resolved_forecasts",
      reviewStatus: "system_verified", evidenceTier: "objective_outcome",
      forecastRecords: [{ episodeKey: row.episodeKey, issuedAt: date(0), resolvedAt: row.localDate, probability: 0.4 }]
    }))
  });
  assert.equal(prediction.tracks.length, 0);
});
