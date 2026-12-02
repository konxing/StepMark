import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  validateDescribeResult,
  validatePosteriorSource,
  validateRequestLine,
  validateRunResult
} from "../src/ai-native-research/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixturesDir = join(here, "..", "src", "ai-native-research", "fixtures");
const expectedDir = join(fixturesDir, "expected");
const validationDir = join(here, "..", "..", "..", "docs", "validation", "ai-native-v3");

const readFixture = (name: string): string => readFileSync(join(fixturesDir, name), "utf8");

type Response = {
  ok: boolean;
  op?: string;
  requestId?: string;
  errorCode?: string;
  result?: Record<string, unknown>;
};

const readResponse = (name: string): Response =>
  JSON.parse(readFileSync(join(expectedDir, `${name}.response.json`), "utf8")) as Response;

const runResult = (name: string): Record<string, unknown> => {
  const response = readResponse(name);
  assert.equal(response.ok, true, `${name} should be ok`);
  const result = response.result;
  assert.ok(result, `${name} should have a result`);
  const validation = validateRunResult(result);
  assert.equal(validation.ok, true, `${name}: ${validation.ok ? "" : validation.message}`);
  return result;
};

const outputOf = (name: string): Record<string, unknown> =>
  runResult(name).output as Record<string, unknown>;

const asRecord = (value: unknown): Record<string, any> => value as Record<string, any>;

test("every recorded fixture response is structurally valid and research-only", () => {
  assert.ok(existsSync(expectedDir), "expected responses are missing; run the verify script with --write");
  const names = readdirSync(expectedDir).filter((entry) => entry.endsWith(".response.json"));
  assert.ok(names.length >= 20, `only ${names.length} expected responses`);
  for (const name of names) {
    const response = readResponse(name.replace(/\.response\.json$/u, ""));
    if (!response.ok) {
      assert.ok(response.errorCode, `${name} must carry an errorCode`);
      continue;
    }
    if (response.op === "describe") {
      const validation = validateDescribeResult(response.result);
      assert.equal(validation.ok, true, `${name}: ${validation.ok ? "" : validation.message}`);
    } else {
      const validation = validateRunResult(response.result);
      assert.equal(validation.ok, true, `${name}: ${validation.ok ? "" : validation.message}`);
      assert.equal((response.result as Record<string, unknown>)["adoptionAllowed"], false);
    }
  }
});

test("the describe response registers implemented modes only", () => {
  const response = readResponse("describe");
  assert.equal(response.ok, true);
  const result = response.result as { models: { modelCode: string; modes: { mode: string; stages: string[] }[] }[] };
  const coverage = new Map<string, string[]>();
  for (const model of result.models) {
    for (const mode of model.modes) {
      coverage.set(`${model.modelCode}/${mode.mode}`, mode.stages);
    }
  }
  assert.deepEqual(coverage.get("ability-irt-research-v1/volatility"), [
    "select",
    "predict",
    "score"
  ]);
  assert.deepEqual(coverage.get("ability-irt-research-v1/measurement"), ["select"]);
  assert.deepEqual(coverage.get("habit-dual-v1/dual"), ["select", "predict", "score"]);
  assert.deepEqual(coverage.get("stacking-time-v1/fusion"), ["select", "predict", "score"]);
  assert.deepEqual(coverage.get("evidence-utility-v1/utility"), ["decide", "score"]);
  assert.deepEqual(coverage.get("habit-ability-lag-v1/lagged"), ["select", "score"]);
  assert.deepEqual(coverage.get("habit-hier-map-v1/hierarchical"), [
    "select",
    "predict",
    "score"
  ]);
  assert.deepEqual(coverage.get("ability-context-v1/context"), ["select", "predict", "score"]);
  assert.deepEqual(coverage.get("learning-dual-v1/learning"), ["select", "predict", "score"]);
  assert.deepEqual(coverage.get("intervention-rule-v1/intervention"), ["decide", "score"]);
});

test("volatility select equals the TypeScript reference outcome", () => {
  const result = runResult("volatility-select");
  const output = result.output as Record<string, unknown>;
  assert.equal(result.status, "OK");
  assert.equal(output["selectionMethod"], "expanding_inner_validation");
  assert.equal(output["selectedQ"], 0.0005);
  assert.equal(output["holdoutDays"], 9);
  assert.equal(output["innerValidationDays"], 11);
  const interval = output["improvement"] as number[];
  assert.ok(Math.abs(interval[0] as number - -0.004143849662928758) < 1e-12);
  assert.ok((output["candidateLoss"] as number) < (output["baselineLoss"] as number));
});

