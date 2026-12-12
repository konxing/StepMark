import test from "node:test";
import assert from "node:assert/strict";
import {
  gradedResponseProbability,
  logLossForProbability,
  orderedLogLoss,
  sigmoid,
  weightedKappa
} from "../src/ordinal.js";

test("sigmoid is stable at extreme inputs", () => {
  assert.equal(sigmoid(0), 0.5);
  assert.equal(sigmoid(1000), 1);
  assert.equal(sigmoid(-1000), 0);
});

test("GRM probabilities are normalized with the center category dominant at theta zero", () => {
  const probabilities = [0, 1, 2, 3, 4].map((level) =>
    gradedResponseProbability(level, 0, 1.2, [-1.5, -0.5, 0.5, 1.5])
  );
  assert.ok(probabilities.every((value) => value >= 0 && value <= 1));
  assert.ok(Math.abs(probabilities.reduce((sum, value) => sum + value, 0) - 1) < 1e-9);
  assert.ok(probabilities[2]! > probabilities[1]!);
  assert.ok(probabilities[2]! > probabilities[3]!);
  assert.ok(probabilities[1]! > probabilities[0]!);
  assert.ok(probabilities[3]! > probabilities[4]!);
});

test("ordinal log loss rewards probability on the observed level", () => {
  const good = orderedLogLoss(2, [0.05, 0.15, 0.6, 0.15, 0.05]);
  const poor = orderedLogLoss(2, [0.7, 0.15, 0.05, 0.05, 0.05]);
  assert.ok(good < poor);
  assert.throws(() => orderedLogLoss(5, [0.2, 0.2, 0.2, 0.2, 0.2]), RangeError);
});

test("weighted kappa distinguishes perfect and poor agreement", () => {
  assert.equal(weightedKappa([0, 1, 2], [0, 1, 2]), 1);
  assert.ok(weightedKappa([0, 1, 2], [2, 1, 0]) < 0);
  assert.equal(weightedKappa([2, 2], [2, 2]), 1);
});

test("invalid GRM thresholds are rejected", () => {
  assert.throws(() => gradedResponseProbability(1, 0, 1, [-1, 0, 2, 1]), RangeError);
  assert.throws(() => gradedResponseProbability(0, 0, 1, []), RangeError);
});

test("impossible probability masses are not forecasts, while valid zero outcomes are misses", () => {
  for (const row of [[0, 0, 0, 0.01, 0], [1, 1], new Array<number>(5), [1]]) {
    assert.throws(() => orderedLogLoss(0, row), RangeError);
  }
  for (const p of [-1, 1.01, Infinity, NaN]) assert.throws(() => logLossForProbability(p), RangeError);
  assert.equal(orderedLogLoss(0, [0, 1]), -Math.log(Number.EPSILON));
});

test("GRM mirror tails and narrow middle categories retain positive mass", () => {
  const thresholds = [-1.5, -0.5, 0.5, 1.5];
  for (let i = 0; i <= 4; i++) {
    const p = gradedResponseProbability(i, 40, 1, thresholds);
    const mirrored = gradedResponseProbability(4 - i, -40, 1, thresholds);
    assert.ok(p > 0 && Math.abs(p / mirrored - 1) < 1e-12);
  }
  assert.ok(Math.abs(gradedResponseProbability(1, 0, 1, [0, 1e-18]) / 2.5e-19 - 1) < 1e-12);
});
