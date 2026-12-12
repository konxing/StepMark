import assert from "node:assert/strict";
import test from "node:test";
import { benchmarkLevel, matchedErrors, stressTest } from "./compare-robust-level.mjs";

test("paired forecasts never see the target date, target value or later reports", () => {
  const diary = Array.from({ length: 20 }, (_, day) => ({ day, score: day % 2 ? 90 : 10 }));
  const start = matchedErrors(diary);
  const altered = matchedErrors(diary.map(row => row.day < 14 ? row : { day: row.day + 200, score: 100 }));
  for (const [name, errors] of Object.entries(start)) {
    assert.equal(errors.length, 6);
    assert.ok(Math.abs(errors[0] + 10 - (altered[name][0] + 100)) < 1e-10);
  }
  assert.equal(matchedErrors(diary.slice(0, 19)), null);
});

test("regular calendar ties do not promote the model and zero remains a valid outcome", () => {
  const rows = Array.from({ length: 90 }, (_, day) => ({ day, score: 0 }));
  const summary = benchmarkLevel([...Array(25).fill(rows), []]);
  assert.equal(summary.included, 25);
  assert.equal(summary.possible, 675);
  assert.equal(summary.targets, summary.possible);
  assert.equal(summary.metrics.wolf.rmse, 0);
  assert.equal(summary.stableWin, false);
  assert.deepEqual(summary.comparisons.kalman.ci95, { low: 0, high: 0 });
});

test("robust downweighting resists an isolated spike but delays a real level shift", () => {
  const { wolf, kalman } = stressTest();
  assert.ok(wolf.postSpikeMae < kalman.postSpikeMae);
  assert.ok(wolf.observationsToHalfShift > kalman.observationsToHalfShift);
});
