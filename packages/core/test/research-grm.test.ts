import test from "node:test";
import assert from "node:assert/strict";
import { fitGrmGrid, simulateGrm, summarizeRecovery, type GrmItem } from "../src/research-grm.js";

const items: GrmItem[] = [
  { discrimination: 1.2, thresholds: [-1.5, -0.5, 0.5, 1.5] },
  { discrimination: 0.8, thresholds: [-1, 0, 1, 2] },
  { discrimination: 1.6, thresholds: [-2, -0.5, 0.5, 1] }
];

test("GRM simulation is deterministic and produces valid categories", () => {
  const first = simulateGrm(items, [-1, 0, 1], 42);
  const second = simulateGrm(items, [-1, 0, 1], 42);
  assert.deepEqual(first, second);
  assert.equal(first.length, 9);
  assert.ok(first.every((row) => Number.isInteger(row.level) && row.level >= 0 && row.level <= 4));
});

test("grid fit recovers synthetic item parameters approximately", () => {
  const abilities = Array.from({ length: 250 }, (_, index) => -2.5 + (5 * index) / 249);
  const responses = simulateGrm(items, abilities, 42);
  const fit = fitGrmGrid(responses, items.length, {
    maxIterations: 100,
    discriminationGrid: [0.5, 0.8, 1.2, 1.6, 2],
    thresholdGrid: [-2, -1.5, -1, -0.5, 0, 0.5, 1, 1.5, 2]
  });
  assert.equal(fit.converged, true);
  const summary = summarizeRecovery(items, fit.items);
  assert.ok(summary.discriminationMae < 0.5);
  assert.ok(summary.thresholdMae < 0.6);
});

test("grid fit refuses unidentified items", () => {
  const fit = fitGrmGrid([{ ability: 0, personIndex: 0, itemIndex: 0, level: 2 }], 1, {
    maxIterations: 10,
    discriminationGrid: [1],
    thresholdGrid: [-1, 0, 1, 2]
  });
  assert.equal(fit.converged, false);
});
