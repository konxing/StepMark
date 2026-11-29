import test from "node:test";
import assert from "node:assert/strict";
import {
  fitHabitStateGrid,
  chronologicalHabitRatings,
  assimilateHabitRating,
  updateHabitLatentState,
  type HabitStateParameters
} from "../src/habit-state-space.js";

const DAY = 86_400_000;
const parameters: HabitStateParameters = {
  alpha: 0.1,
  beta: 0.08,
  rho: 0.12,
  hMax: 4,
  hMin: 0,
  q: 0.02,
  discrimination: 1.2,
  thresholds: [-1.5, -0.5, 0.5, 1.5]
};

test("silence increases uncertainty without reducing the latent mean", () => {
  const next = updateHabitLatentState(
    { mean: 3, variance: 0.1, lastEvidenceAtMs: 0 },
    parameters,
    { atMs: 0, transition: "none" },
    100 * DAY
  );
  assert.equal(next.mean, 3);
  assert.ok(next.variance > 0.1);
});

test("decline and recovery move in opposite directions", () => {
  const base = { mean: 3, variance: 0.1, lastEvidenceAtMs: 0 };
  const down = updateHabitLatentState(
    base,
    parameters,
    { atMs: 1, transition: "decline", level: 1 },
    2
  );
  const up = updateHabitLatentState(
    base,
    parameters,
    { atMs: 1, transition: "recovery", level: 3 },
    2
  );
  assert.ok(down.mean < base.mean);
  assert.ok(up.mean > base.mean);
});

test("ordinal observations are conditioned without leaving state bounds", () => {
  const next = updateHabitLatentState(
    { mean: 2, variance: 0.4, lastEvidenceAtMs: 0 },
    parameters,
    { atMs: DAY, transition: "none", level: 4 },
    2 * DAY
  );
  assert.ok(next.mean >= parameters.hMin && next.mean <= parameters.hMax);
  assert.ok(next.variance >= 0);
});

test("grid fitting refuses insufficient or unidentifiable data", () => {
  const result = fitHabitStateGrid(
    [
      { atMs: DAY, level: 3, transition: "reinforcement" },
      { atMs: 2 * DAY, level: 3, transition: "reinforcement" }
    ],
    parameters
  );
  assert.equal(result.fitted, false);
  assert.equal(result.parameters.alpha, parameters.alpha);
});

test("grid fitting accepts repeated evidence of multiple transition types", () => {
  const observations = Array.from({ length: 16 }, (_, index) => ({
    atMs: (index + 1) * DAY,
    level: (index % 4 === 0 ? 1 : index % 3 === 0 ? 4 : 2) as 0 | 1 | 2 | 3 | 4,
    transition: (index % 4 === 0 ? "decline" : index % 3 === 0 ? "recovery" : "reinforcement") as
      | "decline"
      | "recovery"
      | "reinforcement"
  }));
  const result = fitHabitStateGrid(observations, parameters);
  assert.equal(result.fitted, true);
  assert.ok(result.posteriorSd.alpha! >= 0);
  assert.ok(result.parameters.alpha > 0 && result.parameters.alpha < 1);
});

test("sparse trajectories fit only supported rates and preserve an established recovery rate", () => {
  const rows = Array.from({ length: 30 }, (_, index) => ({
    atMs: DAY * (index + 1),
    level: (index % 5) as 0 | 1 | 2 | 3 | 4,
    transition: index % 2 ? ("reinforcement" as const) : ("decline" as const)
  }));
  const result = fitHabitStateGrid(rows, parameters, { ...parameters, rho: 0.37 });
  assert.deepEqual(result.fittedKeys, ["alpha", "beta"]);
  assert.equal(result.parameters.rho, 0.37);
  assert.equal(result.posteriorSd.rho, undefined);
});

test("one day of repeated positive transitions and a final-day transition cannot identify alpha", () => {
  const rows = Array.from({ length: 20 }, (_, index) => ({
    atMs: index * DAY,
    level: 2 as const,
    transition: index === 5 || index === 19 ? ("reinforcement" as const) : ("none" as const)
  }));
  rows.push({ ...rows[5]!, atMs: 5 * DAY + 1 });
  assert.deepEqual(fitHabitStateGrid(rows, parameters).fittedKeys, []);
});

test("equal-time reports have no arbitrary order for state estimation or forecasts", () => {
  const rows = [
    { atMs: 1, level: 0 },
    { atMs: 1, level: 1 },
    { atMs: 2, level: 3 },
    { atMs: 2, level: 3 }
  ];
  assert.deepEqual(chronologicalHabitRatings(rows), [{ atMs: 2, level: 3 }]);
  assert.deepEqual(chronologicalHabitRatings(rows.reverse()), [{ atMs: 2, level: 3 }]);
});

test("a rating-derived transition cannot improve the likelihood of that same answer", () => {
  const state = { mean: 2, variance: 0.4, lastEvidenceAtMs: 0 };
  const rating = { atMs: DAY, level: 4 as const };
  const reinforce = assimilateHabitRating(state, parameters, {
    ...rating,
    transition: "reinforcement"
  });
  const decline = assimilateHabitRating(state, parameters, { ...rating, transition: "decline" });
  assert.equal(reinforce.logLikelihood, decline.logLikelihood);
  assert.ok(reinforce.state.mean > decline.state.mean);
});
