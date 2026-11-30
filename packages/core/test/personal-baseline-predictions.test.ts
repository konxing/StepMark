import test from "node:test";
import assert from "node:assert/strict";
import {
  preparePersonalHabitFit,
  type HabitStateObservation,
  type HabitStateParameters
} from "../src/index.js";

const DAY = 86_400_000;
const prior: HabitStateParameters = {
  alpha: 0.1,
  beta: 0.08,
  rho: 0.12,
  hMax: 4,
  hMin: 0,
  q: 0.02,
  discrimination: 1.2,
  thresholds: [-1.5, -0.5, 0.5, 1.5]
};
const levels = [2, 3, 4, 3, 2, 3, 4, 3];
const observations: HabitStateObservation[] = [];
for (let index = 0; index < 40; index++) {
  const level = levels[index % levels.length]!;
  let transition: HabitStateObservation["transition"] = "none";
  if (index >= 2) {
    const previous = levels[(index - 1) % levels.length]!;
    const older = levels[(index - 2) % levels.length]!;
    if (level <= previous - 2 && previous <= older) transition = "decline";
    else if (level > previous && previous > older) transition = "reinforcement";
  }
  observations.push({
    atMs: (index + 1) * DAY,
    level: (level as HabitStateObservation["level"])!,
    transition
  });
}

test("evaluate exposes every comparison baseline on the exact holdout days", () => {
  const prepared = preparePersonalHabitFit(observations, prior);
  assert.equal(prepared.canPropose, true);
  const fit = prepared.evaluate();
  const baselinePredictions = fit.baselinePredictions;
  assert.ok(baselinePredictions);
  assert.ok(fit.predictions.length >= 8);
  for (const name of ["last", "median", "mean", "ewma", "incumbent"] as const) {
    const rows:
      | { atMs: number; actual: number; probabilities: number[] }[]
      | undefined = baselinePredictions[name];
    if (!rows) {
      assert.fail(`missing baseline ${name}`);
      continue;
    }
    assert.equal(rows.length, fit.predictions.length);
    rows.forEach(
      (row: { atMs: number; actual: number; probabilities: number[] }, index: number) => {
        assert.equal(row.atMs, fit.predictions[index]!.atMs);
        assert.equal(row.actual, fit.predictions[index]!.actual);
        assert.equal(row.probabilities.length, 5);
      }
    );
  }
  // The math twin only exists for AI-sourced candidates.
  assert.equal(baselinePredictions.math, undefined);
});