test("future labels cannot move the locked q but do change the outer loss", () => {
  const original = outputOf("volatility-future-original");
  const altered = outputOf("volatility-future-altered");
  assert.equal(original["selectedQ"], altered["selectedQ"]);
  assert.notEqual(original["candidateLoss"], altered["candidateLoss"]);
  assert.equal(original["usable"], false);
});

test("missing calibration and over-budget requests return the declared statuses", () => {
  assert.equal(runResult("volatility-missing-calibration").status, "INSUFFICIENT");
  assert.equal(runResult("volatility-over-budget").status, "BUDGET_EXCEEDED");
  const unknown = readResponse("unknown-mode");
  assert.equal(unknown.ok, false);
  assert.equal(unknown.errorCode, "UNKNOWN_MODE");
});

test("measurement keeps the four abilities separate and theta null", () => {
  const output = outputOf("measurement");
  const abilities = Object.fromEntries(
    (output["abilities"] as Record<string, unknown>[]).map((ability) => [
      ability["abilityCode"] as string,
      ability
    ])
  );
  assert.equal(abilities.thinking!["level"], 3);
  assert.equal(abilities.expression!["level"], 2.5);
  assert.equal(abilities.observation!["level"], 2.5);
  assert.equal(abilities.observation!["mixedVersionCount"], 1);
  assert.equal(abilities.prediction!["level"], 1.5);
  for (const ability of Object.values(abilities)) {
    assert.equal(ability["theta"], null);
    assert.equal(ability["populationPercentile"], null);
    assert.equal(ability["calibrated"], false);
  }
  assert.ok((abilities.thinking!["independentTaskCount"] as number) === 4);
});

test("the hydrated lagged score request is directly feedable and reports a paired interval", () => {
  const hydrated = JSON.parse(
    readFileSync(join(validationDir, "requests", "lagged-score.hydrated.json"), "utf8")
  ) as unknown;
  const validation = validateRequestLine(JSON.stringify(hydrated));
  assert.equal(validation.ok, true, validation.ok ? "" : validation.message);
  const result = runResult("lagged-score");
  assert.equal(result.status, "OK");
  const output = result.output as Record<string, unknown>;
  assert.ok((output["pairedTargets"] as number) >= 8);
  assert.ok((output["pairedParticipants"] as number) >= 5);
  const interval = output["improvementInterval95"] as number[];
  assert.equal(interval.length, 2);
  assert.ok(interval[0] as number <= (interval[1] as number));
  assert.ok(["clear_gain", "no_clear_gain", "insufficient_evidence"].includes(output["interpretation"] as string));
  assert.equal(output["associationOnly"], true);
  assert.equal(output["causalClaim"], false);
});

test("dual keeps initiation and execution separate across select and predict", () => {
  const selected = outputOf("dual-select");
  const dimensions = selected["dimensions"] as Record<string, Record<string, unknown>>;
  assert.equal(dimensions.initiation?.["status"], "OK");
  assert.equal(dimensions.execution?.["status"], "INSUFFICIENT");
  const predicted = outputOf("dual-predict");
  const predictions = predicted["predictions"] as Record<string, Record<string, unknown>>;
  assert.equal(predictions.initiation?.["status"], "OK");
  assert.equal(predictions.execution?.["status"], "INSUFFICIENT");
});

test("fusion reports simplex weights and a frozen outer comparison", () => {
  const selected = outputOf("fusion-select");
  const weights = Object.fromEntries(
    (selected["weights"] as Record<string, number>[]).map((row) => [row["candidateId"], row["weight"]])
  );
  assert.ok(Math.abs((weights.perfect as number) + (weights.uniform as number) - 1) < 1e-9);
  assert.ok((weights.perfect as number) > 0.9);
  assert.equal(selected["sumToOne"], true);
  assert.equal(selected["nonNegative"], true);
  const scored = outputOf("fusion-score");
  assert.equal(scored["improvesIncumbent"], true);
  assert.equal(scored["weightsFrozen"], true);
});

test("utility asks only for a positive-gain question and scores extraction quality", () => {
  const decided = outputOf("utility-decide");
  assert.equal(decided["decision"], "ask");
  assert.equal(decided["questionKey"], "diagnostic");
  const questions = decided["questions"] as Record<string, unknown>[];
  const irrelevant = questions.find((row) => row["questionKey"] === "irrelevant");
  assert.ok((irrelevant?.["informationGainNats"] as number) <= 1e-12);
  assert.equal(outputOf("utility-no-action")["decision"], "no_action");
  const extraction = outputOf("utility-extraction");
  assert.equal(extraction["truePositive"], 1);
  assert.equal(extraction["falsePositive"], 1);
  assert.equal(extraction["falseNegative"], 1);
  assert.equal(extraction["abstain"], 1);
});

