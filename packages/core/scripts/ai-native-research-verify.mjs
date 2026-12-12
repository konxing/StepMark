#!/usr/bin/env node
/**
 * Run the release research engine over the shared fixtures and verify the
 * numerical and scientific contracts independently of the Rust code.
 *
 * Usage (from the repository root, Windows or POSIX):
 *   node --import tsx packages/core/scripts/ai-native-research-verify.mjs [--write]
 *
 * --write records the verified responses under
 *   packages/core/src/ai-native-research/fixtures/expected/
 * and the hydrated lagged score request under docs/validation/ai-native-v3/.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  engineIdentity,
  enginePath,
  expectedDir,
  fixturesDir,
  validationDir
} from "./ai-native-research-path.mjs";

const binary = enginePath();

const write = process.argv.includes("--write");
const results = {};
const checks = [];

const near = (actual, expected, tolerance = 1e-12, label = "value") => {
  assert.equal(typeof actual, "number", `${label} must be a number`);
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${label}: expected ${expected}, received ${actual} (tol ${tolerance})`
  );
};

const readFixture = (name) => readFileSync(join(fixturesDir, name), "utf8");
const parseFixture = (name) => JSON.parse(readFixture(name));

const runLine = (line, label) => {
  const processResult = spawnSync(binary, [], { input: line, encoding: "utf8" });
  if (processResult.error) throw processResult.error;
  assert.equal(processResult.status, 0, `${label}: engine exit ${processResult.status}`);
  const response = JSON.parse(processResult.stdout);
  return response;
};

const runFixture = (name) => {
  const response = runLine(readFixture(name), name);
  results[name] = response;
  return response;
};

const runRequest = (request, name) => {
  const line = JSON.stringify(request);
  const response = runLine(line, name);
  results[name] = response;
  return response;
};

const execute = (name) => {
  const response = runFixture(name);
  assert.equal(response.ok, true, `${name}: expected ok:true`);
  return response.result;
};

const assertRunStatus = (result, status, name) => {
  assert.equal(result.status, status, `${name}: status ${result.status} !== ${status}`);
};

async function main() {
  if (!existsSync(binary)) {
    throw new Error(`release binary not found: ${engineIdentity()}\nrun cargo build --release --locked first`);
  }
  if (write) {
    mkdirSync(expectedDir, { recursive: true });
    mkdirSync(join(validationDir, "requests"), { recursive: true });
  }

  const describe = runFixture("describe.json");
  assert.equal(describe.ok, true);
  assert.equal(describe.result.engineLanguage, "rust");
  assert.equal(describe.result.adoptionAllowed, false);
  assert.ok(describe.result.models.length >= 9);
  const modelCodes = describe.result.models.map((model) => model.modelCode);
  for (const code of [
    "ability-irt-research-v1",
    "habit-dual-v1",
    "stacking-time-v1",
    "evidence-utility-v1",
    "habit-ability-lag-v1",
    "habit-hier-map-v1",
    "ability-context-v1",
    "learning-dual-v1",
    "intervention-rule-v1"
  ]) {
    assert.ok(modelCodes.includes(code), `describe missing ${code}`);
  }
  checks.push("describe lists all nine implemented research models");

  // q select is checked against the existing TypeScript reference.
  const selectFixture = parseFixture("volatility-select.json");
  const select = execute("volatility-select.json");
  assertRunStatus(select, "OK", "volatility-select");
  const {
    studyAbilityVolatility
  } = await import("../src/research-ability-parameters.ts");
  const tsObservations = selectFixture.payload.input.observations.map((row) => ({
    id: row.evidenceId,
    atMs: row.occurredAtMs,
    level: row.value
  }));
  const tsStudy = studyAbilityVolatility({
    observations: tsObservations,
    parameters: selectFixture.payload.input.parameters
  });
  assert.equal(select.output.selectedQ, tsStudy.selectedQ, "selectedQ differs from the TS reference");
  near(select.output.candidateLoss, tsStudy.candidateLoss, 1e-12, "candidateLoss");
  near(select.output.baselineLoss, tsStudy.baselineLoss, 1e-12, "baselineLoss");
  assert.equal(select.output.holdoutDays, tsStudy.holdoutDays);
  assert.equal(select.output.innerValidationDays, tsStudy.innerValidationDays);
  if (tsStudy.improvement) {
    near(select.output.improvement[0], tsStudy.improvement.low, 1e-12, "improvement low");
    near(select.output.improvement[1], tsStudy.improvement.high, 1e-12, "improvement high");
  }
  checks.push("volatility select matches the TypeScript studyAbilityVolatility reference exactly");

  // Predicting the next ordinal state is checked by replaying the same state-space model.
  const predictFixture = parseFixture("volatility-predict.json");
  const predict = execute("volatility-predict.json");
  assertRunStatus(predict, "OK", "volatility-predict");
  const { updateAbilityLatentState } = await import("../src/ability-state-space.ts");
  const { gradedResponseProbability, orderedLogLoss, rankedProbabilityScore } = await import("../src/ordinal.ts");
  // The legacy select result above starts the test at the prior. A separate
  // diagnostic carries the trained state across the boundary. Verify both.
  const continuation = select.output.methodComparison.continueTrainingState;
  assert.equal(continuation.methodVersion, "continue_training_state_v1");
  const ordered = [...tsObservations].sort((a, b) => a.atMs - b.atMs);
  assert.equal(ordered.length, tsStudy.distinctDays, "this fixture has one observation per day");
  for (const [key, q] of [["candidateLoss", tsStudy.selectedQ], ["baselineLoss", selectFixture.payload.input.parameters.q]]) {
    const parameters = { ...selectFixture.payload.input.parameters, q };
    let prior = { mean: 0, variance: 1, lastObservationAtMs: null };
    let loss = 0;
    for (const [i, row] of ordered.entries()) {
      const atMs = Math.floor(row.atMs / 86_400_000) * 86_400_000;
      if (i >= ordered.length - tsStudy.holdoutDays) {
        const probabilities = [0, 1, 2, 3, 4].map(level =>
          gradedResponseProbability(level, prior.mean, parameters.discrimination, parameters.thresholds));
        loss += orderedLogLoss(row.level, probabilities);
      }
      prior = updateAbilityLatentState(prior, parameters, { atMs, level: row.level }, atMs);
    }
    near(continuation[key], loss / tsStudy.holdoutDays, 1e-12, "continued " + key);
  }
  checks.push("continued volatility losses use training history and score before updating");
  const locked = predictFixture.payload.input.locked;
  let state = { mean: 0, variance: 1, lastObservationAtMs: null };
  const dayMap = new Map();
  for (const row of predictFixture.payload.input.history) {
    dayMap.set(Math.floor(row.occurredAtMs / 86_400_000), row.value);
  }
  const days = [...dayMap.keys()].sort((a, b) => a - b);
  for (const day of days) {
    const atMs = day * 86_400_000;
    const level = dayMap.get(day);
    const updated = updateAbilityLatentState(
      state,
      { ...locked, q: locked.q },
      { atMs, level },
      atMs
    );
    if (updated.calibrated) state = updated;
  }
  const target = predictFixture.payload.input.target;
  const predictedState = updateAbilityLatentState(
    state,
    { ...locked, q: locked.q },
    null,
    target.predictAtMs
  );
  const raw = [0, 1, 2, 3, 4].map((level) =>
    gradedResponseProbability(level, predictedState.mean, locked.discrimination, locked.thresholds)
  );
  const total = raw.reduce((sum, value) => sum + value, 0);
  const expectedDistribution = raw.map((value) => value / total);
  for (const [index, value] of predict.output.distribution.entries()) {
    near(value, expectedDistribution[index], 1e-12, `predict distribution[${index}]`);
  }
  near(predict.output.mean, predictedState.mean, 1e-12, "predict mean");
  near(predict.output.variance, predictedState.variance, 1e-12, "predict variance");
  assert.equal(predict.output.lastObservationAtMs, predictedState.lastObservationAtMs);
  checks.push("volatility predict distribution matches the TypeScript state-space replay");

  // Frozen score arithmetic is checked directly.
  const scoreFixture = parseFixture("volatility-score.json");
  const score = execute("volatility-score.json");
  assertRunStatus(score, "OK", "volatility-score");
  let lossSum = 0;
  let rpsSum = 0;
  let baselineSum = 0;
  for (const [index, prediction] of scoreFixture.payload.input.predictions.entries()) {
    const label = scoreFixture.payload.input.labels[index];
    rpsSum += rankedProbabilityScore(label.actual, prediction.probabilities);
    lossSum += -Math.log(Math.max(prediction.probabilities[label.actual], Number.EPSILON));
    baselineSum += -Math.log(
      Math.max(prediction.baselineProbabilities[label.actual], Number.EPSILON)
    );
  }
  near(score.metrics.meanOrdinalLogLoss, lossSum / 3, 1e-12, "meanOrdinalLogLoss");
  near(score.metrics.meanRps, rpsSum / 3, 1e-12, "meanRps");
  checks.push("sum-form ranked probability score matches the TypeScript reference");
  near(score.metrics.baselineMeanOrdinalLogLoss, baselineSum / 3, 1e-12, "baseline log loss");
  assert.equal(score.metrics.targetsScored, 3);
  assert.equal(score.metrics.coverage, 1);
  checks.push("volatility score ordinal log loss matches direct arithmetic");

  // Missing calibration and budget boundaries.
  const uncalibrated = execute("volatility-missing-calibration.json");
  assertRunStatus(uncalibrated, "INSUFFICIENT", "missing calibration");
  assert.ok(uncalibrated.reasonCodes.includes("CALIBRATION_INACTIVE"));
  const overBudget = execute("volatility-over-budget.json");
  assertRunStatus(overBudget, "BUDGET_EXCEEDED", "over budget");
  assert.ok(overBudget.reasonCodes.includes("OBSERVATION_BUDGET_EXCEEDED"));
  checks.push("missing calibration is INSUFFICIENT and observation budget is enforced");

  // Future labels must not move the locked q.
  const original = execute("volatility-future-original.json");
  const altered = execute("volatility-future-altered.json");
  assert.equal(original.output.selectedQ, altered.output.selectedQ, "future labels moved selectedQ");
  assert.notEqual(original.output.candidateLoss, altered.output.candidateLoss);
  assert.equal(original.output.selectedQ, tsStudy.selectedQ);
  checks.push("future label perturbation keeps the locked q but changes outer loss");

  // Measurement: independent evidence only, per ability.
  const measurement = execute("measurement.json");
  assertRunStatus(measurement, "OK", "measurement");
  const abilities = Object.fromEntries(
    measurement.output.abilities.map((ability) => [ability.abilityCode, ability])
  );
  assert.equal(abilities.thinking.level, 3);
  assert.equal(abilities.thinking.evidenceCount, 4);
  assert.equal(abilities.thinking.independentTaskCount, 4);
  assert.equal(abilities.expression.level, 2.5);
  assert.equal(abilities.expression.evidenceCount, 2);
  assert.ok(abilities.expression.assistedCount >= 1);
  assert.equal(abilities.observation.level, 2.5);
  assert.equal(abilities.observation.mixedVersionCount, 1);
  assert.equal(abilities.prediction.level, 1.5);
  for (const ability of measurement.output.abilities) {
    assert.equal(ability.theta, null);
    assert.equal(ability.populationPercentile, null);
    assert.equal(ability.calibrated, false);
  }
  checks.push("measurement reports four independent behavior levels and leaves theta null");

  // Lagged select then score, hydrated exactly as a consumer would.
  const laggedSelect = execute("lagged-select.json");
  assertRunStatus(laggedSelect, "OK", "lagged-select");
  assert.ok(laggedSelect.output.locked);
  assert.ok(laggedSelect.output.locked.coefficients.baseline.length >= 6);
  assert.ok(laggedSelect.output.locked.coefficients.enhanced.length >= 8);
  const lockedLagged = laggedSelect.output.locked;
  const laggedScoreRequest = parseFixture("lagged-score.json");
  laggedScoreRequest.payload.input.locked = lockedLagged;
  if (write) {
    writeFileSync(
      join(validationDir, "requests", "lagged-score.hydrated.json"),
      `${JSON.stringify(laggedScoreRequest)}\n`,
      "utf8"
    );
  }
  const laggedScore = runRequest(laggedScoreRequest, "lagged-score.hydrated");
  assert.equal(laggedScore.ok, true);
  assertRunStatus(laggedScore.result, "OK", "lagged-score");
  assert.ok(laggedScore.result.output.pairedTargets >= 8);
  assert.ok(laggedScore.result.output.pairedParticipants >= 5);
  assert.ok(Array.isArray(laggedScore.result.output.improvementInterval95));
  assert.ok(
    ["clear_gain", "no_clear_gain", "insufficient_evidence"].includes(
      laggedScore.result.output.interpretation
    )
  );
  checks.push(
    `lagged analysis is paired per person (targets=${laggedScore.result.output.pairedTargets}, people=${laggedScore.result.output.pairedParticipants})`
  );

  // Dual dimensions stay separate.
  const dualSelect = execute("dual-select.json");
  assertRunStatus(dualSelect, "OK", "dual-select");
  assert.equal(dualSelect.output.dimensions.initiation.status, "OK");
  assert.equal(dualSelect.output.dimensions.execution.status, "INSUFFICIENT");
  const dualPredict = execute("dual-predict.json");
  assertRunStatus(dualPredict, "OK", "dual-predict");
  assert.equal(dualPredict.output.predictions.initiation.status, "OK");
  assert.equal(dualPredict.output.predictions.execution.status, "INSUFFICIENT");
  checks.push("dual habit keeps a missing dimension missing");

  // Fusion: learned simplex weights and future comparison.
  const fusionSelect = execute("fusion-select.json");
  assertRunStatus(fusionSelect, "OK", "fusion-select");
  const fusionWeights = Object.fromEntries(
    fusionSelect.output.weights.map((row) => [row.candidateId, row.weight])
  );
  near(fusionWeights.perfect + fusionWeights.uniform, 1, 1e-9, "fusion weight sum");
  assert.ok(fusionWeights.perfect > 0.9, `perfect weight ${fusionWeights.perfect}`);
  const fusionScore = execute("fusion-score.json");
  assertRunStatus(fusionScore, "OK", "fusion-score");
  assert.equal(fusionScore.output.improvesIncumbent, true);
  checks.push("fusion learns non-negative simplex weights and beats the uniform incumbent");

  // Utility decide / no-action and extraction quality.
  const utility = execute("utility-decide.json");
  assertRunStatus(utility, "OK", "utility-decide");
  assert.equal(utility.output.decision, "ask");
  assert.equal(utility.output.questionKey, "diagnostic");
  const expectedGain = Math.log(2) - (0.5 * -2 * (0.95 * Math.log(0.95) + 0.05 * Math.log(0.05)));
  near(utility.output.expectedInformationGainNats, expectedGain, 1e-9, "information gain");
  const irrelevant = utility.output.questions.find((row) => row.questionKey === "irrelevant");
  assert.ok(irrelevant.informationGainNats <= 1e-12);
  const noAction = execute("utility-no-action.json");
  assert.equal(noAction.output.decision, "no_action");
  const extraction = execute("utility-extraction.json");
  assert.equal(extraction.output.truePositive, 1);
  assert.equal(extraction.output.falsePositive, 1);
  assert.equal(extraction.output.falseNegative, 1);
  assert.equal(extraction.output.abstain, 1);
  near(extraction.output.precision, 0.5, 1e-12, "precision");
  near(extraction.output.recall, 0.5, 1e-12, "recall");
  checks.push("utility picks a positive-gain question, returns no_action, and scores extraction quality");

  // B03 hierarchical habit map.
  const hierSelect = execute("hier-select.json");
  assertRunStatus(hierSelect, "OK", "hier-select");
  assert.equal(hierSelect.output.target.observations, 40);
  assert.equal(hierSelect.output.locked.trainingCutoffMs, 40 * 86_400_000);
  assert.equal(hierSelect.output.locked.configHash, hierSelect.output.configHash);
  assert.equal(hierSelect.output.transferEvaluation.ratesSource, "transfer");
  assert.equal(hierSelect.output.transferEvaluation.improvesBaseline, true);
  assert.equal(hierSelect.output.locked.ratesSource, "transfer");
  for (const key of ["alpha", "beta", "rho"]) {
    assert.equal(hierSelect.output.rates[key].identifiable, true, `hier ${key} not identifiable`);
    assert.ok(hierSelect.output.rates[key].laplaceSdZ > 0, `hier ${key} missing Laplace sd`);
  }
  const hierPredict = execute("hier-predict.json");
  assertRunStatus(hierPredict, "OK", "hier-predict");
  assert.equal(hierPredict.output.configHash, hierSelect.output.locked.configHash);
  assert.equal(hierPredict.output.prediction.probabilities.length, 5);
  near(hierPredict.output.prediction.probabilities.reduce((sum, value) => sum + value, 0), 1, 1e-9, "hier probability sum");
  const hierScore = execute("hier-score.json");
  assertRunStatus(hierScore, "OK", "hier-score");
  assert.equal(hierScore.output.metrics.targetsScored, 8);
  assert.equal(hierScore.output.metrics.coverage, 1);
  assert.equal(hierScore.output.metrics.perTarget[0].actual, 4);
  assertRunStatus(execute("hier-low-sample.json"), "INSUFFICIENT", "hier-low-sample");
  assertRunStatus(execute("hier-missing-calibration.json"), "INVALID", "hier-missing-calibration");
  const hierFuture = execute("hier-future-rating.json");
  assertRunStatus(hierFuture, "OK", "hier-future-rating");
  assert.equal(hierFuture.output.locked.trainingCutoffMs, 20 * 86_400_000);
  assert.equal(hierFuture.output.target.observations, 20);
  const hierNegative = execute("hier-negative-transfer.json");
  assertRunStatus(hierNegative, "OK", "hier-negative-transfer");
  assert.equal(hierNegative.output.transferEvaluation.ratesSource, "incumbent_fallback");
  assert.equal(hierNegative.output.transferEvaluation.improvesBaseline, false);
  assertRunStatus(execute("hier-over-budget.json"), "BUDGET_EXCEEDED", "hier-over-budget");
  assertRunStatus(execute("hier-duplicate-revision.json"), "INVALID", "hier-duplicate-revision");
  assertRunStatus(execute("hier-bad-hash.json"), "INVALID", "hier-bad-hash");
  assertRunStatus(execute("hier-missing-hash.json"), "INVALID", "hier-missing-hash");
  assertRunStatus(execute("hier-wrong-scale.json"), "INVALID", "hier-wrong-scale");
  assertRunStatus(execute("hier-invalid-probability.json"), "INVALID", "hier-invalid-probability");
  assertRunStatus(execute("hier-duplicate-target.json"), "INVALID", "hier-duplicate-target");
  checks.push("hierarchical habit transfers only when the holdout interval clears zero and falls back otherwise");

  // B05 context-conditioned ability.
  const contextSelect = execute("context-select.json");
  assertRunStatus(contextSelect, "OK", "context-select");
  assert.equal(contextSelect.output.effectiveModel, "context");
  assert.equal(contextSelect.output.holdout.improvesBaseline, true);
  assert.equal(contextSelect.output.baselineModified, false);
  assert.equal(contextSelect.output.coefficients.length, 2);
  assert.equal(contextSelect.output.locked.configHash, contextSelect.output.configHash);
  const contextPredict = execute("context-predict.json");
  assertRunStatus(contextPredict, "OK", "context-predict");
  assert.equal(contextPredict.output.configHash, contextSelect.output.locked.configHash);
  assert.equal(contextPredict.output.details.selectedModel, "context");
  assert.equal(contextPredict.output.details.longTermThetaModified, false);
  assert.equal(contextPredict.output.details.longTermTheta, contextSelect.output.baselineTheta);
  assert.notDeepEqual(contextPredict.output.prediction.probabilities, contextPredict.output.prediction.baselineProbabilities);
  const contextScore = execute("context-score.json");
  assertRunStatus(contextScore, "OK", "context-score");
  assert.equal(contextScore.output.metrics.targetsScored, 8);
  assertRunStatus(execute("context-low-sample.json"), "INSUFFICIENT", "context-low-sample");
  assertRunStatus(execute("context-missing-calibration.json"), "INVALID", "context-missing-calibration");
  assertRunStatus(execute("context-invalid-context.json"), "INVALID", "context-invalid-context");
  assertRunStatus(execute("context-bad-hash.json"), "INVALID", "context-bad-hash");
  assertRunStatus(execute("context-wrong-scale.json"), "INVALID", "context-wrong-scale");
  checks.push("context shifts the ordinal prediction without changing the frozen long-term theta");

  // B07 dual-timescale learning.
  const learningSelect = execute("learning-select.json");
  assertRunStatus(learningSelect, "OK", "learning-select");
  assert.equal(learningSelect.output.chosenModel, "dual");
  assert.equal(learningSelect.output.dualIdentifiable, true);
  assert.equal(learningSelect.output.locked.configHash, learningSelect.output.configHash);
  assert.ok(
    learningSelect.output.comparison.holdout.dualNll <
      learningSelect.output.comparison.holdout.singleNll,
    "dual loss should beat the single-state baseline"
  );
  const learningPredict = execute("learning-predict.json");
  assertRunStatus(learningPredict, "OK", "learning-predict");
  assert.equal(learningPredict.output.configHash, learningSelect.output.locked.configHash);
  assert.equal(learningPredict.output.prediction.probabilities.length, 2);
  near(learningPredict.output.prediction.probabilities.reduce((sum, value) => sum + value, 0), 1, 1e-9, "learning probability sum");
  const learningScore = execute("learning-score.json");
  assertRunStatus(learningScore, "OK", "learning-score");
  assert.equal(learningScore.output.metrics.targetsScored, 8);
  assertRunStatus(execute("learning-low-sample.json"), "INSUFFICIENT", "learning-low-sample");
  assertRunStatus(execute("learning-single-scale.json"), "INSUFFICIENT", "learning-single-scale");
  const transfer = execute("learning-transfer.json");
  assertRunStatus(transfer, "INSUFFICIENT", "learning-transfer");
  assert.equal(transfer.output.details.transfer, "unknown");
  assertRunStatus(execute("learning-bad-hash.json"), "INVALID", "learning-bad-hash");
  assertRunStatus(execute("learning-invalid-dose.json"), "INVALID", "learning-invalid-dose");
  assertRunStatus(execute("learning-over-budget.json"), "BUDGET_EXCEEDED", "learning-over-budget");
  checks.push("dual learning beats the single-state baseline, freezes predictions and never claims transfer");

  // B09 intervention rule layer.
  const intervention = execute("intervention-decide.json");
  assertRunStatus(intervention, "OK", "intervention-decide");
  assert.equal(intervention.output.decision, "recommend");
  assert.equal(intervention.output.selectedCandidateId, "task_decomposition");
  assert.equal(intervention.output.selectionBasis, "rule_only");
  assert.ok(intervention.output.decisionIdentity.decisionId);
  const interventionHistory = execute("intervention-history.json");
  assertRunStatus(interventionHistory, "OK", "intervention-history");
  assert.equal(interventionHistory.output.selectionBasis, "history_shrunk");
  assert.equal(interventionHistory.output.reasonCode, "POSITIVE_SHRUNK_UTILITY");
  for (const name of ["intervention-refused.json", "intervention-sensitive.json"]) {
    const result = execute(name);
    assert.equal(result.output.decision, "no_action", `${name} should refuse to act`);
    assert.equal(result.output.selectedCandidateId, null);
  }
  const interventionScore = execute("intervention-score.json");
  assertRunStatus(interventionScore, "OK", "intervention-score");
  assert.equal(interventionScore.output.feedbackCount, 2);
  assert.equal(interventionScore.output.refusals, 1);
  assert.equal(interventionScore.output.causalClaim, false);
  near(interventionScore.output.realizedUtility, 30, 1e-9, "intervention realized utility");
  for (const [name, reason] of [
    ["intervention-tampered-decision.json", "DECISION_HASH_MISMATCH"],
    ["intervention-missing-decision-hash.json", "INVALID_DECISION"],
    ["intervention-duplicate-feedback.json", "DUPLICATE_FEEDBACK"],
    ["intervention-future-feedback.json", "FUTURE_FEEDBACK"]
  ]) {
    const result = execute(name);
    assertRunStatus(result, "INVALID", name);
    assert.ok(result.reasonCodes.includes(reason), `${name} missing ${reason}`);
  }
  checks.push("intervention rules honor refusal, consent, history shrinkage and closed feedback only");

  // Rejections.
  for (const [name, status, reason] of [
    ["invalid-duplicate-target.json", "INVALID", "DUPLICATE_TARGET"],
    ["invalid-scale-mismatch.json", "INVALID", "SCALE_MISMATCH"],
    ["invalid-fusion-misaligned.json", "INVALID", "CANDIDATE_SET_MISMATCH"]
  ]) {
    const result = execute(name);
    assertRunStatus(result, status, name);
    assert.ok(result.reasonCodes.includes(reason), `${name} missing ${reason}`);
  }
  const unknownMode = runFixture("unknown-mode.json");
  assert.equal(unknownMode.ok, false);
  assert.equal(unknownMode.errorCode, "UNKNOWN_MODE");
  checks.push("duplicate targets, scale mismatches, candidate misalignment and unknown modes are rejected");

  if (write) {
    for (const name of readdirSync(fixturesDir).filter((entry) => entry.endsWith(".json"))) {
      const response = results[name] ?? runFixture(name);
      writeFileSync(
        join(expectedDir, `${name.replace(/\.json$/u, "")}.response.json`),
        `${JSON.stringify(response, null, 2)}\n`,
        "utf8"
      );
    }
    writeFileSync(
      join(expectedDir, "lagged-score.response.json"),
      `${JSON.stringify(laggedScore, null, 2)}\n`,
      "utf8"
    );
    writeFileSync(
      join(validationDir, "fixture-run.json"),
      `${JSON.stringify({ engine: engineIdentity(), platform: process.platform, arch: process.arch, checks, responses: results }, null, 2)}\n`,
      "utf8"
    );
  }

  console.log(`engine: ${engineIdentity()}`);
  for (const check of checks) console.log(`PASS ${check}`);
  console.log(`${checks.length} contract checks passed across ${Object.keys(results).length} executions`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
