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

test("the global prior keeps at least a fifth of the fitted mean after precision weighting", async () => {
  const { resolveShrinkagePrior } = await import("../src/personal-parameters.js");
  const globalPrior = { mean: 0.1, sd: 0.15 };
  const user = { mean: 0.2, sd: 0.04, count: 40 };
  const result = resolveShrinkagePrior({
    globalPrior,
    userEstimates: [user],
    subjectEstimate: null
  });
  assert.ok(
    Math.abs(result.mean - 0.18) < 1e-12,
    `global contribution fell below 20% at ${result.mean}`
  );
  assert.deepEqual(result.weights, { global: 0.2, user: 0.8, subject: 0 });
  // Within-layer variance and disagreement must use the same effective mixture.
  const variance = 0.2 * (0.15 ** 2 + 0.08 ** 2) + 0.8 * (0.04 ** 2 + 0.02 ** 2);
  assert.ok(Math.abs(result.sd ** 2 - variance) < 1e-12);
});

test("reported shares and source explain the actual prior even when precision reverses the ranking", async () => {
  const { resolveShrinkagePrior } = await import("../src/personal-parameters.js");
  const globalPrior = { mean: 0.1, sd: 0.15 };
  const user = { mean: 0.2, sd: 0.04, count: 2 };
  const result = resolveShrinkagePrior({
    globalPrior,
    userEstimates: [user],
    subjectEstimate: null
  });
  // Nominal shares are 6:1, then precision changes their relative influence.
  const expectedGlobal = 6 / 0.15 ** 2 / (6 / 0.15 ** 2 + 1 / 0.04 ** 2);
  assert.ok(Math.abs(result.weights.global - expectedGlobal) < 1e-12);
  assert.ok(
    Math.abs(result.mean - (0.1 * result.weights.global + 0.2 * result.weights.user)) < 1e-12
  );
  assert.equal(result.source, "user");
});

test("the floor preserves the relative precision of the two personal layers", async () => {
  const { resolveShrinkagePrior } = await import("../src/personal-parameters.js");
  const result = resolveShrinkagePrior({
    globalPrior: { mean: 0.1, sd: 0.15 },
    userEstimates: [{ mean: 0.2, sd: 0.04, count: 12 }],
    subjectEstimate: { mean: 0.3, sd: 0.02, count: 8 }
  });
  assert.ok(Math.abs(result.weights.user - 0.16) < 1e-12);
  assert.ok(Math.abs(result.weights.subject - 0.64) < 1e-12);
  assert.ok(Math.abs(result.mean - (0.2 * 0.1 + 0.16 * 0.2 + 0.64 * 0.3)) < 1e-12);
  assert.equal(result.source, "subject");
});

test("extreme positive uncertainties cannot produce non-finite fitted priors", async () => {
  const { resolveShrinkagePrior } = await import("../src/personal-parameters.js");
  for (const sd of [Number.MIN_VALUE, 1e-200, 1e200, Number.MAX_VALUE]) {
    const result = resolveShrinkagePrior({
      globalPrior: { mean: 0.1, sd: 0.15 },
      userEstimates: [{ mean: 0.2, sd, count: 40 }],
      subjectEstimate: null
    });
    assert.ok(Number.isFinite(result.mean) && result.mean >= 0.1 && result.mean <= 0.18 + 1e-12);
    assert.ok(Number.isFinite(result.sd) && result.sd > 0);
    assert.ok(result.weights.global >= 0.2);
  }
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
