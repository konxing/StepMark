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

// Pins the exact grid-posterior output before any performance refactor.
test("grid posterior output stays identical after internal grid caching", () => {
  const rows = workload();
  const coarse = fitHabitStateGrid(rows, prior, prior, { fineGrid: false });
  const fine = fitHabitStateGrid(rows, prior, prior, { fineGrid: true });

  assert.deepEqual(coarse.fittedKeys, ["alpha", "beta", "rho"]);
  close(coarse.parameters.alpha, 0.17762307660811832);
  close(coarse.parameters.beta, 0.21837719388935992);
  close(coarse.parameters.rho, 0.13053470511248624);
  close(coarse.posteriorSd.alpha!, 0.07491994493399423);
  close(coarse.posteriorSd.beta!, 0.06492982974895027);
  close(coarse.posteriorSd.rho!, 0.07146515743342731);

  assert.deepEqual(fine.fittedKeys, ["alpha", "beta", "rho"]);
  close(fine.parameters.alpha, 0.18206173222608227);
  close(fine.parameters.beta, 0.2368780689067688);
  close(fine.parameters.rho, 0.14459874263971426);
  close(fine.posteriorSd.alpha!, 0.07210009193919517);
  close(fine.posteriorSd.beta!, 0.06334742130917523);
  close(fine.posteriorSd.rho!, 0.06796367358964751);
});
