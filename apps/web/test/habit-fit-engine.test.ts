import test from "node:test";
import assert from "node:assert/strict";
import type { HabitStateParameters } from "@stepmark/core";
import { QUANT_MODELS } from "../src/server/quant-models";
import { prepareExecutableHabitFit, prepareHabitModelFit } from "../src/server/habit-fit-engine";

const definition = QUANT_MODELS.find((model) => model.code === "habit-state-space-v1")!;
const prior = definition.config as unknown as HabitStateParameters;

test("the registered state-space fitter is the only executable habit engine", () => {
  const prepared = prepareHabitModelFit([], prior);
  assert.equal(typeof prepared.canPropose, "boolean");
  assert.equal(prepared.canPropose, false);
  assert.equal(typeof prepared.trainingSummary, "function");
});

test("comparison baselines and research models cannot be executed as fitters", () => {
  assert.throws(
    () => prepareExecutableHabitFit("habit-evidence-baseline-v1", [], prior),
    /MODEL_NOT_EXECUTABLE/
  );
  assert.throws(
    () => prepareExecutableHabitFit("ability-dynamic-irt-v1", [], prior),
    /MODEL_NOT_EXECUTABLE/
  );
  assert.throws(() => prepareExecutableHabitFit("not-a-model", [], prior), /MODEL_NOT_EXECUTABLE/);
});