test("invalid fixtures keep their declared rejection reasons", () => {
  assert.equal(runResult("invalid-duplicate-target").status, "INVALID");
  assert.deepEqual(runResult("invalid-duplicate-target").reasonCodes, ["DUPLICATE_TARGET"]);
  assert.equal(runResult("invalid-scale-mismatch").status, "INVALID");
  assert.deepEqual(runResult("invalid-scale-mismatch").reasonCodes, ["SCALE_MISMATCH"]);
  assert.equal(runResult("invalid-fusion-misaligned").status, "INVALID");
  assert.deepEqual(runResult("invalid-fusion-misaligned").reasonCodes, [
    "CANDIDATE_SET_MISMATCH"
  ]);
});

const phase3Fixtures = () =>
  readdirSync(join(here, "..", "src", "ai-native-research", "fixtures"))
    .filter((name) => /^(hier|context|learning|intervention)-/u.test(name))
    .sort();

test("phase3 requests are either rejected by the validator or accepted for the engine", () => {
  const structurallyInvalid = new Set([
    "context-invalid-context.json",
    "context-wrong-scale.json",
    "hier-invalid-probability.json",
    "hier-missing-hash.json",
    "hier-wrong-scale.json",
    "intervention-missing-decision-hash.json",
    "learning-invalid-dose.json"
  ]);
  for (const name of phase3Fixtures()) {
    const validation = validateRequestLine(readFixture(name));
    if (structurallyInvalid.has(name)) {
      assert.equal(validation.ok, false, `${name} must fail structural validation`);
    } else {
      assert.equal(validation.ok, true, `${name}: ${validation.ok ? "" : validation.message}`);
    }
  }
  assert.equal(structurallyInvalid.size, 7);
});

test("hierarchical habit transfers across topics only when the holdout clears zero", () => {
  const selected = asRecord(outputOf("hier-select"));
  assert.equal(selected["transferEvaluation"].ratesSource, "transfer");
  assert.equal(selected["transferEvaluation"].improvesBaseline, true);
  assert.equal(selected["locked"].ratesSource, "transfer");
  assert.equal(selected["target"].observations, 40);
  const rates = selected["rates"] as Record<string, Record<string, unknown>>;
  for (const key of ["alpha", "beta", "rho"]) {
    assert.equal(rates[key]?.identifiable, true);
  }
  const negative = asRecord(outputOf("hier-negative-transfer"));
  assert.equal(negative["transferEvaluation"].ratesSource, "incumbent_fallback");
  assert.equal(negative["transferEvaluation"].improvesBaseline, false);
  const future = asRecord(outputOf("hier-future-rating"));
  assert.equal(future["target"].observations, 20);
  assert.equal(future["locked"].trainingCutoffMs, 20 * 86_400_000);
  const predicted = asRecord(outputOf("hier-predict"));
  const probabilities = predicted["prediction"].probabilities as number[];
  assert.equal(probabilities.length, 5);
  assert.ok(Math.abs(probabilities.reduce((sum, value) => sum + value, 0) - 1) < 1e-9);
  const scored = asRecord(outputOf("hier-score"));
  assert.equal(scored["metrics"].targetsScored, 8);
  assert.equal(scored["metrics"].perTarget[0].actual, 4);
});

test("context moves the ordinal distribution while the calibrated theta stays fixed", () => {
  const selected = asRecord(outputOf("context-select"));
  assert.equal(selected["effectiveModel"], "context");
  assert.equal(selected["holdout"].improvesBaseline, true);
  assert.equal(selected["baselineModified"], false);
  const predicted = asRecord(outputOf("context-predict"));
  assert.equal(predicted["details"].selectedModel, "context");
  assert.equal(predicted["details"].longTermThetaModified, false);
  assert.equal(predicted["details"].longTermTheta, selected["baselineTheta"]);
  assert.notDeepEqual(predicted["prediction"].probabilities, predicted["prediction"].baselineProbabilities);
  const scored = asRecord(outputOf("context-score"));
  assert.equal(scored["metrics"].targetsScored, 8);
});

test("dual learning beats the single-state baseline and leaves transfer unknown", () => {
  const selected = asRecord(outputOf("learning-select"));
  assert.equal(selected["chosenModel"], "dual");
  assert.equal(selected["dualIdentifiable"], true);
  assert.ok(selected["comparison"].holdout.dualNll < selected["comparison"].holdout.singleNll);
  const predicted = asRecord(outputOf("learning-predict"));
  const probabilities = predicted["prediction"].probabilities as number[];
  assert.equal(probabilities.length, 2);
  assert.ok(Math.abs(probabilities.reduce((sum, value) => sum + value, 0) - 1) < 1e-9);
  const transfer = asRecord(outputOf("learning-transfer"));
  assert.equal(transfer["details"].transfer, "unknown");
  const scored = asRecord(outputOf("learning-score"));
  assert.equal(scored["metrics"].targetsScored, 8);
});

