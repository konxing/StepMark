import test from "node:test";
import assert from "node:assert/strict";
import {
  MODEL_ENGINES,
  executableFitterCodes,
  modelEngineByCode
} from "../src/server/model-engines";

test("every registered model has exactly one descriptor and code", () => {
  const codes = MODEL_ENGINES.map((engine) => engine.code);
  assert.equal(new Set(codes).size, codes.length);
  for (const engine of MODEL_ENGINES) {
    assert.equal(modelEngineByCode(engine.code)?.version, engine.version);
  }
});

test("only the shadow state-space fitter is executable for personal fitting", () => {
  assert.deepEqual(executableFitterCodes("habit"), ["habit-state-space-v1"]);
  assert.deepEqual(executableFitterCodes("ability"), []);
});

test("baselines are comparison-only and research models are not executable", () => {
  assert.equal(modelEngineByCode("habit-evidence-baseline-v1")?.role, "baseline");
  assert.equal(modelEngineByCode("habit-evidence-baseline-v1")?.executable, false);
  assert.equal(modelEngineByCode("ability-dynamic-irt-v1")?.role, "research");
  assert.equal(modelEngineByCode("ability-dynamic-irt-v1")?.executable, false);
});

test("unknown codes resolve to null instead of guessing", () => {
  assert.equal(modelEngineByCode("not-a-model"), null);
});
