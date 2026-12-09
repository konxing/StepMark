import assert from "node:assert/strict";
import test from "node:test";
import { calculateHabitProgress } from "../src/habit-progress.ts";
import { parseHabitWalk, currentWeightedSelfRatings, habitWalkPersonForecasts } from "./compare-habitwalk.mjs";

test("research weighting agrees with unchanged production weighting on an ordinal fixture", () => {
  const levels = [0, 1, 2, 3, 4, 3, 1, 2, 4, 2, 1, 3, 2];
  const strengths = [0, 15, 35, 70, 100];
  const observations = levels.map((level, index) => ({ level, atMs: (index * 3 + 1) * 86_400_000,
    source: "self_report", confidence: 1 }));
  const progress = calculateHabitProgress({ completedRepetitions: 50, eligibleOpportunities: 50,
    completedOpportunities: 50, observations, nowMs: observations.at(-1).atMs });
  const estimate = currentWeightedSelfRatings(levels.map((level, index) => ({ day: index * 3 + 1, score: strengths[level] })));
  assert.equal(Number(estimate.toFixed(1)), progress.automaticitySignal);
});

test("same-day replicas do not become extra targets and conflicting ratings stay excluded", () => {
  const parsed = parseHabitWalk('id,int_day,ema.srbai.tot,note\nP1,1,3,"a,b"\nP1,1,3,x\nP1,2,NA,x\nP1,3,2,x\nP1,3,4,x\n');
  assert.deepEqual(parsed.histories, [[{ day: 1, score: 50 }]]);
  assert.equal(parsed.quality.duplicateDayRows, 2);
  assert.equal(parsed.quality.conflictingDays, 1);
  assert.equal(parsed.quality.missingDays, 1);
});

test("first holdout prediction cannot see the current or later outcome", () => {
  const rows = Array.from({ length: 30 }, (_, index) => ({ day: index + 1, score: index < 21 ? 50 : 75 }));
  const original = habitWalkPersonForecasts(rows);
  const changed = habitWalkPersonForecasts(rows.map((row, index) => index >= 21 ? { ...row, score: 100 } : row));
  assert.deepEqual(changed.predictions[0], original.predictions[0]);
  assert.equal(original.holdoutFrom, 21);
  assert.equal(original.predictions[0].lastSelfRating, 50);
  assert.notEqual(changed.errors.lastSelfRating[0], original.errors.lastSelfRating[0]);
});
