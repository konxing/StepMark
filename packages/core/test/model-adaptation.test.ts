import test from "node:test";
import assert from "node:assert/strict";
import { clampAdaptationRequest, constrainRateProposal } from "../src/model-adaptation.js";

const fittedKeys = ["alpha", "beta", "rho"] as const;
const availableModels = ["habit-state-space-v1", "habit-evidence-baseline-v1"];

test("adaptation requests are clamped to fitted keys, known models and bounded radius", () => {
  const verdict = clampAdaptationRequest(
    {
      refit: true,
      targetKeys: ["alpha", "q", "alpha"],
      priorLayer: "everyone",
      evidenceWeight: "personal",
      searchRadius: 0.9,
      strategy: "fine",
      candidateModelCode: "unknown-model"
    },
    { fittedKeys, availableModels }
  );
  assert.equal(verdict.request.refit, true);
  assert.deepEqual(verdict.request.targetKeys, ["alpha"]);
  assert.equal(verdict.request.priorLayer, "global");
  assert.equal(verdict.request.evidenceWeight, "personal");
  assert.equal(verdict.request.searchRadius, 0.05);
  assert.equal(verdict.request.strategy, "fine");
  assert.equal(verdict.request.candidateModelCode, null);
  assert.ok(verdict.reasons.includes("unsupported_target_removed"));
  assert.ok(verdict.reasons.includes("candidate_model_unavailable"));
  assert.equal(verdict.accepted, false);
});

test("a refused refit cannot carry rate changes", () => {
  const verdict = clampAdaptationRequest(null, { fittedKeys, availableModels });
  assert.equal(verdict.request.refit, false);
  assert.deepEqual(verdict.request.targetKeys, ["alpha", "beta", "rho"]);
  assert.equal(verdict.accepted, false);
});

test("a clean request is accepted and keeps only registered candidate models", () => {
  const verdict = clampAdaptationRequest(
    {
      refit: true,
      targetKeys: ["beta"],
      priorLayer: "user",
      evidenceWeight: "conservative",
      searchRadius: 0.02,
      strategy: "coarse",
      candidateModelCode: "habit-state-space-v1",
      rationale: " steady decline "
    },
    { fittedKeys, availableModels }
  );
  assert.equal(verdict.accepted, true);
  assert.deepEqual(verdict.reasons, []);
  assert.equal(verdict.request.candidateModelCode, "habit-state-space-v1");
  assert.equal(verdict.request.rationale, "steady decline");
});

test("rate proposals outside targets or the search radius are dropped", () => {
  const constrained = constrainRateProposal(
    { alpha: 0.15, beta: 0.2, rho: 0.2 },
    {
      targetKeys: ["alpha", "beta"],
      mathRates: { alpha: 0.14, beta: 0.1, rho: 0.12 },
      searchRadius: 0.02
    }
  );
  assert.deepEqual(constrained, { alpha: 0.15 });
});
