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
