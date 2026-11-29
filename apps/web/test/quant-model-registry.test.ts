import test from "node:test";
import assert from "node:assert/strict";
import { QUANT_MODELS, selectActiveModel } from "../src/server/quant-models.js";

test("production baselines are active while complex models remain research or shadow", () => {
  assert.equal(selectActiveModel("habit")?.code, "habit-evidence-baseline-v1");
  assert.equal(selectActiveModel("ability")?.code, "ability-behavior-evidence-v1");
  const dynamic = QUANT_MODELS.find((model) => model.code === "ability-dynamic-irt-v1");
  assert.equal(dynamic?.status, "RESEARCH");
  const habitStateSpace = QUANT_MODELS.find((model) => model.code === "habit-state-space-v1");
  assert.equal(habitStateSpace?.status, "SHADOW");
});

test("model selection fails closed when no active model exists", () => {
  assert.equal(selectActiveModel("unknown"), null);
});
