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
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const fixturesDir = join(here, "..", "src", "ai-native-research", "fixtures");
const expectedDir = join(fixturesDir, "expected");
const validationDir = join(here, "..", "..", "..", "docs", "validation", "ai-native-v3");
const isWindows = process.platform === "win32";
const binary =
  process.env.STEPMARK_RESEARCH_ENGINE ??
  join(here, "..", "native-research", "target", "release", `stepmark-research-engine${isWindows ? ".exe" : ""}`);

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
    throw new Error(`release binary not found: ${binary}\nrun cargo build --release --locked first`);
  }
  if (write) {
    mkdirSync(expectedDir, { recursive: true });
    mkdirSync(join(validationDir, "requests"), { recursive: true });
  }

  const describe = runFixture("describe.json");
  assert.equal(describe.ok, true);
  assert.equal(describe.result.engineLanguage, "rust");
  assert.equal(describe.result.adoptionAllowed, false);
  assert.ok(describe.result.models.length >= 5);
  const modelCodes = describe.result.models.map((model) => model.modelCode);
  for (const code of [
    "ability-irt-research-v1",
    "habit-dual-v1",
    "stacking-time-v1",
    "evidence-utility-v1",
    "habit-ability-lag-v1"
  ]) {
    assert.ok(modelCodes.includes(code), `describe missing ${code}`);
  }
  checks.push("describe lists five implemented research models");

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
  const { gradedResponseProbability } = await import("../src/ordinal.ts");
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
  checks.push("volatility predict distribution matches the TypeScript state-space replay");

  // Frozen score arithmetic is checked directly.
  const scoreFixture = parseFixture("volatility-score.json");
  const score = execute("volatility-score.json");
  assertRunStatus(score, "OK", "volatility-score");
  let lossSum = 0;
  let baselineSum = 0;
  for (const [index, prediction] of scoreFixture.payload.input.predictions.entries()) {
    const label = scoreFixture.payload.input.labels[index];
    lossSum += -Math.log(Math.max(prediction.probabilities[label.actual], Number.EPSILON));
    baselineSum += -Math.log(
      Math.max(prediction.baselineProbabilities[label.actual], Number.EPSILON)
    );
  }
  near(score.metrics.meanOrdinalLogLoss, lossSum / 3, 1e-12, "meanOrdinalLogLoss");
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
      `${JSON.stringify({ binary, platform: process.platform, arch: process.arch, checks, responses: results }, null, 2)}\n`,
      "utf8"
    );
  }

  console.log(`engine: ${binary}`);
  for (const check of checks) console.log(`PASS ${check}`);
  console.log(`${checks.length} contract checks passed across ${Object.keys(results).length} executions`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});