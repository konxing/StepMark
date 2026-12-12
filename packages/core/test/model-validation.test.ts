import test from "node:test";
import assert from "node:assert/strict";
import {
  blockBootstrap,
  clusterBootstrap,
  decideModelPromotion,
  evaluateOrdinalForecast,
  splitTimeSeries
} from "../src/model-validation.js";

test("the 70 percent training boundary uses exact day counts, including 90 and 170", () => {
  const day = 86_400_000;
  for (let n = 2; n <= 500; n++) {
    const rows = Array.from({ length: n }, (_, i) => ({ atMs: i * day }));
    const { train, test } = splitTimeSeries(rows);
    assert.equal(train.length, Math.floor(7 * n / 10), String(n));
    assert.equal(test[0]!.atMs, train.length * day);
  }
});

const metrics = {
  ordinalLogLoss: 0.8,
  mae: 0.5,
  rmse: 0.7,
  weightedKappa: 0.6,
  intervalCoverage: 0.9,
  intervalWidth: 1.2
};
const gate = {
  minObservations: 12,
  minDistinctDays: 8,
  minHoldoutDays: 4,
  maxFreeParameters: 3
};

test("time split keeps dates together and counts dates instead of rows", () => {
  const day = 86_400_000;
  const rows = [day, 2 * day, 5 * day, 5 * day + 1, 4 * day, 5 * day + 2, 3 * day].map((atMs) => ({
    atMs
  }));
  const split = splitTimeSeries(rows, 0.6);
  assert.deepEqual(
    split.train.map((row) => row.atMs),
    [day, 2 * day, 3 * day]
  );
  assert.deepEqual(
    split.test.map((row) => row.atMs),
    [4 * day, 5 * day, 5 * day + 1, 5 * day + 2]
  );
});

test("ordinal forecast metrics are computed from observed categories", () => {
  assert.throws(() => evaluateOrdinalForecast([{ actual: 0, probabilities: [1, 0] },
    { actual: 0, probabilities: [1, 0, 0, 0, 0] }]), RangeError);
  const result = evaluateOrdinalForecast([
    { actual: 0, probabilities: [0.8, 0.1, 0.05, 0.03, 0.02] },
    { actual: 4, probabilities: [0.01, 0.02, 0.03, 0.14, 0.8] }
  ]);
  assert.equal(result.weightedKappa, 1);
  assert.ok(result.ordinalLogLoss < 0.3);
  assert.equal(result.mae, 0);
});

test("cluster bootstrap requires multiple independent clusters", () => {
  assert.equal(clusterBootstrap([{ cluster: "a", value: 1 }], 200, 1), null);
  const result = clusterBootstrap(
    [
      { cluster: "a", value: 1 },
      { cluster: "b", value: 2 },
      { cluster: "c", value: 3 },
      { cluster: "d", value: 4 },
      { cluster: "e", value: 5 }
    ],
    500,
    1
  );
  assert.ok(result && result.low < 3 && result.high > 3);
});

test("block bootstrap preserves contiguous time blocks", () => {
  const values = Array.from({ length: 40 }, (_, index) => index % 7);
  const interval = blockBootstrap(values, 5, 500, 7);
  assert.ok(interval && interval.low <= 3 && interval.high >= 3);
  assert.equal(blockBootstrap(values.slice(0, 5), 5, 500, 7), null);
});

test("insufficient data is inconclusive", () => {
  const result = decideModelPromotion({
    candidate: metrics,
    baselines: [{ name: "median", metrics: { ...metrics, ordinalLogLoss: 1 } }],
    observationCount: 5,
    distinctDays: 3,
    holdoutDays: 2,
    freeParameters: 2,
    gate,
    identifiable: true,
    stableParameters: true,
    bootstrapImprovement: { low: 0.01, high: 0.2 }
  });
  assert.equal(result.decision, "INCONCLUSIVE");
});

test("a constant holdout has no estimable chance-corrected agreement", () => {
  const result = evaluateOrdinalForecast([{ actual: 0, probabilities: [1, 0, 0, 0, 0] }]);
  assert.equal(result.mae, 0);
  assert.equal(result.weightedKappa, null);
});

test("worse holdout performance rejects candidate", () => {
  const result = decideModelPromotion({
    candidate: metrics,
    baselines: [{ name: "median", metrics: { ...metrics, ordinalLogLoss: 0.7 } }],
    observationCount: 20,
    distinctDays: 12,
    holdoutDays: 6,
    freeParameters: 2,
    gate,
    identifiable: true,
    stableParameters: true,
    bootstrapImprovement: { low: -0.2, high: -0.01 }
  });
  assert.equal(result.decision, "REJECT");
});

test("unidentifiable or boundary-unstable parameters cannot adopt", () => {
  const base = {
    candidate: metrics,
    baselines: [{ name: "median", metrics: { ...metrics, ordinalLogLoss: 1 } }],
    observationCount: 20,
    distinctDays: 12,
    holdoutDays: 6,
    freeParameters: 2,
    gate,
    bootstrapImprovement: { low: 0.01, high: 0.2 }
  };
  assert.equal(
    decideModelPromotion({ ...base, identifiable: false, stableParameters: true }).decision,
    "INCONCLUSIVE"
  );
  assert.equal(
    decideModelPromotion({ ...base, identifiable: true, stableParameters: false }).decision,
    "INCONCLUSIVE"
  );
});

test("candidate must beat the best baseline, not only the last observation", () => {
  const result = decideModelPromotion({
    candidate: metrics,
    baselines: [
      { name: "last", metrics: { ...metrics, ordinalLogLoss: 1 } },
      { name: "median", metrics: { ...metrics, ordinalLogLoss: 0.7 } }
    ],
    observationCount: 20,
    distinctDays: 12,
    holdoutDays: 6,
    freeParameters: 2,
    gate,
    identifiable: true,
    stableParameters: true,
    bootstrapImprovement: { low: 0.01, high: 0.2 }
  });
  assert.equal(result.decision, "REJECT");
});

test("supported improvement can adopt", () => {
  const result = decideModelPromotion({
    candidate: metrics,
    baselines: [{ name: "median", metrics: { ...metrics, ordinalLogLoss: 1 } }],
    observationCount: 20,
    distinctDays: 12,
    holdoutDays: 6,
    freeParameters: 2,
    gate,
    identifiable: true,
    stableParameters: true,
    bootstrapImprovement: { low: 0.01, high: 0.2 }
  });
  assert.equal(result.decision, "ADOPT");
});
