import assert from "node:assert/strict";
import test from "node:test";
import { abilityGrowthRubricVersion, replayAbilityGrowth } from "@stepmark/core";
import type { GrowthInputs } from "../src/server/ability-growth-input";
import { assessWithinUserGrowth } from "../src/server/research/ability-growth-within-user";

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
  return { observations, practices, throughDate, clock: {}, inputRevisionHash: "fixture", performanceRevisionHash: "fixture" };
}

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
});
