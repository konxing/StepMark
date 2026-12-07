import test from "node:test";
import assert from "node:assert/strict";
import {
  fitHabitStateGrid,
  type HabitStateObservation,
  type HabitStateParameters
} from "../src/index.js";

const DAY = 86_400_000;
const levels = [1, 3, 2, 4, 2, 3, 4, 1] as const;
const transitions = [
  "reinforcement",
  "decline",
  "recovery",
  "none",
  "reinforcement",
  "none"
] as const;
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

function workload(): HabitStateObservation[] {
  return Array.from({ length: 500 }, (_, index) => ({
    atMs: index * DAY,
    level: levels[index % levels.length]!,
    transition: transitions[index % transitions.length]!
  }));
}

function close(value: number, expected: number) {
  assert.ok(Math.abs(value - expected) <= 1e-12, `${value} != ${expected}`);
}

// Independent probability-space reference with candidate-cell volumes.
test("grid posterior output matches the independent cell-width reference", () => {
  const rows = workload();
  const coarse = fitHabitStateGrid(rows, prior, prior, { fineGrid: false });
  const fine = fitHabitStateGrid(rows, prior, prior, { fineGrid: true });

  assert.deepEqual(coarse.fittedKeys, ["alpha", "beta", "rho"]);
  close(coarse.parameters.alpha, 0.1705317722901307);
  close(coarse.parameters.beta, 0.2222498453840471);
  close(coarse.parameters.rho, 0.1473100301952419);
  close(coarse.posteriorSd.alpha!, 0.0647290045444750);
  close(coarse.posteriorSd.beta!, 0.0557390768559949);
  close(coarse.posteriorSd.rho!, 0.0688581088716891);

  assert.deepEqual(fine.fittedKeys, ["alpha", "beta", "rho"]);
  close(fine.parameters.alpha, 0.1923118105084261);
  close(fine.parameters.beta, 0.2595683082532110);
  close(fine.parameters.rho, 0.1719237192965202);
  close(fine.posteriorSd.alpha!, 0.0607604387669480);
  close(fine.posteriorSd.beta!, 0.0489584588466159);
  close(fine.posteriorSd.rho!, 0.0662933421984481);
});
