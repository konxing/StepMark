import test from "node:test";
import assert from "node:assert/strict";
import {
  evaluateStateSpaceForecast,
  filterOrdinalStateSpace,
  filterOrdinalStateSpaceHoldout,
  filterDynamicIrt,
  simulateDynamicIrt,
  simulateOrdinalStateSpace,
  selectStateSpaceQ
} from "../src/research-ordinal-state-space.js";

const DAY = 86_400_000;
const params = { q: 0.05, discrimination: 1.2, thresholds: [-1.5, -0.5, 0.5, 1.5] as const };

test("ordinal state-space simulation is deterministic", () => {
  const first = simulateOrdinalStateSpace({ persons: 5, days: 20, seed: 42, ...params });
  const second = simulateOrdinalStateSpace({ persons: 5, days: 20, seed: 42, ...params });
  assert.deepEqual(first, second);
  assert.equal(first.length, 100);
});

test("missing observations increase variance without moving the mean", () => {
  const filtered = filterOrdinalStateSpace(
    [
      { personId: "a", atMs: 0, level: 3 },
      { personId: "a", atMs: 10 * 86_400_000, level: null }
    ],
    params
  );
  assert.equal(filtered[0]?.mean, filtered[1]?.mean);
  assert.ok(filtered[1]!.variance > filtered[0]!.variance);
});

test("forecast evaluation reports candidate and simple baselines", () => {
  const rows = simulateOrdinalStateSpace({ persons: 20, days: 40, seed: 42, ...params });
  const filtered = filterOrdinalStateSpace(rows, params);
  const metrics = evaluateStateSpaceForecast(filtered);
  assert.ok(Number.isFinite(metrics.candidate.ordinalLogLoss));
  assert.ok(Number.isFinite(metrics.baselines.last.ordinalLogLoss));
  assert.ok(Number.isFinite(metrics.baselines.ewma.ordinalLogLoss));
});

test("q selection uses a separate calibration cohort", () => {
  const rows = simulateOrdinalStateSpace({ persons: 20, days: 40, seed: 7, ...params });
  const calibration = rows.filter((row) => Number(row.personId.slice(1)) < 14);
  const selected = selectStateSpaceQ(calibration, [0.01, 0.05, 0.2]);
  assert.ok([0.01, 0.05, 0.2].includes(selected.q));
  assert.ok(Number.isFinite(selected.metrics.candidate.ordinalLogLoss));
});

test("holdout filtering starts from training state and scores only future rows", () => {
  const rows = simulateOrdinalStateSpace({ persons: 10, days: 40, seed: 42, ...params });
  const train = rows.filter((row) => row.atMs < 28 * DAY);
  const test = rows.filter((row) => row.atMs >= 28 * DAY);
  const filtered = filterOrdinalStateSpaceHoldout(train, test, params);
  assert.equal(filtered.length, test.length);
  assert.ok(filtered.every((row) => row.atMs >= 28 * DAY));
  const metrics = evaluateStateSpaceForecast(filtered);
  assert.ok(Number.isFinite(metrics.candidate.ordinalLogLoss));
});

test("dynamic IRT uses item-specific observation parameters", () => {
  const items = [
    { discrimination: 0.8, thresholds: [-1, 0, 1, 2] as const },
    { discrimination: 1.6, thresholds: [-2, -0.5, 0.5, 1] as const }
  ];
  const rows = simulateDynamicIrt({ persons: 10, days: 20, seed: 7, q: 0.05, items });
  const filtered = filterDynamicIrt(rows, { q: 0.05, items });
  assert.equal(filtered.length, rows.length);
  assert.ok(filtered.every((row) => row.probabilities.length === 5));
});
