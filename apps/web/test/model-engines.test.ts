import test from "node:test";
import assert from "node:assert/strict";
import {
  MODEL_ENGINES,
  executableFitterCodes,
  modelEngineByCode
} from "../src/server/model-engines";
import { QUANT_MODELS } from "../src/server/quant-models";

test("every registered model has exactly one descriptor and code", () => {
  const codes = MODEL_ENGINES.map((engine) => engine.code);
  assert.equal(new Set(codes).size, codes.length);
  for (const engine of MODEL_ENGINES) {
    assert.equal(modelEngineByCode(engine.code)?.version, engine.version);
  }
});

test("only declared bounded worker engines are executable", () => {
  assert.deepEqual(executableFitterCodes("habit"), ["habit-state-space-v1"]);
  assert.deepEqual(executableFitterCodes("ability"), ["ability-dynamic-irt-v1"]);
});

test("baselines are comparison-only and research execution remains non-adoptable", () => {
  assert.equal(modelEngineByCode("habit-evidence-baseline-v1")?.role, "baseline");
  assert.equal(modelEngineByCode("habit-evidence-baseline-v1")?.executable, false);
  assert.equal(modelEngineByCode("ability-dynamic-irt-v1")?.role, "research");
  assert.equal(modelEngineByCode("ability-dynamic-irt-v1")?.executable, true);
  assert.equal(modelEngineByCode("ability-dynamic-irt-v1")?.prediction, "none");
  assert.equal(modelEngineByCode("ability-growth-index-v1")?.role, "state_update");
  assert.equal(modelEngineByCode("ability-growth-index-v1")?.engine, "typescript");
});

test("unknown codes resolve to null instead of guessing", () => {
  assert.equal(modelEngineByCode("not-a-model"), null);
});

test("delivered Rust models are registered independently and remain non-adoptable", () => {
  const delivered = [
    "ability-irt-research-v1",
    "habit-dual-v1",
    "stacking-time-v1",
    "evidence-utility-v1",
    "habit-ability-lag-v1",
    "habit-hier-map-v1",
    "ability-context-v1",
    "learning-dual-v1",
    "intervention-rule-v1"
  ];
  for (const code of delivered) {
    assert.ok(QUANT_MODELS.some((model) => model.code === code && model.status === "RESEARCH"), code);
    const engine = modelEngineByCode(code) as any;
    assert.equal(engine?.role, "research", code);
    assert.equal(engine?.engine, "rust", code);
    assert.equal(engine?.executable, true, code);
    assert.equal(engine?.adoptionAllowed, false, code);
    assert.ok(engine?.researchModes?.length > 0, code);
  }
});

test("B09 is executable only as research and never adoptable", () => {
  const engine = modelEngineByCode("intervention-rule-v1") as any;
  assert.equal(engine?.status, "RESEARCH");
  assert.equal(engine?.executable, true);
  assert.equal(engine?.adoptionAllowed, false);
  assert.deepEqual(engine?.researchModes, [{ mode: "intervention", stages: ["decide", "score"] }]);
});
