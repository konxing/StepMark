import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  protocolDescription,
  validateDescribeResult,
  validateProtocolResponse,
  validateRequestLine,
  validateRunResult
} from "../src/ai-native-research/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixturesDir = join(here, "..", "src", "ai-native-research", "fixtures");

const fixtureNames = readdirSync(fixturesDir).filter((name) => name.endsWith(".json"));

function readFixture(name: string): string {
  return readFileSync(join(fixturesDir, name), "utf8");
}

test("the shared fixture set covers every required protocol case", () => {
  const required = [
    "describe.json",
    "volatility-select.json",
    "volatility-predict.json",
    "volatility-score.json",
    "volatility-missing-calibration.json",
    "volatility-future-original.json",
    "volatility-future-altered.json",
    "volatility-over-budget.json",
    "measurement.json",
    "lagged-select.json",
    "dual-select.json",
    "fusion-select.json",
    "fusion-score.json",
    "utility-decide.json",
    "utility-no-action.json",
    "unknown-mode.json"
  ];
  for (const name of required) assert.ok(fixtureNames.includes(name), `missing fixture ${name}`);
  assert.ok(fixtureNames.length >= required.length);
});

test("valid fixtures pass the request validator", () => {
  const structurallyInvalid = new Set([
    "context-invalid-context.json",
    "context-wrong-scale.json",
    "hier-invalid-probability.json",
    "hier-missing-hash.json",
    "hier-wrong-scale.json",
    "intervention-missing-decision-hash.json",
    "learning-invalid-dose.json"
  ]);
  for (const name of fixtureNames) {
    if (name.startsWith("invalid-") || name === "unknown-mode.json" || structurallyInvalid.has(name)) {
      continue;
    }
    const result = validateRequestLine(readFixture(name));
    assert.equal(result.ok, true, `${name} was rejected: ${result.ok ? "" : result.message}`);
  }
});

test("invalid fixtures and the unknown mode are rejected before execution", () => {
  for (const name of fixtureNames.filter(
    (entry) => entry.startsWith("invalid-") || entry === "unknown-mode.json"
  )) {
    const result = validateRequestLine(readFixture(name));
    assert.equal(result.ok, false, `${name} should be rejected`);
    if (!result.ok) {
      assert.match(result.errorCode, /INVALID_PAYLOAD|UNKNOWN_MODE|UNSUPPORTED_STAGE/u);
    }
  }
});

test("the describe fixture is accepted and echoes the frozen protocol", () => {
  const result = validateRequestLine(readFixture("describe.json"));
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.value.op, "describe");
    const protocol = protocolDescription();
    assert.equal(protocol.protocolVersion, 1);
    assert.equal(protocol.schemaVersion, 2);
    assert.equal(protocol.maxFrameBytes, 8 * 1024 * 1024);
    assert.equal(protocol.maxRequestIdChars, 128);
  }
});

test("requests are rejected for oversized frames, multiple lines and bad JSON", () => {
  const oversize = "x".repeat(8 * 1024 * 1024 + 1);
  const frame = validateRequestLine(oversize);
  assert.equal(frame.ok, false);
  if (!frame.ok) assert.equal(frame.errorCode, "FRAME_TOO_LARGE");

  const multiple = validateRequestLine(
    '{"protocolVersion":1,"requestId":"a","op":"describe"}\n{"protocolVersion":1,"requestId":"b","op":"describe"}'
  );
  assert.equal(multiple.ok, false);
  if (!multiple.ok) assert.equal(multiple.errorCode, "PROTOCOL_INVALID");

  const badJson = validateRequestLine("{not json");
  assert.equal(badJson.ok, false);
  if (!badJson.ok) assert.equal(badJson.errorCode, "INVALID_JSON");
});

test("run results must keep adoptionAllowed false and a supported status", () => {
  const base = {
    schemaVersion: 2,
    jobKey: "job-1",
    modelCode: "ability-irt-research-v1",
    mode: "volatility",
    stage: "select",
    inputRevision: "rev-1",
    engineLanguage: "rust",
    engineVersion: "0.1.0",
    protocolVersion: 1,
    status: "OK",
    reasonCodes: [],
    output: {},
    metrics: {},
    diagnostics: {},
    adoptionAllowed: false
  };
  assert.equal(validateRunResult(base).ok, true);
  assert.equal(validateRunResult({ ...base, adoptionAllowed: true }).ok, false);
  assert.equal(validateRunResult({ ...base, status: "DONE" }).ok, false);
  assert.equal(validateRunResult({ ...base, engineLanguage: "typescript" }).ok, false);
});

test("describe results must list implemented modes with known stages", () => {
  const result = validateDescribeResult({
    engineLanguage: "rust",
    engineVersion: "0.1.0",
    protocolVersion: 1,
    schemaVersion: 2,
    adoptionAllowed: false,
    models: [
      {
        modelCode: "ability-irt-research-v1",
        modelVersion: "0.1.0",
        researchStatus: "RESEARCH",
        goal: "B06",
        modes: [{ mode: "volatility", stages: ["select", "predict", "score"], goal: "q study" }]
      }
    ]
  });
  assert.equal(result.ok, true);
  const broken = validateDescribeResult({
    engineLanguage: "rust",
    engineVersion: "0.1.0",
    protocolVersion: 1,
    schemaVersion: 2,
    adoptionAllowed: false,
    models: [
      {
        modelCode: "x",
        modelVersion: "0.1.0",
        researchStatus: "RESEARCH",
        goal: "x",
        modes: [{ mode: "x", stages: ["fit"], goal: "x" }]
      }
    ]
  });
  assert.equal(broken.ok, false);
});

test("protocol responses accept ok:false without a result", () => {
  const response = validateProtocolResponse({
    protocolVersion: 1,
    requestId: "cap-1",
    op: "run",
    ok: false,
    errorCode: "UNKNOWN_MODE",
    message: "mode is not implemented"
  });
  assert.equal(response.ok, true);
  if (response.ok) assert.equal(response.value.ok, false);
});