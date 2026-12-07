import test from "node:test";
import assert from "node:assert/strict";
import { updateAbilityLatentState, type AbilityLatentState } from "../src/ability-state-space.js";

const DAY = 86_400_000;
const parameters = {
  q: 0.02,
  discrimination: 1.2,
  thresholds: [-1.5, -0.5, 0.5, 1.5] as const,
  calibrated: true
};

test("silent updates accumulate uncertainty once and leave the ability evidence time unchanged", () => {
  const initial = { mean: 1, variance: 0.2, lastObservationAtMs: 0 };
  const predict = (state: AbilityLatentState, day: number) =>
    updateAbilityLatentState(state, parameters, null, day * DAY);
  const direct = predict(initial, 20);
  const stepped = predict(predict(predict(predict(initial, 5), 10), 15), 20);
  assert.equal(direct.mean, 1);
  assert.equal(stepped.mean, direct.mean);
  assert.ok(Math.abs(direct.variance - (0.2 + 20 * parameters.q)) < 1e-12);
  assert.ok(Math.abs(stepped.variance - direct.variance) < 1e-12);
  assert.equal(stepped.lastObservationAtMs, 0);
  assert.equal(stepped.stateAtMs, 20 * DAY);
  const undatedPrior = { ...initial, lastObservationAtMs: null };
  assert.deepEqual(predict(predict(undatedPrior, 5), 20), predict(undatedPrior, 20));
});

test("uncalibrated tasks never condition a user-facing latent ability", () => {
  const next = updateAbilityLatentState(
    { mean: 1, variance: 0.2, lastObservationAtMs: 0 },
    { ...parameters, calibrated: false },
    { atMs: DAY, level: 4 },
    2 * DAY
  );
  assert.equal(next.mean, 1);
  assert.equal(next.lastObservationAtMs, 0);
  assert.equal(next.calibrated, false);
});

test("calibrated ordinal evidence updates the ability state at its occurrence time", () => {
  const initial = { mean: 0, variance: 0.5, lastObservationAtMs: 0 };
  const observation = { atMs: DAY, level: 4 } as const;
  const atOccurrence = updateAbilityLatentState(initial, parameters, observation, DAY);
  const next = updateAbilityLatentState(initial, parameters, observation, 2 * DAY);
  assert.ok(next.mean > 0);
  assert.equal(next.mean, atOccurrence.mean);
  assert.equal(next.variance, atOccurrence.variance + parameters.q);
  assert.equal(next.lastObservationAtMs, DAY);
  assert.equal(next.stateAtMs, 2 * DAY);
  assert.equal(next.calibrated, true);
});

test("three-level shrinkage increases personal influence with evidence", async () => {
  const { resolveShrinkagePrior } = await import("../src/personal-parameters.js");
  const globalPrior = { mean: 0.1, sd: 0.15 };
  const user = [{ mean: 0.2, sd: 0.08, count: 30 }];
  const sparse = resolveShrinkagePrior({
    globalPrior,
    userEstimates: user,
    subjectEstimate: { mean: 0.3, sd: 0.1, count: 2 }
  });
  const rich = resolveShrinkagePrior({
    globalPrior,
    userEstimates: user,
    subjectEstimate: { mean: 0.3, sd: 0.1, count: 60 }
  });
  assert.ok(sparse.mean < rich.mean);
  assert.ok(rich.weights.subject > sparse.weights.subject);
  assert.ok(rich.weights.global >= 0.2 - 1e-9);
  assert.ok(Math.abs(rich.weights.global + rich.weights.user + rich.weights.subject - 1) < 1e-9);
});

test("conservative weighting keeps sparse subjects closer to the verified prior", async () => {
  const { resolveShrinkagePrior } = await import("../src/personal-parameters.js");
  const input = {
    globalPrior: { mean: 0.1, sd: 0.12 },
    userEstimates: [{ mean: 0.18, sd: 0.09, count: 25 }],
    subjectEstimate: { mean: 0.3, sd: 0.1, count: 6 }
  };
  const conservative = resolveShrinkagePrior({ ...input, evidenceWeight: "conservative" });
  const personal = resolveShrinkagePrior({ ...input, evidenceWeight: "personal" });
  assert.ok(personal.mean > conservative.mean);
  assert.ok(personal.weights.subject > conservative.weights.subject);
});

test("no subject or user data falls back to the global layer", async () => {
  const { resolveShrinkagePrior } = await import("../src/personal-parameters.js");
  const result = resolveShrinkagePrior({
    globalPrior: { mean: 0.12, sd: 0.2 },
    userEstimates: [],
    subjectEstimate: null
  });
  assert.equal(result.source, "global");
  assert.equal(result.weights.subject, 0);
  assert.ok(Math.abs(result.mean - 0.12) < 1e-9);
});

test("equally precise parameter estimates get equal weight despite different sample sizes", async () => {
  const { resolveShrinkagePrior } = await import("../src/personal-parameters.js");
  const result = resolveShrinkagePrior({
    globalPrior: { mean: 0.3, sd: 0.15 },
    userEstimates: [
      { mean: 0.2, sd: 0.05, count: 15 },
      { mean: 0.4, sd: 0.05, count: 60 }
    ],
    subjectEstimate: null
  });
  assert.ok(Math.abs(result.mean - 0.3) < 1e-12);
});

test("ability volatility study stays research-only and requires calibrated comparable evidence", async () => {
  const { studyAbilityVolatility } = await import("../src/research-ability-parameters.js");
  const DAY = 86_400_000;
  const parameters = {
    q: 0.02,
    discrimination: 1.2,
    thresholds: [-1.5, -0.5, 0.5, 1.5] as const,
    calibrated: false
  };
  const observations = Array.from({ length: 30 }, (_, index) => ({
    id: `o${index}`,
    atMs: (index + 1) * DAY,
    level: (index % 4) as 0 | 1 | 2 | 3
  }));
  assert.equal(studyAbilityVolatility({ observations, parameters }).usable, false);
  const study = studyAbilityVolatility({
    observations,
    parameters: { ...parameters, calibrated: true }
  });
  assert.equal(study.holdoutDays >= 8, true);
  assert.ok(Number.isFinite(study.candidateLoss));
  assert.ok(Number.isFinite(study.baselineLoss));
  // Research output: either a supported candidate q or an explicit refusal reason.
  assert.equal(study.usable, typeof study.q === "number");
  assert.ok(study.reason.length > 0);
  const sparse = studyAbilityVolatility({
    observations: observations.slice(0, 5),
    parameters: { ...parameters, calibrated: true }
  });
  assert.equal(sparse.usable, false);
  assert.equal(sparse.reason, "insufficient_or_uncalibrated_evidence");
});
