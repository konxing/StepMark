import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  validateDescribeResult,
  validateRequestLine,
  validateRunResult
} from "../src/ai-native-research/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const expectedDir = join(here, "..", "src", "ai-native-research", "fixtures", "expected");
const validationDir = join(here, "..", "..", "..", "docs", "validation", "ai-native-v3");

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