test("intervention rules refuse or pause, shrink history, and score closed feedback only", () => {
  const decided = outputOf("intervention-decide");
  assert.equal(decided["decision"], "recommend");
  assert.equal(decided["selectedCandidateId"], "task_decomposition");
  assert.equal(decided["selectionBasis"], "rule_only");
  const history = outputOf("intervention-history");
  assert.equal(history["selectionBasis"], "history_shrunk");
  assert.equal(history["reasonCode"], "POSITIVE_SHRUNK_UTILITY");
  for (const name of ["intervention-refused", "intervention-sensitive"]) {
    const output = outputOf(name);
    assert.equal(output["decision"], "no_action");
    assert.equal(output["selectedCandidateId"], null);
  }
  const scored = outputOf("intervention-score");
  assert.equal(scored["feedbackCount"], 2);
  assert.equal(scored["refusals"], 1);
  assert.equal(scored["causalClaim"], false);
  assert.ok(Math.abs((scored["realizedUtility"] as number) - 30) < 1e-9);
});

test("phase3 negative fixtures keep their declared statuses and reasons", () => {
  const cases: [string, string, string[]][] = [
    ["hier-low-sample", "INSUFFICIENT", ["INSUFFICIENT_TARGET_EVIDENCE"]],
    ["hier-missing-calibration", "INVALID", ["INVALID_INPUT"]],
    ["hier-duplicate-revision", "INVALID", ["DUPLICATE_EVIDENCE_REVISION"]],
    ["hier-bad-hash", "INVALID", ["CONFIG_HASH_MISMATCH"]],
    ["hier-over-budget", "BUDGET_EXCEEDED", ["OBSERVATION_BUDGET_EXCEEDED"]],
    ["context-low-sample", "INSUFFICIENT", ["INSUFFICIENT_COMPLETE_CONTEXT_EVIDENCE"]],
    ["context-missing-calibration", "INVALID", ["INVALID_BASELINE"]],
    ["context-bad-hash", "INVALID", ["CONFIG_HASH_MISMATCH"]],
    ["learning-low-sample", "INSUFFICIENT", ["INSUFFICIENT_INDEPENDENT_TESTS"]],
    ["learning-single-scale", "INSUFFICIENT", ["DUAL_SCALE_NOT_IDENTIFIABLE"]],
    ["learning-transfer", "INSUFFICIENT", ["NO_INDEPENDENT_TRANSFER_EVIDENCE"]],
    ["learning-bad-hash", "INVALID", ["CONFIG_HASH_MISMATCH"]],
    ["learning-over-budget", "BUDGET_EXCEEDED", ["OBSERVATION_BUDGET_EXCEEDED"]],
    ["intervention-tampered-decision", "INVALID", ["DECISION_HASH_MISMATCH"]],
    ["intervention-duplicate-feedback", "INVALID", ["DUPLICATE_FEEDBACK"]],
    ["intervention-future-feedback", "INVALID", ["FUTURE_FEEDBACK"]]
  ];
  for (const [name, status, reasons] of cases) {
    const result = runResult(name);
    assert.equal(result.status, status, `${name} status`);
    assert.deepEqual(result.reasonCodes, reasons, `${name} reasons`);
  }
});

test("posterior sources are refused unless independent, licensed, versioned, and timely", () => {
  const target = { targetScope: "habit:reading", measurementVersion: "m3", asOfMs: 1_000 };
  const base = {
    sourceScope: "habit:exercise",
    measurementVersion: "m3",
    availableAtMs: 900,
    revision: 2,
    mean: 0.1,
    sd: 0.8,
    independentEvidenceCount: 3,
    sourceRights: "internal-research"
  };
  assert.equal(validatePosteriorSource(base, target).ok, true);
  const cases: [Record<string, unknown>, string][] = [
    [{ ...base, sourceScope: "habit:reading" }, "SAME_SCOPE"],
    [{ ...base, measurementVersion: "m2" }, "VERSION_MISMATCH"],
    [{ ...base, availableAtMs: 1_001 }, "FUTURE_POSTERIOR"],
    [{ ...base, revision: 0 }, "INVALID_REVISION"],
    [{ ...base, sd: 0 }, "INVALID_DISTRIBUTION"],
    [{ ...base, sd: 5.5 }, "INVALID_DISTRIBUTION"],
    [{ ...base, independentEvidenceCount: 0 }, "INSUFFICIENT_EVIDENCE"],
    [{ ...base, sourceRights: "" }, "MISSING_RIGHTS"]
  ];
  for (const [source, errorCode] of cases) {
    const result = validatePosteriorSource(source, target);
    assert.equal(result.ok, false, errorCode);
    if (!result.ok) assert.equal(result.errorCode, errorCode);
  }
});