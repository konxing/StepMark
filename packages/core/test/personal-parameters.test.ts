import test from "node:test";
import assert from "node:assert/strict";
import { updateAbilityLatentState } from "../src/ability-state-space.js";
import { checkIdentifiability, partialPool } from "../src/personal-parameters.js";

const DAY = 86_400_000;
const parameters = {
  q: 0.02,
  discrimination: 1.2,
  thresholds: [-1.5, -0.5, 0.5, 1.5] as const,
  calibrated: true
};

test("silence increases ability uncertainty without lowering theta", () => {
  const next = updateAbilityLatentState(
    { mean: 1, variance: 0.2, lastObservationAtMs: 0 },
    parameters,
    null,
    100 * DAY
  );
  assert.equal(next.mean, 1);
  assert.ok(next.variance > 0.2);
});

test("uncalibrated tasks never condition a user-facing latent ability", () => {
  const next = updateAbilityLatentState(
    { mean: 1, variance: 0.2, lastObservationAtMs: 0 },
    { ...parameters, calibrated: false },
    { atMs: DAY, level: 4 },
    2 * DAY
  );
  assert.equal(next.mean, 1);
  assert.equal(next.calibrated, false);
});

test("calibrated ordinal evidence updates the latent state", () => {
  const next = updateAbilityLatentState(
    { mean: 0, variance: 0.5, lastObservationAtMs: 0 },
    parameters,
    { atMs: DAY, level: 4 },
    2 * DAY
  );
  assert.ok(next.mean > 0);
  assert.equal(next.calibrated, true);
});

test("partial pooling shrinks sparse subjects toward user and global priors", () => {
  const globalPrior = { mean: 0, sd: 1 };
  const user = [{ mean: 0.4, sd: 0.3, count: 20 }];
  const sparse = partialPool(globalPrior, user, { mean: 2, sd: 2, count: 1 });
  const strong = partialPool(globalPrior, user, { mean: 2, sd: 0.2, count: 30 });
  assert.ok(sparse.mean < strong.mean);
  assert.equal(sparse.source, "user");
  assert.equal(strong.source, "subject");
});

test("no user data falls back to the global prior", () => {
  const result = partialPool({ mean: -0.2, sd: 1.5 }, [], null);
  assert.equal(result.mean, -0.2);
  assert.equal(result.source, "global");
});

test("identifiability rejects boundary-only and tiny parameter sets", () => {
  assert.equal(checkIdentifiability({ alpha: 0.1, beta: 0.08, rho: 0.12 }, 20), true);
  assert.equal(checkIdentifiability({ alpha: 0, beta: 0, rho: 0 }, 20), false);
  assert.equal(checkIdentifiability({ alpha: 0.1, beta: 0.08, rho: 0.12 }, 2), false);
});
