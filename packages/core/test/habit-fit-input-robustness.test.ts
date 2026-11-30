import test from "node:test";
import assert from "node:assert/strict";
import { fitHabitStateGrid, type HabitStateObservation, type HabitStateParameters } from "../src/index.js";

const DAY = 86_400_000;
const levels = [1, 3, 2, 4, 2, 3, 4, 1] as const;
const transitions = ["reinforcement", "decline", "recovery", "none", "reinforcement", "none"] as const;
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

function workload(count: number): HabitStateObservation[] {
  return Array.from({ length: count }, (_, index) => ({
    atMs: (index + 1) * DAY,
    level: levels[index % levels.length]!,
    transition: transitions[index % transitions.length]!
  }));
}

test("invalid observation timestamps fail with a controlled RangeError", () => {
  for (const atMs of [NaN, Infinity, -Infinity, -1]) {
    assert.throws(
      () => fitHabitStateGrid([{ atMs, level: 3, transition: "none" }], prior, prior),
      RangeError,
      `atMs=${atMs} must be rejected as an invalid observation`
    );
  }
});

test("invalid level and transition values fail with a controlled RangeError", () => {
  assert.throws(
    () => fitHabitStateGrid([{ atMs: DAY, level: 9 as never, transition: "none" }], prior, prior),
    RangeError
  );
  assert.throws(
    () =>
      fitHabitStateGrid([{ atMs: DAY, level: 3, transition: "explode" as never }], prior, prior),
    RangeError
  );
});

test("noise inputs are bounded, not crashes", () => {
  assert.equal(fitHabitStateGrid([], prior, prior).fitted, false);
  assert.equal(fitHabitStateGrid(workload(1), prior, prior).fitted, false);
  assert.throws(() => fitHabitStateGrid(workload(501), prior, prior), RangeError);
});

test("order, duplicate agreement and repeated submissions do not change the fit", () => {
  const ordered = workload(40);
  const shuffled = [...ordered].reverse();
  const first = fitHabitStateGrid(ordered, prior, prior);
  const second = fitHabitStateGrid(shuffled, prior, prior);
  assert.deepEqual(second, first);

  const duplicated = ordered.flatMap((row) => [row, { ...row }]);
  assert.deepEqual(fitHabitStateGrid(duplicated, prior, prior), first);

  // A conflicting same-timestamp group is omitted until clarified.
  const conflicting = [...ordered, { ...ordered[0]!, level: 4 as const }];
  assert.deepEqual(fitHabitStateGrid(conflicting, prior, prior), fitHabitStateGrid(ordered.slice(1), prior, prior));
});
