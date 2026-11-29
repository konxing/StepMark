import test from "node:test";
import assert from "node:assert/strict";
import {
  compareForgettingCurves,
  fitHalfLifeGrid,
  halfLifeProbability,
  powerLawProbability
} from "../src/research-half-life.js";

const DAY = 86_400_000;

test("half-life probability has the expected anchors and monotonicity", () => {
  assert.equal(halfLifeProbability(0, 7 * DAY), 1);
  assert.equal(halfLifeProbability(7 * DAY, 7 * DAY), 0.5);
  assert.ok(halfLifeProbability(14 * DAY, 7 * DAY) < 0.5);
  assert.ok(powerLawProbability(7 * DAY, 7 * DAY) <= 0.5);
});

test("invalid half-life inputs fail closed", () => {
  assert.throws(() => halfLifeProbability(-1, 7 * DAY), RangeError);
  assert.throws(() => halfLifeProbability(DAY, 0), RangeError);
});

test("grid fit recovers a synthetic half-life", () => {
  const halfLife = 10 * DAY;
  const observations = Array.from({ length: 200 }, (_, index) => {
    const elapsedMs = (index % 30) * DAY;
    const probability = halfLifeProbability(elapsedMs, halfLife);
    return { elapsedMs, correct: ((index * 37) % 101) / 100 < probability };
  });
  const fit = fitHalfLifeGrid(observations, {
    minHalfLifeMs: DAY,
    maxHalfLifeMs: 30 * DAY,
    gridSize: 60
  });
  assert.equal(fit.sampleCount, 200);
  assert.ok(Math.abs(fit.halfLifeMs - halfLife) < 5 * DAY);
});

test("small samples return a conservative baseline flag", () => {
  const fit = fitHalfLifeGrid([{ elapsedMs: 0, correct: true }], {
    minHalfLifeMs: DAY,
    maxHalfLifeMs: 30 * DAY,
    gridSize: 20
  });
  assert.equal(fit.conservativeBaseline, true);
});

test("power-law curve is fitted independently", () => {
  const halfLife = 10 * DAY;
  const observations = Array.from({ length: 200 }, (_, index) => {
    const elapsedMs = (index % 30) * DAY;
    const probability = powerLawProbability(elapsedMs, halfLife);
    return { elapsedMs, correct: ((index * 37) % 101) / 100 < probability };
  });
  const result = compareForgettingCurves(observations, {
    minHalfLifeMs: DAY,
    maxHalfLifeMs: 30 * DAY,
    gridSize: 60
  });
  assert.ok(result.powerLaw.logLoss < result.halfLife.logLoss);
});

test("curve comparison reports all metrics", () => {
  const observations = Array.from({ length: 80 }, (_, index) => ({
    elapsedMs: (index % 20) * DAY,
    correct: index % 3 !== 0
  }));
  const result = compareForgettingCurves(observations, {
    minHalfLifeMs: DAY,
    maxHalfLifeMs: 30 * DAY,
    gridSize: 30
  });
  assert.ok(Number.isFinite(result.halfLife.brier));
  assert.ok(Number.isFinite(result.powerLaw.brier));
  assert.ok(Number.isFinite(result.constant.brier));
});
