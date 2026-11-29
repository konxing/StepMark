import test from "node:test";
import assert from "node:assert/strict";
import { fitPersonalHabitModel } from "../src/personal-fitting.js";
import type { HabitStateParameters } from "../src/habit-state-space.js";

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

test("personal fitting refuses insufficient evidence", () => {
  for (const input of [[], [{ atMs: DAY, level: 1 as const, transition: "none" as const }]]) {
    assert.equal(fitPersonalHabitModel(input, prior).validation.decision, "INCONCLUSIVE");
  }
  const result = fitPersonalHabitModel(
    [
      { atMs: DAY, level: 3, transition: "reinforcement" },
      { atMs: 2 * DAY, level: 3, transition: "reinforcement" }
    ],
    prior
  );
  assert.equal(result.fit.fitted, false);
  assert.equal(result.validation.decision, "INCONCLUSIVE");
});

test("personal fitting produces finite out-of-sample metrics", () => {
  const observations = Array.from({ length: 40 }, (_, index) => ({
    atMs: (index + 1) * DAY,
    level: (index < 10 ? 1 : index < 20 ? 2 : index < 30 ? 3 : 4) as 0 | 1 | 2 | 3 | 4,
    transition: (index < 10 ? "decline" : index < 20 ? "recovery" : "reinforcement") as
      | "decline"
      | "recovery"
      | "reinforcement"
  }));
  const result = fitPersonalHabitModel(observations, prior);
  assert.equal(result.fit.fitted, true);
  assert.ok(result.candidate);
  assert.ok(result.baselines.last);
  assert.ok(Number.isFinite(result.candidate.ordinalLogLoss));
  assert.ok(Number.isFinite(result.baselines.last.ordinalLogLoss));
  assert.ok(result.baselines.incumbent && result.baselines.mean);
  assert.ok(result.window.trainThrough! < result.window.testFrom!);
  assert.ok(result.holdoutCount >= 4);
  const previousFitAsIncumbent = fitPersonalHabitModel(observations, prior, {
    incumbent: result.fit.parameters
  });
  assert.equal(
    previousFitAsIncumbent.baselines.incumbent?.ordinalLogLoss,
    result.candidate.ordinalLogLoss
  );
  assert.notEqual(previousFitAsIncumbent.validation.decision, "ADOPT");
  const repeat = fitPersonalHabitModel(observations, prior, {
    testedThrough: result.window.testThrough
  });
  assert.equal(repeat.validation.reason, "no_unused_holdout");
  assert.equal(repeat.holdoutCount, 0);
});

test("the split keeps all readings on a shared UTC day together", () => {
  const rows = Array.from({ length: 17 }, (_, index) => ({
    atMs: DAY * (index < 10 ? index + 1 : 11) + index,
    level: 1 as const,
    transition: "none" as const
  }));
  const { window } = fitPersonalHabitModel(rows, prior);
  assert.ok(Math.floor(window.trainThrough! / DAY) < Math.floor(window.testFrom! / DAY));
});

test("future outcomes cannot change earlier one-step predictions", () => {
  const observations = Array.from({ length: 30 }, (_, index) => ({
    atMs: (index + 1) * DAY,
    level: (index % 5) as 0 | 1 | 2 | 3 | 4,
    transition: (index % 4 === 0 ? "decline" : index % 3 === 0 ? "recovery" : "reinforcement") as
      | "decline"
      | "recovery"
      | "reinforcement"
  }));
  const changed = observations.map((row, index) =>
    index === observations.length - 1
      ? { ...row, level: 0 as const, transition: "decline" as const }
      : row
  );
  const first = fitPersonalHabitModel(observations, prior);
  const second = fitPersonalHabitModel(changed, prior);
  assert.deepEqual(
    first.predictions.map((row) => row.probabilities),
    second.predictions.map((row) => row.probabilities)
  );
});

test("an unsupported recovery rate is preserved and untested reinforcement stays inconclusive", () => {
  const rows = Array.from({ length: 40 }, (_, i) => ({
    atMs: (i + 1) * DAY,
    level: (i % 5) as 0 | 1 | 2 | 3 | 4,
    transition: i < 25 && i % 3 === 0 ? ("reinforcement" as const) : ("none" as const)
  }));
  const result = fitPersonalHabitModel(rows, prior, { incumbent: { ...prior, rho: 0.45 } });
  assert.deepEqual(result.fit.fittedKeys, ["alpha"]);
  assert.equal(result.fit.parameters.rho, 0.45);
  assert.equal(result.validation.reason, "missing_later_holdout_for_fitted_transition");
  assert.ok(result.candidate && result.baselines.incumbent);
});

test("the reported log loss and promotion intervals give each holdout day equal weight", () => {
  const rows = Array.from({ length: 50 }, (_, i) => ({
    atMs: (i + 1) * DAY,
    level: (i % 5) as 0 | 1 | 2 | 3 | 4,
    transition: i % 3 === 0 ? ("reinforcement" as const) : ("none" as const)
  }));
  for (let hour = 1; hour < 12; hour++)
    rows.push({ atMs: 49 * DAY + hour * 3600000, level: 0, transition: "none" });
  const result = fitPersonalHabitModel(rows, prior);
  const days = new Map<number, number[]>();
  for (const row of result.predictions) {
    const day = Math.floor(row.atMs / DAY);
    const losses = days.get(day) ?? [];
    losses.push(-Math.log(row.probabilities[row.actual]!));
    days.set(day, losses);
  }
  const average = (values: number[]) =>
    values.reduce((sum, value) => sum + value, 0) / values.length;
  const daily = average([...days.values()].map(average));
  assert.ok(result.candidate && Math.abs(result.candidate.ordinalLogLoss - daily) < 1e-10);
});
